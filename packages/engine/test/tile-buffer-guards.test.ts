// A tile buffer shorter than tile.w * tile.h * 4 must never reach the compositor: the 2D upload
// builds `new Uint8ClampedArray(buffer, offset, w * h * 4)`, which throws a RangeError
// ("Length out of range of buffer" in WebKit) and takes the compositor worker down.
import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";
import type { FromRaster, ToRaster } from "../src/protocol.ts";

register(
	`data:text/javascript,${encodeURIComponent(
		"export async function resolve(s, c, n) { try { return await n(s, c); } catch (e) { if (s.startsWith('.') && !s.endsWith('.ts')) return n(s + '.ts', c); throw e; } }",
	)}`,
);
const { Canvas2DCompositor } = await import("../src/canvas2d.ts");
const { ViewerCore } = await import("../src/core.ts");
const { TileCache } = await import("../src/tile-cache.ts");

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

function installFake2d() {
	class FakeImageData {
		data: Uint8ClampedArray;
		width: number;
		height: number;
		constructor(data: Uint8ClampedArray, width: number, height: number) {
			this.data = data;
			this.width = width;
			this.height = height;
		}
	}
	const ctx = new Proxy({ isContextLost: () => false, getImageData: (_x: number, _y: number, w: number, h: number) => new FakeImageData(new Uint8ClampedArray(w * h * 4), w, h) } as Record<string, unknown>, {
		get: (t, k) => (k in t ? t[k as string] : () => {}),
		set: () => true,
	});
	class FakeOffscreenCanvas extends EventTarget {
		width: number;
		height: number;
		constructor(width: number, height: number) {
			super();
			this.width = width;
			this.height = height;
		}
		getContext(kind: string) {
			return kind === "2d" ? ctx : null;
		}
	}
	const g = globalThis as Record<string, unknown>;
	const prev = { OffscreenCanvas: g.OffscreenCanvas, ImageData: g.ImageData };
	g.OffscreenCanvas = FakeOffscreenCanvas;
	g.ImageData = FakeImageData;
	return {
		FakeOffscreenCanvas,
		restore() {
			for (const [k, v] of Object.entries(prev)) {
				if (v === undefined) delete g[k];
				else g[k] = v;
			}
		},
	};
}

type Tile = { key: string; page: number; scale: number; x: number; y: number; w: number; h: number; tex: unknown; arrived: boolean; failed?: boolean; lastUsed: number; lastWanted: number; bakeTag?: string };
type Internal = {
	tiles: Map<string, Tile>;
	tilesByPage: Map<number, Set<Tile>>;
	arrived: { tile: Tile; pixels: Uint8Array }[];
	frameId: number;
	dirty: boolean;
	pool: unknown;
	bakeTag(): string;
	frame(now: number): void;
	dropTile(tile: Tile): void;
};

function openCanvas2dCore(eager?: { page: number; scale: number; w: number; h: number }) {
	const env = installFake2d();
	const port = new FakePort();
	const core = new ViewerCore(new env.FakeOffscreenCanvas(800, 600) as unknown as OffscreenCanvas, [port as unknown as MessagePort], () => {}, () => {}, { compositor: "canvas2d", initialZoom: 1 });
	const internal = core as unknown as Internal;
	core.handle({ type: "resize", w: 800, h: 600, dpr: 1 });
	port.reply({
		t: "opened",
		pageCount: 2,
		sizes: [
			[0, 612, 792],
			[1, 612, 792],
		],
		info: { pageCount: 2, encrypted: false, hasForm: false },
		...(eager && { eager: { ...eager, baked: true, bakeTag: internal.bakeTag() } }),
	} as FromRaster);
	return {
		port,
		internal,
		dispose() {
			core.dispose();
			env.restore();
		},
	};
}

let clock = 1000;
/** one frame, as the next rAF would run it */
function tick(internal: Internal) {
	internal.dirty = true;
	internal.frame((clock += 100));
}

/** the pool holds a fresh job for this tile, at the tile's own size */
function queuedTile(internal: Internal, tile: Tile) {
	const queue = (internal.pool as unknown as { queue: Map<string, { msg: { w: number; h: number } }> }).queue;
	const job = queue.get(tile.key);
	return !!job && job.msg.w === tile.w && job.msg.h === tile.h;
}

/** every tile the compositor holds has pixels for exactly its own size */
function assertUploadsFit(internal: Internal) {
	for (const { tile, pixels } of internal.arrived) assert.equal(pixels.byteLength, tile.w * tile.h * 4, `arrived pixels must fill tile ${tile.key}`);
	for (const tile of internal.tiles.values()) if (tile.tex) assert.deepEqual([(tile.tex as { w: number }).w, (tile.tex as { h: number }).h], [tile.w, tile.h]);
}

