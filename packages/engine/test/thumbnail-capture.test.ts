import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";
import type { CoreEvent } from "../src/core.ts";
import type { FromRaster, ToRaster } from "../src/protocol.ts";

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

function fake2dCanvas() {
	const ctx = {
		isContextLost: () => false,
		save() {},
		restore() {},
		beginPath() {},
		rect() {},
		clip() {},
		fillRect() {},
		drawImage() {},
		arc() {},
		fill() {},
		globalCompositeOperation: "source-over",
		imageSmoothingEnabled: true,
		imageSmoothingQuality: "low",
		fillStyle: "",
	};
	return {
		width: 800,
		height: 600,
		addEventListener() {},
		getContext(kind: string) {
			return kind === "2d" ? ctx : null;
		},
	};
}

function makeCore(opts: { pageCount?: number; dark?: boolean } = {}) {
	const pageCount = opts.pageCount ?? 6;
	const port = new FakePort();
	const events: CoreEvent[] = [];
	const rafs: ((t: number) => void)[] = [];
	const core = new ViewerCore(
		fake2dCanvas() as unknown as HTMLCanvasElement,
		[port as unknown as MessagePort],
		(ev) => events.push(ev),
		(cb) => rafs.push(cb),
		{ compositor: "canvas2d", dark: opts.dark ?? false },
	);
	core.handle({ type: "resize", w: 800, h: 600, dpr: 1 });
	port.reply({
		t: "opened",
		pageCount,
		sizes: Array.from({ length: pageCount }, (_, i) => [i, 600, 800] as [number, number, number]),
		info: { pageCount, encrypted: false, hasForm: false },
	});
	// Drain startup viewport jobs so the single worker port is idle before each test dispatches thumbnail requests.
	for (let i = 0; i < 64 && port.sent.length; i++) {
		const m = port.sent.shift()!;
		if (m.t === "tile") port.reply({ t: "tile", id: m.id, buf: tilePayload(m.w, m.h), w: m.w, h: m.h, ms: 1, heap: 0 });
		else if (m.t === "text") port.reply({ t: "text", id: m.id, page: m.page, codes: new Uint32Array(0), boxes: new Float32Array(0), links: [], images: new Float32Array(0), scans: 0, size: { w: 600, h: 800 }, widgets: [], ms: 1, heap: 0 });
	}
	const ask = (id: number, request: Record<string, unknown>, timeoutMs = 2000) =>
		new Promise<unknown>((resolve, reject) => {
			const origLen = events.length;
			const deadline = Date.now() + timeoutMs;
			core.command({ type: "request", id, request } as never);
			const check = () => {
				for (let i = origLen; i < events.length; i++) {
					const e = events[i]!;
					if (e.type === "response" && e.id === id) {
						const r = e.result as { error?: string } | undefined;
						if (r && typeof r === "object" && "error" in r && r.error) reject(new Error(r.error));
						else resolve(e.result);
						return;
					}
				}
				if (Date.now() > deadline) {
					reject(new Error(`request ${id} timed out after ${timeoutMs}ms`));
					return;
				}
				setTimeout(check, 0);
			};
			check();
		});
	return { core, port, events, rafs, ask };
}

function tilePayload(w: number, h: number, fill = 0xab) {
	const buf = new ArrayBuffer(w * h * 4);
	new Uint8Array(buf).fill(fill);
	return buf;
}

function fakeTex(id: string) {
	return { id, src: { width: 0, height: 0 } };
}

type InternalCore = {
	gl: {
		kind: "webgl2" | "canvas2d";
		lost: boolean;
		readTextures: (
			tiles: readonly { tex: unknown; x: number; y: number; w: number; h: number }[],
			w: number,
			h: number,
			clear?: readonly [number, number, number],
		) => ArrayBuffer | null;
	};
	cam: { x: number; y: number; zoom: number };
	layout: { x: number; y: number; w: number; h: number }[];
	tiles: Map<string, { key: string; page: number; scale: number; x: number; y: number; w: number; h: number; tex: unknown; arrived: boolean; lastUsed: number; lastWanted: number }>;
	tilesByPage: Map<number, Set<unknown>>;
	tileKey: (page: number, scale: number, x: number, y: number) => string;
	dirt: { bump: (page: number, box: [number, number, number, number] | null) => void };
	pagesIn: (rect: unknown) => number[];
	viewRect: () => unknown;
};

