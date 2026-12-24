import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_STANDBY_IDLE_MS, sameStandbyKey, type StandbyKey, StandbyWorkerPool } from "../src/worker-pool.ts";
import { startWorker } from "../src/worker-start.ts";

type Listener = (ev: { data?: unknown; message?: string }) => void;

class FakeWorker {
	listeners = new Map<string, Listener[]>();
	terminated = false;
	onmessage: Listener | null = null;
	posted: unknown[] = [];
	addEventListener(type: string, fn: Listener) {
		this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
	}
	removeEventListener(type: string, fn: Listener) {
		this.listeners.set(type, (this.listeners.get(type) ?? []).filter((l) => l !== fn));
	}
	postMessage(msg: unknown) {
		this.posted.push(msg);
	}
	terminate() {
		this.terminated = true;
	}
	boot() {
		for (const l of [...(this.listeners.get("message") ?? [])]) l({ data: { t: "boot" } });
	}
	fail(message = "worker error") {
		for (const l of [...(this.listeners.get("error") ?? [])]) l({ message });
	}
}

interface FakeTimer {
	id: number;
	at: number;
	fn: () => void;
	cleared: boolean;
}

function fakeClock() {
	let now = 0;
	let nextId = 1;
	const timers: FakeTimer[] = [];
	const realSetTimeout = globalThis.setTimeout;
	const realClearTimeout = globalThis.clearTimeout;
	globalThis.setTimeout = ((fn: () => void, ms = 0) => {
		const timer: FakeTimer = { id: nextId++, at: now + ms, fn, cleared: false };
		timers.push(timer);
		return timer.id as unknown as ReturnType<typeof setTimeout>;
	}) as typeof setTimeout;
	globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
		const found = timers.find((t) => t.id === (id as unknown as number));
		if (found) found.cleared = true;
	}) as typeof clearTimeout;
	const advance = (ms: number) => {
		const target = now + ms;
		for (;;) {
			const due = timers.filter((t) => !t.cleared && t.at <= target).sort((a, b) => a.at - b.at)[0];
			if (!due) break;
			due.cleared = true;
			now = due.at;
			due.fn();
		}
		now = target;
	};
	const restore = () => {
		globalThis.setTimeout = realSetTimeout;
		globalThis.clearTimeout = realClearTimeout;
	};
	return { advance, restore, pendingCount: () => timers.filter((t) => !t.cleared).length };
}

const factoryA = () => new FakeWorker() as unknown as Worker;
const factoryB = () => new FakeWorker() as unknown as Worker;

const rasterKey = (overrides: Partial<StandbyKey> = {}): StandbyKey => ({
	kind: "raster",
	url: "https://example.com/raster-worker.js",
	workerType: "module",
	createWorker: factoryA,
	wasmUrl: "https://example.com/pdfium.wasm",
	...overrides,
});

const coreKey = (overrides: Partial<StandbyKey> = {}): StandbyKey => ({
	kind: "core",
	url: "https://example.com/core-worker.js",
	workerType: "module",
	createWorker: factoryA,
	...overrides,
});

test("claiming a booted standby worker skips cold spawn and is single-use", async () => {
	const clock = fakeClock();
	try {
		const pool = new StandbyWorkerPool();
		const created: FakeWorker[] = [];
		const key = rasterKey();
		let bootedArg: Worker | null = null;
		let activeCheck: (() => boolean) | null = null;

		assert.equal(
			pool.warm(
				key,
				() => {
					const w = new FakeWorker();
					created.push(w);
					return w as unknown as Worker;
				},
				{
					onBooted: (w, isActive) => {
						bootedArg = w;
						activeCheck = isActive;
					},
				},
			),
			true,
		);
		assert.equal(created.length, 1);
		created[0]!.boot();
		assert.equal(bootedArg, created[0]);
		assert.equal(activeCheck!(), true);

		const claimed = pool.claim(key);
		assert.ok(claimed);
		assert.equal(claimed.worker, created[0]);
		assert.equal(claimed.booted, true);
		// Once claimed, standby callbacks see it as no longer active and a second claim misses.
		assert.equal(activeCheck!(), false);
		assert.equal(pool.claim(key), null);
		assert.equal(pool.has("raster"), false);

		// Adopting it in startWorker skips attempt 0 cold creation and resolves booted immediately.
		let coldCreated = 0;
		const started = startWorker({
			create: () => {
				coldCreated++;
				return new FakeWorker() as unknown as Worker;
			},
			adopted: { worker: claimed.worker, booted: claimed.booted },
			onLoadFailed: () => assert.fail("unexpected load failure"),
			onCrashed: () => assert.fail("unexpected crash"),
			stopped: () => false,
		});
		assert.equal(coldCreated, 0);
		assert.equal(await started.booted, created[0]);

		// Advancing past idle TTL must NOT terminate an already-claimed worker.
		clock.advance(120_000);
		assert.equal(created[0]!.terminated, false);
	} finally {
		clock.restore();
	}
});

