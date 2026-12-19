// Schedules tile and text jobs across independent PDFium workers.
// The core re-plans every frame: jobs that are no longer wanted are dropped
// before dispatch, and the most urgent jobs go out first. Each job goes to the
// worker expected to finish it soonest: a worker that already has the page
// loaded skips the parse and image decode, which dominate scanned pages.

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
/** Minimum WASM heap growth above a worker's post-open baseline before voluntary recycling can reclaim meaningful memory. */
export const MIN_WASM_RECLAIM_BYTES = 16 * 1024 * 1024;

/** Default single-worker URL range block cache cap (bytes). */
export const URL_CACHE_MAX = 24 * 1024 * 1024;
/** Target aggregate range block cache across all raster workers before WASM pressure. */
export const URL_CACHE_POOL_MAX = 32 * 1024 * 1024;
/** Minimum low-pressure per-worker URL range cache cap (keeps page-1 prefetch seeds resident). */
export const URL_CACHE_PER_WORKER_MIN = 12 * 1024 * 1024;

/** Maximum open pages a worker should keep loaded given its current WASM linear memory size. */
export function pageCacheLimit(wasmBytes: number): number {
	if (wasmBytes >= WASM_CACHE_HARD_BYTES) return 1;
	if (wasmBytes >= WASM_CACHE_SOFT_BYTES) return 2;
	if (wasmBytes >= WASM_CACHE_LOW_BYTES) return 3;
	return PAGE_CACHE;
}

/**
 * Maximum bytes a raster worker's URL range BlockCache should retain given its current
 * WASM linear memory and pool worker count (or an explicit per-worker base cap).
 * Bounds multi-worker block duplication on large Range PDFs and sheds raw PDF blocks
 * as WASM linear memory grows.
 */
export function rangeCacheLimit(wasmBytes: number, workerCount = 1, baseMax?: number): number {
	const workers = Math.max(1, Math.floor(workerCount) || 1);
	const base = Math.max(
		4 * 1024 * 1024,
		Math.min(URL_CACHE_MAX, baseMax ?? Math.max(URL_CACHE_PER_WORKER_MIN, Math.floor(URL_CACHE_POOL_MAX / workers))),
	);
	if (wasmBytes >= WASM_CACHE_HARD_BYTES) return Math.min(base, 4 * 1024 * 1024);
	if (wasmBytes >= WASM_CACHE_SOFT_BYTES) return Math.min(base, 6 * 1024 * 1024);
	if (wasmBytes >= WASM_CACHE_LOW_BYTES) return Math.min(base, 8 * 1024 * 1024);
	return base;
}

export type TileResult = Extract<FromRaster, { t: "tile" }>;
export type EagerTileResult = Extract<FromRaster, { t: "eager-tile" }>;
export type TextResult = Extract<FromRaster, { t: "text" }>;
export type ImagesResult = Extract<FromRaster, { t: "images" }>;
export type SizesResult = Extract<FromRaster, { t: "sizes" }>;
export type FormResult = Omit<Extract<FromRaster, { t: "form" }>, "t" | "seq">;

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
	/** WASM linear memory reported right after `opened` (baseline that recycling cannot reduce below) */
	openWasmBytes: number;
	cacheBytes: number;
	/** form edits made before this worker opened the document, replayed once it has */
	backlog: ToRaster[];
	/** no longer used (its worker could not start or keep running PDFium) */
	retired: boolean;
	/** fresh workers started in this slot after its PDFium could not restart itself */
	restarts: number;
	/** started with a smaller PDFium memory ceiling */
	lowMemory: boolean;
	/** already restarted as the last live lowMemory lane (permitted to fall back to asm.js if all WASM caps OOM) */
	fallbackTried: boolean;
	/** eager base tile currently rendering on this worker right after `opened` */
	eager: EagerTileInfo | null;
	/** detached voluntarily for memory recycling (not a crash restart) */
	recycling: boolean;
	/** replacement worker spawned for a voluntary recycle that has not opened yet */
	restarting: boolean;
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
	openWasmBytes: 0,
	cacheBytes: 0,
	backlog: [],
	retired: false,
	restarts: from?.restarts ?? 0,
	lowMemory: from?.lowMemory ?? false,
	fallbackTried: from?.fallbackTried ?? false,
	eager: null,
	recycling: false,
	restarting: from?.recycling ?? false,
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