test("thumbnail composites directly from uploaded tiles without dispatching a PDFium raster job", async () => {
	const { core, port, ask } = makeCore();
	const internal = core as unknown as InternalCore;

	const readCalls: { count: number; w: number; h: number; lastX: number; lastY: number }[] = [];
	internal.gl.readTextures = (tiles, w, h) => {
		const last = tiles[tiles.length - 1]!;
		readCalls.push({ count: tiles.length, w, h, lastX: Math.round(last.x + last.w), lastY: Math.round(last.y + last.h) });
		return tilePayload(w, h, 0x42);
	};

	const s = 1.5;
	const pageSet = new Set<unknown>();
	internal.tilesByPage.set(0, pageSet);
	for (const [x, y, tw, th] of [
		[0, 0, 512, 512],
		[512, 0, 388, 512],
		[0, 512, 512, 512],
		[512, 512, 388, 512],
		[0, 1024, 512, 176],
		[512, 1024, 388, 176],
	] as const) {
		const key = internal.tileKey(0, s, x, y);
		const tile = { key, page: 0, scale: s, x, y, w: tw, h: th, tex: fakeTex(key), arrived: false, lastUsed: 1, lastWanted: 1 };
		internal.tiles.set(key, tile);
		pageSet.add(tile);
	}

	port.sent.length = 0;
	const val = (await ask(101, { type: "thumbnail", page: 0, width: 1024 })) as { buf: ArrayBuffer; w: number; h: number };

	assert.equal(port.sent.filter((m) => m.t === "tile").length, 0, "should not re-rasterize in PDFium when full tiles exist");
	assert.deepEqual(readCalls, [{ count: 6, w: 1024, h: 1365, lastX: 1024, lastY: 1365 }]);
	assert.equal(val.w, 1024);
	assert.equal(val.h, 1365);
	assert.equal(new Uint8Array(val.buf)[0], 0x42);
	core.dispose();
});

test("incomplete tile grid falls back to PDFium instead of compositing holes", async () => {
	const { core, port, ask } = makeCore();
	const internal = core as unknown as InternalCore;
	let readCalls = 0;
	internal.gl.readTextures = (_tiles, w, h) => {
		readCalls++;
		return tilePayload(w, h, 0x42);
	};

	const s = 1.5;
	const pageSet = new Set<unknown>();
	internal.tilesByPage.set(0, pageSet);
	for (const [x, y, tw, th] of [
		[0, 0, 512, 512],
		[512, 0, 388, 512],
		[0, 512, 512, 512],
		[512, 512, 388, 512],
		[0, 1024, 512, 176],
	] as const) {
		const key = internal.tileKey(0, s, x, y);
		const tile = { key, page: 0, scale: s, x, y, w: tw, h: th, tex: fakeTex(key), arrived: false, lastUsed: 1, lastWanted: 1 };
		internal.tiles.set(key, tile);
		pageSet.add(tile);
	}

	port.sent.length = 0;
	const pending = ask(150, { type: "thumbnail", page: 0, width: 1024 });
	await new Promise((r) => setTimeout(r, 0));
	assert.equal(readCalls, 0);
	const req = port.sent.find((m) => m.t === "tile" && m.page === 0 && m.w === 1024);
	assert.ok(req && req.t === "tile", "missing tile must fall back to PDFium");
	port.reply({ t: "tile", id: req.id, buf: tilePayload(req.w, req.h, 0x55), w: req.w, h: req.h, ms: 1, heap: 0 });
	const res = (await pending) as { buf: ArrayBuffer };
	assert.equal(new Uint8Array(res.buf)[0], 0x55);
	core.dispose();
});

