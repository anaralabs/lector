// Single-use standby pool for fresh, never-used workers (at most one per kind).
// Workers here have never opened a document; once claimed they belong permanently to that viewer.

import type { PdfiumAssets } from "./protocol";
import type { CreateWorker, WorkerType } from "./worker-start";

export function resolvePdfiumAssets(assets: PdfiumAssets | undefined, wasmUrl: string, baseHref = location.href): PdfiumAssets | undefined {
	if (!assets) {
		try {
			return new URL("pdfium-assets/", wasmUrl).href;
		} catch {
			return undefined;
		}
	}
	if (typeof assets === "string") return new URL(assets, baseHref).href;
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(assets)) out[k] = new URL(v, baseHref).href;
	return out;
}

export type WorkerKind = "raster" | "core";

/** Unclaimed standby workers are terminated after this long so idle tabs hold no extra threads or WASM heaps while surviving typical multi-minute reading pauses. */
export const DEFAULT_STANDBY_IDLE_MS = 300_000;

/** First paint has landed when replenishing is asked for: only the task that reports it goes first. */
export const DEFAULT_REPLENISH_DELAY_MS = 0;

/** Max 32-bit signed delay accepted by setTimeout without overflowing to 0ms. */
const MAX_TIMEOUT_MS = 2_147_483_647;

function normalizeIdleMs(idleMs: number | undefined, fallback: number): number {
	if (idleMs === undefined || Number.isNaN(idleMs)) return fallback;
	if (idleMs === Number.POSITIVE_INFINITY) return Number.POSITIVE_INFINITY;
	return Math.min(MAX_TIMEOUT_MS, Math.max(0, idleMs));
}

export interface StandbyKey {
	kind: WorkerKind;
	/** resolved absolute worker script URL, or null for the bundler's built-in worker */
	url: string | null;
	workerType: WorkerType;
	/** exact factory reference (normalized to undefined when url is null) */
	createWorker?: CreateWorker;
	/** raster only: resolved pdfium.wasm URL */
	wasmUrl?: string;
	/** raster only: resolved pdfium.asm.js URL when WebAssembly is off */
	pdfiumJsUrl?: string;
	/** raster only: true when `wasmUrl` is `pdfium-modern.wasm` */
	modernWasm?: boolean;
	/** raster only: serialized key for `pdfiumAssets` so workers with different asset configs never collide */
	pdfiumAssetsKey?: string;
}

export function sameStandbyKey(a: StandbyKey, b: StandbyKey): boolean {
	return (
		a.kind === b.kind &&
		a.url === b.url &&
		a.workerType === b.workerType &&
		a.createWorker === b.createWorker &&
		a.wasmUrl === b.wasmUrl &&
		a.pdfiumJsUrl === b.pdfiumJsUrl &&
		!!a.modernWasm === !!b.modernWasm &&
		a.pdfiumAssetsKey === b.pdfiumAssetsKey
	);
}

export interface ClaimedWorker {
	worker: Worker;
	booted: boolean;
	idleMs: number;
	/** non-zero when a recycled worker is still finishing its `{ t: "reset", token }` barrier */
	pendingResetToken: number;
	/** core only: detached `<canvas>` whose `OffscreenCanvas` already holds a live WebGL2 compositor in `worker` */
	canvas?: HTMLCanvasElement;
}

export interface WarmOptions {
	idleMs?: number;
	/** called once the standby worker posts `boot`, if it is still unclaimed and alive */
	onBooted?: (worker: Worker, isActive: () => boolean) => void;
}

interface StandbyEntry {
	key: StandbyKey;
	worker: Worker;
	booted: boolean;
	claimed: boolean;
	failed: boolean;
	disposed: boolean;
	recycled: boolean;
	pendingResetToken: number;
	canvas?: HTMLCanvasElement;
	idleMs: number;
	timer: ReturnType<typeof setTimeout> | undefined;
	detach: () => void;
}

export class StandbyWorkerPool {
	private slots: Record<WorkerKind, StandbyEntry | null> = { raster: null, core: null };
	private warmedKeys: Record<WorkerKind, { key: StandbyKey; idleMs: number } | null> = { raster: null, core: null };
	private replenishTimers: Record<WorkerKind, ReturnType<typeof setTimeout> | undefined> = { raster: undefined, core: undefined };
	private disposed = false;
	private readonly defaultIdleMs: number;
	private readonly replenishDelayMs: number;

