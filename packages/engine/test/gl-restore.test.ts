import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";
import type { CoreEvent } from "../src/core.ts";
import { GLCompositor } from "../src/gl.ts";

// src/ imports without extensions (bundler style); resolve them for Node.
register(
	`data:text/javascript,${encodeURIComponent(
		"export async function resolve(s, c, n) { try { return await n(s, c); } catch (e) { if (s.startsWith('.') && !s.endsWith('.ts')) return n(s + '.ts', c); throw e; } }",
	)}`,
);
const { ViewerCore } = await import("../src/core.ts");

function fakeCanvas(state: { compiles: boolean; log: string | null }) {
	const gl = new Proxy(
		{
			getShaderParameter: () => state.compiles,
			getProgramParameter: () => true,
			getShaderInfoLog: () => state.log,
			isContextLost: () => false,
			createVertexArray: () => ({}),
			createBuffer: () => ({}),
			createShader: () => ({}),
			createProgram: () => ({}),
			getUniformLocation: () => ({}),
			getAttribLocation: () => 0,
		} as Record<string, unknown>,
		{ get: (t, k) => (k in t ? t[k as string] : () => {}) },
	);
	return Object.assign(new EventTarget(), {
		width: 0,
		height: 0,
		getContext: () => gl,
	}) as unknown as OffscreenCanvas;
}

test("a restored context whose shaders fail to compile reports another loss instead of throwing", () => {
	const state = { compiles: true, log: "" as string | null };
	const canvas = fakeCanvas(state);
	const gl = new GLCompositor(canvas);
	const causes: unknown[] = [];
	let restored = 0;
	gl.onLost = (cause) => causes.push(cause);
	gl.onRestored = () => restored++;

	canvas.dispatchEvent(new Event("webglcontextlost", { cancelable: true }));
	state.compiles = false;
	assert.doesNotThrow(() =>
		canvas.dispatchEvent(new Event("webglcontextrestored")),
	);

	assert.equal(restored, 0);
	assert.equal(gl.lost, true);
	assert.equal(causes.length, 2);
	assert.equal(causes[0], undefined);
	assert.equal(
		(causes[1] as Error).message,
		"lector-engine: shader failed to compile",
	);
	gl.dispose();
});

test("a restored context that rebuilds reports restored", () => {
	const canvas = fakeCanvas({ compiles: true, log: null });
	const gl = new GLCompositor(canvas);
	let restored = 0;
	gl.onRestored = () => restored++;
	canvas.dispatchEvent(new Event("webglcontextlost", { cancelable: true }));
	canvas.dispatchEvent(new Event("webglcontextrestored"));
	assert.equal(restored, 1);
	assert.equal(gl.lost, false);
	gl.dispose();
});

test("shader errors carry the driver's info log when it has one", () => {
	assert.throws(
		() =>
			new GLCompositor(
				fakeCanvas({ compiles: false, log: "ERROR: 0:3: syntax error\n" }),
			),
		{
			message:
				"lector-engine: shader failed to compile: ERROR: 0:3: syntax error",
		},
	);
});

