// Schedules tile and text jobs across independent PDFium workers.
// The core re-plans every frame: jobs that are no longer wanted are dropped
// before dispatch, and the most urgent jobs go out first. Each job goes to the
// worker expected to finish it soonest: a worker that already has the page
// loaded skips the parse and image decode, which dominate scanned pages.

import type { EditOp, EditOptions, RegisterFontOptions } from "./edit-types";
import type { FormOp } from "./forms";
import type { DocumentInfo, EagerTileInfo, ErrorCode, ErrorPhase, FromRaster, LoadFailureDetail, OpenTiming, SizeEntry, ToRaster } from "./protocol";

/** Default maximum open PDFium pages kept in a raster worker's LRU cache. */
export const PAGE_CACHE = 8;
/** Per-worker WASM linear memory thresholds that shrink the open-page cache on figure-heavy PDFs. */
export const WASM_CACHE_LOW_BYTES = 64 * 1024 * 1024;
export const WASM_CACHE_SOFT_BYTES = 128 * 1024 * 1024;
export const WASM_CACHE_HARD_BYTES = 192 * 1024 * 1024;
/** WASM growth on a single render (or slow render under memory pressure) that marks a page heavy for worker affinity. */
export const HEAVY_PAGE_WASM_DELTA = 16 * 1024 * 1024;
const HEAVY_PAGE_MS = 250;
/** Penalty for replicating a heavy page onto a cold worker when another worker already holds it. */
const HEAVY_REPLICATE_MS = 2000;

/** Maximum open pages a worker should keep loaded given its current WASM linear memory size. */
export function pageCacheLimit(wasmBytes: number): number {
	if (wasmBytes >= WASM_CACHE_HARD_BYTES) return 1;
	if (wasmBytes >= WASM_CACHE_SOFT_BYTES) return 2;
	if (wasmBytes >= WASM_CACHE_LOW_BYTES) return 3;
	return PAGE_CACHE;
}

export type TileResult = Extract<FromRaster, { t: "tile" }>;
export type EagerTileResult = Extract<FromRaster, { t: "eager-tile" }>;
export type TextResult = Extract<FromRaster, { t: "text" }>;
export type ImagesResult = Extract<FromRaster, { t: "images" }>;
export type SizesResult = Extract<FromRaster, { t: "sizes" }>;
export type FormResult = Omit<Extract<FromRaster, { t: "form" }>, "t" | "seq">;
export type EditedResult = Extract<FromRaster, { t: "edited" }>;
export type FontRegisteredResult = Extract<FromRaster, { t: "font-registered" }>;
export type ObjectsResult = Extract<FromRaster, { t: "objects" }>;
export type InspectResult = Extract<FromRaster, { t: "inspect" }>;
export type EditHistoryResult = Extract<FromRaster, { t: "edit-history" }>;

type MutationEntry =
	| { id: number; t: "form"; op: FormOp }
	| { id: number; t: "register-font"; name: string; data: Uint8Array; options?: RegisterFontOptions }
	| { id: number; t: "edit"; ops: EditOp[]; options?: EditOptions }
	| { id: number; t: "undo" }
	| { id: number; t: "redo" };

type JobMsg = Extract<ToRaster, { t: "tile" } | { t: "text" } | { t: "images" } | { t: "outline" } | { t: "annots" } | { t: "figures" }>;
type ErrorResult = Extract<FromRaster, { t: "error" }>;
type OpenedResult = Extract<FromRaster, { t: "opened" }>;

/** Why one page shows a placeholder (`render`) or has no text (`text`) while the rest of the document keeps working. */
export interface PageFailure {
	code: ErrorCode;
	phase: "render" | "text";
	message: string;
}

interface Job {
	key: string;
	priority: number;
	msg: JobMsg;
	page: number;
	onDone: (res: FromRaster) => void;
	/** share of the page's content the job covers (1: whole page, 0: text) */
	frac: number;
	/** predicted ms on the worker it was sent to, and when it was sent */
	est: number;
	started: number;
	warm: boolean;
}

interface Lane {
	port: MessagePort;
	ready: boolean;
	busy: Job | null;
	/** mirrors the worker's page LRU (most recent first) */
	pages: number[];
	/** a cancel is on its way for the busy job */
	cancelling: boolean;
	/** last reported WASM heap + block cache bytes */
	heap: number;
	wasmBytes: number;
	cacheBytes: number;
	/** form/edit messages queued before this worker opened the document, replayed once it has */
	backlog: ToRaster[];
	/** ids of `this.mutations` already present in `backlog` (prevents recycle count drift on dryRun/failed ops) */
	backlogMutationIds: Set<number>;
	/** no longer used (its worker could not start or keep running PDFium) */
	retired: boolean;
	/** fresh workers started in this slot after its PDFium could not restart itself */
	restarts: number;
	/** started with a smaller PDFium memory ceiling */
	lowMemory: boolean;
	/** eager base tile currently rendering on this worker right after `opened` */
	eager: EagerTileInfo | null;
	/** detached voluntarily for memory recycling (not a crash restart) */
	recycling: boolean;
	opened?: OpenedResult;
}

const newLane = (port: MessagePort, from?: Lane): Lane => ({
	port,
	ready: false,
	busy: null,
	pages: [],
	cancelling: false,
	heap: 0,
	wasmBytes: 0,
	cacheBytes: 0,
	backlog: [],
	backlogMutationIds: new Set(),
	retired: false,
	restarts: from?.restarts ?? 0,
	lowMemory: from?.lowMemory ?? false,
	eager: null,
	recycling: false,
});

/**
 * ms = content × frac (+ overhead on a worker that has not loaded the page: parse,
 * image decode). Rendering walks the content a tile covers, so cost follows the
 * share of the page, not the pixel count. Overhead is only trusted once a warm
 * render of the page tells the two apart; until then it counts as zero.
 */
