import assert from "node:assert/strict";
import { register } from "node:module";
import { performance } from "node:perf_hooks";
import { test } from "node:test";
import { bakePixels } from "../src/bake.ts";
import { GLCompositor } from "../src/gl.ts";
import type { FromRaster, ToRaster } from "../src/protocol.ts";
import { RasterPool } from "../src/raster-pool.ts";

// src/ imports without extensions (bundler style); resolve them for Node.
register(
	`data:text/javascript,${encodeURIComponent(
		"export async function resolve(s, c, n) { try { return await n(s, c); } catch (e) { if (s.startsWith('.') && !s.endsWith('.ts')) return n(s + '.ts', c); throw e; } }",
	)}`,
);
const { ViewerCore } = await import("../src/core.ts");

function makeTrackedGL() {
	const counts = {
		useProgram: 0,
		uniform1f: 0,
		uniform2f: 0,
		uniform3f: 0,
		uniform4f: 0,
		bindTexture: 0,
		drawArrays: 0,
		enable: 0,
		disable: 0,
		blendFunc: 0,
		blendEquation: 0,
		viewport: 0,
		clearColor: 0,
		bindVertexArray: 0,
		getParameter: 0,
		isContextLost: 0,
	};
	let texId = 0;
	let progId = 0;
	const gl = {
		VERTEX_SHADER: 0x8b31,
		FRAGMENT_SHADER: 0x8b30,
		COMPILE_STATUS: 0x8b81,
		LINK_STATUS: 0x8b82,
		ARRAY_BUFFER: 0x8892,
		STATIC_DRAW: 0x88e4,
		FLOAT: 0x1406,
		TEXTURE_2D: 0x0de1,
		TEXTURE_MIN_FILTER: 0x2801,
		TEXTURE_MAG_FILTER: 0x2800,
		TEXTURE_WRAP_S: 0x2802,
		TEXTURE_WRAP_T: 0x2803,
		LINEAR: 0x2601,
		CLAMP_TO_EDGE: 0x812f,
		RGBA8: 0x8058,
		RGBA: 0x1908,
		UNSIGNED_BYTE: 0x1401,
		COLOR_BUFFER_BIT: 0x4000,
		BLEND: 0x0be2,
		SCISSOR_TEST: 0x0c11,
		MAX: 0x8008,
		FUNC_ADD: 0x8006,
		SRC_ALPHA: 0x0302,
		ONE_MINUS_SRC_ALPHA: 0x0303,
		DST_COLOR: 0x0306,
		ZERO: 0,
		TRIANGLE_STRIP: 0x0005,
		FRAMEBUFFER: 0x8d40,
		COLOR_ATTACHMENT0: 0x8ce0,
		FRAMEBUFFER_COMPLETE: 0x8cd5,
		MAX_TEXTURE_SIZE: 0x0d33,
		MAX_VIEWPORT_DIMS: 0x0d3a,
		getShaderParameter: () => true,
		getProgramParameter: () => true,
		getShaderInfoLog: () => "",
		getProgramInfoLog: () => "",
		isContextLost: () => {
			counts.isContextLost++;
			return false;
		},
		getParameter: (p: number) => {
			counts.getParameter++;
			if (p === 0x0d33) return 8192;
			if (p === 0x0d3a) return new Int32Array([8192, 8192]);
			return 0;
		},
		createVertexArray: () => ({}),
		deleteVertexArray: () => {},
		bindVertexArray: () => {
			counts.bindVertexArray++;
		},
		createBuffer: () => ({}),
		deleteBuffer: () => {},
		bindBuffer: () => {},
		bufferData: () => {},
		createShader: () => ({}),
		shaderSource: () => {},
		compileShader: () => {},
		deleteShader: () => {},
		createProgram: () => ({ id: ++progId }),
		attachShader: () => {},
		bindAttribLocation: () => {},
		linkProgram: () => {},
		deleteProgram: () => {},
		getUniformLocation: (_p: unknown, name: string) => ({ name }),
		getAttribLocation: () => 0,
		enableVertexAttribArray: () => {},
		vertexAttribPointer: () => {},
		createSampler: () => ({}),
		samplerParameteri: () => {},
		bindSampler: () => {},
		deleteSampler: () => {},
		getExtension: () => ({ loseContext() {} }),
		createTexture: () => ({ id: ++texId }),
		deleteTexture: () => {},
		bindTexture: () => {
			counts.bindTexture++;
		},
		texStorage2D: () => {},
		texSubImage2D: () => {},
		texParameteri: () => {},
		viewport: () => {
			counts.viewport++;
		},
		clearColor: () => {
			counts.clearColor++;
		},
		clear: () => {},
		enable: () => {
			counts.enable++;
		},
		disable: () => {
			counts.disable++;
		},
		blendFunc: () => {
			counts.blendFunc++;
		},
		blendEquation: () => {
			counts.blendEquation++;
		},
		scissor: () => {},
		useProgram: () => {
			counts.useProgram++;
		},
		uniform1f: () => {
			counts.uniform1f++;
		},
		uniform2f: () => {
			counts.uniform2f++;
		},
		uniform3f: () => {
			counts.uniform3f++;
		},
		uniform4f: () => {
			counts.uniform4f++;
		},
		drawArrays: () => {
			counts.drawArrays++;
		},
		createFramebuffer: () => ({}),
		deleteFramebuffer: () => {},
		bindFramebuffer: () => {},
		framebufferTexture2D: () => {},
		checkFramebufferStatus: () => 0x8cd5,
		readPixels: (_x: number, _y: number, _w: number, _h: number, _f: number, _t: number, out: Uint8Array) => {
			out.fill(200);
		},
	};
	const canvas = Object.assign(new EventTarget(), {
		width: 1280,
		height: 1800,
		getContext: (k: string) => (k === "webgl2" ? gl : null),
	}) as unknown as OffscreenCanvas;
	const reset = () => {
		for (const k of Object.keys(counts) as (keyof typeof counts)[]) counts[k] = 0;
	};
	return { canvas, counts, reset };
}