test("GLCompositor pools 512x512 textures, tracks pooled VRAM, prevents double-free, resets state on restore, and cleans up failed shader batches", () => {
	let createdTex = 0;
	let deletedTex = 0;
	let texStorageCalls = 0;
	let createdProgs = 0;
	let deletedProgs = 0;
	let createdShaders = 0;
	let deletedShaders = 0;
	let blendEnables = 0;
	let compiles = true;
	const gl = new Proxy(
		{
			BLEND: 0x0be2,
			SRC_ALPHA: 0x0302,
			ONE_MINUS_SRC_ALPHA: 0x0303,
			DST_COLOR: 0x0306,
			ZERO: 0,
			TEXTURE_2D: 0x0de1,
			RGBA8: 0x8058,
			RGBA: 0x1908,
			UNSIGNED_BYTE: 0x1401,
			getShaderParameter: () => compiles,
			getProgramParameter: () => true,
			getShaderInfoLog: () => "",
			isContextLost: () => false,
			createVertexArray: () => ({}),
			createBuffer: () => ({}),
			createShader: () => ({ id: ++createdShaders }),
			deleteShader: () => { deletedShaders++; },
			createProgram: () => ({ id: ++createdProgs }),
			deleteProgram: () => { deletedProgs++; },
			createTexture: () => ({ id: ++createdTex }),
			deleteTexture: () => { deletedTex++; },
			texStorage2D: () => { texStorageCalls++; },
			enable: (cap: number) => { if (cap === 0x0be2) blendEnables++; },
			getUniformLocation: () => ({}),
			getAttribLocation: () => 0,
		} as Record<string, unknown>,
		{ get: (t, k) => (k in t ? t[k as string] : () => {}) },
	);
	const canvas = Object.assign(new EventTarget(), { width: 0, height: 0, getContext: () => gl }) as unknown as OffscreenCanvas;
	const comp = new GLCompositor(canvas);
	const px512 = new Uint8Array(512 * 512 * 4);
	const t1 = comp.upload(px512, 512, 512);
	assert.equal(createdTex, 1);
	assert.equal(texStorageCalls, 1);
	assert.equal(comp.textureBytes, 512 * 512 * 4);

	// Free parks 512x512 in pool; textureBytes still reflects live GPU VRAM; double-free is ignored.
	comp.free(t1, 512, 512);
	comp.free(t1, 512, 512);
	assert.equal(deletedTex, 0);
	assert.equal(comp.textureBytes, 512 * 512 * 4);

	// Reuse skips createTexture and texStorage2D.
	const t2 = comp.upload(px512, 512, 512);
	assert.equal(t2, t1);
	assert.equal(createdTex, 1);
	assert.equal(texStorageCalls, 1);
	assert.equal(comp.textureBytes, 512 * 512 * 4);

	// Non-512 texture is deleted immediately on free.
	const tSmall = comp.upload(new Uint8Array(64 * 64 * 4), 64, 64);
	comp.free(tSmall, 64, 64);
	assert.equal(deletedTex, 1);

	// trim() actually deletes pooled textures and drops textureBytes.
	comp.free(t2, 512, 512);
	comp.trim();
	assert.equal(deletedTex, 2);
	assert.equal(comp.textureBytes, 0);

	// Restore resets cached blend state so blending is re-enabled on next solid draw.
	comp.drawRect(0, 0, 10, 10, [1, 0, 0, 0.5], "alpha");
	const beforeRestoreBlends = blendEnables;
	canvas.dispatchEvent(new Event("webglcontextlost", { cancelable: true }));
	canvas.dispatchEvent(new Event("webglcontextrestored"));
	comp.drawRect(0, 0, 10, 10, [1, 0, 0, 0.5], "alpha");
	assert.ok(blendEnables > beforeRestoreBlends, "blend state reset after context restore");

	// Failed shader rebuild cleans up every created shader and program in the batch.
	const progsBeforeFail = createdProgs;
	const delProgsBeforeFail = deletedProgs;
	const shadersBeforeFail = createdShaders;
	const delShadersBeforeFail = deletedShaders;
	compiles = false;
	canvas.dispatchEvent(new Event("webglcontextlost", { cancelable: true }));
	canvas.dispatchEvent(new Event("webglcontextrestored"));
	assert.equal(deletedProgs - delProgsBeforeFail, createdProgs - progsBeforeFail, "all failed programs deleted");
	assert.equal(deletedShaders - delShadersBeforeFail, createdShaders - shadersBeforeFail, "all failed shaders deleted");
	comp.dispose();
});

test("ViewerCore.swapCanvas still switches to Canvas 2D and emits compositor when the old WebGL dispose throws", () => {
	let prevGl: GLCompositor | null = null;
	const throwingGl = new Proxy(
		{
			getShaderParameter: () => true,
			getProgramParameter: () => true,
			getShaderInfoLog: () => "",
			isContextLost: () => false,
			createVertexArray: () => ({}),
			createBuffer: () => ({}),
			createShader: () => ({}),
			createProgram: () => ({}),
			getUniformLocation: () => ({}),
			getAttribLocation: () => 0,
			deleteProgram: () => {
				prevGl?.onLost();
				prevGl?.onRestored();
				throw new Error("GPU process died during teardown");
			},
		} as Record<string, unknown>,
		{ get: (t, k) => (k in t ? t[k as string] : () => {}) },
	);
	const oldCanvas = Object.assign(new EventTarget(), {
		width: 400,
		height: 300,
		getContext: (kind: string) => (kind === "webgl2" ? throwingGl : null),
	}) as unknown as OffscreenCanvas;
	const ctx2d = new Proxy(
		{ isContextLost: () => false } as Record<string, unknown>,
		{ get: (t, k) => (k in t ? t[k as string] : () => {}) },
	);
	const freshCanvas = Object.assign(new EventTarget(), {
		width: 400,
		height: 300,
		getContext: (kind: string) => (kind === "2d" ? ctx2d : null),
	}) as unknown as OffscreenCanvas;

	const ch = new MessageChannel();
	const events: CoreEvent[] = [];
	const core = new ViewerCore(oldCanvas, [ch.port1], (e) => events.push(e), () => {}, { compositor: "webgl2" });
	prevGl = (core as unknown as { gl: GLCompositor }).gl;
	try {
		assert.doesNotThrow(() => core.swapCanvas(freshCanvas));
		assert.deepEqual(events, [{ type: "compositor", kind: "canvas2d", reason: "context-lost" }]);
		// Even direct callback invocations on the disposed compositor must stay silent.
		prevGl.onLost();
		prevGl.onRestored();
		assert.deepEqual(events, [{ type: "compositor", kind: "canvas2d", reason: "context-lost" }]);
	} finally {
		core.dispose();
		ch.port2.close();
	}
});

