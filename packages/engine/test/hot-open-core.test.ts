// Behavioral ViewerCore tests using only pre-existing origin/main exports so fail-on-main
// executes real runtime assertions (immediate WebGL2 first paint, tileCache+eager dedup,
// and mandatory offscreen-tile firstTileAt guard) rather than failing on module resolution.
import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";

register(
	`data:text/javascript,${encodeURIComponent(
		"export async function resolve(s, c, n) { try { return await n(s, c); } catch (e) { if (s.startsWith('.') && !s.endsWith('.ts')) return n(s + '.ts', c); throw e; } }",
	)}`,
);

const { ViewerCore } = await import("../src/core.ts");

class FakePort {
	sent: { t: string; id?: number; page?: number; scale?: number; w?: number; h?: number }[] = [];
	onmessage: ((ev: { data: unknown }) => void) | null = null;
	postMessage(m: unknown) {
		this.sent.push(m as FakePort["sent"][number]);
	}
	close() {}
	reply(data: unknown) {
		this.onmessage?.({ data });
	}
}

function fakeGlCanvas() {
	const gl = new Proxy(
		{
			COLOR_BUFFER_BIT: 0x4000,
			TEXTURE_2D: 0x0de1,
			RGBA: 0x1908,
			RGBA8: 0x8058,
			UNSIGNED_BYTE: 0x1401,
			TEXTURE0: 0x84c0,
			TRIANGLE_STRIP: 0x0005,
			ARRAY_BUFFER: 0x8892,
			STATIC_DRAW: 0x88e4,
			FLOAT: 0x1406,
			VERTEX_SHADER: 0x8b31,
			FRAGMENT_SHADER: 0x8b30,
			COMPILE_STATUS: 0x8b81,
			LINK_STATUS: 0x8b82,
			BLEND: 0x0be2,
			SCISSOR_TEST: 0x0c11,
			SRC_ALPHA: 0x0302,
			ONE_MINUS_SRC_ALPHA: 0x0303,
			DST_COLOR: 0x0306,
			ZERO: 0,
			ONE: 1,
			MAX: 0x8008,
			FUNC_ADD: 0x8006,
			UNPACK_ALIGNMENT: 0x0cf5,
			TEXTURE_MIN_FILTER: 0x2801,
			TEXTURE_MAG_FILTER: 0x2800,
			TEXTURE_WRAP_S: 0x2802,
			TEXTURE_WRAP_T: 0x2802,
			CLAMP_TO_EDGE: 0x812f,
			NO_ERROR: 0,
			isContextLost: () => false,
			getError: () => 0,
			getShaderParameter: () => true,
			getProgramParameter: () => true,
			getUniformLocation: () => ({}),
			getAttribLocation: () => 0,
			createShader: () => ({}),
			createProgram: () => ({}),
			createVertexArray: () => ({}),
			createBuffer: () => ({}),
			createTexture: () => ({}),
			createSampler: () => ({}),
			getExtension: () => null,
		} as Record<string, unknown>,
		{
			get(target, key) {
				if (key in target) return target[key as string];
				return () => {};
			},
		},
	);
	return {
		width: 800,
		height: 600,
		addEventListener() {},
		removeEventListener() {},
		getContext(kind: string) {
			return kind === "webgl2" ? gl : null;
		},
	};
}

