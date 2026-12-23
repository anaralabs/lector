// Starts a worker and retries one whose script failed to load: Safari after sleep/wake and flaky networks fail a module fetch for a few seconds.

export type WorkerType = "module" | "classic";

/** Builds the engine's workers; `type` is "classic" where the browser has no module workers. */
export type CreateWorker = (url: URL, name: string, options?: { type: WorkerType }) => Worker;

/** waits before each retry of a worker that never booted */
export const WORKER_RETRY_DELAYS_MS: readonly number[] = [500, 2000];

/** The same script under a fresh URL, so no cached failure of the first fetch is reused. */
export function retryUrl(url: URL, attempt: number, stamp = Date.now()): URL {
	if (attempt === 0) return url;
	const fresh = new URL(url.href);
	fresh.searchParams.set("lector-retry", `${attempt}-${stamp.toString(36)}`);
	return fresh;
}

export interface StartWorkerOptions {
	/** a fresh worker for this attempt (0 first, then each retry) */
	create: (attempt: number) => Worker;
	/** a pre-spawned standby worker adopted for attempt 0 (already booted, or still booting) */
	adopted?: { worker: Worker; booted: boolean };
	onmessage?: (ev: MessageEvent) => void;
	/** every attempt failed before the worker booted */
	onLoadFailed: (ev: ErrorEvent) => void;
	/** a booted worker threw outside a request */
	onCrashed: (ev: ErrorEvent) => void;
	stopped: () => boolean;
	delays?: readonly number[];
	/** resolves once the network may be back (default: now, or the next `online` event while offline) */
	online?: () => Promise<void>;
}

export interface StartedWorker {
	current: () => Worker;
	/** resolves with the worker once it posted `boot`; never settles if it could not load */
	booted: Promise<Worker>;
	/** the adopted standby worker had already booted: post to `current()` now, a `booted` callback would wait for the host's running task */
	alreadyBooted: boolean;
	/** removes listeners attached by `startWorker` from the current worker (used before recycling it) */
	detach: () => void;
}

function whenOnline(): Promise<void> {
	if (typeof navigator === "undefined" || navigator.onLine !== false || typeof addEventListener !== "function") return Promise.resolve();
	return new Promise((resolve) => addEventListener("online", () => resolve(), { once: true }));
}

export function startWorker({ create, adopted, onmessage, onLoadFailed, onCrashed, stopped, delays = WORKER_RETRY_DELAYS_MS, online = whenOnline }: StartWorkerOptions): StartedWorker {
	let worker: Worker;
	let detachCurrent = () => {};
	let resolveBooted: (w: Worker) => void = () => {};
	const booted = new Promise<Worker>((resolve) => {
		resolveBooted = resolve;
	});
	const start = (attempt: number) => {
		const w = attempt === 0 && adopted ? adopted.worker : create(attempt);
		worker = w;
		let isBooted = attempt === 0 && !!adopted?.booted;
		let onBoot: ((ev: MessageEvent) => void) | null = null;
		if (onmessage) w.onmessage = onmessage;
		if (isBooted) {
			resolveBooted(w);
		} else {
			onBoot = (ev: MessageEvent) => {
				if ((ev.data as { t?: string } | null)?.t !== "boot") return;
				w.removeEventListener("message", onBoot!);
				onBoot = null;
				isBooted = true;
				resolveBooted(w);
			};
			w.addEventListener("message", onBoot);
		}
		const onError = (ev: ErrorEvent) => {
			if (stopped() || w !== worker) return;
			if (isBooted) {
				onCrashed(ev);
				return;
			}
			w.terminate();
			const delay = delays[attempt];
			if (delay === undefined) {
				onLoadFailed(ev);
				return;
			}
			setTimeout(() => {
				if (stopped()) return;
				void online().then(() => {
					if (!stopped()) start(attempt + 1);
				});
			}, delay);
		};
		w.addEventListener("error", onError);
		detachCurrent = () => {
			if (onBoot) {
				w.removeEventListener("message", onBoot);
				onBoot = null;
			}
			w.removeEventListener("error", onError);
		};
	};
	start(0);
	return { current: () => worker, booted, alreadyBooted: !!adopted?.booted, detach: () => detachCurrent() };
}