interface PageCost {
	content: number;
	overhead: number;
	warm: number;
	/** the first cold render, kept until a warm one splits it */
	cold?: { ms: number; frac: number };
}
/** jobs below this priority are on screen (or a flight's destination) */
export const URGENT = 20;
const DEFAULT_CONTENT = 30;
const TEXT_MS = 4;
const MIN_FRAC = 0.002;
const EMA = 0.3;
/** jobs considered per dispatch round */
const LOOKAHEAD = 64;
/** what loading a page costs a worker that does not have it while the file is still remote (a range round trip or more) */
const REMOTE_PAGE_MS = 400;
/** retries for a page whose render or text job failed (on a fresh PDFium after a crash) before it is skipped */
export const PAGE_TRAP_RETRIES = 1;
/** fresh workers per slot after its PDFium could not restart itself; then the slot retires */
export const WORKER_RESTARTS = 2;
/** a tile that ran out of memory is retried at this fraction of its resolution */
export const OOM_REDUCE = 2;

/**
 * Raster workers for this device: half the cores (2-4) on desktops, 2 where
 * memory is short (each worker holds its own PDFium heap: more workers did not
 * beat 4 on heavy scans and cost ~40% more memory), 2 on phones and tablets,
 * 1 when the browser reports 2GB or less. Without a GPU the CPU also draws
 * every frame, so 1 below 8 cores and 2 from 8.
 */
export function rasterWorkerCount({ cores, memoryGB, touch, software = false }: { cores?: number; memoryGB?: number; touch: boolean; software?: boolean }) {
	if (memoryGB !== undefined && memoryGB <= 2) return 1;
	if (software) return (cores || 4) >= 8 ? 2 : 1;
	if (touch) return 2;
	const n = Math.min(4, Math.max(2, Math.floor((cores || 4) / 2)));
	return memoryGB !== undefined && memoryGB <= 4 ? 2 : n;
}

/** PDFium heaps a page keeps alive across its viewers: Chrome reserves the same address space for each, whatever its size, and refuses the 125th. */
export const PAGE_PDFIUM_BUDGET = 16;

/** Raster workers for one more viewer when `live` PDFium workers already run in this page: always at least 1. */
export function budgetedWorkerCount(want: number, live: number, budget = PAGE_PDFIUM_BUDGET) {
	return Math.max(1, Math.min(want, budget - live));
}

const median = (xs: number[]) => {
	const s = [...xs].sort((a, b) => a - b);
	return s.length ? s[Math.floor(s.length / 2)]! : undefined;
};

export class RasterPool {
	private lanes: Lane[];
	private queue = new Map<string, Job>();
	private inflight = new Map<number, Job>();
	private costs = new Map<number, PageCost>();
	private prior: PageCost = { content: DEFAULT_CONTENT, overhead: 0, warm: 0 };
	/** what extracting a page's text takes once loaded (scans decode their image for dark mode) */
	private textMs = TEXT_MS;
	private nextId = 1;
	/** in-flight tile jobs the last plan no longer wanted (cancelled when visible work waits) */
	private unwanted = new Set<number>();
	onOpened: (pageCount: number, sizes: SizeEntry[], info: DocumentInfo, timing?: OpenTiming, eager?: EagerTileInfo) => void = () => {};
	onEagerTile: (res: EagerTileResult) => void = () => {};
	/**
	 * While workers read the document over the network, a page another worker
	 * already loaded costs a download to load again: its jobs stay there.
	 */
	affinity = false;
	onIdle: () => void = () => {};
	onError: (message: string, code: ErrorCode, phase: ErrorPhase, detail?: LoadFailureDetail) => void = (m) => console.error(m);
	/** a page PDFium cannot render (its jobs fail from now on) or whose text it cannot extract; the document keeps working */
	onPageFailed: (page: number, failure: PageFailure) => void = () => {};
	/**
	 * Terminate worker `index` and start a fresh one in its place (`lowMemory`:
	 * with a smaller PDFium memory ceiling), then hand its port to `replace`.
	 * Without it, a worker whose PDFium cannot restart retires.
	 */
	onRestart: ((index: number, lowMemory: boolean) => void) | null = null;
	/** worker `index` is no longer used: terminate it to free its memory */
	onRetire: (index: number) => void = () => {};
	/** failed attempts per `render:<page>` / `text:<page>` since its last success */
	private tries = new Map<string, number>();
	private failedPages = new Set<number>();
	private failedText = new Set<number>();
	/** pages whose tiles ran out of memory: they render at reduced resolution */
	private reduced = new Set<number>();
	/** pages whose render expanded a worker's WASM heap significantly: keep zoomed tiles affine to the worker that already holds them */
	private heavyPages = new Set<number>();
	/** unified form, font, and content edit log replayed into fresh/recycled workers in exact causal order */
	private mutations: MutationEntry[] = [];
	private didOpen = false;
	private gaveUp = false;
	now: () => number = () => performance.now();

	constructor(ports: MessagePort[]) {
		this.lanes = ports.map((port) => newLane(port));
		for (const [i, lane] of this.lanes.entries()) this.listen(lane, i);
	}

	private listen(lane: Lane, index: number) {
		lane.port.onmessage = (ev: MessageEvent<FromRaster>) => this.receive(lane, index, ev.data);
	}

	private replayMessage(m: MutationEntry, report = false): ToRaster {
		switch (m.t) {
			case "form":
				return { t: "form", seq: 0, op: m.op, report: false };
			case "register-font":
				return { t: "register-font", id: report ? m.id : 0, name: m.name, data: m.data, ...(m.options && { options: m.options }), report };
			case "edit":
				return { t: "edit", id: report ? m.id : 0, page: -1, ops: m.ops, ...(m.options && { options: m.options }), report };
			case "undo":
				return { t: "undo", id: report ? m.id : 0, page: -1, report };
			case "redo":
				return { t: "redo", id: report ? m.id : 0, page: -1, report };
		}
	}