test("canvas2d dark mode skips baked dark tiles and falls back to PDFium, while webgl2 dark mode still uses raw GPU tiles", async () => {
	const { core, port, ask } = makeCore({ dark: true });
	const internal = core as unknown as InternalCore;
	let calls = 0;
	internal.gl.readTextures = (_tiles, w, h) => {
		calls++;
		return tilePayload(w, h, 0x33);
	};
	const k = internal.tileKey(0, 1, 0, 0);
	const baseTile = { key: k, page: 0, scale: 1, x: 0, y: 0, w: 600, h: 800, tex: fakeTex(k), arrived: false, lastUsed: 1, lastWanted: 1 };
	internal.tiles.set(k, baseTile);
	internal.tilesByPage.set(0, new Set([baseTile]));

	port.sent.length = 0;
	const pending2d = ask(201, { type: "thumbnail", page: 0, width: 600 });
	await new Promise((r) => setTimeout(r, 0));
	assert.equal(calls, 0, "canvas2d dark mode must not read dark-baked tiles");
	const req = port.sent.find((m) => m.t === "tile" && m.page === 0 && m.w === 600);
	assert.ok(req && req.t === "tile");
	port.reply({ t: "tile", id: req.id, buf: tilePayload(600, 800, 0x66), w: 600, h: 800, ms: 1, heap: 0 });
	await pending2d;

	internal.gl.kind = "webgl2";
	const kGl = internal.tileKey(0, 1, 0, 0);
	const glTile = { key: kGl, page: 0, scale: 1, x: 0, y: 0, w: 600, h: 800, tex: fakeTex(kGl), arrived: false, lastUsed: 1, lastWanted: 1 };
	internal.tiles.set(kGl, glTile);
	internal.tilesByPage.set(0, new Set([glTile]));

	port.sent.length = 0;
	const glRes = (await ask(202, { type: "thumbnail", page: 0, width: 600 })) as { buf: ArrayBuffer };
	assert.equal(calls, 1, "webgl2 dark mode should read raw light-mode GPU textures");
	assert.equal(port.sent.filter((m) => m.t === "tile").length, 0);
	assert.equal(new Uint8Array(glRes.buf)[0], 0x33);
	core.dispose();
});