	constructor(options?: { defaultIdleMs?: number; replenishDelayMs?: number }) {
		this.defaultIdleMs = normalizeIdleMs(options?.defaultIdleMs, DEFAULT_STANDBY_IDLE_MS);
		this.replenishDelayMs = Math.min(MAX_TIMEOUT_MS, Math.max(0, options?.replenishDelayMs ?? DEFAULT_REPLENISH_DELAY_MS));
	}

	/** Spawns (or refreshes) one standby worker for `key`. Returns true if a new worker was spawned. */
	warm(key: StandbyKey, create: () => Worker, options?: WarmOptions): boolean {
		const idleMs = normalizeIdleMs(options?.idleMs, this.defaultIdleMs);
		this.clearReplenish(key.kind);
		this.warmedKeys[key.kind] = { key, idleMs };
		this.disposed = false;

		const existing = this.slots[key.kind];
		if (existing && !existing.failed && !existing.recycled && sameStandbyKey(existing.key, key)) {
			existing.idleMs = idleMs;
			this.armIdleTimer(existing);
			return false;
		}
		if (existing) this.evict(existing);

		let worker: Worker;
		try {
			worker = create();
		} catch {
			return false;
		}

		const entry = this.install(key, worker, idleMs, false, 0, options?.onBooted);
		return entry !== null;
	}

	/** Parks a clean, already-booted worker from a destroyed viewer for instant reuse by the next viewer. */
	park(key: StandbyKey, worker: Worker, options?: { idleMs?: number; resetToken?: number; canvas?: HTMLCanvasElement }): boolean {
		const idleMs = normalizeIdleMs(options?.idleMs, this.defaultIdleMs);
		const existing = this.slots[key.kind];
		// Never displace a fresh never-used standby worker with a recycled one unless the recycled core carries a pre-warmed GPU canvas and the existing one does not.
		if (existing && !existing.failed && !existing.recycled && sameStandbyKey(existing.key, key) && !(options?.canvas && !existing.canvas)) return false;
		if (existing) this.evict(existing);
		this.install(key, worker, idleMs, true, options?.resetToken ?? 0, undefined, options?.canvas);
		return true;
	}

	/** Attaches a pre-warmed detached `<canvas>` to the currently parked standby worker for `kind`, if still active. */
	attachCanvas(kind: WorkerKind, worker: Worker, canvas: HTMLCanvasElement): boolean {
		const entry = this.slots[kind];
		if (!entry || entry.worker !== worker || entry.claimed || entry.failed || entry.disposed) return false;
		entry.canvas = canvas;
		return true;
	}

	private install(
		key: StandbyKey,
		worker: Worker,
		idleMs: number,
		recycled: boolean,
		pendingResetToken: number,
		onBooted?: WarmOptions["onBooted"],
		canvas?: HTMLCanvasElement,
	): StandbyEntry {
		const entry: StandbyEntry = {
			key,
			worker,
			booted: recycled,
			claimed: false,
			failed: false,
			disposed: false,
			recycled,
			pendingResetToken,
			canvas,
			idleMs,
			timer: undefined,
			detach: () => {},
		};
		const isActive = () => !entry.claimed && !entry.failed && !entry.disposed;
		const onMessage = (ev: MessageEvent) => {
			if (!isActive()) return;
			const d = ev.data as { t?: string; token?: number } | null;
			if (d?.t === "gl-lost") {
				entry.canvas = undefined;
				return;
			}
			if (recycled) {
				if (entry.pendingResetToken && d?.t === "reset-done" && d.token === entry.pendingResetToken) {
					entry.pendingResetToken = 0;
					if (!entry.canvas) worker.removeEventListener("message", onMessage);
				}
				return;
			}
			if (d?.t !== "boot") return;
			entry.booted = true;
			onBooted?.(worker, isActive);
			if (!entry.canvas) worker.removeEventListener("message", onMessage);
		};
		const onError = () => {
			if (!isActive()) return;
			entry.failed = true;
			this.evict(entry);
		};
		entry.detach = () => {
			worker.removeEventListener("message", onMessage);
			worker.removeEventListener("error", onError);
		};
		if (!recycled || pendingResetToken || canvas) worker.addEventListener("message", onMessage);
		worker.addEventListener("error", onError);
		this.slots[key.kind] = entry;
		this.armIdleTimer(entry);
		return entry;
	}