class FakePort {
	sent: ToRaster[] = [];
	onmessage: ((ev: { data: FromRaster }) => void) | null = null;
	postMessage(m: ToRaster) {
		this.sent.push(m);
	}
	close() {}
	reply(m: FromRaster) {
		this.onmessage?.({ data: m });
	}
}

test("GLCompositor caches per-program uniforms, state, bound texture, and readTextures limits across frames", () => {
	const { canvas, counts, reset } = makeTrackedGL();
	const comp = new GLCompositor(canvas);
	comp.resize(1280, 860);
	const px = new Uint8Array(64 * 64 * 4);
	const tex = comp.upload(px, 64, 64);
	assert.ok(tex);
	const tone = { paper: [0.12, 0.12, 0.13] as [number, number, number], ink: [0.88, 0.88, 0.86] as [number, number, number] };

	// Frame 1 primes state.
	comp.setTone(tone);
	comp.begin([0.1, 0.1, 0.1]);
	comp.drawRect(0, 0, 100, 1, [0, 0, 0, 0.1], "alpha");
	comp.drawRect(0, 100, 100, 1, [0, 0, 0, 0.1], "alpha");
	comp.drawTexture(tex, 0, 0, 64, 64, 1.25);
	comp.drawTexture(tex, 64, 0, 64, 64, 1.25);

	// Frame 2 with identical tone, clear color, size, color, gamma, and texture must skip redundant state uploads.
	reset();
	comp.setTone({ paper: [0.12, 0.12, 0.13], ink: [0.88, 0.88, 0.86] });
	comp.begin([0.1, 0.1, 0.1]);
	comp.drawRect(0, 0, 100, 1, [0, 0, 0, 0.1], "alpha");
	comp.drawRect(0, 100, 100, 1, [0, 0, 0, 0.1], "alpha");
	comp.drawTexture(tex, 0, 0, 64, 64, 1.25);
	comp.drawTexture(tex, 64, 0, 64, 64, 1.25);

	assert.equal(counts.viewport, 0, "viewport cached across unchanged frames");
	assert.equal(counts.clearColor, 0, "clearColor cached across unchanged frames");
	assert.equal(counts.bindVertexArray, 0, "VAO stays bound across frames");
	assert.equal(counts.uniform2f, 0, "u_view cached per program");
	assert.equal(counts.uniform3f, 0, "u_paper/u_ink cached when tone unchanged");
	assert.equal(counts.uniform1f, 0, "u_dark/u_gamma/u_round cached when unchanged");
	assert.equal(counts.uniform4f, 4, "only u_rect uploaded per draw (u_uv & u_color cached)");
	assert.equal(counts.bindTexture, 0, "already-bound texture skipped");
	assert.equal(counts.blendFunc, 0, "blendFunc cached across frames");
	assert.equal(counts.blendEquation, 0, "blendEquation cached across frames");

	// readTextures must use cached MAX_TEXTURE_SIZE / MAX_VIEWPORT_DIMS without calling getParameter again.
	reset();
	const buf = comp.readTextures([{ tex, x: 0, y: 0, w: 64, h: 64 }], 64, 64);
	assert.ok(buf);
	assert.equal(counts.getParameter, 0, "readTextures uses cached GL limits");

	// Resizing when the previous frame ended in solid mode must re-upload u_view for solid draws immediately
	// (even before any drawTexture switches programs) and also for subsequent tex draws.
	comp.begin([0.1, 0.1, 0.1]);
	comp.drawRect(0, 0, 100, 100, [1, 1, 1, 1], "none");
	reset();
	comp.resize(1600, 900);
	comp.begin([0.1, 0.1, 0.1]);
	comp.drawRect(0, 0, 100, 100, [1, 1, 1, 1], "none");
	assert.equal(counts.viewport, 1, "resize updates GL viewport");
	assert.equal(counts.uniform2f, 1, "resize re-uploads solid u_view even when staying in solid mode");
	comp.drawTexture(tex, 0, 0, 64, 64, 1.25);
	assert.equal(counts.uniform2f, 2, "resize also re-uploads tex u_view on next texture draw");

	// free() on 512x512 pooled textures must not call gl.isContextLost() per tile.
	const px512 = new Uint8Array(512 * 512 * 4);
	const t512 = comp.upload(px512, 512, 512);
	reset();
	comp.free(t512, 512, 512);
	assert.equal(counts.isContextLost, 0, "free() avoids synchronous isContextLost() in hot path");
	comp.dispose();
});