	/** The fresh worker for slot `index` that `onRestart` asked for. */
	replace(index: number, port: MessagePort) {
		const old = this.lanes[index];
		if (!old || old.retired) {
			port.close();
			return;
		}
		const lane = newLane(port, old);
		if (old.recycling) {
			// Voluntary memory recycle: detach() cleared old.backlog/backlogMutationIds, so any committed
			// mutation queued since then is recorded in old.backlogMutationIds. Prepend only earlier mutations.
			const baseMutations = this.mutations.filter((m) => !old.backlogMutationIds.has(m.id));
			lane.backlog = [...baseMutations.map((m) => this.replayMessage(m)), ...old.backlog];
			for (const m of baseMutations) lane.backlogMutationIds.add(m.id);
			for (const id of old.backlogMutationIds) lane.backlogMutationIds.add(id);
			for (const w of this.formWaiters.values()) if (w.lane === old) w.lane = lane;
			for (const w of this.saveWaiters.values()) if (w.lane === old) w.lane = lane;
			for (const w of this.replyWaiters.values()) if (w.lane === old) w.lane = lane;
		} else {
			// Crash restart: migrate in-flight broadcast mutation waiters to the replacement lane so
			// committed edits replayed onto all workers still report back instead of rejecting prematurely.
			const migrated = new Set<number>();
			for (const w of this.replyWaiters.values()) {
				if (w.lane === old && w.mutationId !== undefined) {
					w.lane = lane;
					migrated.add(w.mutationId);
				}
			}
			this.dropWaiters(old);
			lane.backlog = this.mutations.map((m) => this.replayMessage(m, migrated.has(m.id)));
			for (const m of this.mutations) lane.backlogMutationIds.add(m.id);
		}
		this.lanes[index] = lane;
		this.listen(lane, index);
	}

	get pending() {
		return this.queue.size + this.inflight.size;
	}

	/** workers in use (retired ones excluded) */
	get workers() {
		return this.lanes.filter((l) => !l.retired).length;
	}

	/** the worker that reports the document as opened and answers form edits */
	private primary() {
		return this.lanes.findIndex((l) => !l.retired);
	}

	/** memory held by all PDFium workers (heaps + block caches), bytes */
	get heapBytes() {
		return this.lanes.reduce((sum, l) => sum + l.heap, 0);
	}

	/** WASM linear memory across all PDFium workers, bytes */
	get wasmHeapBytes() {
		return this.lanes.reduce((sum, l) => sum + l.wasmBytes, 0);
	}

	/** block cache memory across all PDFium workers, bytes */
	get cacheBytes() {
		return this.lanes.reduce((sum, l) => sum + l.cacheBytes, 0);
	}

	has(key: string) {
		if (this.queue.has(key)) return true;
		for (const job of this.inflight.values()) if (job.key === key) return true;
		return false;
	}

	/** Predicted ms to render the whole of `page` on a worker that has not loaded it, and the part of that spent loading it. */
	predict(page: number) {
		const c = this.known(page);
		return { ms: c.overhead + c.content, overhead: c.overhead };
	}

	private known(page: number) {
		const c = this.costs.get(page);
		return c && c.warm ? c : { ...this.prior, content: c?.cold?.ms ?? this.prior.content };
	}

	/** benches: queued jobs by priority */
	debugQueue() {
		return [...this.queue.values()].sort((a, b) => a.priority - b.priority).map((j) => `${j.key}@${j.priority.toFixed(2)}`);
	}

	/** Add or re-prioritise a job. Lower priority runs first. */
	request(
		key: string,
		priority: number,
		msg:
			| Omit<Extract<ToRaster, { t: "tile" }>, "id">
			| Omit<Extract<ToRaster, { t: "text" }>, "id">
			| Omit<Extract<ToRaster, { t: "images" }>, "id">
			| Omit<Extract<ToRaster, { t: "outline" }>, "id">
			| Omit<Extract<ToRaster, { t: "annots" }>, "id">
			| Omit<Extract<ToRaster, { t: "figures" }>, "id">
			| Omit<Extract<ToRaster, { t: "sizes" }>, "id">,
		onDone: (res: FromRaster) => void,
		frac = msg.t === "tile" ? 1 : 0,
	) {
		if (this.failedPages.has(msg.page) || (msg.t === "text" && this.failedText.has(msg.page))) {
			const failed: ErrorResult = { t: "error", message: `lector-engine: page ${msg.page + 1} failed to ${msg.t === "text" ? "extract text" : "render"}`, code: "wasm-trap", phase: msg.t === "text" ? "text" : "render", page: msg.page };
			queueMicrotask(() => onDone(failed));
			return;
		}
		const queued = this.queue.get(key);
		if (queued) {
			queued.priority = priority;
			if (queued.msg.t === "text" && msg.t === "text" && !msg.ephemeral) queued.msg.ephemeral = false;
			return;
		}
		for (const job of this.inflight.values()) {
			if (job.key !== key) continue;
			this.unwanted.delete(job.msg.id);
			return;
		}
		const id = this.nextId++;
		const reduce = msg.t === "tile" && this.reduced.has(msg.page) ? { reduce: OOM_REDUCE } : {};
		this.queue.set(key, { key, priority, msg: { ...msg, ...reduce, id } as JobMsg, page: msg.page, onDone, frac, est: 0, started: 0, warm: false });
	}

	/** Drop queued tile jobs whose key is not in `keep` (text jobs are cheap and always kept); unwanted running tiles may be cancelled. */
	retain(keep: Set<string>) {
		for (const job of this.queue.values()) if (job.msg.t === "tile" && !job.key.startsWith("thumb:") && !keep.has(job.key)) this.queue.delete(job.key);
		this.unwanted.clear();
		for (const job of this.inflight.values()) if (job.msg.t === "tile" && !job.key.startsWith("thumb:") && !keep.has(job.key)) this.unwanted.add(job.msg.id);
	}

	/** Stops listening to the workers and drops every job (their callbacks never run). */
	dispose() {
		for (const lane of this.lanes) {
			lane.port.onmessage = null;
			lane.port.close();
		}
		this.lanes = [];
		this.queue.clear();
		this.inflight.clear();
	}

	private formSeq = 0;
	private formWaiters = new Map<number, { lane: Lane; resolve: (res: FormResult) => void }>();
	private saveWaiters = new Map<number, { lane: Lane; settle: (res: Extract<FromRaster, { t: "saved" }>) => void }>();
	private replyWaiters = new Map<number, { lane: Lane; mutationId?: number; settle: (res: FromRaster) => void }>();

	private pickReporter(): Lane | undefined {
		return this.lanes.find((l) => l.ready && !l.retired) ?? this.lanes[this.primary()];
	}

	private dropMutation(id: number) {
		const idx = this.mutations.findIndex((m) => m.id === id);
		if (idx >= 0) this.mutations.splice(idx, 1);
	}

	/** Cancels in-flight tile renders on pages touched by an incoming edit so edits never stall behind obsolete renders. */
	private cancelTouchedTiles(pages: ReadonlySet<number> | "all") {
		for (const lane of this.lanes) {
			if (!lane.ready || lane.retired || !lane.busy || lane.cancelling) continue;
			if (lane.busy.msg.t !== "tile") continue;
			if (pages !== "all" && !pages.has(lane.busy.page)) continue;
			lane.cancelling = true;
			lane.port.postMessage({ t: "cancel", id: lane.busy.msg.id } satisfies ToRaster);
		}
	}