test("GLCompositor respects custom tilePoolMax (8 MiB on low-memory budgets instead of 32 MiB)", () => {
	let deletedTex = 0;
	const gl = new Proxy(
		{
			getShaderParameter: () => true,
			getProgramParameter: () => true,
			getShaderInfoLog: () => "",
			isContextLost: () => false,
			createVertexArray: () => ({}),
			createBuffer: () => ({}),
			createShader: () => ({}),
			createProgram: () => ({}),
			getUniformLocation: () => ({}),
			getAttribLocation: () => 0,
			createTexture: () => ({}),
			deleteTexture: () => {
				deletedTex++;
			},
		} as Record<string, unknown>,
		{ get: (t, k) => (k in t ? t[k as string] : () => {}) },
	);
	const canvas = Object.assign(new EventTarget(), {
		width: 0,
		height: 0,
		getContext: () => gl,
	}) as unknown as OffscreenCanvas;
	const comp = new GLCompositor(canvas, 8);
	const tile = new Uint8Array(512 * 512 * 4);
	const textures: unknown[] = [];
	for (let i = 0; i < 12; i++) textures.push(comp.upload(tile, 512, 512));
	assert.equal(comp.textureBytes, 12 * 1024 * 1024);
	for (const tex of textures) comp.free(tex, 512, 512);
	// Only 8 textures stay pooled (8 MiB); the other 4 are deleted immediately.
	assert.equal(comp.textureBytes, 8 * 1024 * 1024);
	assert.equal(deletedTex, 4);
	comp.dispose();
});

test("ViewerCore wires low-memory textureBudgetMB (<= 128) to GLCompositor tilePoolMax=8 and stops offscreen baseTile thrash when zoomed out", () => {
	let deletedTex = 0;
	const gl = new Proxy(
		{
			getShaderParameter: () => true,
			getProgramParameter: () => true,
			getShaderInfoLog: () => "",
			isContextLost: () => false,
			createVertexArray: () => ({}),
			createBuffer: () => ({}),
			createShader: () => ({}),
			createProgram: () => ({}),
			getUniformLocation: () => ({}),
			getAttribLocation: () => 0,
			createTexture: () => ({}),
			deleteTexture: () => {
				deletedTex++;
			},
		} as Record<string, unknown>,
		{ get: (t, k) => (k in t ? t[k as string] : () => {}) },
	);
	const canvas = Object.assign(new EventTarget(), {
		width: 800,
		height: 1200,
		getContext: (kind: string) => (kind === "webgl2" ? gl : null),
	}) as unknown as OffscreenCanvas;

	const sent: Record<string, unknown>[] = [];
	const port = {
		onmessage: null as ((ev: { data: unknown }) => void) | null,
		postMessage(msg: Record<string, unknown>) {
			sent.push(msg);
		},
		close() {},
	};
	const rafs: ((t: number) => void)[] = [];
	const core = new ViewerCore(
		canvas,
		[port as unknown as MessagePort],
		() => {},
		(cb) => rafs.push(cb),
		{ compositor: "webgl2", textureBudgetMB: 12, initialZoom: 0.1, initialPage: 30 },
	);
	try {
		// 1. Verify ViewerCore wired tilePoolMax = 8 into GLCompositor for textureBudgetMB <= 128.
		const comp = (core as unknown as { gl: GLCompositor }).gl;
		const tileBuf = new Uint8Array(512 * 512 * 4);
		const poolTestTex: unknown[] = [];
		for (let i = 0; i < 10; i++) poolTestTex.push(comp.upload(tileBuf, 512, 512));
		for (const tex of poolTestTex) comp.free(tex, 512, 512);
		assert.equal(comp.textureBytes, 8 * 1024 * 1024, "ViewerCore must cap GLCompositor tile pool to 8 MiB when textureBudgetMB <= 128");
		assert.equal(deletedTex, 2);
		comp.trim();

		// 2. Open a 60-page 960x540 deck zoomed out to minZoom (0.1) under a 12 MiB budget (~2.07 MB per base tile).
		// Visible pages fit, while near+pad offscreen base tiles (~40 pages = ~83 MB) exceed the 12 MiB budget.
		core.handle({ type: "resize", w: 400, h: 780, dpr: 1 });
		port.onmessage?.({
			data: {
				t: "opened",
				pageCount: 60,
				sizes: Array.from({ length: 60 }, (_, i) => [i, 960, 540] as [number, number, number]),
				info: { pageCount: 60, encrypted: false, hasForm: false },
			},
		});

		// Pump frames & complete every worker job; without the baseRoomAhead guard on offscreen baseTile,
		// evicted offscreen pages get re-requested endlessly every frame while idle.
		const replyJob = (job: Record<string, unknown>) => {
			if (job.t === "tile") {
				const w = job.w as number;
				const h = job.h as number;
				port.onmessage?.({ data: { t: "tile", id: job.id, buf: new ArrayBuffer(w * h * 4), w, h, ms: 2, heap: 0 } });
			} else if (job.t === "text") {
				port.onmessage?.({ data: { t: "text", id: job.id, codes: new Uint32Array(0), boxes: new Float32Array(0), size: { w: 960, h: 540 }, links: [], images: [], ms: 1, heap: 0 } });
			} else if (job.t === "outline") {
				port.onmessage?.({ data: { t: "outline", id: job.id, items: [], heap: 0 } });
			} else if (job.t === "annots") {
				port.onmessage?.({ data: { t: "annots", id: job.id, annots: [], heap: 0 } });
			} else if (job.t === "images") {
				port.onmessage?.({ data: { t: "images", id: job.id, images: [], heap: 0 } });
			} else if (job.t === "figures") {
				port.onmessage?.({ data: { t: "figures", id: job.id, figures: [], heap: 0 } });
			}
		};
		let t = 16;
		let totalTileJobs = 0;
		for (let iter = 0; iter < 80; iter++) {
			while (rafs.length > 0) rafs.shift()!(t);
			t += 16;
			const pending = sent.splice(0);
			if (pending.length === 0 && rafs.length === 0) break;
			for (const job of pending) {
				if (job.t === "tile") totalTileJobs++;
				replyJob(job);
			}
		}
		// Must actually render visible base tiles and settle cleanly (0 pending rAFs, bounded finite requests).
		assert.ok(totalTileJobs > 0, "must render visible base tiles");
		assert.ok(comp.textureBytes > 0, "must upload rendered textures");
		assert.equal(rafs.length, 0, "idle zoomed-out viewer must stop scheduling frames once visible base tiles finish");
		assert.ok(totalTileJobs < 60, `expected bounded finite base tile requests, got ${totalTileJobs}`);
	} finally {
		core.dispose();
	}
});