test("ViewerCore.evict() runs single-pass eviction and calls gl.trim() once per eviction pass instead of per tile", () => {
	const { canvas } = makeTrackedGL();
	const port = new FakePort();
	const core = new ViewerCore(canvas, [port as unknown as MessagePort], () => {}, () => {}, {
		compositor: "webgl2",
		textureBudgetMB: 128,
	});
	try {
		core.handle({ type: "resize", w: 1280, h: 860, dpr: 2 });
		port.reply({
			t: "opened",
			pageCount: 200,
			sizes: Array.from({ length: 200 }, (_, i) => [i, 612, 792] as [number, number, number]),
			info: { pageCount: 200, encrypted: false, hasForm: false },
		});
		const internal = core as unknown as {
			gl: GLCompositor;
			tiles: Map<string, Record<string, unknown>>;
			tilesByPage: Map<number, Set<Record<string, unknown>>>;
			evict(frameId: number): void;
		};
		let trimCalls = 0;
		const origTrim = internal.gl.trim.bind(internal.gl);
		internal.gl.trim = () => {
			trimCalls++;
			origTrim();
		};
		const frameId = 42;
		const px512 = new Uint8Array(512 * 512 * 4);
		// Place 80 protected tiles at the front of the LRU map and 400 evictable 1 MiB tiles after them.
		for (let i = 0; i < 480; i++) {
			const page = i % 200;
			const tex = internal.gl.upload(px512, 512, 512);
			const key = `${page}:4:${(i % 4) * 512}:${Math.floor(i / 200) * 512}`;
			const protectedTile = i < 80;
			const tile = {
				key,
				page,
				scale: 4,
				x: (i % 4) * 512,
				y: Math.floor(i / 200) * 512,
				w: 512,
				h: 512,
				tex,
				arrived: false,
				lastUsed: protectedTile ? frameId : 1,
				lastWanted: protectedTile ? frameId : 1,
				bakeTag: "",
			};
			internal.tiles.set(key, tile);
			let set = internal.tilesByPage.get(page);
			if (!set) internal.tilesByPage.set(page, (set = new Set()));
			set.add(tile);
		}
		internal.evict(frameId);
		assert.ok(trimCalls <= 3, `expected <= 3 gl.trim() calls for batch eviction, got ${trimCalls}`);
		assert.ok(internal.gl.textureBytes <= 128 * 1024 * 1024, `textureBytes within 128 MiB budget: ${internal.gl.textureBytes}`);
		let keptProtected = 0;
		for (const t of internal.tiles.values()) if (t.lastUsed === frameId) keptProtected++;
		assert.equal(keptProtected, 80, "all protected tiles preserved");

		// Pooled textures pushing usage over budget must be trimmed BEFORE the budget check,
		// matching base so 0 live tiles are evicted when live tiles alone fit within 128 MiB.
		const poolBefore = 8;
		const poolPx = new Uint8Array(512 * 512 * 4);
		const pooledTextures: unknown[] = [];
		for (let i = 0; i < poolBefore; i++) {
			const tex = internal.gl.upload(poolPx, 512, 512);
			assert.ok(tex);
			pooledTextures.push(tex);
		}
		for (const tex of pooledTextures) internal.gl.free(tex, 512, 512);
		(internal as unknown as { evicting: number }).evicting = 0;
		const liveBefore = [...internal.tiles.values()].filter((t) => t.tex).length;
		internal.evict(frameId);
		const liveAfter = [...internal.tiles.values()].filter((t) => t.tex).length;
		assert.equal(liveBefore - liveAfter, 0, `expected 0 live tiles dropped when trimming pool restores budget, dropped ${liveBefore - liveAfter}`);
	} finally {
		core.dispose();
	}
});

