/**
 * Adaptive per-frame texture upload pacer.
 *
 * WebGL2 uploads (`texSubImage2D`) return quickly on the JS thread while queuing
 * GPU-process work that can stall frame commits (especially on Safari/WebKit or
 * main-thread compositors). This controller bounds per-frame upload bytes, only
 * grows when loaded frames prove on-time, backs off on both continuous and
 * non-continuous late frames (including 1-frame-delayed GPU pipeline stalls),
 * prevents stalls from poisoning the vsync estimate, and limits offscreen /
 * fallback uploads during active motion without delaying first paint.
 */

export const UPLOAD_TILE_BYTES = 512 * 512 * 4;
export const UPLOAD_MIN_BYTES = UPLOAD_TILE_BYTES;
export const UPLOAD_MAIN_INITIAL_BYTES = 2 * UPLOAD_TILE_BYTES;
export const UPLOAD_MAIN_MAX_BYTES = 4 * UPLOAD_TILE_BYTES;
export const UPLOAD_WORKER_INITIAL_BYTES = 4 * UPLOAD_TILE_BYTES;
export const UPLOAD_WORKER_MAX_BYTES = 8 * UPLOAD_TILE_BYTES;
/** Pause queueing new offscreen sharp look-ahead once this many arrived tiles wait for upload. */
export const UPLOAD_BACKPRESSURE_TILES = 4;

const MIN_VSYNC_MS = 4;
const MAX_VSYNC_MS = 34;
const MAX_VSYNC_SAMPLE_MS = 40;
const NON_CONTINUOUS_LATE_MS = 25;
/** a frame asked for from idle can wait two vsyncs with nothing wrong (it just missed one): only a longer wait is late */
const NON_CONTINUOUS_LATE_VSYNCS = 2.5;
const BACKOFF_COOLDOWN_FRAMES = 4;
/** on-time frames in a row that lift a backoff, back to the starting budget, without uploads to prove it */
const CALM_FRAMES = 30;

export interface UploadPacerOptions {
	mainThread?: boolean;
	minBytes?: number;
	initialBytes?: number;
	maxBytes?: number;
}

export class UploadPacer {
	readonly minBytes: number;
	readonly initialBytes: number;
	readonly maxBytes: number;
	budget: number;
	vsync = 1000 / 60;
	private lastUploadBytes = 0;
	private prevUploadBytes = 0;
	private cooldown = 0;
	private calm = 0;

	constructor(opts: UploadPacerOptions = {}) {
		const main = !!opts.mainThread;
		this.minBytes = opts.minBytes ?? UPLOAD_MIN_BYTES;
		this.maxBytes = Math.max(this.minBytes, opts.maxBytes ?? (main ? UPLOAD_MAIN_MAX_BYTES : UPLOAD_WORKER_MAX_BYTES));
		this.initialBytes = Math.min(this.maxBytes, Math.max(this.minBytes, opts.initialBytes ?? (main ? UPLOAD_MAIN_INITIAL_BYTES : UPLOAD_WORKER_INITIAL_BYTES)));
		this.budget = this.initialBytes;
	}

	/** True after a recent late-frame backoff (until the budget recovers to `initialBytes` and cooldown clears). */
	get throttled(): boolean {
		return this.budget < this.initialBytes || this.cooldown > 0;
	}

	/** True when enough arrived tiles/bytes are queued to pause offscreen sharp look-ahead. */
	backpressured(arrivedCount: number, arrivedBytes: number): boolean {
		return arrivedCount >= UPLOAD_BACKPRESSURE_TILES || arrivedBytes >= this.budget * 2;
	}

	/**
	 * Whether another tile of `rank` (from `uploadRank`) and `tileBytes` fits in
	 * this frame's upload budget. Always allows the first tile (`uploadedBytes === 0`)
	 * so first paint and large single tiles never stall. `jump`: the view landed
	 * and stands still, so its tiles may go up to the largest budget at once.
	 */
	canUpload(rank: number, tileBytes: number, uploadedBytes: number, moving: boolean, jump = false): boolean {
		if (uploadedBytes === 0) return true;
		if (moving && rank >= 2) return false;
		if (rank >= 3) return false;
		if (jump && rank <= 1) return uploadedBytes + tileBytes <= UPLOAD_WORKER_MAX_BYTES;
		const limit = moving ? Math.min(this.budget, this.initialBytes) : this.budget;
		return uploadedBytes + tileBytes <= limit;
	}

	/** Record how many texture bytes were uploaded during the frame that just ran. */
	recordUpload(bytes: number) {
		this.prevUploadBytes = this.lastUploadBytes;
		this.lastUploadBytes = Math.max(0, bytes);
	}

	/**
	 * Observe the interval `ms` from the previous frame (or frame request) to this frame.
	 * Call at frame start before `recordUpload()` shifts the upload history.
	 */
	observeFrame(ms: number, continuous: boolean) {
		if (!Number.isFinite(ms) || ms < 0) return;
		const trigger = Math.max(this.lastUploadBytes, this.prevUploadBytes);
		const lateLimit = continuous ? this.vsync * 1.5 : Math.max(this.vsync * NON_CONTINUOUS_LATE_VSYNCS, NON_CONTINUOUS_LATE_MS);
		const late = ms > lateLimit;

		if (continuous && ms <= MAX_VSYNC_SAMPLE_MS) {
			const sample = Math.max(MIN_VSYNC_MS, Math.min(MAX_VSYNC_MS, ms));
			this.vsync = Math.max(MIN_VSYNC_MS, Math.min(MAX_VSYNC_MS, this.vsync + (sample - this.vsync) * 0.05));
		}

		if (late) {
			this.calm = 0;
			if (trigger > 0) {
				const base = Math.min(this.budget, trigger);
				this.budget = Math.max(this.minBytes, Math.floor(base / 2));
				this.cooldown = BACKOFF_COOLDOWN_FRAMES;
				this.lastUploadBytes = 0;
				this.prevUploadBytes = 0;
			}
			return;
		}

		if (this.throttled && ++this.calm >= CALM_FRAMES) {
			this.calm = 0;
			this.cooldown = 0;
			this.budget = Math.max(this.budget, this.initialBytes);
		}

		if (continuous && this.lastUploadBytes >= this.budget * 0.5) {
			if (this.cooldown > 0) {
				this.cooldown--;
			} else {
				this.budget = Math.min(this.maxBytes, this.budget + this.minBytes);
			}
		}
	}
}