test("ViewerCore paints immediately on WebGL2 first tile, keeps eager tiles compatible with tileCache, and guards firstTileAt against offscreen tiles", async () => {
	const port0 = new FakePort();
	const port1 = new FakePort();
	const port2 = new FakePort();
	const events: { type: string; page?: number; timing?: { firstTileAt: number; paintedAt: number; cacheHits: number } }[] = [];
	const rafs: ((t: number) => void)[] = [];
	const core = new ViewerCore(
		fakeGlCanvas() as unknown as HTMLCanvasElement,
		[port0 as unknown as MessagePort, port1 as unknown as MessagePort, port2 as unknown as MessagePort],
		(e) => events.push(e as (typeof events)[number]),
		(cb) => rafs.push(cb),
		{ compositor: "webgl2", initialZoom: 0.5 },
	);
	try {
		core.handle({ type: "resize", w: 800, h: 400, dpr: 1 });
		const cachedPuts: number[] = [];
		const internal = core as unknown as {
			cache: { has: () => boolean; get: () => Promise<null>; put: (page: number) => void; queued: boolean; dispose: () => void } | null;
			firstTileAt: number;
			painted: boolean;
		};
		internal.cache = {
			has: () => false,
			get: async () => null,
			put: (page: number) => cachedPuts.push(page),
			queued: false,
			dispose() {},
		};
		const eager = { page: 0, scale: 1, w: 612, h: 792, baked: false, bakeTag: "" };
		port0.reply({
			t: "opened",
			pageCount: 6,
			sizes: Array.from({ length: 6 }, (_, i) => [i, 612, 792] as [number, number, number]),
			info: { pageCount: 6, encrypted: false, hasForm: false },
			eager,
		});
		// Lanes 1 & 2 open so offscreen base tiles dispatch before lane 0's eager-tile finishes.
		port1.reply({ t: "opened", pageCount: 6, sizes: [], info: { pageCount: 6, encrypted: false, hasForm: false } });
		port2.reply({ t: "opened", pageCount: 6, sizes: [], info: { pageCount: 6, encrypted: false, hasForm: false } });
		// Eager tile must prevent dispatching a duplicate page-0 base tile job even when tileCache is set.
		const allSent = [...port0.sent, ...port1.sent, ...port2.sent];
		assert.equal(
			allSent.some((m) => m.t === "tile" && m.page === 0 && m.scale === 1),
			false,
			"must not dispatch duplicate page-0 base tile while eager tile is active with tileCache",
		);
		// Mandatory check: an offscreen tile (page >= 2, outside 400px/0.5 = 800pt viewport) finishing before first paint
		// must NOT stamp firstTileAt or mark painted.
		const offscreenEntry = [port1, port2]
			.map((p) => ({ port: p, job: p.sent.find((m) => m.t === "tile" && (m.page ?? 0) >= 2) }))
			.find((e) => e.job);
		assert.ok(offscreenEntry?.job, `expected an offscreen tile (page >= 2) while lane 0 renders eager page 0; sent=${JSON.stringify(allSent)}`);
		offscreenEntry.port.reply({
			t: "tile",
			id: offscreenEntry.job.id!,
			buf: new ArrayBuffer(offscreenEntry.job.w! * offscreenEntry.job.h! * 4),
			w: offscreenEntry.job.w!,
			h: offscreenEntry.job.h!,
			ms: 5,
			heap: 0,
		});
		assert.equal(internal.firstTileAt, 0, "offscreen tile must not prematurely stamp firstTileAt");
		assert.equal(internal.painted, false);

		// Delivering the slow eager tile (>= 20ms) paints synchronously WITHOUT flushing rafs and queues it into tileCache.
		const rafCountBefore = rafs.length;
		port0.reply({ t: "eager-tile", page: 0, scale: 1, w: 612, h: 792, buf: new ArrayBuffer(612 * 792 * 4), ms: 35, heap: 1000, wasmBytes: 1000, cacheBytes: 0 });
		assert.equal(internal.painted, true, "WebGL2 first tile must paint immediately without waiting an extra rAF");
		assert.equal(events.some((e) => e.type === "painted" && e.page === 0), true);
		assert.deepEqual(cachedPuts, [0], "slow eager tile must still populate tileCache");
		assert.ok(rafs.length >= rafCountBefore);
	} finally {
		core.dispose();
	}
});