test("ViewerCore.draw() caches GL uniforms across frames while preserving exact paper and border draw order", () => {
	const { canvas, counts, reset } = makeTrackedGL();
	const port = new FakePort();
	const core = new ViewerCore(canvas, [port as unknown as MessagePort], () => {}, () => {}, {
		compositor: "webgl2",
		dark: true,
		initialZoom: 0.35,
	});
	try {
		core.handle({ type: "resize", w: 1280, h: 1800, dpr: 2 });
		port.reply({
			t: "opened",
			pageCount: 20,
			sizes: Array.from({ length: 20 }, (_, i) => [i, 612, 792] as [number, number, number]),
			info: { pageCount: 20, encrypted: false, hasForm: false },
		});
		const internal = core as unknown as {
			gl: GLCompositor;
			layout: { x: number; y: number; w: number; h: number }[];
			tiles: Map<string, Record<string, unknown>>;
			tilesByPage: Map<number, Set<Record<string, unknown>>>;
			targetScale: number;
			frameId: number;
			painted: boolean;
			baseScale(p: number): number;
			tileKey(p: number, s: number, x: number, y: number): string;
			pagesIn(v: { y0: number; y1: number }): number[];
			viewRect(): { x0: number; y0: number; x1: number; y1: number };
			draw(visible: number[], now: number): { sharp: boolean; settled: boolean };
		};
		internal.painted = true;
		const target = 0.7;
		internal.targetScale = target;
		const px = new Uint8Array(64 * 64 * 4);
		for (let p = 0; p < 20; p++) {
			const r = internal.layout[p]!;
			const pw = Math.round(r.w * target);
			const ph = Math.round(r.h * target);
			const set = new Set<Record<string, unknown>>();
			internal.tilesByPage.set(p, set);
			for (let y = 0; y < ph; y += 512) {
				for (let x = 0; x < pw; x += 512) {
					const w = Math.min(512, pw - x);
					const h = Math.min(512, ph - y);
					const key = internal.tileKey(p, target, x, y);
					const t = { key, page: p, scale: target, x, y, w, h, tex: internal.gl.upload(px, 64, 64), arrived: false, lastUsed: 0, lastWanted: 1, bakeTag: "" };
					internal.tiles.set(key, t);
					set.add(t);
				}
			}
		}
		const visible = internal.pagesIn(internal.viewRect());
		assert.ok(visible.length >= 6, `expected >= 6 visible pages, got ${visible.length}`);
		// Warm frame 1, measure steady-state frame 2.
		internal.frameId++;
		internal.draw(visible, 1000);
		reset();
		internal.frameId++;
		const res = internal.draw(visible, 1008);
		assert.deepEqual(res, { sharp: true, settled: true });
		assert.equal(counts.uniform2f, 0, "u_view cached");
		assert.equal(counts.uniform3f, 0, "u_paper/u_ink cached");
		assert.equal(counts.uniform1f, 0, "u_dark/u_gamma/u_round cached");
		// Preserves exact draw order & 1px paper edge parity: 4 borders + 1 paper quad + on-screen target tiles per page.
		const view = internal.viewRect();
		let onScreenTiles = 0;
		for (const p of visible) {
			const r = internal.layout[p]!;
			const vx0 = view.x0 - r.x;
			const vy0 = view.y0 - r.y;
			const vx1 = view.x1 - r.x;
			const vy1 = view.y1 - r.y;
			for (const t of internal.tilesByPage.get(p) ?? []) {
				const x = t.x as number;
				const y = t.y as number;
				const w = t.w as number;
				const h = t.h as number;
				if (x < vx1 * target && x + w > vx0 * target && y < vy1 * target && y + h > vy0 * target) onScreenTiles++;
			}
		}
		assert.equal(counts.drawArrays, visible.length * 5 + onScreenTiles, "preserves paper quads and border draw order");
	} finally {
		core.dispose();
	}
});