test("PDFium thumbnail fallback caches recent renders, invalidates on edit, and prioritizes visible pages over offscreen pages", async () => {
	const { core, port, ask } = makeCore({ pageCount: 6 });
	const internal = core as unknown as InternalCore;

	// Scroll to page 4 so visible page 4 has a HIGHER index than offscreen page 1 (proving priority 15 beats 601, not just 600 < 604).
	core.command({ type: "scroll-to", fraction: 0.8 } as never);
	for (let i = 0; i < 64 && port.sent.length; i++) {
		const m = port.sent.shift()!;
		if (m.t === "tile") port.reply({ t: "tile", id: m.id, buf: tilePayload(m.w, m.h), w: m.w, h: m.h, ms: 1, heap: 0 });
		else if (m.t === "text") port.reply({ t: "text", id: m.id, page: m.page, codes: new Uint32Array(0), boxes: new Float32Array(0), links: [], images: new Float32Array(0), scans: 0, size: { w: 600, h: 800 }, widgets: [], ms: 1, heap: 0 });
	}
	assert.ok(internal.pagesIn(internal.viewRect()).includes(4), "camera must be positioned on page 4");
	assert.ok(!internal.pagesIn(internal.viewRect()).includes(1), "page 1 must be offscreen");
	internal.tiles.clear();
	internal.tilesByPage.clear();

	// Non-positive or non-finite width returns null immediately without dispatching PDFium work or poisoning thumbCache.
	port.sent.length = 0;
	assert.equal(await ask(298, { type: "thumbnail", page: 4, width: 0 }), null);
	assert.equal(await ask(299, { type: "thumbnail", page: 4, width: Number.NaN }), null);
	assert.equal(port.sent.filter((m) => m.t === "tile").length, 0);

	// Occupy the single worker with offscreen page 5, then queue offscreen page 1 (601) BEFORE visible page 4 (priority 15).
	const p5 = ask(300, { type: "thumbnail", page: 5, width: 600 });
	const p1 = ask(301, { type: "thumbnail", page: 1, width: 600 });
	const p4 = ask(302, { type: "thumbnail", page: 4, width: 600 });
	await new Promise((r) => setTimeout(r, 0));

	const order: number[] = [];
	for (let step = 0; step < 10; step++) {
		while (port.sent.length) {
			const m = port.sent.shift()!;
			if (m.t === "tile") {
				order.push(m.page);
				port.reply({ t: "tile", id: m.id, buf: tilePayload(m.w, m.h, 0x70 + m.page), w: m.w, h: m.h, ms: 1, heap: 0 });
			}
		}
		await new Promise((r) => setTimeout(r, 0));
	}
	const [r5, r1, r4] = (await Promise.all([p5, p1, p4])) as { buf: ArrayBuffer }[];
	assert.deepEqual(order, [5, 4, 1], "visible page 4 (priority 15) must jump ahead of offscreen page 1 (priority 601)");
	assert.equal(new Uint8Array(r5.buf)[0], 0x75);
	assert.equal(new Uint8Array(r1.buf)[0], 0x71);
	assert.equal(new Uint8Array(r4.buf)[0], 0x74);

	// Repeat request for page 4 hits thumbCache with 0 PDFium tile jobs.
	port.sent.length = 0;
	const r4Cached = (await ask(303, { type: "thumbnail", page: 4, width: 600 })) as { buf: ArrayBuffer };
	assert.equal(port.sent.filter((m) => m.t === "tile").length, 0, "repeat request should hit thumbCache");
	assert.equal(new Uint8Array(r4Cached.buf)[0], 0x74);

	// Editing page 4 invalidates its cached thumbnail via dirt.version.
	internal.dirt.bump(4, null);
	port.sent.length = 0;
	const p4Edited = ask(304, { type: "thumbnail", page: 4, width: 600 });
	await new Promise((r) => setTimeout(r, 0));
	const editedReq = port.sent.find((m) => m.t === "tile" && m.page === 4);
	assert.ok(editedReq && editedReq.t === "tile", "edited page must miss thumbCache and re-rasterize");
	port.reply({ t: "tile", id: editedReq.id, buf: tilePayload(600, 800, 0x99), w: 600, h: 800, ms: 1, heap: 0 });
	const r4Edited = (await p4Edited) as { buf: ArrayBuffer };
	assert.equal(new Uint8Array(r4Edited.buf)[0], 0x99);
	core.dispose();
});