	/**
	 * Applies a form edit in every worker, in order with their jobs: a job sent
	 * after this renders the edited document. The first worker reports what changed.
	 */
	form(op: FormOp): Promise<FormResult> {
		const seq = ++this.formSeq;
		const id = this.nextId++;
		this.mutations.push({ id, t: "form", op });
		const reporter = this.pickReporter();
		if (!reporter) return Promise.resolve({ changed: [], reset: false });
		const done = new Promise<FormResult>((resolve) => this.formWaiters.set(seq, { lane: reporter, resolve }));
		this.lanes.forEach((lane) => {
			if (lane.retired) return;
			const msg: ToRaster = { t: "form", seq, op, report: lane === reporter };
			if (lane.ready) lane.port.postMessage(msg);
			else {
				lane.backlog.push(msg);
				lane.backlogMutationIds.add(id);
			}
		});
		return done;
	}

	/** Registers a custom TrueType/OpenType font across every worker for Unicode text editing. */
	registerFont(name: string, data: Uint8Array, options: RegisterFontOptions | undefined, onDone: (res: FromRaster) => void) {
		const id = this.nextId++;
		const reporter = this.pickReporter();
		if (!reporter) {
			queueMicrotask(() => onDone({ t: "font-registered", id, error: "no raster worker", heap: 0 }));
			return;
		}
		const copy = data.slice();
		this.mutations.push({ id, t: "register-font", name, data: copy, ...(options && { options }) });
		this.replyWaiters.set(id, { lane: reporter, mutationId: id, settle: onDone });
		for (const lane of this.lanes) {
			if (lane.retired) continue;
			const msg: ToRaster = { t: "register-font", id, name, data: copy, ...(options && { options }), report: lane === reporter };
			if (lane.ready) lane.port.postMessage(msg);
			else {
				lane.backlog.push(msg);
				lane.backlogMutationIds.add(id);
			}
		}
	}

	/**
	 * Applies an atomic edit transaction (or undo/redo) across every worker in identical order.
	 * `dryRun: true` runs only on the reporter worker and leaves the mutation log untouched.
	 */
	edit(
		msg:
			| { t: "edit"; ops: EditOp[]; options?: EditOptions }
			| { t: "undo" }
			| { t: "redo" },
		onDone: (res: EditedResult) => void,
	) {
		const id = this.nextId++;
		const reporter = this.pickReporter();
		if (!reporter) {
			queueMicrotask(() => onDone({ t: "edited", id, outcome: null, error: "no raster worker", pageCount: 0, sizes: [], ms: 0, heap: 0 }));
			return;
		}
		if (msg.t === "edit" && msg.options?.dryRun) {
			this.replyWaiters.set(id, { lane: reporter, settle: onDone as (res: FromRaster) => void });
			const full: ToRaster = { t: "edit", id, page: -1, ops: msg.ops, options: msg.options, report: true };
			if (reporter.ready) reporter.port.postMessage(full);
			else reporter.backlog.push(full);
			return;
		}
		// Cancel in-flight tiles on touched pages so edits execute immediately without waiting behind slow renders.
		if (msg.t === "edit") {
			let structural = false;
			const touched = new Set<number>();
			for (const op of msg.ops) {
				if (op.kind === "delete-page" || op.kind === "insert-page" || op.kind === "move-pages") structural = true;
				else if ("page" in op) touched.add(op.page);
			}
			if (structural) this.cancelTouchedTiles("all");
			else if (touched.size > 0) this.cancelTouchedTiles(touched);
			this.mutations.push({ id, t: "edit", ops: msg.ops, ...(msg.options && { options: msg.options }) });
		} else {
			this.cancelTouchedTiles("all");
			this.mutations.push({ id, t: msg.t });
		}
		this.replyWaiters.set(id, { lane: reporter, mutationId: id, settle: onDone as (res: FromRaster) => void });
		for (const lane of this.lanes) {
			if (lane.retired) continue;
			const report = lane === reporter;
			const full: ToRaster =
				msg.t === "edit"
					? { t: "edit", id, page: -1, ops: msg.ops, ...(msg.options && { options: msg.options }), report }
					: { t: msg.t, id, page: -1, report };
			if (lane.ready) lane.port.postMessage(full);
			else {
				lane.backlog.push(full);
				lane.backlogMutationIds.add(id);
			}
		}
	}

	/** Clears page-keyed failure, cost, and LRU caches after structural page insert/delete/move. */
	resetPages() {
		this.failedPages.clear();
		this.failedText.clear();
		this.reduced.clear();
		this.heavyPages.clear();
		this.tries.clear();
		this.costs.clear();
		for (const lane of this.lanes) lane.pages = [];
	}

	/** Reads a page's top-level objects from the primary worker (ordered after prior edits). */
	objects(page: number, onDone: (res: FromRaster) => void) {
		this.sendQuery({ t: "objects", page }, onDone);
	}

	/** Reads a full semantic `PageSnapshot` (lines, objects, annotations, widgets) from the primary worker. */
	inspect(page: number, onDone: (res: FromRaster) => void) {
		this.sendQuery({ t: "inspect", page }, onDone);
	}

	/** Reads the current edit history from the primary worker. */
	editHistory(onDone: (res: FromRaster) => void) {
		this.sendQuery({ t: "edit-history", page: -1 }, onDone);
	}

	private sendQuery(
		msg: { t: "objects"; page: number } | { t: "inspect"; page: number } | { t: "edit-history"; page: -1 },
		onDone: (res: FromRaster) => void,
	) {
		const id = this.nextId++;
		const reporter = this.pickReporter();
		if (!reporter) {
			queueMicrotask(() => onDone({ t: "error", id, message: "no raster worker", code: "worker", phase: "request" }));
			return;
		}
		this.replyWaiters.set(id, { lane: reporter, settle: onDone });
		const full = { ...msg, id } as ToRaster;
		if (reporter.ready) reporter.port.postMessage(full);
		else reporter.backlog.push(full);
	}