test("ViewerCore keeps requesting offscreen base look-ahead tiles while scrolling after cache fills with old evictable tiles", () => {
	const gl = new Proxy(
		{
			getShaderParameter: () => true,
			getProgramParameter: () => true,
			getShaderInfoLog: () => "",
			isContextLost: () => false,
			createVertexArray: () => ({}),
			createBuffer: () => ({}),
			createShader: () => ({}),
			createProgram: () => ({}),
			getUniformLocation: () => ({}),
			getAttribLocation: () => 0,
			createTexture: () => ({}),
			deleteTexture: () => {},
		} as Record<string, unknown>,
		{ get: (t, k) => (k in t ? t[k as string] : () => {}) },
	);
	const canvas = Object.assign(new EventTarget(), {
		width: 800,
		height: 1000,
		getContext: (kind: string) => (kind === "webgl2" ? gl : null),
	}) as unknown as OffscreenCanvas;

	const sent: Record<string, unknown>[] = [];
	const port = {
		onmessage: null as ((ev: { data: unknown }) => void) | null,
		postMessage(msg: Record<string, unknown>) {
			sent.push(msg);
		},
		close() {},
	};
	const rafs: ((t: number) => void)[] = [];
	// 48 MiB explicit low-memory budget (~1.85 MiB per Letter base tile): scrolling past 26 pages
	// triggers eviction down to <= 85% (40.8 MiB -> 22 tiles = 40.66 MiB), landing in the sticky 80%..85%
	// band where total textureBytes exceeds 80% (38.4 MiB) even though most tiles are old and evictable.
	const core = new ViewerCore(
		canvas,
		[port as unknown as MessagePort],
		() => {},
		(cb) => rafs.push(cb),
		{ compositor: "webgl2", textureBudgetMB: 48, initialZoom: 1, initialPage: 0 },
	);
	try {
		const comp = (core as unknown as { gl: GLCompositor }).gl;
		core.handle({ type: "resize", w: 650, h: 800, dpr: 1 });
		port.onmessage?.({
			data: {
				t: "opened",
				pageCount: 50,
				sizes: Array.from({ length: 50 }, (_, i) => [i, 612, 792] as [number, number, number]),
				info: { pageCount: 50, encrypted: false, hasForm: false },
			},
		});

		const replyJob = (job: Record<string, unknown>) => {
			if (job.t === "tile") {
				const w = job.w as number;
				const h = job.h as number;
				port.onmessage?.({ data: { t: "tile", id: job.id, buf: new ArrayBuffer(w * h * 4), w, h, ms: 2, heap: 0 } });
			} else if (job.t === "text") {
				port.onmessage?.({ data: { t: "text", id: job.id, codes: new Uint32Array(0), boxes: new Float32Array(0), size: { w: 612, h: 792 }, links: [], images: [], ms: 1, heap: 0 } });
			} else if (job.t === "outline") {
				port.onmessage?.({ data: { t: "outline", id: job.id, items: [], heap: 0 } });
			} else if (job.t === "annots") {
				port.onmessage?.({ data: { t: "annots", id: job.id, annots: [], heap: 0 } });
			} else if (job.t === "images") {
				port.onmessage?.({ data: { t: "images", id: job.id, images: [], heap: 0 } });
			} else if (job.t === "figures") {
				port.onmessage?.({ data: { t: "figures", id: job.id, figures: [], heap: 0 } });
			}
		};
		let t = 16;
		const pump = (steps = 25) => {
			const requestedPages = new Set<number>();
			for (let iter = 0; iter < steps; iter++) {
				while (rafs.length > 0) rafs.shift()!(t);
				t += 16;
				const pending = sent.splice(0);
				if (pending.length === 0 && rafs.length === 0) break;
				for (const job of pending) {
					if (job.t === "tile") requestedPages.add(job.page as number);
					replyJob(job);
				}
			}
			return requestedPages;
		};

		// Scroll down page-by-page across pages 0..28 so the 48 MiB cache fills and evicts into the 80%..85% band.
		pump(25);
		for (let p = 1; p <= 28; p++) {
			core.command({ type: "scroll-by", dx: 0, dy: 804 });
			pump(25);
		}
		assert.ok(
			comp.textureBytes >= 48 * 1024 * 1024 * 0.8,
			`expected cache >= 80% full before testing scroll look-ahead, got ${(comp.textureBytes / (1024 * 1024)).toFixed(2)} MiB`,
		);

		// Continue scrolling onto unseen pages (only ~1-2 pages visible in 800px viewport at zoom=1).
		// Off-screen look-ahead pages ahead of the viewport must still be pre-rendered rather than
		// blocked by old evictable tiles sitting in the cache from pages 0..27.
		sent.length = 0;
		core.command({ type: "scroll-by", dx: 0, dy: 804 * 10 });
		const seen = pump(30);
		assert.ok(seen.has(38), `visible landing page 38 must be rendered (requested: ${[...seen].join(",")})`);
		assert.ok(seen.has(40), `offscreen look-ahead page 40 must still be pre-rendered when cache is full of old tiles (requested: ${[...seen].join(",")})`);
	} finally {
		core.dispose();
	}
});