test("claiming a mid-boot standby worker adopts it and retries cleanly if it fails to load", async () => {
	const clock = fakeClock();
	try {
		const pool = new StandbyWorkerPool();
		const standby = new FakeWorker();
		const key = coreKey();
		pool.warm(key, () => standby as unknown as Worker);

		const claimed = pool.claim(key);
		assert.ok(claimed);
		assert.equal(claimed.booted, false);

		const retries: FakeWorker[] = [];
		const started = startWorker({
			create: () => {
				const w = new FakeWorker();
				retries.push(w);
				return w as unknown as Worker;
			},
			adopted: { worker: claimed.worker, booted: claimed.booted },
			onLoadFailed: () => assert.fail("unexpected load failure"),
			onCrashed: () => assert.fail("unexpected crash"),
			stopped: () => false,
			online: () => Promise.resolve(),
		});
		assert.equal(retries.length, 0);

		standby.fail("503");
		assert.equal(standby.terminated, true);
		clock.advance(500);
		await Promise.resolve();
		assert.equal(retries.length, 1);
		retries[0]!.boot();
		assert.equal(await started.booted, retries[0]);
	} finally {
		clock.restore();
	}
});

test("different workerUrls, createWorker, workerType, wasmUrl, or pdfiumJsUrl keys do not collide", () => {
	const clock = fakeClock();
	try {
		const pool = new StandbyWorkerPool();
		const base = rasterKey();
		const w = new FakeWorker();
		pool.warm(base, () => w as unknown as Worker);

		assert.equal(sameStandbyKey(base, rasterKey()), true);
		assert.equal(pool.claim(rasterKey({ url: "https://example.com/other-raster.js" })), null);
		assert.equal(pool.claim(rasterKey({ url: null, createWorker: undefined })), null);
		assert.equal(pool.claim(rasterKey({ workerType: "classic" })), null);
		assert.equal(pool.claim(rasterKey({ createWorker: factoryB })), null);
		assert.equal(pool.claim(rasterKey({ createWorker: undefined })), null);
		assert.equal(pool.claim(rasterKey({ wasmUrl: "https://example.com/other.wasm" })), null);
		assert.equal(pool.claim(rasterKey({ pdfiumJsUrl: "https://example.com/pdfium.asm.js" })), null);
		assert.equal(pool.claim(coreKey()), null);

		// Original key still claims the untouched standby worker.
		const claimed = pool.claim(base);
		assert.equal(claimed?.worker, w);
		assert.equal(w.terminated, false);
	} finally {
		clock.restore();
	}
});

test("a crashed or failed standby worker is discarded silently and claim returns null", () => {
	const clock = fakeClock();
	try {
		const pool = new StandbyWorkerPool();
		const key = rasterKey();

		// Fails before boot.
		const w1 = new FakeWorker();
		pool.warm(key, () => w1 as unknown as Worker);
		w1.fail("network error");
		assert.equal(w1.terminated, true);
		assert.equal(pool.has("raster"), false);
		assert.equal(pool.claim(key), null);

		// Fails after boot while still idle in standby.
		const w2 = new FakeWorker();
		pool.warm(key, () => w2 as unknown as Worker);
		w2.boot();
		w2.fail("runtime crash");
		assert.equal(w2.terminated, true);
		assert.equal(pool.has("raster"), false);
		assert.equal(pool.claim(key), null);

		// Synchronous constructor error is ignored cleanly.
		assert.equal(
			pool.warm(key, () => {
				throw new Error("CSP blocked");
			}),
			false,
		);
		assert.equal(pool.claim(key), null);
	} finally {
		clock.restore();
	}
});