/** Default GPU texture budget (MB) scaled by device class and reported RAM to curb WebGL context losses on mobile and low-RAM laptops. */
export function defaultTextureBudgetMB({ memoryGB, touch }: { memoryGB?: number; touch: boolean }): number {
	const mem = memoryGB !== undefined && Number.isFinite(memoryGB) && memoryGB > 0 ? memoryGB : undefined;
	if (touch) {
		if (mem !== undefined && mem <= 4) return 64;
		return 96;
	}
	if (mem !== undefined && mem <= 2) return 96;
	if (mem !== undefined && mem <= 4) return 128;
	return 384;
}

/** Max recycled 512x512 GPU textures kept pooled in GLCompositor: tighter on low-memory budgets to avoid holding 32 MiB of idle VRAM. */
export function defaultTilePoolMax(textureBudgetMB: number): number {
	return textureBudgetMB <= 128 ? 8 : 32;
}

/** PDFium heaps a page keeps alive across its viewers: Chrome reserves the same address space for each, whatever its size, and refuses the 125th. */
export const PAGE_PDFIUM_BUDGET = 16;

/** Raster workers for one more viewer when `live` PDFium workers already run in this page: always at least 1. */
export function budgetedWorkerCount(want: number, live: number, budget = PAGE_PDFIUM_BUDGET) {
	return Math.max(1, Math.min(want, budget - live));
}

function lowerBound(arr: readonly number[], value: number): number {
	let lo = 0;
	let hi = arr.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if (arr[mid]! < value) lo = mid + 1;
		else hi = mid;
	}
	return lo;
}

function sortedInsert(arr: number[], value: number) {
	arr.splice(lowerBound(arr, value), 0, value);
}

function sortedReplace(arr: number[], oldVal: number, newVal: number) {
	if (oldVal === newVal) return;
	const oldIdx = lowerBound(arr, oldVal);
	if (oldIdx >= arr.length || arr[oldIdx] !== oldVal) return;
	if (newVal > oldVal) {
		let i = oldIdx;
		const last = arr.length - 1;
		while (i < last && arr[i + 1]! < newVal) {
			arr[i] = arr[i + 1]!;
			i++;
		}
		arr[i] = newVal;
	} else {
		let i = oldIdx;
		while (i > 0 && arr[i - 1]! > newVal) {
			arr[i] = arr[i - 1]!;
			i--;
		}
		arr[i] = newVal;
	}
}

export class RasterPool {
	private lanes: Lane[];
	private queue = new Map<string, Job>();
	private sortedJobs: Job[] | null = null;
	private queueDirty = true;
	private inflight = new Map<number, Job>();
	private costs = new Map<number, PageCost>();
	private warmContents: number[] = [];
	private warmOverheads: number[] = [];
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
	/** called right before `pump()` when a job finishes with non-zero WASM heap so core can recycle a bloated idle lane before re-dispatch */
	onMemoryCheck: () => void = () => {};
	onError: (message: string, code: ErrorCode, phase: ErrorPhase, detail?: LoadFailureDetail) => void = (m) => console.error(m);
	/** a page PDFium cannot render (its jobs fail from now on) or whose text it cannot extract; the document keeps working */
	onPageFailed: (page: number, failure: PageFailure) => void = () => {};
	/**
	 * Terminate worker `index` and start a fresh one in its place (`lowMemory`:
	 * with a smaller PDFium memory ceiling; `lastLane`: true when no other
	 * unretired lane remains), then hand its port to `replace`.
	 * Without it, a worker whose PDFium cannot restart retires.
	 */
	onRestart: ((index: number, lowMemory: boolean, lastLane: boolean) => void) | null = null;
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
	/** every form edit, replayed into fresh workers */
	private formOps: FormOp[] = [];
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