test("ViewerCore keeps requesting offscreen base look-ahead tiles when sharp tiles fill >80% of a 64 MiB budget", () => {
	const gl = new Proxy(
		{
			getShaderParameter: () => true,
			getProgramParameter: () => true,
			getShaderInfoLog: () => "",
			isContextLost: () => false,
			createVertexArray: () => ({}),
			createBuffer: () => ({}),
			createShader: () => ({}),
			createProgram: () => ({}),
			getUniformLocation: () => ({}),
			getAttribLocation: () => 0,
			createTexture: () => ({}),
			deleteTexture: () => {},
		} as Record<string, unknown>,
		{ get: (t, k) => (k in t ? t[k as string] : () => {}) },
	);
	const canvas = Object.assign(new EventTarget(), {
		width: 820,
		height: 1180,
		getContext: (kind: string) => (kind === "webgl2" ? gl : null),
	}) as unknown as OffscreenCanvas;

	const sent: Record<string, unknown>[] = [];
	const port = {
		onmessage: null as ((ev: { data: unknown }) => void) | null,
		postMessage(msg: Record<string, unknown>) {
			sent.push(msg);
		},
		close() {},
	};
	const rafs: ((t: number) => void)[] = [];
	const core = new ViewerCore(
		canvas,
		[port as unknown as MessagePort],
		() => {},
		(cb) => rafs.push(cb),
		{ compositor: "webgl2", textureBudgetMB: 64, initialZoom: 1.8, initialPage: 5 },
	);
	try {
		const comp = (core as unknown as { gl: GLCompositor }).gl;
		core.handle({ type: "resize", w: 820, h: 1180, dpr: 2 });
		port.onmessage?.({
			data: {
				t: "opened",
				pageCount: 60,
				sizes: Array.from({ length: 60 }, (_, i) => [i, 612, 792] as [number, number, number]),
				info: { pageCount: 60, encrypted: false, hasForm: false },
			},
		});

		const replyJob = (job: Record<string, unknown>) => {
			if (job.t === "tile") {
				const w = job.w as number;
				const h = job.h as number;
				port.onmessage?.({ data: { t: "tile", id: job.id, buf: new ArrayBuffer(w * h * 4), w, h, ms: 2, heap: 0 } });
			} else if (job.t === "text") {
				port.onmessage?.({ data: { t: "text", id: job.id, codes: new Uint32Array(0), boxes: new Float32Array(0), size: { w: 612, h: 792 }, links: [], images: [], ms: 1, heap: 0 } });
			} else if (job.t === "outline") {
				port.onmessage?.({ data: { t: "outline", id: job.id, items: [], heap: 0 } });
			} else if (job.t === "annots") {
				port.onmessage?.({ data: { t: "annots", id: job.id, annots: [], heap: 0 } });
			} else if (job.t === "images") {
				port.onmessage?.({ data: { t: "images", id: job.id, images: [], heap: 0 } });
			} else if (job.t === "figures") {
				port.onmessage?.({ data: { t: "figures", id: job.id, figures: [], heap: 0 } });
			}
		};
		let t = 16;
		const pump = (steps = 90) => {
			const requestedBasePages = new Set<number>();
			for (let iter = 0; iter < steps; iter++) {
				while (rafs.length > 0) rafs.shift()!(t);
				t += 16;
				const pending = sent.splice(0);
				if (pending.length === 0 && rafs.length === 0) break;
				for (const job of pending) {
					if (job.t === "tile" && (job.x as number) === 0 && (job.y as number) === 0 && (job.scale as number) <= 1.2) {
						requestedBasePages.add(job.page as number);
					}
					replyJob(job);
				}
			}
			return requestedBasePages;
		};

		// Settle on page 5 at 1.8x @ 2x DPR so visible + surrounding sharp look-ahead tiles fill >= 80% of 64 MiB.
		pump(160);
		assert.ok(
			comp.textureBytes >= 64 * 1024 * 1024 * 0.8,
			`expected sharp + base tiles to fill >= 80% of 64 MiB budget, got ${(comp.textureBytes / (1024 * 1024)).toFixed(2)} MiB`,
		);

		// Scroll down while keeping pages 5..6's sharp tiles planned (>= 51.2 MiB); on the very next frame,
		// the newly entering off-screen look-ahead page (page 10) must be requested immediately rather than
		// blocked by sharp tiles.
		sent.length = 0;
		core.command({ type: "scroll-by", dx: 0, dy: 1450 });
		while (rafs.length > 0) rafs.shift()!(t);
		t += 16;
		const queuedKeys = (core as unknown as { tiles: Map<string, { page: number; scale: number; x: number; y: number }> }).tiles;
		const hasPage10Base = [...queuedKeys.values()].some((tile) => tile.page === 10 && tile.x === 0 && tile.y === 0 && tile.scale <= 1.2);
		assert.ok(hasPage10Base, "offscreen look-ahead page 10 base tile must be planned immediately even when sharp tiles fill >= 80% of 64 MiB");

		// Also verify zooming out from 1.8x to 0.15x while sharp tiles remain drawn on visible pages
		// still settles cleanly with 0 pending rAFs instead of thrashing offscreen base tiles.
		core.command({ type: "zoom", zoom: 0.15 });
		let zoomOutJobs = 0;
		for (let iter = 0; iter < 120; iter++) {
			while (rafs.length > 0) rafs.shift()!(t);
			t += 16;
			const pending = sent.splice(0);
			if (pending.length === 0 && rafs.length === 0) break;
			for (const job of pending) {
				if (job.t === "tile") zoomOutJobs++;
				replyJob(job);
			}
		}
		assert.equal(rafs.length, 0, "zooming out from 1.8x to 0.15x with cached sharp tiles must settle idle");
		assert.ok(zoomOutJobs < 80, `expected bounded base tile renders after zoom-out, got ${zoomOutJobs}`);
	} finally {
		core.dispose();
	}
});