	/** The document bytes with every form and content edit, from the primary worker. */
	save(): Promise<ArrayBuffer> {
		const id = this.nextId++;
		const lane = this.pickReporter();
		if (!lane) return Promise.reject(new Error("no raster worker"));
		const msg: ToRaster = { t: "save", id };
		return new Promise((resolve, reject) => {
			this.saveWaiters.set(id, { lane, settle: (res) => (res.buf ? resolve(res.buf) : reject(new Error(res.error ?? "save failed"))) });
			if (lane.ready) lane.port.postMessage(msg);
			else lane.backlog.push(msg);
		});
	}

	/** Asks every ready worker to close unpinned pages and trim its block cache (e.g. when the tab is hidden). */
	trim() {
		for (const lane of this.lanes) {
			if (!lane.ready || lane.retired) continue;
			lane.pages = [];
			lane.port.postMessage({ t: "trim" } satisfies ToRaster);
		}
	}

	/**
	 * Recycles one idle worker whose WASM linear memory exceeded `perWorkerFloorBytes`
	 * once total pool WASM heap exceeds `thresholdBytes` (or any worker above
	 * `perWorkerFloorBytes` when `allowLast` is true, e.g. tab hidden).
	 * WASM heaps never shrink back to the OS; recycling returns address space/RAM
	 * without counting against crash restarts. Returns true if a worker was recycled.
	 */
	recycleBloated(thresholdBytes: number, visiblePages: Set<number>, allowLast = false, perWorkerFloorBytes = thresholdBytes): boolean {
		if (!this.onRestart) return false;
		if (typeof navigator !== "undefined" && navigator.onLine === false) return false;
		if (!allowLast && this.wasmHeapBytes <= thresholdBytes) return false;
		const readyCount = this.lanes.filter((l) => l.ready && !l.retired).length;
		if (readyCount === 0 || (!allowLast && readyCount < 2)) return false;
		const hasActiveWaiters = (lane: Lane) => {
			for (const w of this.formWaiters.values()) if (w.lane === lane) return true;
			for (const w of this.saveWaiters.values()) if (w.lane === lane) return true;
			for (const w of this.replyWaiters.values()) if (w.lane === lane) return true;
			return false;
		};
		let target = -1;
		let maxWasm = perWorkerFloorBytes;
		for (let i = 0; i < this.lanes.length; i++) {
			const l = this.lanes[i]!;
			if (!l.ready || l.retired || l.busy || l.eager || l.wasmBytes <= maxWasm || hasActiveWaiters(l)) continue;
			if (!allowLast && l.pages.some((p) => visiblePages.has(p))) continue;
			maxWasm = l.wasmBytes;
			target = i;
		}
		if (target < 0) return false;
		const lane = this.lanes[target]!;
		this.detach(lane);
		lane.recycling = true;
		this.onRestart(target, lane.lowMemory);
		return true;
	}

	/** Retry opening the document with a password in every worker that has not opened it. */
	unlock(password: string) {
		for (const lane of this.lanes) if (!lane.ready && !lane.retired) lane.port.postMessage({ t: "unlock", password } satisfies ToRaster);
	}

	private cost(job: Job, warm: boolean, ownerElsewhere = false, forEstimate = false) {
		const c = this.known(job.page);
		const work = job.msg.t === "tile" ? c.content * job.frac : job.msg.t === "text" ? this.textMs : TEXT_MS;
		if (warm) return work;
		// Range loading: loading a page another worker has means downloading it again.
		const elsewhere = this.affinity && job.page >= 0 && (ownerElsewhere || this.lanes.some((l) => l.pages.includes(job.page)));
		// Heavy figure/vector pages: keep zoomed tiles on the worker that already expanded its WASM heap for this page.
		// Synthetic RAM-avoidance penalty is excluded from `job.est` so spillover jobs don't falsely report 2s busy.
		const heavyElsewhere =
			!forEstimate &&
			job.page >= 0 &&
			this.heavyPages.has(job.page) &&
			(ownerElsewhere || this.lanes.some((l) => l.ready && !l.retired && l.pages.includes(job.page)));
		const penalty = Math.max(elsewhere ? REMOTE_PAGE_MS : 0, heavyElsewhere ? HEAVY_REPLICATE_MS : 0);
		return work + c.overhead + penalty;
	}

	/** ms until a busy lane frees up; a job past its estimate is assumed to take as long again */
	private remaining(lane: Lane, now: number) {
		const job = lane.busy;
		if (!job) return 0;
		const elapsed = now - job.started;
		return job.est > elapsed ? job.est - elapsed : Math.max(1, elapsed);
	}