test("RasterPool.learn() maintains exact medians across 1,500 pages in O(P) instead of O(P^2 log P) (< 150ms)", () => {
	const ports = Array.from({ length: 4 }, () => new FakePort());
	const pool = new RasterPool(ports as unknown as MessagePort[]);
	try {
		let now = 0;
		pool.now = () => now;
		for (const p of ports) p.reply({ t: "opened", pageCount: 1500, sizes: [], info: { pageCount: 1500, encrypted: false, hasForm: false } });
		const t0 = performance.now();
		for (let p = 0; p < 1500; p++) {
			pool.request(`b:${p}`, 0, { t: "tile", page: p, scale: 0.5, x: 0, y: 0, w: 306, h: 396 }, () => {}, 1);
			pool.request(`s:${p}`, 10, { t: "tile", page: p, scale: 2, x: 0, y: 0, w: 512, h: 512 }, () => {}, 0.25);
			pool.pump();
			for (let round = 0; round < 2; round++) {
				for (const port of ports) {
					while (port.sent.length) {
						const m = port.sent.shift()!;
						if (m.t === "tile") {
							const dur = m.scale === 0.5 ? 25 + (m.page % 30) : 4 + (m.page % 10);
							now += dur;
							port.reply({ t: "tile", id: m.id, buf: new ArrayBuffer(0), w: m.w, h: m.h, ms: dur, heap: 0 });
						}
					}
				}
			}
		}
		const elapsed = performance.now() - t0;
		assert.ok(elapsed < 150, `expected 1,500-page learn()+pump() under 150ms, took ${elapsed.toFixed(1)}ms`);

		// Exact parity against naive median over pool.costs.
		const costs = (pool as unknown as { costs: Map<number, { content: number; overhead: number; warm: number }> }).costs;
		const contents = [...costs.values()].filter((c) => c.warm).map((c) => c.content).sort((a, b) => a - b);
		const overheads = [...costs.values()].filter((c) => c.warm).map((c) => c.overhead).sort((a, b) => a - b);
		const pred = pool.predict(9999);
		assert.equal(pred.overhead, overheads[Math.floor(overheads.length / 2)]);
		assert.equal(pred.ms, contents[Math.floor(contents.length / 2)]! + overheads[Math.floor(overheads.length / 2)]!);
	} finally {
		pool.dispose();
	}
});