test("GLCompositor does not request desynchronized WebGL2 contexts", () => {
	let receivedAttrs: Record<string, unknown> | undefined;
	const gl = new Proxy(
		{
			getShaderParameter: () => true,
			getProgramParameter: () => true,
			getShaderInfoLog: () => "",
			isContextLost: () => false,
			createVertexArray: () => ({}),
			createBuffer: () => ({}),
			createShader: () => ({}),
			createProgram: () => ({}),
			getUniformLocation: () => ({}),
			getAttribLocation: () => 0,
		} as Record<string, unknown>,
		{ get: (t, k) => (k in t ? t[k as string] : () => {}) },
	);
	const canvas = Object.assign(new EventTarget(), {
		width: 800,
		height: 600,
		getContext: (kind: string, attrs?: Record<string, unknown>) => {
			if (kind === "webgl2") {
				receivedAttrs = attrs;
				return gl;
			}
			return null;
		},
	}) as unknown as OffscreenCanvas;

	const comp = new GLCompositor(canvas);
	try {
		assert.ok(receivedAttrs, "expected WebGL2 context attributes");
		assert.equal(receivedAttrs.desynchronized, undefined);
		assert.equal(receivedAttrs.alpha, false);
		assert.equal(receivedAttrs.preserveDrawingBuffer, false);
	} finally {
		comp.dispose();
	}
});