	pump() {
		if (this.queue.size === 0) return;
		const now = this.now();
		// Fast exit when every ready lane is busy and no unwanted jobs can be cancelled.
		const anyIdle = this.lanes.some((l) => l.ready && !l.busy && !l.eager);
		if (!anyIdle && this.unwanted.size === 0) return;
		const jobs = [...this.queue.values()].sort((a, b) => a.priority - b.priority);
		const free = this.lanes.map((l) => (!l.ready || l.eager ? Infinity : this.remaining(l, now)));
		const pages = this.lanes.map((l) => new Set(l.pages));
		// While an unmeasured cold page's whole-page probe (`frac >= 1` or eager base) is still running,
		// avoid replicating sibling jobs of that same page across all idle workers before `heavyPages` can trigger.
		// In RAM mode during an eager whole-page open, allow at most 1 fast visible tile (priority < 20) on a second
		// worker so first-paint never stalls behind a slow whole-page eager render while still capping cold fan-out at 2 workers.
		const coldProbe = new Map<number, number>();
		const eagerCold = new Set<number>();
		const eagerHelper = new Map<number, number>();
		for (let i = 0; i < this.lanes.length; i++) {
			const l = this.lanes[i]!;
			if (l.retired) continue;
			if (l.eager && l.eager.page >= 0 && !this.costs.has(l.eager.page)) eagerCold.add(l.eager.page);
			const b = l.busy;
			if (b && b.msg.t === "tile" && b.page >= 0 && !this.costs.has(b.page) && free[i] !== Infinity) {
				if (b.frac >= 1) coldProbe.set(b.page, i);
				if (!eagerHelper.has(b.page)) eagerHelper.set(b.page, i);
			}
		}
		const taken = new Set<Lane>();
		let urgentWaiting = 0;
		let considered = 0;
		for (let j = 0; j < jobs.length && considered < LOOKAHEAD; j++) {
			const job = jobs[j]!;
			const isEagerCold = job.page >= 0 && eagerCold.has(job.page);
			// In remote mode, never duplicate Range XHRs for a page already rendering eagerly on lane 0.
			// In local mode, hold non-tile jobs (text/images/etc.) and non-urgent tiles while eager renders.
			if (isEagerCold && (this.affinity || job.msg.t !== "tile" || job.priority >= URGENT)) continue;
			// While range-loading a cold page (no tile has finished and shared its blocks yet), keep all jobs for
			// that page on a single active lane so sibling workers never duplicate synchronous Range XHRs in parallel.
			// In local/RAM mode, keep sibling jobs of a cold page on its whole-page probe lane until the first tile finishes.
			const coldOwner =
				job.page >= 0 && !this.costs.has(job.page)
					? this.affinity
						? pages.findIndex((p, idx) => free[idx] !== Infinity && p.has(job.page))
						: isEagerCold
							? (eagerHelper.get(job.page) ?? -1)
							: (coldProbe.get(job.page) ?? -1)
					: -1;
			// Do not burn LOOKAHEAD slots on cold-page jobs pinned to an already busy/taken probe lane so other pages can dispatch.
			if (coldOwner >= 0 && (this.lanes[coldOwner]!.busy || taken.has(this.lanes[coldOwner]!))) {
				if (job.priority < URGENT) urgentWaiting++;
				continue;
			}
			considered++;
			let best = -1;
			let bestAt = Infinity;
			for (let i = 0; i < this.lanes.length; i++) {
				if (free[i] === Infinity) continue;
				if (coldOwner >= 0 && i !== coldOwner) continue;
				const warm = pages[i]!.has(job.page);
				const ownerElsewhere = !warm && job.page >= 0 && pages.some((p, idx) => idx !== i && free[idx] !== Infinity && p.has(job.page));
				const at = free[i]! + this.cost(job, warm, ownerElsewhere);
				if (at < bestAt) {
					bestAt = at;
					best = i;
				}
			}
			if (best < 0) break;
			// Selection waits on text: it never queues behind a busy worker while another sits idle (unless that means a download or heavy-page duplication).
			const isEphemeralText = job.msg.t === "text" && !!job.msg.ephemeral;
			if (job.msg.t === "text" && (this.lanes[best]!.busy || taken.has(this.lanes[best]!))) {
				const avoidSpread = this.affinity || this.heavyPages.has(job.page) || coldOwner >= 0;
				const idle = avoidSpread ? -1 : this.lanes.findIndex((l, i) => free[i] === 0 && !l.busy && !taken.has(l));
				if (idle >= 0) {
					best = idle;
					bestAt = this.cost(job, pages[idle]!.has(job.page), false, true);
				}
			}
			const lane = this.lanes[best]!;
			const bestWarm = pages[best]!.has(job.page);
			free[best] = free[best]! + this.cost(job, bestWarm, false, true);
			if (job.page >= 0 && !isEphemeralText) pages[best]!.add(job.page);
			if (job.msg.t === "tile" && job.page >= 0 && !this.costs.has(job.page)) {
				if (isEagerCold && !eagerHelper.has(job.page)) eagerHelper.set(job.page, best);
				else if (job.frac >= 1 && !coldProbe.has(job.page)) coldProbe.set(job.page, best);
			}
			if (lane.busy || taken.has(lane)) {
				if (job.priority < URGENT) urgentWaiting++;
				continue;
			}
			taken.add(lane);
			this.dispatch(lane, job, now);
		}
		if (urgentWaiting) this.cancelUnwanted(urgentWaiting, now);
	}

	private dispatch(lane: Lane, job: Job, now: number) {
		job.warm = job.page >= 0 && lane.pages.includes(job.page);
		job.est = this.cost(job, job.warm, false, true);
		job.started = now;
		this.queue.delete(job.key);
		lane.busy = job;
		this.inflight.set(job.msg.id, job);
		if (job.page >= 0 && !(job.msg.t === "text" && job.msg.ephemeral)) {
			lane.pages = [job.page, ...lane.pages.filter((p) => p !== job.page)].slice(0, pageCacheLimit(lane.wasmBytes));
		}
		lane.port.postMessage(job.msg);
	}

	/** Visible work is waiting behind tiles nobody wants any more: stop up to `n` of those, longest remaining first. */
	private cancelUnwanted(n: number, now: number) {
		const candidates = this.lanes
			.filter((lane) => lane.busy && !lane.cancelling && this.unwanted.has(lane.busy.msg.id))
			.sort((a, b) => this.remaining(b, now) - this.remaining(a, now));
		for (const lane of candidates) {
			if (n === 0) return;
			lane.cancelling = true;
			lane.port.postMessage({ t: "cancel", id: lane.busy!.msg.id } satisfies ToRaster);
			n--;
		}
	}

	private learn(job: Job, ms: number) {
		if (job.msg.t === "text") {
			this.textMs += (ms - this.textMs) * EMA;
			return;
		}
		if (job.msg.t !== "tile") return;
		const frac = Math.max(MIN_FRAC, job.frac);
		const c = this.costs.get(job.page) ?? { content: 0, overhead: 0, warm: 0 };
		if (job.warm) {
			c.content = c.warm ? c.content + (ms / frac - c.content) * EMA : ms / frac;
			c.warm++;
			if (c.cold) {
				c.overhead = Math.max(0, c.cold.ms - c.content * c.cold.frac);
				c.cold = undefined;
			}
		} else if (c.warm) c.overhead += (Math.max(0, ms - c.content * frac) - c.overhead) * EMA;
		else c.cold ??= { ms, frac };
		this.costs.set(job.page, c);
		// Pages of one document cost alike: unseen pages start from the typical page.
		const known = [...this.costs.values()].filter((k) => k.warm);
		if (known.length) this.prior = { content: median(known.map((k) => k.content))!, overhead: median(known.map((k) => k.overhead))!, warm: 0 };
	}



	private settle(lane: Lane) {
		const job = lane.busy;
		if (job) {
			this.inflight.delete(job.msg.id);
			this.unwanted.delete(job.msg.id);
		}
		lane.busy = null;
		lane.cancelling = false;
		return job;
	}

