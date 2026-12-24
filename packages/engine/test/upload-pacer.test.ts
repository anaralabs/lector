import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";
import type { CoreEvent } from "../src/core.ts";
import type { FromRaster, ToRaster } from "../src/protocol.ts";
import {
	UPLOAD_BACKPRESSURE_TILES,
	UPLOAD_MAIN_INITIAL_BYTES,
	UPLOAD_MAIN_MAX_BYTES,
	UPLOAD_MIN_BYTES,
	UPLOAD_TILE_BYTES,
	UPLOAD_WORKER_INITIAL_BYTES,
	UPLOAD_WORKER_MAX_BYTES,
	UploadPacer,
} from "../src/upload-pacer.ts";

register(
	`data:text/javascript,${encodeURIComponent(
		"export async function resolve(s, c, n) { try { return await n(s, c); } catch (e) { if (s.startsWith('.') && !s.endsWith('.ts')) return n(s + '.ts', c); throw e; } }",
	)}`,
);
const { ViewerCore } = await import("../src/core.ts");

class FakePort {
	sent: ToRaster[] = [];
	onmessage: ((ev: { data: FromRaster }) => void) | null = null;
	postMessage(msg: ToRaster) {
		this.sent.push(msg);
	}
	close() {}
	reply(msg: FromRaster) {
		this.onmessage?.({ data: msg });
	}
}

function fakeGlCanvas() {
	let uploads = 0;
	const gl = new Proxy(
		{
			TEXTURE_2D: 0x0de1,
			RGBA8: 0x8058,
			RGBA: 0x1908,
			UNSIGNED_BYTE: 0x1401,
			getShaderParameter: () => true,
			getProgramParameter: () => true,
			getShaderInfoLog: () => "",
			isContextLost: () => false,
			createVertexArray: () => ({}),
			createBuffer: () => ({}),
			createShader: () => ({}),
			createProgram: () => ({}),
			createTexture: () => ({ id: ++uploads }),
			getUniformLocation: () => ({}),
			getAttribLocation: () => 0,
		} as Record<string, unknown>,
		{ get: (t, k) => (k in t ? t[k as string] : () => {}) },
	);
	const canvas = Object.assign(new EventTarget(), {
		width: 800,
		height: 600,
		getContext: (kind: string) => (kind === "webgl2" ? gl : null),
	});
	return { canvas, getUploads: () => uploads };
}

test("UploadPacer bounds worker and main-thread budgets, never ghost-grows on idle frames, and backs off on non-continuous & delayed GPU stalls", () => {
	const worker = new UploadPacer({ mainThread: false });
	const main = new UploadPacer({ mainThread: true });
	assert.equal(worker.budget, UPLOAD_WORKER_INITIAL_BYTES);
	assert.equal(worker.maxBytes, UPLOAD_WORKER_MAX_BYTES);
	assert.equal(main.budget, UPLOAD_MAIN_INITIAL_BYTES);
	assert.equal(main.maxBytes, UPLOAD_MAIN_MAX_BYTES);

	// 100 continuous on-time frames with 0 uploads must NOT grow budget toward 64 MiB.
	for (let i = 0; i < 100; i++) {
		worker.observeFrame(16.6, true);
		worker.recordUpload(0);
	}
	assert.equal(worker.budget, UPLOAD_WORKER_INITIAL_BYTES, "idle frames must never grow upload budget");

	// Non-continuous late frame (e.g. zoom-settle or Safari commit stall) must still halve budget.
	worker.recordUpload(4 * UPLOAD_TILE_BYTES);
	worker.observeFrame(491, false);
	assert.equal(worker.budget, 2 * UPLOAD_TILE_BYTES, "non-continuous late frame after 4 MiB upload halves to 2 MiB");
	assert.equal(worker.throttled, true);
	assert.ok(worker.vsync < 20, `491ms stall must not poison vsync (got ${worker.vsync})`);

	// 1-frame-delayed GPU pipeline stall: frame N uploads 2 MiB, frame N+1 is on time with 0 bytes, frame N+2 stalls 300ms.
	worker.recordUpload(2 * UPLOAD_TILE_BYTES);
	worker.observeFrame(16.6, true);
	worker.recordUpload(0);
	worker.observeFrame(300, true);
	assert.equal(worker.budget, UPLOAD_MIN_BYTES, "1-frame-delayed stall halves budget to 1 MiB");
	assert.ok(worker.vsync < 20, `delayed stall must not poison vsync (got ${worker.vsync})`);

	// Cooldown prevents instant rebound, then proven-loaded clean frames grow back up to maxBytes.
	for (let i = 0; i < 4; i++) {
		worker.recordUpload(worker.budget);
		worker.observeFrame(16.6, true);
	}
	assert.equal(worker.budget, UPLOAD_MIN_BYTES, "budget holds steady during backoff cooldown");
	for (let i = 0; i < 12; i++) {
		worker.recordUpload(worker.budget);
		worker.observeFrame(16.6, true);
	}
	assert.equal(worker.budget, UPLOAD_WORKER_MAX_BYTES, "proven-loaded clean frames recover up to maxBytes");

	// First paint (uploadedBytes === 0) always allows a large single base tile; motion frames block rank >= 2 piggybacking.
	assert.equal(main.canUpload(0, 3 * UPLOAD_TILE_BYTES, 0, true), true, "first tile always uploads regardless of budget");
	assert.equal(main.canUpload(2, UPLOAD_TILE_BYTES, UPLOAD_TILE_BYTES, true), false, "offscreen look-ahead never piggybacks on motion frames");
	assert.equal(main.canUpload(3, UPLOAD_TILE_BYTES, UPLOAD_TILE_BYTES, false), false, "unplanned fallbacks never piggyback on loaded frames");
	assert.equal(main.canUpload(1, UPLOAD_TILE_BYTES, UPLOAD_TILE_BYTES, false), true, "visible sharp tile fits within 2 MiB main-thread budget");
	assert.equal(main.canUpload(1, UPLOAD_TILE_BYTES, 2 * UPLOAD_TILE_BYTES, false), false, "3rd MiB exceeds 2 MiB main-thread budget");
});