test("idle expiry terminates unclaimed standby workers and re-warming refreshes TTL without duplicating", () => {
	const clock = fakeClock();
	try {
		const pool = new StandbyWorkerPool({ defaultIdleMs: 1000 });
		const key = rasterKey();
		const created: FakeWorker[] = [];
		const make = () => {
			const w = new FakeWorker();
			created.push(w);
			return w as unknown as Worker;
		};

		assert.equal(pool.warm(key, make), true);
		assert.equal(created.length, 1);

		clock.advance(700);
		assert.equal(created[0]!.terminated, false);
		// Re-warming the same key refreshes the timer instead of spawning a second worker.
		assert.equal(pool.warm(key, make), false);
		assert.equal(created.length, 1);

		clock.advance(700);
		assert.equal(created[0]!.terminated, false);
		assert.equal(pool.has("raster", key), true);

		clock.advance(300);
		assert.equal(created[0]!.terminated, true);
		assert.equal(pool.has("raster"), false);
		assert.equal(pool.claim(key), null);
		// Warmup key is remembered after idle eviction so the next open can replenish.
		assert.deepEqual(pool.shouldReplenish(key), { idleMs: 1000 });
	} finally {
		clock.restore();
	}
});

test("warming a new key for the same kind replaces and terminates the previous standby worker", () => {
	const clock = fakeClock();
	try {
		const pool = new StandbyWorkerPool();
		const w1 = new FakeWorker();
		const w2 = new FakeWorker();
		const c1 = new FakeWorker();

		pool.warm(rasterKey({ wasmUrl: "https://example.com/a.wasm" }), () => w1 as unknown as Worker);
		pool.warm(coreKey(), () => c1 as unknown as Worker);
		pool.warm(rasterKey({ wasmUrl: "https://example.com/b.wasm" }), () => w2 as unknown as Worker);

		assert.equal(w1.terminated, true);
		assert.equal(w2.terminated, false);
		// Independent kind (`core`) is untouched.
		assert.equal(c1.terminated, false);
		assert.equal(pool.has("core", coreKey()), true);
	} finally {
		clock.restore();
	}
});

test("scheduleReplenish spawns one fresh worker after delay, respects canWarm, and dispose cancels everything", () => {
	const clock = fakeClock();
	try {
		const pool = new StandbyWorkerPool({ defaultIdleMs: 5000, replenishDelayMs: 100 });
		const key = rasterKey();
		const created: FakeWorker[] = [];
		const make = () => {
			const w = new FakeWorker();
			created.push(w);
			return w as unknown as Worker;
		};

		pool.warm(key, make);
		const first = pool.claim(key);
		assert.equal(first?.worker, created[0]);

		// Blocked by budget check: does not spawn.
		pool.scheduleReplenish(key, make, { canWarm: () => false });
		clock.advance(200);
		assert.equal(created.length, 1);

		// Allowed by budget check: spawns one fresh replacement.
		pool.scheduleReplenish(key, make, { canWarm: () => true });
		clock.advance(99);
		assert.equal(created.length, 1);
		clock.advance(1);
		assert.equal(created.length, 2);
		assert.notEqual(created[1], created[0]);

		// Dispose terminates the unclaimed standby worker and clears pending replenishment + state,
		// without touching the already-claimed first worker.
		pool.dispose();
		assert.equal(created[0]!.terminated, false);
		assert.equal(created[1]!.terminated, true);
		assert.equal(pool.has("raster"), false);
		assert.equal(pool.shouldReplenish(key), null);

		// Scheduled replenish cancelled by dispose never fires.
		pool.scheduleReplenish(key, make);
		pool.dispose();
		clock.advance(500);
		assert.equal(created.length, 2);
		assert.equal(clock.pendingCount(), 0);
	} finally {
		clock.restore();
	}
});

test("idleMs handles Infinity, NaN, and >2^31-1 without immediate 0ms eviction", () => {
	const clock = fakeClock();
	try {
		const pool = new StandbyWorkerPool({ defaultIdleMs: 5000 });
		const key = rasterKey();
		const w1 = new FakeWorker();

		// Finite timer refreshed to Infinity clears the old timer and never evicts.
		pool.warm(key, () => w1 as unknown as Worker, { idleMs: 1000 });
		assert.equal(clock.pendingCount(), 1);
		pool.warm(key, () => w1 as unknown as Worker, { idleMs: Number.POSITIVE_INFINITY });
		assert.equal(clock.pendingCount(), 0);
		clock.advance(10_000_000);
		assert.equal(w1.terminated, false);
		assert.equal(pool.has("raster", key), true);

		// NaN falls back to defaultIdleMs (5000ms), not immediate 0ms eviction.
		pool.warm(key, () => w1 as unknown as Worker, { idleMs: Number.NaN });
		clock.advance(4999);
		assert.equal(w1.terminated, false);
		clock.advance(1);
		assert.equal(w1.terminated, true);

		// Oversized finite idleMs clamps to 2^31 - 1 instead of overflowing setTimeout to 0ms.
		const w2 = new FakeWorker();
		pool.warm(key, () => w2 as unknown as Worker, { idleMs: 1e12 });
		clock.advance(1000);
		assert.equal(w2.terminated, false);
		assert.equal(pool.has("raster", key), true);
		pool.dispose();
	} finally {
		clock.restore();
	}
});