	/** Stops listening to a worker that is being replaced or retired; what it was asked to report settles empty. */
	private detach(lane: Lane, keepBroadcastWaiters = false) {
		lane.port.onmessage = null;
		lane.port.close();
		lane.ready = false;
		lane.pages = [];
		lane.backlog = [];
		lane.backlogMutationIds.clear();
		lane.heap = 0;
		lane.wasmBytes = 0;
		lane.cacheBytes = 0;
		this.dropWaiters(lane, keepBroadcastWaiters);
	}

	private dropEager(lane: Lane) {
		const eager = lane.eager;
		if (!eager) return;
		lane.eager = null;
		this.onEagerTile({ t: "eager-tile", page: eager.page, scale: eager.scale, w: eager.w, h: eager.h, baked: eager.baked, bakeTag: eager.bakeTag, failed: true, ms: 0, heap: 0 });
	}

	private dropWaiters(lane: Lane, keepBroadcastWaiters = false) {
		this.dropEager(lane);
		for (const [seq, w] of this.formWaiters)
			if (w.lane === lane) {
				this.formWaiters.delete(seq);
				w.resolve({ changed: [], reset: false });
			}
		for (const [id, w] of this.saveWaiters)
			if (w.lane === lane) {
				this.saveWaiters.delete(id);
				w.settle({ t: "saved", id, error: "the raster worker restarted" });
			}
		for (const [id, w] of this.replyWaiters)
			if (w.lane === lane) {
				if (keepBroadcastWaiters && w.mutationId !== undefined) continue;
				this.replyWaiters.delete(id);
				w.settle({ t: "error", id, message: "the raster worker restarted", code: "worker", phase: "request" });
			}
	}

	private restart(index: number, lowMemory: boolean) {
		const lane = this.lanes[index]!;
		if (!this.onRestart) {
			this.retire(index);
			return;
		}
		this.detach(lane, true);
		lane.restarts++;
		lane.lowMemory ||= lowMemory;
		this.onRestart(index, lane.lowMemory);
	}

	private retire(index: number) {
		const lane = this.lanes[index]!;
		this.detach(lane);
		lane.retired = true;
		this.onRetire(index);
		this.announce();
	}

	/** The first working worker to open the document reports it, once. */
	private announce() {
		const opened = this.lanes[this.primary()]?.opened;
		if (this.didOpen || !opened) return;
		this.didOpen = true;
		const { wasmMs, wasmShared = false, openMs, sizesMs } = opened;
		this.onOpened(
			opened.pageCount,
			opened.sizes,
			opened.info,
			wasmMs !== undefined && openMs !== undefined ? { wasmMs, wasmShared, openMs, ...(sizesMs !== undefined && { sizesMs }) } : undefined,
			opened.eager,
		);
	}

	private giveUp(msg: ErrorResult, code: ErrorCode) {
		if (!this.gaveUp) this.onError(msg.message, code, msg.phase, msg.detail);
		this.gaveUp = true;
	}

	/**
	 * A worker could not start PDFium or open the document. Before the document
	 * opened that is the document's error (reported once), unless PDFium's memory
	 * could not be reserved: then, and for a fresh worker after the document
	 * opened, the pool goes on with fewer workers, the last one once more with a
	 * smaller heap ceiling.
	 */
	private loadFailed(lane: Lane, index: number, msg: ErrorResult) {
		this.settle(lane)?.onDone(msg);
		const memory = msg.trap === "oom";
		if (!memory && !this.didOpen) {
			if (index === this.primary()) this.onError(msg.message, msg.code, msg.phase, msg.detail);
			return;
		}
		if (this.lanes.some((l, i) => i !== index && !l.retired)) this.retire(index);
		else if (memory && !lane.lowMemory && this.onRestart) this.restart(index, true);
		else this.giveUp(msg, msg.code);
		this.pump();
	}

	/**
	 * A render or text job failed. A worker whose PDFium crashed and could not
	 * restart itself is replaced by a fresh worker (or retires); the job is
	 * retried once (a tile that ran out of memory at reduced resolution), then
	 * its page is skipped. Only a pool with no worker left fails the document.
	 */
	private jobFailed(lane: Lane, index: number, msg: ErrorResult) {
		const isJobErr = msg.id !== undefined;
		const restarting = msg.code === "wasm-trap" && !msg.recovered;
		// Only attribute the error to `lane.busy` when `msg.id` identifies that job; non-job errors
		// (e.g. from `trim`, `form`, `save`, or `eager`) must not blame or fail an unrelated running tile.
		const job = isJobErr && lane.busy?.msg.id === msg.id ? this.settle(lane) : null;
		const displaced = !job && restarting && lane.busy ? this.settle(lane) : null;
		if (restarting) {
			if (lane.restarts < WORKER_RESTARTS) this.restart(index, msg.trap === "oom");
			else this.retire(index);
		}
		if (!isJobErr || restarting) this.dropEager(lane);
		if (this.lanes.every((l) => l.retired)) {
			this.giveUp(msg, "wasm-trap");
			job?.onDone(msg);
			displaced?.onDone(msg);
		} else {
			if (displaced && !this.queue.has(displaced.key)) this.queue.set(displaced.key, displaced);
			if (job) this.retryOrSkip(job, msg);
		}
		this.pump();
		if (this.pending === 0) this.onIdle();
	}

	private retryOrSkip(job: Job, msg: ErrorResult) {
		const page = msg.page ?? job.page;
		const phase = job.msg.t === "tile" ? "render" : job.msg.t === "text" ? "text" : null;
		if (page < 0 || !phase) {
			console.error(msg.message);
			job.onDone(msg);
			return;
		}
		const key = `${phase}:${page}`;
		const tries = (this.tries.get(key) ?? 0) + 1;
		this.tries.set(key, tries);
		const skipped = this.failedPages.has(page) || (phase === "text" && this.failedText.has(page));
		if (tries <= PAGE_TRAP_RETRIES && !skipped && !this.queue.has(job.key)) {
			if (job.msg.t === "tile" && msg.trap === "oom") {
				this.reduced.add(page);
				job.msg = { ...job.msg, reduce: OOM_REDUCE };
			}
			this.queue.set(job.key, job);
			return;
		}
		const failure: PageFailure = { code: msg.code, phase, message: msg.message };
		if (phase === "render") this.failPage(page, failure, msg, job);
		else this.failText(page, failure, msg, job);
	}