test("ViewerCore.setHidden(false) repaints on tab return, skips redundant visible calls, and guards lost/disposed states", () => {
	let clears = 0;
	let drawArraysCalls = 0;
	const gl = new Proxy(
		{
			getShaderParameter: () => true,
			getProgramParameter: () => true,
			getShaderInfoLog: () => "",
			isContextLost: () => false,
			createVertexArray: () => ({}),
			createBuffer: () => ({}),
			createShader: () => ({}),
			createProgram: () => ({}),
			getUniformLocation: () => ({}),
			getAttribLocation: () => 0,
			createTexture: () => ({}),
			deleteTexture: () => {},
			clear: () => {
				clears++;
			},
			drawArrays: () => {
				drawArraysCalls++;
			},
		} as Record<string, unknown>,
		{ get: (t, k) => (k in t ? t[k as string] : () => {}) },
	);
	const canvas = Object.assign(new EventTarget(), {
		width: 800,
		height: 1000,
		getContext: (kind: string) => (kind === "webgl2" ? gl : null),
	}) as unknown as OffscreenCanvas;

	const sent: Record<string, unknown>[] = [];
	const port = {
		onmessage: null as ((ev: { data: unknown }) => void) | null,
		postMessage(msg: Record<string, unknown>) {
			sent.push(msg);
		},
		close() {},
	};
	const rafs: ((t: number) => void)[] = [];
	const core = new ViewerCore(
		canvas,
		[port as unknown as MessagePort],
		() => {},
		(cb) => rafs.push(cb),
		{ compositor: "webgl2", textureBudgetMB: 64, initialZoom: 1, initialPage: 0 },
	);
	try {
		core.handle({ type: "resize", w: 650, h: 800, dpr: 1 });
		port.onmessage?.({
			data: {
				t: "opened",
				pageCount: 6,
				sizes: Array.from({ length: 6 }, (_, i) => [i, 612, 792] as [number, number, number]),
				info: { pageCount: 6, encrypted: false, hasForm: false },
			},
		});
		let t = 16;
		const pump = () => {
			for (let iter = 0; iter < 30; iter++) {
				while (rafs.length > 0) rafs.shift()!(t);
				t += 16;
				const pending = sent.splice(0);
				if (pending.length === 0 && rafs.length === 0) break;
				for (const job of pending) {
					if (job.t === "tile") {
						const w = job.w as number;
						const h = job.h as number;
						port.onmessage?.({ data: { t: "tile", id: job.id, buf: new ArrayBuffer(w * h * 4), w, h, ms: 1, heap: 0 } });
					} else if (job.t === "text") {
						port.onmessage?.({ data: { t: "text", id: job.id, codes: new Uint32Array(0), boxes: new Float32Array(0), size: { w: 612, h: 792 }, links: [], images: [], ms: 1, heap: 0 } });
					} else if (job.t === "outline") {
						port.onmessage?.({ data: { t: "outline", id: job.id, items: [], heap: 0 } });
					} else if (job.t === "annots") {
						port.onmessage?.({ data: { t: "annots", id: job.id, annots: [], heap: 0 } });
					} else if (job.t === "images") {
						port.onmessage?.({ data: { t: "images", id: job.id, images: [], heap: 0 } });
					} else if (job.t === "figures") {
						port.onmessage?.({ data: { t: "figures", id: job.id, figures: [], heap: 0 } });
					}
				}
			}
		};
		pump();
		assert.equal(rafs.length, 0, "viewer must be settled before testing visibility transitions");

		// Redundant setHidden(false) when already visible schedules 0 frames.
		core.setHidden(false);
		assert.equal(rafs.length, 0, "redundant setHidden(false) when already visible must not schedule a frame");

		// Hiding then returning schedules a repaint frame and redraws the canvas.
		clears = 0;
		drawArraysCalls = 0;
		core.setHidden(true);
		assert.equal(rafs.length, 0, "hiding must not schedule a frame");
		core.setHidden(false);
		assert.equal(rafs.length, 1, "returning from hidden must schedule a repaint frame");
		rafs.shift()!(t);
		t += 16;
		assert.equal(clears, 1, "repaint frame must clear the drawing buffer");
		assert.ok(drawArraysCalls > 0, "repaint frame must redraw visible page quads and tiles");

		// Second redundant setHidden(false) after returning schedules 0 frames.
		core.setHidden(false);
		assert.equal(rafs.length, 0, "second setHidden(false) while visible must not schedule another frame");

		// Returning while context is lost must not schedule a frame.
		const internal = core as unknown as { gl: GLCompositor; shedHiddenMemory: () => void; tiles: Map<string, { page: number; tex: unknown }> };
		core.setHidden(true);
		internal.gl.lost = true;
		core.setHidden(false);
		assert.equal(rafs.length, 0, "setHidden(false) while gl.lost must not schedule a frame");
		internal.gl.lost = false;

		// Returning after shedHiddenMemory() both repaints visible tiles and re-plans shed look-ahead tiles.
		const offscreenBefore = [...internal.tiles.values()].filter((tile) => tile.page >= 1 && tile.tex).length;
		assert.ok(offscreenBefore > 0, "expected offscreen look-ahead tiles to be warm before hiding");
		core.setHidden(true);
		internal.shedHiddenMemory();
		const offscreenAfterShed = [...internal.tiles.values()].filter((tile) => tile.page >= 1 && tile.tex).length;
		assert.equal(offscreenAfterShed, 0, "shedHiddenMemory must evict offscreen tiles");

		sent.length = 0;
		clears = 0;
		drawArraysCalls = 0;
		core.setHidden(false);
		assert.equal(rafs.length, 1, "returning after shedHiddenMemory must schedule a frame");
		rafs.shift()!(t);
		t += 16;
		assert.equal(clears, 1, "returning after shedHiddenMemory must immediately repaint visible page");
		assert.ok(drawArraysCalls > 0, "returning after shedHiddenMemory must redraw visible page quads");
		const replannedOffscreen = sent.some((job) => job.t === "tile" && (job.page as number) >= 1);
		assert.equal(replannedOffscreen, true, "returning after shedHiddenMemory must re-plan shed look-ahead tiles");

		// Returning after dispose must not schedule a frame.
		pump();
		core.setHidden(true);
		core.dispose();
		core.setHidden(false);
		assert.equal(rafs.length, 0, "setHidden(false) after dispose must not schedule a frame");
	} finally {
		core.dispose();
	}
});