test("ViewerCore enforces per-frame upload budget after idle frames, backs off on non-continuous stalls, and backpressures offscreen sharp look-ahead", () => {
	const { canvas } = fakeGlCanvas();
	const port = new FakePort();
	const events: CoreEvent[] = [];
	const rafs: ((t: number) => void)[] = [];
	const core = new ViewerCore(
		canvas as unknown as HTMLCanvasElement,
		[port as unknown as MessagePort],
		(e) => events.push(e),
		(cb) => rafs.push(cb),
		{ compositor: "webgl2", initialZoom: 1 },
	);
	try {
		core.handle({ type: "resize", w: 800, h: 600, dpr: 2 });
		port.reply({
			t: "opened",
			pageCount: 6,
			sizes: Array.from({ length: 6 }, (_, i) => [i, 612, 792] as [number, number, number]),
			info: { pageCount: 6, encrypted: false, hasForm: false },
		});

		const internal = core as unknown as {
			frameId: number;
			lastFrame: number;
			wantedAt: number;
			uploadPeak: number;
			dirty: boolean;
			cam: { x: number; y: number; zoom: number };
			arrived: { tile: { key: string; page: number; scale: number; x: number; y: number; w: number; h: number; tex: unknown; arrived: boolean; lastUsed: number; lastWanted: number; bakeTag?: string }; pixels: Uint8Array; baked?: boolean }[];
			tiles: Map<string, { key: string; page: number; scale: number; x: number; y: number; w: number; h: number; tex: unknown; arrived: boolean; lastUsed: number; lastWanted: number; bakeTag?: string }>;
			tilesByPage: Map<number, Set<unknown>>;
			pool: { queue: Map<string, { page: number; priority: number; msg: { t: string; scale?: number } }> };
			frame(now: number): void;
			plan(now: number): number[];
			uploadArrived(visible: number[], moving: boolean): void;
			recordFrame(now: number): void;
		};

		// 1. First paint: a single 3 MiB visible base tile uploads immediately on frame 1 even if larger than min/main budget.
		const baseTile = { key: "0:1:0:0", page: 0, scale: 1, x: 0, y: 0, w: 768, h: 1024, tex: null, arrived: true, lastUsed: 0, lastWanted: internal.frameId, bakeTag: "" };
		internal.tiles.set(baseTile.key, baseTile);
		internal.tilesByPage.set(0, new Set([baseTile]));
		internal.arrived.push({ tile: baseTile, pixels: new Uint8Array(768 * 1024 * 4) });
		internal.uploadArrived([0], false);
		assert.ok(baseTile.tex !== null, "first-paint base tile must upload immediately in one frame");

		// 2. Simulate 80 continuous on-time frames with zero uploads:
		//    frame 0 proves the 3 MiB base upload was on time (+1 MiB -> 5 MiB),
		//    and the remaining 79 idle frames must NOT grow budget further (on origin/main it grew to 64 MiB!).
		let t = 1000;
		internal.lastFrame = t;
		for (let i = 0; i < 80; i++) {
			internal.wantedAt = internal.lastFrame;
			internal.dirty = true;
			t += 16.6;
			internal.frame(t);
		}

		// Queue 12 visible 512x512 (1 MiB) arrived tiles at once:
		// - During active motion, capped at <= 4 MiB (initialBytes), NOT 12 MiB.
		internal.uploadPeak = 0;
		const pushBurst = (count: number, prefix: string) => {
			for (let i = 0; i < count; i++) {
				const key = `0:2:${i * 512}:0:${prefix}`;
				const tile = { key, page: 0, scale: 2, x: i * 512, y: 0, w: 512, h: 512, tex: null, arrived: true, lastUsed: 0, lastWanted: internal.frameId, bakeTag: "" };
				internal.tiles.set(key, tile);
				internal.arrived.push({ tile, pixels: new Uint8Array(UPLOAD_TILE_BYTES) });
			}
		};
		pushBurst(12, "b1");
		internal.uploadArrived([0], true);
		assert.equal(
			internal.uploadPeak,
			UPLOAD_WORKER_INITIAL_BYTES,
			`motion burst after 80 idle frames must stay capped at ${UPLOAD_WORKER_INITIAL_BYTES / 1048576} MiB, got ${(internal.uploadPeak / 1048576).toFixed(1)} MiB`,
		);
		assert.equal(internal.arrived.length, 8, `remaining burst tiles must stay paced across later frames, got ${internal.arrived.length} left`);

		// 3. While >= UPLOAD_BACKPRESSURE_TILES arrived tiles are queued, plan() must pause offscreen sharp look-ahead (priority >= 30)
		//    while still planning visible sharp tiles (priority < 15).
		assert.ok(internal.arrived.length >= UPLOAD_BACKPRESSURE_TILES);
		internal.cam = { x: -400, y: 0, zoom: 1.5 };
		internal.plan(t + 500);
		const queuedUnderPressure = [...internal.pool.queue.values()].filter((j) => j.msg.t === "tile");
		assert.ok(queuedUnderPressure.some((j) => j.page === 0 && j.priority >= 10 && j.priority < 15), "visible sharp tiles must still plan under upload backpressure");
		assert.ok(
			queuedUnderPressure.every((j) => j.priority < 30),
			`offscreen sharp look-ahead must pause while arrived uploads back up, got priorities ${JSON.stringify(queuedUnderPressure.map((j) => j.priority))}`,
		);

		// 4. A non-continuous 450ms stall after that 4 MiB upload must back off the next frame's budget to <= 2 MiB.
		internal.wantedAt = t + 10; // non-continuous (wantedAt !== lastFrame)
		t += 450;
		internal.recordFrame(t);
		internal.lastFrame = t;
		internal.uploadPeak = 0;
		internal.uploadArrived([0], false);
		assert.ok(
			internal.uploadPeak <= 2 * UPLOAD_TILE_BYTES,
			`non-continuous 450ms stall must back off budget to <= 2 MiB, got ${(internal.uploadPeak / 1048576).toFixed(1)} MiB`,
		);
	} finally {
		core.dispose();
	}

	// 5. Main-thread compositor (Safari|main|webgl2 where `document` exists) starts paced at 2 MiB/frame.
	const prevDoc = (globalThis as Record<string, unknown>).document;
	(globalThis as Record<string, unknown>).document = {};
	try {
		const { canvas: mainCanvas } = fakeGlCanvas();
		const mainPort = new FakePort();
		const mainCore = new ViewerCore(
			mainCanvas as unknown as HTMLCanvasElement,
			[mainPort as unknown as MessagePort],
			() => {},
			() => {},
			{ compositor: "webgl2", initialZoom: 1 },
		);
		try {
			mainCore.handle({ type: "resize", w: 800, h: 600, dpr: 2 });
			mainPort.reply({
				t: "opened",
				pageCount: 1,
				sizes: [[0, 612, 792]],
				info: { pageCount: 1, encrypted: false, hasForm: false },
			});
			const m = mainCore as unknown as {
				frameId: number;
				uploadPeak: number;
				arrived: { tile: { key: string; page: number; scale: number; x: number; y: number; w: number; h: number; tex: unknown; arrived: boolean; lastUsed: number; lastWanted: number; bakeTag?: string }; pixels: Uint8Array }[];
				tiles: Map<string, unknown>;
				uploadArrived(visible: number[], moving: boolean): void;
			};
			for (let i = 0; i < 6; i++) {
				const key = `0:2:${i * 512}:0:main`;
				const tile = { key, page: 0, scale: 2, x: i * 512, y: 0, w: 512, h: 512, tex: null, arrived: true, lastUsed: 0, lastWanted: m.frameId, bakeTag: "" };
				m.tiles.set(key, tile);
				m.arrived.push({ tile, pixels: new Uint8Array(UPLOAD_TILE_BYTES) });
			}
			m.uploadArrived([0], false);
			assert.equal(m.uploadPeak, UPLOAD_MAIN_INITIAL_BYTES, "main-thread compositor caps initial burst at 2 MiB/frame");
			assert.equal(m.arrived.length, 4);
		} finally {
			mainCore.dispose();
		}
	} finally {
		if (prevDoc === undefined) delete (globalThis as Record<string, unknown>).document;
		else (globalThis as Record<string, unknown>).document = prevDoc;
	}
});