	private failPage(page: number, failure: PageFailure, msg: ErrorResult, job: Job) {
		const first = !this.failedPages.has(page);
		this.failedPages.add(page);
		const dropped = [...this.queue.values()].filter((q) => q.page === page);
		for (const q of dropped) this.queue.delete(q.key);
		if (first) this.onPageFailed(page, failure);
		job.onDone(msg);
		for (const q of dropped) q.onDone(msg);
	}

	private failText(page: number, failure: PageFailure, msg: ErrorResult, job: Job) {
		const first = !this.failedText.has(page);
		this.failedText.add(page);
		if (first) this.onPageFailed(page, failure);
		job.onDone(msg);
	}

	/** The whole file is local now: any worker can take any page. */
	releaseAffinity() {
		this.affinity = false;
		this.pump();
	}

	private receive(lane: Lane, index: number, msg: FromRaster) {
		if (msg.t === "form") {
			this.formWaiters.get(msg.seq)?.resolve(msg);
			this.formWaiters.delete(msg.seq);
			return;
		}
		if (msg.t === "saved") {
			this.saveWaiters.get(msg.id)?.settle(msg);
			this.saveWaiters.delete(msg.id);
			return;
		}
		if (
			msg.t === "edited" ||
			msg.t === "font-registered" ||
			msg.t === "objects" ||
			msg.t === "inspect" ||
			msg.t === "edit-history" ||
			(msg.t === "error" && msg.id !== undefined && this.replyWaiters.get(msg.id)?.lane === lane && !(msg.code === "wasm-trap" && !msg.recovered))
		) {
			if ("heap" in msg) {
				lane.heap = msg.heap;
				if ("wasmBytes" in msg && msg.wasmBytes !== undefined) lane.wasmBytes = msg.wasmBytes;
				if ("cacheBytes" in msg && msg.cacheBytes !== undefined) lane.cacheBytes = msg.cacheBytes;
			}
			const waiter = this.replyWaiters.get(msg.id!);
			if (!waiter || waiter.lane !== lane) return;
			this.replyWaiters.delete(msg.id!);
			if (waiter.mutationId !== undefined) {
				if ((msg.t === "edited" && (msg.error || !msg.outcome)) || (msg.t === "font-registered" && msg.error) || msg.t === "error") {
					this.dropMutation(waiter.mutationId);
				}
			}
			waiter.settle(msg);
			return;
		}
		if (msg.t === "opened") {
			lane.ready = true;
			lane.opened = msg;
			lane.eager = msg.eager ?? null;
			if (msg.heap !== undefined) lane.heap = msg.heap;
			if (msg.wasmBytes !== undefined) lane.wasmBytes = msg.wasmBytes;
			if (msg.cacheBytes !== undefined) lane.cacheBytes = msg.cacheBytes;
			lane.backlogMutationIds.clear();
			for (const m of lane.backlog.splice(0)) lane.port.postMessage(m);
			this.announce();
			this.pump();
			return;
		}
		const isHeavyGrowth = (prevWasm: number, wasmBytes: number | undefined, ms: number) => {
			if (wasmBytes === undefined) return false;
			if (prevWasm > 0 && wasmBytes - prevWasm >= HEAVY_PAGE_WASM_DELTA) return true;
			if (prevWasm === 0 && wasmBytes >= WASM_CACHE_LOW_BYTES) return true;
			return wasmBytes >= WASM_CACHE_SOFT_BYTES && ms >= HEAVY_PAGE_MS;
		};
		if (msg.t === "eager-tile") {
			const prevWasm = lane.wasmBytes;
			lane.eager = null;
			lane.heap = msg.heap;
			if (msg.wasmBytes !== undefined) lane.wasmBytes = msg.wasmBytes;
			if (msg.cacheBytes !== undefined) lane.cacheBytes = msg.cacheBytes;
			if (!msg.failed) {
				const heavyJump = isHeavyGrowth(prevWasm, msg.wasmBytes, msg.ms);
				if (heavyJump) this.heavyPages.add(msg.page);
				if (!this.costs.has(msg.page)) this.costs.set(msg.page, { content: 0, overhead: 0, warm: 0, cold: { ms: msg.ms, frac: 1 } });
				const cap = heavyJump && prevWasm > 0 && msg.wasmBytes! - prevWasm >= HEAVY_PAGE_WASM_DELTA ? 1 : pageCacheLimit(lane.wasmBytes);
				lane.pages = [msg.page, ...lane.pages.filter((p) => p !== msg.page)].slice(0, cap);
			}
			this.onEagerTile(msg);
			this.pump();
			return;
		}
		if (msg.t === "error") {
			if (msg.phase === "document-load" || msg.phase === "engine-load") this.loadFailed(lane, index, msg);
			else this.jobFailed(lane, index, msg);
			return;
		}
		const prevWasm = lane.wasmBytes;
		if ("heap" in msg) {
			lane.heap = msg.heap;
			if (msg.wasmBytes !== undefined) {
				lane.wasmBytes = msg.wasmBytes;
				const cap = pageCacheLimit(lane.wasmBytes);
				if (lane.pages.length > cap) lane.pages.length = cap;
			}
			if (msg.cacheBytes !== undefined) lane.cacheBytes = msg.cacheBytes;
		}
		const job = this.inflight.get(msg.id);
		this.inflight.delete(msg.id);
		this.unwanted.delete(msg.id);
		if (lane.busy?.msg.id === msg.id) {
			lane.busy = null;
			lane.cancelling = false;
		}
		if (job && msg.t === "tile" && job.page >= 0 && isHeavyGrowth(prevWasm, msg.wasmBytes, msg.ms)) {
			this.heavyPages.add(job.page);
			if (prevWasm > 0 && msg.wasmBytes! - prevWasm >= HEAVY_PAGE_WASM_DELTA && lane.pages.length > 1) {
				lane.pages.length = 1;
			}
		}
		if (job && (msg.t === "tile" || msg.t === "text")) {
			this.learn(job, msg.ms);
			this.tries.delete(`${msg.t === "tile" ? "render" : "text"}:${job.page}`);
		}
		this.pump();
		// A cancelled tile is forgotten: the next plan requests it again if it is still wanted.
		if (msg.t !== "cancelled") job?.onDone(msg);
		if (this.pending === 0) this.onIdle();
	}
}