test("ViewerCore with Canvas 2D compositor also repaints on tab return without desynchronized context", () => {
	let received2dAttrs: Record<string, unknown> | undefined;
	let fillRectCalls = 0;
	const ctx2d = new Proxy(
		{
			isContextLost: () => false,
			fillRect: () => {
				fillRectCalls++;
			},
		} as Record<string, unknown>,
		{ get: (t, k) => (k in t ? t[k as string] : () => {}) },
	);
	const canvas = Object.assign(new EventTarget(), {
		width: 800,
		height: 1000,
		getContext: (kind: string, attrs?: Record<string, unknown>) => {
			if (kind === "2d") {
				received2dAttrs = attrs;
				return ctx2d;
			}
			return null;
		},
	}) as unknown as OffscreenCanvas;

	const sent: Record<string, unknown>[] = [];
	const port = {
		onmessage: null as ((ev: { data: unknown }) => void) | null,
		postMessage(msg: Record<string, unknown>) {
			sent.push(msg);
		},
		close() {},
	};
	const rafs: ((t: number) => void)[] = [];
	const core = new ViewerCore(
		canvas,
		[port as unknown as MessagePort],
		() => {},
		(cb) => rafs.push(cb),
		{ compositor: "canvas2d", compositorFallback: false, textureBudgetMB: 64, initialZoom: 1, initialPage: 0 },
	);
	try {
		assert.deepEqual(received2dAttrs, { alpha: false });
		core.handle({ type: "resize", w: 650, h: 800, dpr: 1 });
		port.onmessage?.({
			data: {
				t: "opened",
				pageCount: 2,
				sizes: [
					[0, 612, 792],
					[1, 612, 792],
				],
				info: { pageCount: 2, encrypted: false, hasForm: false },
			},
		});
		let t = 16;
		while (rafs.length > 0) rafs.shift()!(t);
		t += 16;

		fillRectCalls = 0;
		core.setHidden(true);
		core.setHidden(false);
		assert.equal(rafs.length, 1, "Canvas 2D core must schedule a repaint frame on tab return");
		rafs.shift()!(t);
		assert.ok(fillRectCalls > 0, "Canvas 2D repaint frame must redraw the canvas");
	} finally {
		core.dispose();
	}
});