test("ViewerCore.plan() skips scanning all tiles when roomAhead is true and keeps baseRoomAhead accurate when over 80% budget", () => {
	const { canvas } = makeTrackedGL();
	const port = new FakePort();
	const core = new ViewerCore(canvas, [port as unknown as MessagePort], () => {}, () => {}, {
		compositor: "webgl2",
		textureBudgetMB: 384,
		initialZoom: 2,
	});
	try {
		core.handle({ type: "resize", w: 1280, h: 860, dpr: 2 });
		port.reply({
			t: "opened",
			pageCount: 200,
			sizes: Array.from({ length: 200 }, (_, i) => [i, 612, 792] as [number, number, number]),
			info: { pageCount: 200, encrypted: false, hasForm: false },
		});
		const internal = core as unknown as {
			gl: GLCompositor & { activeBytes: number };
			tiles: Map<string, Record<string, unknown>>;
			tilesByPage: Map<number, Set<Record<string, unknown>>>;
			frameId: number;
			painted: boolean;
			baseScale(p: number): number;
			tileKey(p: number, s: number, x: number, y: number): string;
			plan(now: number): number[];
		};
		internal.painted = true;
		for (let p = 0; p < 200; p++) {
			const bs = internal.baseScale(p);
			const set = new Set<Record<string, unknown>>();
			internal.tilesByPage.set(p, set);
			for (let i = 0; i < 4; i++) {
				const key = internal.tileKey(p, 4, (i % 2) * 512, Math.floor(i / 2) * 512);
				const t = { key, page: p, scale: 4, x: (i % 2) * 512, y: Math.floor(i / 2) * 512, w: 512, h: 512, tex: { id: p * 10 + i }, arrived: false, lastUsed: 1, lastWanted: 1, bakeTag: "" };
				internal.tiles.set(key, t);
				set.add(t);
			}
			const bKey = internal.tileKey(p, bs, 0, 0);
			const bt = { key: bKey, page: p, scale: bs, x: 0, y: 0, w: Math.round(612 * bs), h: Math.round(792 * bs), tex: { id: p * 10 + 9 }, arrived: false, lastUsed: 1, lastWanted: 1, bakeTag: "" };
			internal.tiles.set(bKey, bt);
			set.add(bt);
		}
		// Count baseScale() calls during plan() when textureBytes < 80% budget (roomAhead === true).
		internal.gl.activeBytes = 50 * 1024 * 1024;
		let baseScaleCalls = 0;
		const origBaseScale = internal.baseScale.bind(internal);
		internal.baseScale = (p: number) => {
			baseScaleCalls++;
			return origBaseScale(p);
		};
		internal.frameId = 100;
		internal.plan(1000);
		// Only visible/near/pad pages (~15 pages) should query baseScale(), never all 1,000 cached tiles.
		assert.ok(baseScaleCalls < 50, `expected < 50 baseScale() calls with roomAhead=true, got ${baseScaleCalls}`);
	} finally {
		core.dispose();
	}
});

test("bakePixels() fused gamma+tone pass matches 2-pass reference byte-for-byte with and without overlapping photo boxes", () => {
	const w = 128;
	const h = 96;
	const src = new Uint8ClampedArray(w * h * 4);
	for (let i = 0; i < src.length; i += 4) {
		const p = i >>> 2;
		src[i] = (p * 37) & 255;
		src[i + 1] = (p * 73 + 19) & 255;
		src[i + 2] = (p * 131 + 53) & 255;
		src[i + 3] = (p * 17) & 255;
	}
	const tone = [0.12, 0.12, 0.13, 0.88, 0.88, 0.86];
	const boxes = [10.4, 8.2, 50.6, 40.7, 40, 20, 90, 70, -5, 75.5, 15.2, 120];
	for (const gamma of [1, 1.25]) {
		for (const boxList of [[], boxes]) {
			// Reference: separate gamma pass then separate dark tone pass
			const ref = new Uint8ClampedArray(src);
			bakePixels(ref, w, h, gamma, null);
			bakePixels(ref, w, h, 1, tone, boxList);

			const got = new Uint8ClampedArray(src);
			bakePixels(got, w, h, gamma, tone, boxList);
			assert.deepEqual(got, ref, `exact parity failed for gamma=${gamma} boxes=${boxList.length}`);
		}
	}
});