test("resumed initialPage excludes 0-pixel touching predecessor page so helper lane prioritizes visible sharp tile", () => {
	const port0 = new FakePort();
	const port1 = new FakePort();
	const rafs: ((t: number) => void)[] = [];
	const core = new ViewerCore(
		fakeGlCanvas() as unknown as HTMLCanvasElement,
		[port0 as unknown as MessagePort, port1 as unknown as MessagePort],
		() => {},
		(cb) => rafs.push(cb),
		{ compositor: "webgl2", initialPage: 2, initialZoom: 2 },
	);
	try {
		core.handle({ type: "resize", w: 1280, h: 860, dpr: 2 });
		port0.reply({
			t: "opened",
			pageCount: 5,
			sizes: Array.from({ length: 5 }, (_, i) => [i, 612, 792] as [number, number, number]),
			info: { pageCount: 5, encrypted: false, hasForm: false },
			eager: { page: 2, scale: 1, w: 612, h: 792, baked: false, bakeTag: "" },
		});
		port1.reply({ t: "opened", pageCount: 5, sizes: [], info: { pageCount: 5, encrypted: false, hasForm: false } });
		const firstHelperTile = port1.sent.find((m) => m.t === "tile");
		assert.ok(firstHelperTile, "expected helper lane 1 to receive a tile");
		assert.equal(firstHelperTile.page, 2, `helper lane 1 must prioritize visible page 2 sharp tile, not 0-pixel touching page 1 (got page ${firstHelperTile.page})`);
	} finally {
		core.dispose();
	}
});

test("high-zoom resumed open in a short viewport keeps the target page visible instead of sitting in the page gap", () => {
	const port0 = new FakePort();
	const events: { type: string; page?: number }[] = [];
	const core = new ViewerCore(
		fakeGlCanvas() as unknown as HTMLCanvasElement,
		[port0 as unknown as MessagePort],
		(e) => events.push(e as { type: string; page?: number }),
		() => {},
		{ compositor: "webgl2", initialPage: 3, initialZoom: 24 },
	);
	try {
		core.handle({ type: "resize", w: 400, h: 240, dpr: 1 });
		port0.reply({
			t: "opened",
			pageCount: 6,
			sizes: Array.from({ length: 6 }, (_, i) => [i, 612, 792] as [number, number, number]),
			info: { pageCount: 6, encrypted: false, hasForm: false },
			eager: { page: 3, scale: 1, w: 612, h: 792, baked: false, bakeTag: "" },
		});
		port0.reply({ t: "eager-tile", page: 3, scale: 1, w: 612, h: 792, buf: new ArrayBuffer(612 * 792 * 4), ms: 5, heap: 1000, wasmBytes: 1000, cacheBytes: 0 });
		assert.equal(events.some((e) => e.type === "painted" && e.page === 3), true, `expected painted(3), got ${JSON.stringify(events)}`);
	} finally {
		core.dispose();
	}
});

test("offscreen eager-tile never stamps firstTileAt or firstTileRasterMs before a visible tile arrives", () => {
	const port0 = new FakePort();
	const events: { type: string; page?: number; timing?: { firstTileAt: number; paintedAt: number; firstTileRasterMs?: number } }[] = [];
	const core = new ViewerCore(
		fakeGlCanvas() as unknown as HTMLCanvasElement,
		[port0 as unknown as MessagePort],
		(e) => events.push(e as (typeof events)[number]),
		() => {},
		{ compositor: "webgl2", initialPage: 3, initialZoom: 1 },
	);
	try {
		core.handle({ type: "resize", w: 800, h: 600, dpr: 1 });
		const internal = core as unknown as { firstTileAt: number; firstTileRasterMs: number; painted: boolean };
		port0.reply({
			t: "opened",
			pageCount: 6,
			sizes: Array.from({ length: 6 }, (_, i) => [i, 612, 792] as [number, number, number]),
			info: { pageCount: 6, encrypted: false, hasForm: false },
			// Deliberately offscreen eager page 0 while camera is at page 3.
			eager: { page: 0, scale: 1, w: 612, h: 792, baked: false, bakeTag: "" },
		});
		port0.reply({ t: "eager-tile", page: 0, scale: 1, w: 612, h: 792, buf: new ArrayBuffer(612 * 792 * 4), ms: 12, heap: 1000, wasmBytes: 1000, cacheBytes: 0 });
		assert.equal(internal.firstTileAt, 0, "offscreen eager tile must not stamp firstTileAt");
		assert.equal(internal.firstTileRasterMs, 0, "offscreen eager tile must not stamp firstTileRasterMs");
		assert.equal(internal.painted, false, "offscreen eager tile must not mark painted");
		const visibleJob = port0.sent.find((m) => m.t === "tile" && m.page === 3);
		assert.ok(visibleJob, "expected visible page 3 tile request");
		port0.reply({
			t: "tile",
			id: visibleJob.id!,
			buf: new ArrayBuffer(visibleJob.w! * visibleJob.h! * 4),
			w: visibleJob.w!,
			h: visibleJob.h!,
			ms: 19,
			heap: 1000,
		});
		assert.ok(internal.firstTileAt > 0, "visible tile must stamp firstTileAt");
		assert.equal(internal.firstTileRasterMs, 19, "visible tile must stamp its own raster duration");
		assert.equal(events.some((e) => e.type === "painted" && e.page === 3), true);
	} finally {
		core.dispose();
	}
});