test("eager tile rendered at a size other than the reserved tile is dropped and re-requested instead of crashing the 2D upload", () => {
	const { port, internal, dispose } = openCanvas2dCore({ page: 0, scale: 1, w: 612, h: 792 });
	try {
		const reserved = [...internal.tiles.values()].find((t) => t.page === 0 && t.scale === 1)!;
		assert.deepEqual([reserved.w, reserved.h], [612, 792]);
		const w = 306;
		const h = 396;
		assert.doesNotThrow(() => {
			port.reply({ t: "eager-tile", page: 0, scale: 1, w, h, buf: new ArrayBuffer(w * h * 4), baked: true, bakeTag: internal.bakeTag(), ms: 30, heap: 0 } as FromRaster);
			tick(internal);
		});
		assertUploadsFit(internal);
		assert.equal(reserved.tex, null, "the mismatched eager pixels must never become the page-0 texture");
		assert.ok(
			port.sent.some((m) => m.t === "tile" && m.page === 0 && m.scale === 1 && m.w === 612 && m.h === 792) || queuedTile(internal, reserved),
			"page 0 must be rendered again at its own size",
		);
	} finally {
		dispose();
	}
});

test("eager tile whose buffer is shorter than its declared size is dropped", () => {
	const { port, internal, dispose } = openCanvas2dCore({ page: 0, scale: 1, w: 612, h: 792 });
	try {
		assert.doesNotThrow(() => {
			port.reply({ t: "eager-tile", page: 0, scale: 1, w: 612, h: 792, buf: new ArrayBuffer(612 * 4 * 10), baked: true, bakeTag: internal.bakeTag(), ms: 30, heap: 0 } as FromRaster);
			tick(internal);
		});
		assertUploadsFit(internal);
	} finally {
		dispose();
	}
});

test("tile result landing on a tile remade at another size under the same key is dropped and the new tile re-requested", () => {
	const { port, internal, dispose } = openCanvas2dCore();
	try {
		tick(internal);
		const job = port.sent.find((m): m is Extract<ToRaster, { t: "tile" }> => m.t === "tile" && m.page === 0)!;
		assert.ok(job, "page 0 base tile requested");
		const old = [...internal.tiles.values()].find((t) => t.page === 0 && t.scale === job.scale && t.x === job.x && t.y === job.y)!;
		// The pool answers the first request for a key; the tile under that key now is a different size.
		internal.dropTile(old);
		const remade: Tile = { ...old, w: old.w + 64, h: old.h + 64, tex: null, arrived: false, lastWanted: internal.frameId };
		internal.tiles.set(remade.key, remade);
		internal.tilesByPage.get(0)!.add(remade);
		port.sent.length = 0;
		assert.doesNotThrow(() => {
			port.reply({ t: "tile", id: job.id, w: job.w, h: job.h, buf: new ArrayBuffer(job.w * job.h * 4), baked: true, ms: 5, heap: 0 } as FromRaster);
			tick(internal);
		});
		assertUploadsFit(internal);
		assert.equal(remade.tex, null, "the old-size pixels must not land on the remade tile");
		assert.ok(queuedTile(internal, remade), "the remade tile is rendered at its own size");
	} finally {
		dispose();
	}
});

test("tile result with a short buffer marks the tile failed instead of crashing the compositor", () => {
	const { port, internal, dispose } = openCanvas2dCore();
	try {
		tick(internal);
		const job = port.sent.find((m): m is Extract<ToRaster, { t: "tile" }> => m.t === "tile" && m.page === 0)!;
		assert.doesNotThrow(() => {
			port.reply({ t: "tile", id: job.id, w: job.w, h: job.h, buf: new ArrayBuffer(16), baked: true, ms: 5, heap: 0 } as FromRaster);
			tick(internal);
		});
		assertUploadsFit(internal);
		const tile = [...internal.tiles.values()].find((t) => t.page === 0 && t.scale === job.scale && t.x === job.x && t.y === job.y);
		assert.equal(tile?.failed, true);
	} finally {
		dispose();
	}
});

test("compositors refuse a buffer shorter than w x h instead of throwing", () => {
	const env = installFake2d();
	try {
		const comp = new Canvas2DCompositor(new env.FakeOffscreenCanvas(64, 64) as unknown as OffscreenCanvas, true);
		assert.equal(comp.upload(new Uint8Array(16 * 16 * 4 - 4), 16, 16, 1, true), null);
		assert.equal(comp.textureBytes, 0);
		assert.ok(comp.upload(new Uint8Array(16 * 16 * 4), 16, 16, 1, true));
		comp.dispose();
	} finally {
		env.restore();
	}
});

test("TileCache never queues pixels that do not fill w x h (encoding them would throw and switch the cache off)", () => {
	const cache = new TileCache("doc", 1024 * 1024);
	const queue = (cache as unknown as { queue: unknown[] }).queue;
	cache.put(0, 1, new Uint8Array(8 * 8 * 4 - 1), 8, 8);
	cache.put(1, 1, new Uint8Array(0), 8, 8);
	assert.equal(queue.length, 0);
	cache.put(2, 1, new Uint8Array(8 * 8 * 4), 8, 8);
	assert.equal(queue.length, 1);
	cache.dispose();
});
