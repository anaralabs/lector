// What the core does when its canvas context is lost: wait for the browser to restore it, then move to a fresh CPU-backed 2D canvas.

import type { Compositor, CompositorKind } from "./gl";
import type { ErrorCode, ErrorPhase } from "./protocol";

type Canvas = HTMLCanvasElement | OffscreenCanvas;
type Ctx = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

const RESTORE_WAIT_MS = 1500;
/** shorter than the visible wait hosts give a lost context before giving up on the viewer */
export const SWITCH_WATCHDOG_MS = 3000;

const GPU_2D: CanvasRenderingContext2DSettings = { alpha: false };
// willReadFrequently keeps the canvas in CPU memory: it draws even while the GPU process is gone.
const CPU_2D: CanvasRenderingContext2DSettings = { alpha: false, willReadFrequently: true };

/** A 2D context for `canvas` (CPU-backed when `cpu`, or when the GPU one is refused), or an error saying why there is none. */
export function open2d(canvas: Canvas, cpu: boolean): { ctx: Ctx; cpu: boolean } {
	let reason = "";
	for (const settings of cpu ? [CPU_2D] : [GPU_2D, CPU_2D]) {
		try {
			const ctx = canvas.getContext("2d", settings) as Ctx | null;
			if (ctx && !(ctx as { isContextLost?: () => boolean }).isContextLost?.()) return { ctx, cpu: settings === CPU_2D };
			reason ||= ctx ? "the context was lost" : "getContext returned null";
		} catch (err) {
			reason ||= String((err as Error)?.message ?? err);
		}
	}
	throw new Error(`Canvas 2D is not available (${reason})`);
}

/**
 * Whether this page's GPU is known to be gone: a viewer lost its context and no browser restore came since.
 * A host that remounts with `compositor: "canvas2d"` to recover must not land on another GPU canvas.
 */
export const pageGpu = {
	lost: false,
	note(e: { type: string; code?: string; phase?: string }) {
		if (e.type === "restored") this.lost = false;
		else if (e.type === "error" && e.code === "gpu" && e.phase === "render") this.lost = true;
	},
};

type RecoveryEvent =
	| { type: "error"; message: string; code: ErrorCode; phase: ErrorPhase }
	| { type: "need-canvas"; reason: "context-lost" };

interface Timers {
	set: (fn: () => void, ms: number) => unknown;
	clear: (t: unknown) => void;
}

const realTimers: Timers = { set: (fn, ms) => setTimeout(fn, ms), clear: (t) => clearTimeout(t as ReturnType<typeof setTimeout>) };

export class ContextRecovery {
	private losses = 0;
	private failedSwaps = 0;
	private timer: unknown = null;
	/** the pending request goes out at once (a later loss event must not push it back) */
	private soon = false;
	private stopped = false;
	private hidden = false;
	/** a canvas request that came due while the page was hidden */
	private dueWhileHidden = false;
	private emit: (e: RecoveryEvent) => void;
	private timers: Timers;

	constructor(emit: (e: RecoveryEvent) => void, timers: Timers = realTimers) {
		this.emit = emit;
		this.timers = timers;
	}

	/** Listens to `gl`'s loss and restore; a context that is already lost asks for a fresh canvas right away. */
	watch(gl: Compositor, onRestored: () => void) {
		gl.onLost = (cause) => this.lost(gl, cause);
		gl.onRestored = () => {
			this.cancel();
			this.dueWhileHidden = false;
			onRestored();
		};
		if (gl.lost) this.request(0);
	}

	private lost(gl: Compositor, cause?: unknown) {
		const what = gl.kind === "webgl2" ? "WebGL" : "Canvas 2D";
		const message = cause
			? `lector-engine: the restored ${what} context could not be rebuilt (${String((cause as Error)?.message ?? cause)}); moving to Canvas 2D`
			: `lector-engine: the ${what} context was lost; waiting for the browser to restore it`;
		this.emit({ type: "error", message, code: "gpu", phase: "render" });
		// Mobile browsers drop the contexts of a hidden page: that says nothing about the GPU.
		if (!this.hidden) this.losses++;
		// browsers restore lost 2D contexts on their own, and a canvas that keeps dropping must not spin
		const now = cause || (gl.kind === "webgl2" && this.losses > 1);
		this.request(now ? 0 : RESTORE_WAIT_MS);
	}

	private request(ms: number) {
		if (this.stopped || (this.timer !== null && this.soon)) return;
		this.cancel();
		this.soon = ms === 0;
		this.timer = this.timers.set(() => {
			this.timer = null;
			this.soon = false;
			if (this.hidden) {
				this.dueWhileHidden = true;
				return;
			}
			this.emit({ type: "need-canvas", reason: "context-lost" });
		}, ms);
	}

	/** Canvases are only swapped while the page is visible; one due while hidden is asked for after the browser had its chance to restore. */
	setHidden(hidden: boolean) {
		this.hidden = hidden;
		if (hidden || !this.dueWhileHidden) return;
		this.dueWhileHidden = false;
		this.request(RESTORE_WAIT_MS);
	}

	/** The compositor for the host's fresh canvas, or null: another canvas was asked for, or the switch failed for good (an error went out). */
	swap(canvas: Canvas, make: (canvas: Canvas) => Compositor): Compositor | null {
		this.cancel();
		if (this.stopped) return null;
		try {
			const next = make(canvas);
			this.failedSwaps = 0;
			return next;
		} catch (err) {
			const reason = String((err as Error)?.message ?? err);
			if (++this.failedSwaps === 1) this.emit({ type: "need-canvas", reason: "context-lost" });
			else this.fail(reason);
			return null;
		}
	}

	/** The host could not hand over a canvas: nothing can draw. */
	fail(reason: string) {
		this.cancel();
		if (this.stopped) return;
		this.stopped = true;
		this.emit({ type: "error", message: `lector-engine: Canvas 2D switch failed: ${reason}`, code: "compositor", phase: "render" });
	}

	private cancel() {
		if (this.timer !== null) this.timers.clear(this.timer);
		this.timer = null;
		this.soon = false;
	}

	dispose() {
		this.cancel();
		this.stopped = true;
	}
}

/** Runs `fn` once `ms` of visible time has passed since `start`; `stop` cancels. */
export function visibleTimer(ms: number, fn: () => void, timers: Timers = realTimers) {
	let timer: unknown = null;
	let armed = false;
	const doc = (globalThis as { document?: Document }).document;
	const clear = () => {
		if (timer !== null) timers.clear(timer);
		timer = null;
	};
	const sync = () => {
		if (!armed) return;
		if (doc?.visibilityState === "hidden") clear();
		else
			timer ??= timers.set(() => {
				timer = null;
				stop();
				fn();
			}, ms);
	};
	const stop = () => {
		armed = false;
		clear();
		doc?.removeEventListener("visibilitychange", sync);
	};
	return {
		start() {
			if (armed) return;
			armed = true;
			doc?.addEventListener("visibilitychange", sync);
			sync();
		},
		stop,
	};
}

/** What a core whose `failed` compositor could not start retries with on a fresh canvas: Canvas 2D, unless the host pinned the one that failed. */
export function retryCompositor(failed: CompositorKind, fallback: boolean): CompositorKind | null {
	return fallback || failed === "canvas2d" ? "canvas2d" : null;
}