test("ViewerCore.dispose(true) parks a live WebGL2 compositor at 1x1 and reuses it without recreating context or shaders", () => {
	let getContextCalls = 0;
	let compileCalls = 0;
	let deletedTextures = 0;
	let lostContextCalls = 0;
	const gl = new Proxy(
		{
			COLOR_BUFFER_BIT: 0x4000,
			TEXTURE_2D: 0x0de1,
			RGBA: 0x1908,
			RGBA8: 0x8058,
			UNSIGNED_BYTE: 0x1401,
			TEXTURE0: 0x84c0,
			TRIANGLE_STRIP: 0x0005,
			ARRAY_BUFFER: 0x8892,
			STATIC_DRAW: 0x88e4,
			FLOAT: 0x1406,
			VERTEX_SHADER: 0x8b31,
			FRAGMENT_SHADER: 0x8b30,
			COMPILE_STATUS: 0x8b81,
			LINK_STATUS: 0x8b82,
			BLEND: 0x0be2,
			SCISSOR_TEST: 0x0c11,
			SRC_ALPHA: 0x0302,
			ONE_MINUS_SRC_ALPHA: 0x0303,
			DST_COLOR: 0x0306,
			ZERO: 0,
			ONE: 1,
			MAX: 0x8008,
			FUNC_ADD: 0x8006,
			TEXTURE_MIN_FILTER: 0x2801,
			TEXTURE_MAG_FILTER: 0x2800,
			TEXTURE_WRAP_S: 0x2802,
			TEXTURE_WRAP_T: 0x2802,
			CLAMP_TO_EDGE: 0x812f,
			MAX_TEXTURE_SIZE: 0x0d33,
			MAX_VIEWPORT_DIMS: 0x0d3a,
			isContextLost: () => false,
			getShaderParameter: () => true,
			getProgramParameter: () => true,
			getUniformLocation: () => ({}),
			getAttribLocation: () => 0,
			getParameter: (p: number) => (p === 0x0d3a ? [4096, 4096] : 4096),
			createShader: () => ({}),
			compileShader: () => {
				compileCalls++;
			},
			createProgram: () => ({}),
			createVertexArray: () => ({}),
			createBuffer: () => ({}),
			createTexture: () => ({}),
			deleteTexture: () => {
				deletedTextures++;
			},
			createSampler: () => ({}),
			getExtension: (name: string) =>
				name === "WEBGL_lose_context"
					? {
							loseContext: () => {
								lostContextCalls++;
							},
						}
					: null,
		} as Record<string, unknown>,
		{
			get(target, key) {
				if (key in target) return target[key as string];
				return () => {};
			},
		},
	);
	const canvas = {
		width: 800,
		height: 600,
		addEventListener() {},
		removeEventListener() {},
		getContext(kind: string) {
			if (kind !== "webgl2") return null;
			getContextCalls++;
			return gl;
		},
	};

	const port1 = new FakePort();
	const rafs1: ((t: number) => void)[] = [];
	const events1: { type: string; page?: number }[] = [];
	const core1 = new ViewerCore(
		canvas as unknown as HTMLCanvasElement,
		[port1 as unknown as MessagePort],
		(e) => events1.push(e as { type: string; page?: number }),
		(cb) => rafs1.push(cb),
		{ compositor: "webgl2", initialZoom: 2 },
	);
	core1.handle({ type: "resize", w: 800, h: 600, dpr: 1 });
	port1.reply({ t: "opened", pageCount: 1, sizes: [[0, 612, 792]], info: { pageCount: 1, encrypted: false, hasForm: false }, eager: { page: 0, scale: 1, w: 612, h: 792, baked: false, bakeTag: "" } });
	port1.reply({ t: "eager-tile", page: 0, scale: 1, w: 612, h: 792, buf: new ArrayBuffer(612 * 792 * 4), ms: 4, heap: 1000, wasmBytes: 1000, cacheBytes: 0 });
	while (rafs1.length) rafs1.shift()!(16);
	const sharp512 = port1.sent.find((m) => m.t === "tile" && m.w === 512 && m.h === 512);
	assert.ok(sharp512, "zoom=2 should request at least one 512x512 sharp tile");
	port1.reply({ t: "tile", id: sharp512.id!, buf: new ArrayBuffer(512 * 512 * 4), w: 512, h: 512, ms: 3, heap: 1000 });
	while (rafs1.length) rafs1.shift()!(32);
	assert.equal(events1.some((e) => e.type === "painted" && e.page === 0), true, "core1 should paint page 0");
	assert.equal(getContextCalls, 1);
	assert.equal(compileCalls, 4, "compiles 2 vertex + 2 fragment shaders once");

	const parked = core1.dispose(true);
	assert.ok(parked, "dispose(true) returns live WebGL2 compositor");
	assert.equal(lostContextCalls, 0, "parking must not call loseContext");
	assert.equal(canvas.width, 1, "parking shrinks backbuffer width to 1");
	assert.equal(canvas.height, 1, "parking shrinks backbuffer height to 1");
	assert.ok(deletedTextures >= 2, "parking frees the base tile and trims pooled 512x512 textures so VRAM drops to 0");
	assert.equal(parked.textureBytes, 0);

	const port2 = new FakePort();
	const rafs2: ((t: number) => void)[] = [];
	const events2: { type: string; page?: number }[] = [];
	const core2 = new ViewerCore(
		canvas as unknown as HTMLCanvasElement,
		[port2 as unknown as MessagePort],
		(e) => events2.push(e as { type: string; page?: number }),
		(cb) => rafs2.push(cb),
		{ compositor: "webgl2", initialZoom: 1 },
		false,
		parked,
	);
	try {
		assert.equal(getContextCalls, 1, "reusing parked compositor must not call getContext again");
		assert.equal(compileCalls, 4, "reusing parked compositor must not recompile shaders");
		core2.handle({ type: "resize", w: 640, h: 480, dpr: 1 });
		assert.equal(canvas.width, 640);
		assert.equal(canvas.height, 480);
		port2.reply({ t: "opened", pageCount: 1, sizes: [[0, 612, 792]], info: { pageCount: 1, encrypted: false, hasForm: false }, eager: { page: 0, scale: 1, w: 612, h: 792, baked: false, bakeTag: "" } });
		port2.reply({ t: "eager-tile", page: 0, scale: 1, w: 612, h: 792, buf: new ArrayBuffer(612 * 792 * 4), ms: 5, heap: 1000, wasmBytes: 1000, cacheBytes: 0 });
		while (rafs2.length) rafs2.shift()!(16);
		assert.equal(events2.some((e) => e.type === "painted" && e.page === 0), true);
	} finally {
		core2.dispose();
	}
	assert.equal(lostContextCalls, 1, "final non-parked dispose releases the WebGL2 context");
});