test("viewport-snapshot smart hybrid uses full page at fit-width, and switches to viewport composite on mid-page split or zoom", async () => {
	const { core, port, ask } = makeCore({ pageCount: 4 });
	const internal = core as unknown as InternalCore;

	const calls: { count: number; w: number; h: number; clear?: readonly [number, number, number] }[] = [];
	internal.gl.readTextures = (tiles, w, h, clear) => {
		calls.push({ count: tiles.length, w, h, clear });
		return tilePayload(w, h, 0x2a);
	};

	// Populate base (scale 1) tiles for pages 0 and 1.
	for (const p of [0, 1]) {
		const k = internal.tileKey(p, 1, 0, 0);
		const t = { key: k, page: p, scale: 1, x: 0, y: 0, w: 600, h: 800, tex: fakeTex(k), arrived: false, lastUsed: 1, lastWanted: 1 };
		internal.tiles.set(k, t);
		internal.tilesByPage.set(p, new Set([t]));
	}

	// 1. Fit-page view on page 0 (whole page visible) -> smart mode returns full "page" snapshot.
	internal.cam.zoom = 0.75;
	internal.cam.x = internal.layout[0]!.x;
	internal.cam.y = internal.layout[0]!.y;
	port.sent.length = 0;
	calls.length = 0;
	const fullRes = (await ask(401, { type: "viewport-snapshot", maxWidth: 600, mode: "smart" })) as {
		mode: "viewport" | "page";
		pages: number[];
		w: number;
		h: number;
	};
	assert.equal(fullRes.mode, "page");
	assert.deepEqual(fullRes.pages, [0]);
	assert.equal(fullRes.w, 600);
	assert.equal(fullRes.h, 800);
	assert.equal(port.sent.filter((m) => m.t === "tile").length, 0);

	// 2. Mid-page scroll straddling bottom of page 0 and top of page 1 -> smart mode composites BOTH pages as "viewport".
	internal.cam.zoom = 1;
	internal.cam.x = internal.layout[0]!.x;
	internal.cam.y = internal.layout[0]!.y + 500; // bottom 300pt of page 0 + gap + top ~284pt of page 1
	port.sent.length = 0;
	calls.length = 0;
	const splitRes = (await ask(402, { type: "viewport-snapshot", maxWidth: 1024, mode: "smart" })) as {
		mode: "viewport" | "page";
		pages: number[];
		w: number;
		h: number;
	};
	assert.equal(splitRes.mode, "viewport");
	assert.deepEqual(splitRes.pages, [0, 1]);
	assert.equal(calls.length, 1);
	assert.equal(calls[0]!.count, 2, "must composite tiles from both straddled pages");
	assert.deepEqual(calls[0]!.clear, [0.94, 0.94, 0.95], "multi-page split uses subtle gap clear color");
	assert.equal(splitRes.w, 1024, "crops wasted horizontal margins so 100% width goes to PDF pages");
	assert.equal(port.sent.filter((m) => m.t === "tile").length, 0);

	// 3. Zoomed in 2.5x onto a region of page 0 -> smart mode returns cropped "viewport" snapshot.
	internal.cam.zoom = 2.5;
	internal.cam.x = internal.layout[0]!.x + 120;
	internal.cam.y = internal.layout[0]!.y + 200;
	calls.length = 0;
	const zoomRes = (await ask(403, { type: "viewport-snapshot", maxWidth: 1024, mode: "smart" })) as {
		mode: "viewport" | "page";
		pages: number[];
		w: number;
		h: number;
	};
	assert.equal(zoomRes.mode, "viewport");
	assert.deepEqual(zoomRes.pages, [0]);
	assert.equal(calls.length, 1);
	assert.equal(calls[0]!.clear, undefined, "single zoomed page keeps white paper clear");

	// 4. Invalid maxWidth returns null without dispatching work.
	assert.equal(await ask(404, { type: "viewport-snapshot", maxWidth: 0, mode: "smart" }), null);
	assert.equal(await ask(405, { type: "viewport-snapshot", maxWidth: Number.NaN, mode: "viewport" }), null);
	core.dispose();
});

test("viewport-snapshot smart mode in Canvas2D dark mode falls back to PDFium full page while pure viewport mode returns null", async () => {
	const { core, port, ask } = makeCore({ pageCount: 3, dark: true });
	const internal = core as unknown as InternalCore;
	internal.cam.zoom = 1;
	internal.cam.x = internal.layout[0]!.x;
	internal.cam.y = internal.layout[0]!.y + 500;

	let readCalls = 0;
	internal.gl.readTextures = (_tiles, w, h) => {
		readCalls++;
		return tilePayload(w, h, 0x11);
	};

	// Populate complete base tiles for BOTH visible pages 0 and 1 so only the dark Canvas2D guard blocks readTextures.
	for (const p of [0, 1]) {
		const k = internal.tileKey(p, 1, 0, 0);
		const t = { key: k, page: p, scale: 1, x: 0, y: 0, w: 600, h: 800, tex: fakeTex(k), arrived: false, lastUsed: 1, lastWanted: 1 };
		internal.tiles.set(k, t);
		internal.tilesByPage.set(p, new Set([t]));
	}

	// Pure viewport mode cannot read light-mode pixels from dark-baked Canvas2D tiles -> returns null without calling readTextures.
	assert.equal(await ask(410, { type: "viewport-snapshot", maxWidth: 600, mode: "viewport" }), null);
	assert.equal(readCalls, 0);

	// Smart mode falls back cleanly to PDFium for the primary visible page.
	port.sent.length = 0;
	const pending = ask(411, { type: "viewport-snapshot", maxWidth: 600, mode: "smart" });
	await new Promise((r) => setTimeout(r, 0));
	assert.equal(readCalls, 0);
	const req = port.sent.find((m) => m.t === "tile" && m.page === 0);
	assert.ok(req && req.t === "tile");
	port.reply({ t: "tile", id: req.id, buf: tilePayload(req.w, req.h, 0x88), w: req.w, h: req.h, ms: 1, heap: 0 });
	const res = (await pending) as { mode: "viewport" | "page"; pages: number[]; buf: ArrayBuffer };
	assert.equal(res.mode, "page");
	assert.deepEqual(res.pages, [0]);
	assert.equal(new Uint8Array(res.buf)[0], 0x88);
	core.dispose();
});