	/** Claims the standby worker matching `key`, removing it from the pool permanently. */
	claim(key: StandbyKey): ClaimedWorker | null {
		const entry = this.slots[key.kind];
		if (!entry || entry.failed || !sameStandbyKey(entry.key, key)) return null;
		this.slots[key.kind] = null;
		entry.claimed = true;
		if (entry.timer !== undefined) {
			clearTimeout(entry.timer);
			entry.timer = undefined;
		}
		entry.detach();
		return {
			worker: entry.worker,
			booted: entry.booted,
			idleMs: entry.idleMs,
			pendingResetToken: entry.pendingResetToken,
			...(entry.canvas && { canvas: entry.canvas }),
		};
	}

	/** The warmup config to replenish `key` with (even if idle-evicted): the saved one, or the default where no config was ever warmed and `unasked` allows it. */
	shouldReplenish(key: StandbyKey, unasked = false): { idleMs: number } | null {
		const saved = this.warmedKeys[key.kind];
		if (!saved) return unasked && !this.disposed ? { idleMs: this.defaultIdleMs } : null;
		return sameStandbyKey(saved.key, key) ? { idleMs: saved.idleMs } : null;
	}

	/** Schedules a background replenishment for `key` if that slot has no fresh standby worker. */
	scheduleReplenish(key: StandbyKey, create: () => Worker, options?: WarmOptions & { canWarm?: () => boolean }): void {
		const idleMs = normalizeIdleMs(options?.idleMs, this.defaultIdleMs);
		const existing = this.slots[key.kind];
		if (existing && !existing.failed && !existing.recycled && sameStandbyKey(existing.key, key)) {
			existing.idleMs = idleMs;
			this.armIdleTimer(existing);
			return;
		}
		this.clearReplenish(key.kind);
		this.replenishTimers[key.kind] = setTimeout(() => {
			this.replenishTimers[key.kind] = undefined;
			if (options?.canWarm && !options.canWarm()) return;
			const current = this.slots[key.kind];
			if (current && !current.failed && !current.recycled && sameStandbyKey(current.key, key)) return;
			this.warm(key, create, { idleMs, onBooted: options?.onBooted });
		}, this.replenishDelayMs);
	}

	has(kind: WorkerKind, key?: StandbyKey): boolean {
		const entry = this.slots[kind];
		if (!entry || entry.failed) return false;
		return key ? sameStandbyKey(entry.key, key) : true;
	}

	/** Terminates all unclaimed standby workers and cancels scheduled replenishments. */
	dispose(): void {
		this.disposed = true;
		for (const kind of ["raster", "core"] as const) {
			this.clearReplenish(kind);
			this.warmedKeys[kind] = null;
			const entry = this.slots[kind];
			if (entry) this.evict(entry);
		}
	}

	private clearReplenish(kind: WorkerKind) {
		const timer = this.replenishTimers[kind];
		if (timer !== undefined) {
			clearTimeout(timer);
			this.replenishTimers[kind] = undefined;
		}
	}

	private armIdleTimer(entry: StandbyEntry) {
		if (entry.timer !== undefined) {
			clearTimeout(entry.timer);
			entry.timer = undefined;
		}
		if (!Number.isFinite(entry.idleMs)) return;
		entry.timer = setTimeout(() => {
			entry.timer = undefined;
			if (!entry.claimed && !entry.disposed) this.evict(entry);
		}, entry.idleMs);
	}

	private evict(entry: StandbyEntry) {
		if (entry.disposed) return;
		entry.disposed = true;
		if (this.slots[entry.key.kind] === entry) this.slots[entry.key.kind] = null;
		if (entry.timer !== undefined) {
			clearTimeout(entry.timer);
			entry.timer = undefined;
		}
		entry.detach();
		const hadCanvas = !!entry.canvas;
		entry.canvas = undefined;
		try {
			if (hadCanvas) {
				// Ask core-worker to release its WebGL2 context via WEBGL_lose_context before termination.
				entry.worker.postMessage({ t: "dispose" });
				const t = setTimeout(() => {
					try {
						entry.worker.terminate();
					} catch {
						// ignore termination errors on already-dead workers
					}
				}, 250);
				(t as { unref?: () => void })?.unref?.();
			} else {
				entry.worker.terminate();
			}
		} catch {
			try {
				entry.worker.terminate();
			} catch {
				// ignore termination errors on already-dead workers
			}
		}
	}
}