test("UploadPacer adapts vsync on steady 30 Hz displays even while uploading every frame", () => {
	const pacer = new UploadPacer({ mainThread: false });
	// Simulate steady 30 Hz scrolling (33.3 ms frames) with a 1 MiB tile uploaded every frame.
	for (let i = 0; i < 60; i++) {
		pacer.observeFrame(33.3, true);
		pacer.recordUpload(UPLOAD_TILE_BYTES);
	}
	assert.ok(pacer.vsync > 28, `vsync must adapt toward 33.3 ms on 30 Hz displays, got ${pacer.vsync.toFixed(1)} ms`);
	assert.ok(pacer.budget > UPLOAD_TILE_BYTES, `budget must recover above 1 MiB floor once adapted to 30 Hz, got ${pacer.budget}`);
});

test("UploadPacer: one missed vsync on a 60 Hz idle wakeup is not a stall, a real one is lifted by calm frames, and a landed jump may fill the view", () => {
	const main = new UploadPacer({ mainThread: true });
	for (const ms of [26, 33.4]) {
		main.recordUpload(2 * UPLOAD_TILE_BYTES);
		main.observeFrame(ms, false);
		assert.equal(main.budget, UPLOAD_MAIN_INITIAL_BYTES, `${ms} ms from idle must not back off`);
		assert.equal(main.throttled, false);
	}
	// Between frames that follow each other, a missed vsync still counts.
	main.recordUpload(2 * UPLOAD_TILE_BYTES);
	main.observeFrame(33.4, true);
	assert.equal(main.budget, UPLOAD_TILE_BYTES);
	main.recordUpload(0);
	for (let i = 0; i < 29; i++) main.observeFrame(16.7, i % 2 === 0);
	assert.equal(main.throttled, true, "still backed off");
	main.observeFrame(16.7, true);
	assert.equal(main.throttled, false);
	assert.equal(main.budget, UPLOAD_MAIN_INITIAL_BYTES, "back to the starting budget, no further");
	for (let i = 0; i < 100; i++) main.observeFrame(16.7, true);
	assert.equal(main.budget, UPLOAD_MAIN_INITIAL_BYTES);

	assert.equal(main.canUpload(1, UPLOAD_TILE_BYTES, 7 * UPLOAD_TILE_BYTES, false, true), true, "a visible tile of a landed jump");
	assert.equal(main.canUpload(1, UPLOAD_TILE_BYTES, 8 * UPLOAD_TILE_BYTES, false, true), false, "never past the largest budget");
	assert.equal(main.canUpload(2, UPLOAD_TILE_BYTES, 2 * UPLOAD_TILE_BYTES, false, true), false, "look-ahead stays paced");
});