test("default standby idle TTL survives multi-minute reading gaps before evicting", () => {
	const clock = fakeClock();
	try {
		assert.equal(DEFAULT_STANDBY_IDLE_MS, 300_000);
		const pool = new StandbyWorkerPool();
		const key = rasterKey();
		const w = new FakeWorker();
		pool.warm(key, () => w as unknown as Worker);

		// Still warm after 4 minutes of reading (previously evicted at 60s).
		clock.advance(240_000);
		assert.equal(w.terminated, false);
		assert.equal(pool.has("raster", key), true);

		// Evicts cleanly once the 5-minute idle window elapses.
		clock.advance(60_000);
		assert.equal(w.terminated, true);
		assert.equal(pool.has("raster"), false);
	} finally {
		clock.restore();
	}
});

test("StandbyWorkerPool tracks warmed/parked core canvas, clears it on gl-lost, and disposes cleanly on eviction", () => {
	const clock = fakeClock();
	try {
		const pool = new StandbyWorkerPool({ defaultIdleMs: 5000 });
		const key = coreKey();
		const w1 = new FakeWorker();
		const w2 = new FakeWorker();
		const canvasA = { tag: "canvas-a" } as unknown as HTMLCanvasElement;
		const canvasB = { tag: "canvas-b" } as unknown as HTMLCanvasElement;

		// 1. Fresh core warmed with a detached canvas returns it on claim.
		pool.warm(key, () => w1 as unknown as Worker, {
			onBooted: (worker) => {
				assert.equal(pool.attachCanvas("core", worker, canvasA), true);
			},
		});
		w1.boot();
		const claimed1 = pool.claim(key);
		assert.equal(claimed1?.worker, w1);
		assert.equal(claimed1?.canvas, canvasA);

		// 2. gl-lost while parked clears the canvas without killing the worker.
		assert.equal(pool.park(key, w1 as unknown as Worker, { resetToken: 1, canvas: canvasA }), true);
		for (const l of [...(w1.listeners.get("message") ?? [])]) l({ data: { t: "gl-lost" } });
		const claimedAfterLoss = pool.claim(key);
		assert.equal(claimedAfterLoss?.worker, w1);
		assert.equal(claimedAfterLoss?.canvas, undefined);

		// 3. Recycled core carrying a live GL canvas displaces a fresh non-GL core worker.
		pool.warm(key, () => w2 as unknown as Worker);
		assert.equal(pool.park(key, w1 as unknown as Worker, { resetToken: 2, canvas: canvasB }), true);
		assert.equal(w2.terminated, true, "unwarmed fresh core worker replaced by GL-warm recycled worker");

		// 4. Idle eviction sends { t: "dispose" } before terminating so WebGL2 context releases immediately.
		clock.advance(5000);
		assert.ok(w1.posted.some((m) => (m as { t?: string }).t === "dispose"), "sends dispose before terminating GL-warm core worker");
		assert.equal(w1.terminated, false, "gives worker brief grace period to loseContext before terminate");
		clock.advance(250);
		assert.equal(w1.terminated, true);
	} finally {
		clock.restore();
	}
});

test("a pool nobody warmed replenishes only when asked to, right after the current task, and never after dispose or for another config", () => {
	const clock = fakeClock();
	try {
		const pool = new StandbyWorkerPool();
		const key = rasterKey();
		assert.equal(pool.shouldReplenish(key), null);
		assert.deepEqual(pool.shouldReplenish(key, true), { idleMs: DEFAULT_STANDBY_IDLE_MS });
		let created = 0;
		const make = () => {
			created++;
			return new FakeWorker() as unknown as Worker;
		};
		pool.scheduleReplenish(key, make);
		assert.equal(created, 0);
		clock.advance(0);
		assert.equal(created, 1);
		assert.equal(pool.shouldReplenish(rasterKey({ wasmUrl: "https://example.com/other.wasm" }), true), null, "the warmed config stays the active one");
		pool.dispose();
		assert.equal(pool.shouldReplenish(key, true), null);
		pool.warm(key, make);
		assert.ok(pool.shouldReplenish(key));
		pool.dispose();
	} finally {
		clock.restore();
	}
});