	/** The fresh worker for slot `index` that `onRestart` asked for. */
	replace(index: number, port: MessagePort) {
		const old = this.lanes[index];
		if (!old || old.retired) {
			port.close();
			return;
		}
		const lane = newLane(port, old);
		if (old.recycling) {
			// Voluntary memory recycle: detach() cleared old.backlog, so every form/save queued since then
			// sits in old.backlog in arrival order. Prepend only the earlier formOps that preceded detach().
			const queuedForms = old.backlog.filter((m) => m.t === "form").length;
			const baseOps = this.formOps.slice(0, Math.max(0, this.formOps.length - queuedForms));
			lane.backlog = [
				...baseOps.map((op): ToRaster => ({ t: "form", seq: 0, op, report: false })),
				...old.backlog,
			];
			for (const w of this.formWaiters.values()) if (w.lane === old) w.lane = lane;
			for (const w of this.saveWaiters.values()) if (w.lane === old) w.lane = lane;
		} else {
			this.dropWaiters(old);
			lane.backlog = this.formOps.map((op): ToRaster => ({ t: "form", seq: 0, op, report: false }));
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
			if (queued.priority !== priority) {
				queued.priority = priority;
				this.queueDirty = true;
			}
			if (queued.msg.t === "text" && msg.t === "text") {
				if (!msg.ephemeral) queued.msg.ephemeral = false;
				if (msg.meta !== false) queued.msg.meta = true;
				if (msg.images) queued.msg.images = true;
			}
			if (queued.msg.t === "tile" && msg.t === "tile" && msg.images) queued.msg.images = true;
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
		this.queueDirty = true;
	}

	/** Drop queued tile jobs whose key is not in `keep` (text jobs are cheap and always kept); unwanted running tiles may be cancelled. */
	retain(keep: Set<string>) {
		for (const job of this.queue.values()) {
			if (job.msg.t === "tile" && !job.key.startsWith("thumb:") && !keep.has(job.key)) {
				this.queue.delete(job.key);
				this.queueDirty = true;
			}
		}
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
		this.sortedJobs = null;
		this.queueDirty = true;
		this.inflight.clear();
	}

	private formSeq = 0;
	private formWaiters = new Map<number, { lane: Lane; resolve: (res: FormResult) => void }>();
	private saveWaiters = new Map<number, { lane: Lane; settle: (res: Extract<FromRaster, { t: "saved" }>) => void }>();

	/**
	 * Applies a form edit in every worker, in order with their jobs: a job sent
	 * after this renders the edited document. The first worker reports what changed.
	 */
	form(op: FormOp): Promise<FormResult> {
		const seq = ++this.formSeq;
		this.formOps.push(op);
		const reporter = this.lanes.find((l) => l.ready && !l.retired) ?? this.lanes[this.primary()];
		if (!reporter) return Promise.resolve({ changed: [], reset: false });
		const done = new Promise<FormResult>((resolve) => this.formWaiters.set(seq, { lane: reporter, resolve }));
		this.lanes.forEach((lane) => {
			if (lane.retired) return;
			const msg: ToRaster = { t: "form", seq, op, report: lane === reporter };
			if (lane.ready) lane.port.postMessage(msg);
			else lane.backlog.push(msg);
		});
		return done;
	}

	/** The document bytes with every form edit, from the first worker. */
	save(): Promise<ArrayBuffer> {
		const id = this.nextId++;
		const lane = this.lanes.find((l) => l.ready && !l.retired) ?? this.lanes[this.primary()];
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
	recycleBloated(thresholdBytes: number, visiblePages: Set<number>, allowLast = false, perWorkerFloorBytes = thresholdBytes, allowIdleVisible = false): boolean {
		if (!this.onRestart) return false;
		if (typeof navigator !== "undefined" && navigator.onLine === false) return false;
		if (!allowLast && this.wasmHeapBytes <= thresholdBytes) return false;
		if (!allowLast && this.lanes.some((l) => !l.retired && (l.recycling || l.restarting))) return false;
		const readyCount = this.lanes.filter((l) => l.ready && !l.retired).length;
		if (readyCount === 0 || (!allowLast && readyCount < 2)) return false;
		const hasActiveWaiters = (lane: Lane) => {
			for (const w of this.formWaiters.values()) if (w.lane === lane) return true;
			for (const w of this.saveWaiters.values()) if (w.lane === lane) return true;
			return false;
		};
		const eligible = (l: Lane) =>
			l.ready &&
			!l.retired &&
			!l.busy &&
			!l.eager &&
			l.wasmBytes > perWorkerFloorBytes &&
			l.wasmBytes - l.openWasmBytes >= MIN_WASM_RECLAIM_BYTES &&
			!hasActiveWaiters(l);
		// Pass 1: prefer the most bloated eligible lane holding no visible pages.
		let target = -1;
		let maxWasm = perWorkerFloorBytes;
		for (let i = 0; i < this.lanes.length; i++) {
			const l = this.lanes[i]!;
			if (!eligible(l) || l.wasmBytes <= maxWasm) continue;
			if (!allowLast && l.pages.some((p) => visiblePages.has(p))) continue;
			maxWasm = l.wasmBytes;
			target = i;
		}
		// Pass 2: if all bloated lanes hold visible pages (e.g. a scan whose tiles fanned out across every worker),
		// allow recycling one when its visible pages are redundantly held by another ready lane, or when truly idle (`allowIdleVisible`).
		if (target < 0 && !allowLast) {
			const idle = allowIdleVisible && this.pending === 0;
			for (let i = 0; i < this.lanes.length; i++) {
				const l = this.lanes[i]!;
				if (!eligible(l) || l.wasmBytes <= maxWasm) continue;
				const redundant =
					idle ||
					l.pages.every((p) => !visiblePages.has(p) || this.lanes.some((other, j) => j !== i && other.ready && !other.retired && other.pages.includes(p)));
				if (!redundant) continue;
				maxWasm = l.wasmBytes;
				target = i;
			}
		}
		if (target < 0) return false;
		const lane = this.lanes[target]!;
		const lastLane = this.isLastLane(target);
		this.detach(lane);
		lane.recycling = true;
		if (lane.lowMemory && lastLane) lane.fallbackTried = true;
		this.onRestart(target, lane.lowMemory, lastLane);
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
		if (this.queueDirty || !this.sortedJobs) {
			this.sortedJobs = [...this.queue.values()].sort((a, b) => a.priority - b.priority);
			this.queueDirty = false;
		}
		const jobs = this.sortedJobs;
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
		// In remote Range mode, hold sibling-page jobs off secondary lanes while lane 0 renders the eager
		// first-paint tile so Page 1+ sync XHRs never compete with or inflate first-paint Range requests.
		if (this.affinity && eagerCold.size > 0) return;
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
		this.queueDirty = true;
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
		const wasWarm = c.warm > 0;
		const prevContent = c.content;
		const prevOverhead = c.overhead;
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
		// Maintain sorted arrays of warm page content/overhead so unseen pages get the exact median in O(log P) search + local shift instead of cloning & sorting O(P log P) every tile.
		if (c.warm > 0) {
			if (!wasWarm) {
				sortedInsert(this.warmContents, c.content);
				sortedInsert(this.warmOverheads, c.overhead);
			} else {
				sortedReplace(this.warmContents, prevContent, c.content);
				sortedReplace(this.warmOverheads, prevOverhead, c.overhead);
			}
			const mid = this.warmContents.length >>> 1;
			this.prior = { content: this.warmContents[mid]!, overhead: this.warmOverheads[mid]!, warm: 0 };
		}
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
	private detach(lane: Lane) {
		lane.port.onmessage = null;
		lane.port.close();
		lane.ready = false;
		lane.pages = [];
		lane.backlog = [];
		lane.heap = 0;
		lane.wasmBytes = 0;
		lane.cacheBytes = 0;
		this.dropWaiters(lane);
	}

	private dropEager(lane: Lane) {
		const eager = lane.eager;
		if (!eager) return;
		lane.eager = null;
		this.onEagerTile({ t: "eager-tile", page: eager.page, scale: eager.scale, w: eager.w, h: eager.h, baked: eager.baked, bakeTag: eager.bakeTag, failed: true, ms: 0, heap: 0 });
	}

	private dropWaiters(lane: Lane) {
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
	}

	private isLastLane(index: number) {
		return !this.lanes.some((l, i) => i !== index && !l.retired);
	}

	private restart(index: number, lowMemory: boolean) {
		const lane = this.lanes[index]!;
		if (!this.onRestart) {
			this.retire(index);
			return;
		}
		const lastLane = this.isLastLane(index);
		this.detach(lane);
		lane.restarts++;
		lane.lowMemory ||= lowMemory;
		if (lane.lowMemory && lastLane) lane.fallbackTried = true;
		this.onRestart(index, lane.lowMemory, lastLane);
	}

	private retire(index: number) {
		const lane = this.lanes[index]!;
		this.detach(lane);
		lane.retired = true;
		lane.recycling = false;
		lane.restarting = false;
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
		const canRetryOom =
			memory &&
			(!lane.lowMemory || !lane.fallbackTried || (msg.phase === "document-load" && msg.code === "wasm-trap" && lane.restarts < WORKER_RESTARTS));
		if (!this.isLastLane(index)) this.retire(index);
		else if (canRetryOom && this.onRestart) this.restart(index, true);
		else this.giveUp(msg, msg.code);
		this.pump();
		if (this.pending === 0) this.onIdle();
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
			if (displaced && !this.queue.has(displaced.key)) {
				this.queue.set(displaced.key, displaced);
				this.queueDirty = true;
			}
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
			this.queueDirty = true;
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
		for (const q of dropped) {
			this.queue.delete(q.key);
			this.queueDirty = true;
		}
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
		if (msg.t === "opened") {
			lane.ready = true;
			lane.recycling = false;
			lane.restarting = false;
			lane.opened = msg;
			lane.eager = msg.eager ?? null;
			if (msg.heap !== undefined) lane.heap = msg.heap;
			if (msg.wasmBytes !== undefined) {
				lane.wasmBytes = msg.wasmBytes;
				lane.openWasmBytes = msg.wasmBytes;
			}
			if (msg.cacheBytes !== undefined) lane.cacheBytes = msg.cacheBytes;
			if (msg.openPages) lane.pages = msg.openPages;
			for (const m of lane.backlog.splice(0)) lane.port.postMessage(m);
			this.announce();
			this.pump();
			if (this.pending === 0) this.onIdle();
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
				lane.pages = msg.openPages ?? [msg.page, ...lane.pages.filter((p) => p !== msg.page)].slice(0, cap);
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
			if (msg.openPages) lane.pages = msg.openPages;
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
			if (!msg.openPages && prevWasm > 0 && msg.wasmBytes! - prevWasm >= HEAVY_PAGE_WASM_DELTA && lane.pages.length > 1) {
				lane.pages.length = 1;
			}
		}
		if (job && (msg.t === "tile" || msg.t === "text")) {
			this.learn(job, msg.ms);
			this.tries.delete(`${msg.t === "tile" ? "render" : "text"}:${job.page}`);
		}
		if (this.wasmHeapBytes > 0) this.onMemoryCheck();
		this.pump();
		// A cancelled tile is forgotten: the next plan requests it again if it is still wanted.
		if (msg.t !== "cancelled") job?.onDone(msg);
		if (this.pending === 0) this.onIdle();
	}
}