test("viewport-snapshot rejects partial sharp tile grids without a covering base tile and ignores stale baked keys", async () => {
	const { core, ask } = makeCore({ pageCount: 2 });
	const internal = core as unknown as InternalCore;
	internal.cam.zoom = 2;
	internal.cam.x = internal.layout[0]!.x;
	internal.cam.y = internal.layout[0]!.y;

	let readCalls = 0;
	let lastDrawn: readonly { tex: unknown }[] = [];
	internal.gl.readTextures = (tiles, w, h) => {
		readCalls++;
		lastDrawn = tiles;
		return tilePayload(w, h, 0x51);
	};

	// At zoom 2 on 800x600 viewport, visible page-0 rect is [0..400] x [0..300] pt -> at scale 2, [0..800] x [0..600] px -> 2x2 tiles.
	// Upload only 3 of the 4 visible sharp tiles and NO base tile: must return null instead of compositing a hole.
	const s = 2;
	const pageSet = new Set<unknown>();
	internal.tilesByPage.set(0, pageSet);
	for (const [x, y, tw, th] of [
		[0, 0, 512, 512],
		[512, 0, 512, 512],
		[0, 512, 512, 512],
	] as const) {
		const k = internal.tileKey(0, s, x, y);
		const t = { key: k, page: 0, scale: s, x, y, w: tw, h: th, tex: fakeTex(k), arrived: false, lastUsed: 1, lastWanted: 1 };
		internal.tiles.set(k, t);
		pageSet.add(t);
	}
	// Also inject a stale dark-baked base tile key that does not match tileKey() -> must be ignored.
	const staleBase = { key: "0:1:0:0@1.2|0,0,0|1,1,1", page: 0, scale: 1, x: 0, y: 0, w: 600, h: 800, tex: fakeTex("stale"), arrived: false, lastUsed: 1, lastWanted: 1 };
	pageSet.add(staleBase);

	assert.equal(await ask(420, { type: "viewport-snapshot", maxWidth: 1024, mode: "viewport" }), null);
	assert.equal(readCalls, 0, "incomplete sharp grid with only stale base tile must not composite holes");

	// Adding the 4th visible sharp tile completes coverage -> succeeds without needing a base tile.
	const k4 = internal.tileKey(0, s, 512, 512);
	const t4 = { key: k4, page: 0, scale: s, x: 512, y: 512, w: 512, h: 512, tex: fakeTex(k4), arrived: false, lastUsed: 1, lastWanted: 1 };
	internal.tiles.set(k4, t4);
	pageSet.add(t4);

	const res = (await ask(421, { type: "viewport-snapshot", maxWidth: 1024, mode: "viewport" })) as { mode: "viewport"; w: number; h: number };
	assert.equal(res.mode, "viewport");
	assert.equal(readCalls, 1);
	assert.equal(lastDrawn.length, 4, "stale baked base tile must be excluded from drawn tiles");
	assert.ok(!lastDrawn.some((t) => t.tex === staleBase.tex), "stale baked texture must never be passed to readTextures");

	// Huge maxWidth is clamped safely to <= 4096.
	const clamped = (await ask(422, { type: "viewport-snapshot", maxWidth: Number.MAX_VALUE, mode: "viewport" })) as { w: number; h: number };
	assert.ok(clamped.w <= 4096 && clamped.h <= 6144);
	core.dispose();
});
