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
const { Canvas2DCompositor } = await import("../src/canvas2d.ts");
const { createCompositor } = await import("../src/compositor.ts");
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

function installFake2dGlobals() {
	const counters = { getImageData: 0, putImageData: 0, drawImage: 0, lastDrawn: null as unknown };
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
	class FakeOffscreenCanvas extends EventTarget {
		width: number;
		height: number;
		pixels: Uint8ClampedArray | null = null;
		private ctx: Record<string, unknown>;
		constructor(w: number, h: number) {
			super();
			this.width = w;
			this.height = h;
			this.ctx = {
				isContextLost: () => false,
				save() {},
				restore() {},
				beginPath() {},
				rect() {},
				clip() {},
				fillRect() {},
				arc() {},
				fill() {},
				globalCompositeOperation: "source-over",
				imageSmoothingEnabled: true,
				imageSmoothingQuality: "low",
				fillStyle: "",
				putImageData: (img: FakeImageData) => {
					counters.putImageData++;
					this.pixels = new Uint8ClampedArray(img.data);
				},
				getImageData: () => {
					counters.getImageData++;
					return new FakeImageData(new Uint8ClampedArray(this.pixels ?? new Uint8ClampedArray(this.width * this.height * 4)), this.width, this.height);
				},
				drawImage: (src: unknown) => {
					counters.drawImage++;
					counters.lastDrawn = src;
				},
			};
		}
		getContext(kind: string) {
			return kind === "2d" ? this.ctx : null;
		}
	}
	const prevOffscreen = globalThis.OffscreenCanvas;
	const prevImageData = globalThis.ImageData;
	(globalThis as Record<string, unknown>).OffscreenCanvas = FakeOffscreenCanvas;
	(globalThis as Record<string, unknown>).ImageData = FakeImageData;
	return {
		counters,
		FakeOffscreenCanvas,
		restore() {
			if (prevOffscreen === undefined) delete (globalThis as Record<string, unknown>).OffscreenCanvas;
			else (globalThis as Record<string, unknown>).OffscreenCanvas = prevOffscreen;
			if (prevImageData === undefined) delete (globalThis as Record<string, unknown>).ImageData;
			else (globalThis as Record<string, unknown>).ImageData = prevImageData;
		},
	};
}

test("Canvas2DCompositor bakes dark tone during budgeted upload() with zero getImageData/putImageData on drawTexture()", () => {
	const env = installFake2dGlobals();
	try {
		const target = new env.FakeOffscreenCanvas(256, 256);
		const comp = new Canvas2DCompositor(target as unknown as OffscreenCanvas, true);
		const tone = { paper: [0.12, 0.12, 0.13] as [number, number, number], ink: [0.88, 0.88, 0.86] as [number, number, number] };
		comp.setTone(tone);

		// Upload an unbaked white tile while dark tone is active.
		const w = 16;
		const h = 16;
		const white = new Uint8Array(w * h * 4).fill(255);
		const tex = comp.upload(white, w, h, 1.25, false);
		assert.ok(tex);
		assert.equal(env.counters.getImageData, 0, "Uint8Array upload must not call getImageData");
		assert.equal(comp.textureBytes, w * h * 4 * 2, "textureBytes accounts for both plain and toned surfaces");

		// Drawing must be a pure blit with zero synchronous getImageData/putImageData baking stalls.
		const putsAfterUpload = env.counters.putImageData;
		for (let i = 0; i < 10; i++) comp.drawTexture(tex, 0, 0, w, h, 1.25);
		assert.equal(env.counters.getImageData, 0, "drawTexture() must never call getImageData for an upload-toned tile");
		assert.equal(env.counters.putImageData, putsAfterUpload, "drawTexture() must never call putImageData for an upload-toned tile");

		// Drawn surface has dark-mapped paper pixels (~31, 31, 33), while setTone(null) draws the untoned plain surface.
		const tonedSurface = env.counters.lastDrawn as { pixels: Uint8ClampedArray };
		assert.ok(tonedSurface.pixels[0]! < 45 && tonedSurface.pixels[1]! < 45 && tonedSurface.pixels[2]! < 45, `expected dark paper pixels, got ${[...tonedSurface.pixels.slice(0, 3)]}`);
		comp.setTone(null);
		comp.drawTexture(tex, 0, 0, w, h, 1.25);
		const plainSurface = env.counters.lastDrawn as { pixels: Uint8ClampedArray };
		assert.equal(plainSurface.pixels[0], 255, "setTone(null) still draws the untoned plain surface");

		comp.free(tex, w, h);
		assert.equal(comp.textureBytes, 0, "free() releases both plain and toned bytes");
		comp.dispose();
	} finally {
		env.restore();
	}
});

test("ViewerCore on canvas2d drops stale-bakeTag tiles on dark toggle, skips non-overlapping photo clips, and clears unbaked tiles on swapCanvas", () => {
	const env = installFake2dGlobals();
	let clipCalls = 0;
	let drawImageCalls = 0;
	const makeTrackedCanvas = () => {
		const c = new env.FakeOffscreenCanvas(800, 600);
		const ctx = c.getContext("2d") as Record<string, (...args: unknown[]) => void>;
		const origClip = ctx.clip;
		const origDraw = ctx.drawImage;
		ctx.clip = (...args: unknown[]) => {
			clipCalls++;
			return origClip(...args);
		};
		ctx.drawImage = (...args: unknown[]) => {
			drawImageCalls++;
			return origDraw(...args);
		};
		return c;
	};
	try {
		const canvas = makeTrackedCanvas();
		const port = new FakePort();
		const events: CoreEvent[] = [];
		const core = new ViewerCore(
			canvas as unknown as OffscreenCanvas,
			[port as unknown as MessagePort],
			(e) => events.push(e),
			() => {},
			{ compositor: "canvas2d", dark: false, initialZoom: 1 },
		);
		try {
			core.handle({ type: "resize", w: 800, h: 600, dpr: 1 });
			port.reply({
				t: "opened",
				pageCount: 1,
				sizes: [[0, 612, 792]],
				info: { pageCount: 1, encrypted: false, hasForm: false },
			});
			const internal = core as unknown as {
				tiles: Map<string, { key: string; page: number; scale: number; tex: unknown }>;
				tilesByPage: Map<number, Set<unknown>>;
				images: Map<number, Float32Array>;
				gl: { textureBytes: number };
				frame(now: number): void;
			};

			// Deliver light-mode baked base tile (and drain any queued text job so the single worker lane is idle) and draw frame 1.
			const drainNonTile = () => {
				for (const msg of port.sent.splice(0)) {
					if (msg.t === "text") {
						port.reply({
							t: "text",
							id: msg.id,
							page: msg.page,
							codes: new Uint32Array(0),
							boxes: new Float32Array(0),
							links: [],
							images: new Float32Array(0),
							scans: 0,
							size: { w: 612, h: 792 },
							widgets: [],
							ms: 1,
							heap: 0,
						});
					} else if (msg.t === "images") {
						port.reply({ t: "images", id: msg.id, page: msg.page, images: new Float32Array(0), scans: 0, ms: 1, heap: 0 });
					}
				}
			};
			const lightJob = port.sent.find((m): m is Extract<ToRaster, { t: "tile" }> => m.t === "tile");
			assert.ok(lightJob, "expected light base tile request");
			port.sent.length = 0;
			port.reply({ t: "tile", id: lightJob.id, buf: new ArrayBuffer(lightJob.w * lightJob.h * 4), baked: true, w: lightJob.w, h: lightJob.h, ms: 2, heap: 0 });
			drainNonTile();
			internal.frame(100);
			assert.equal(internal.tiles.size, 1);
			assert.ok(internal.gl.textureBytes > 0);

			// Toggle dark mode: old light tiles must be dropped immediately (no permanent 2x double-blitting or LRU pin).
			core.command({ type: "options", options: { dark: true } });
			assert.equal(internal.tiles.size, 0, "stale light-mode canvas2d tiles must be dropped on dark toggle");
			assert.equal(internal.gl.textureBytes, 0, "dropped light-mode tiles must free textureBytes immediately");

			// Plan + deliver dark baked base tile.
			drainNonTile();
			internal.frame(120);
			const darkJob = port.sent.find((m): m is Extract<ToRaster, { t: "tile" }> => m.t === "tile");
			assert.ok(darkJob?.bake?.tone, "dark mode canvas2d must request worker-baked dark tone");
			port.sent.length = 0;
			port.reply({ t: "tile", id: darkJob.id, buf: new ArrayBuffer(darkJob.w * darkJob.h * 4), baked: true, w: darkJob.w, h: darkJob.h, ms: 2, heap: 0 });
			drainNonTile();

			// Add two visible photo boxes and a highlight that does NOT overlap either photo.
			internal.images.set(0, new Float32Array([10, 10, 100, 100, 10, 300, 100, 400]));
			core.command({ type: "highlights", items: [{ id: "h1", page: 0, rects: [{ x: 250, y: 450, w: 120, h: 16 }] }] });
			clipCalls = 0;
			drawImageCalls = 0;
			internal.frame(140);
			assert.equal(clipCalls, 0, "non-overlapping highlight on baked canvas2d dark page must skip photo clip passes");
			assert.equal(drawImageCalls, 1, "expected exactly one tile blit (no light+dark double-blit, no wasted photo redraw)");

			// Move highlight to overlap ONLY photo box 1 ([10, 10, 100, 100]): must clip and redraw ONLY that 1 box.
			core.command({ type: "highlights", items: [{ id: "h1", page: 0, rects: [{ x: 20, y: 20, w: 60, h: 20 }] }] });
			clipCalls = 0;
			drawImageCalls = 0;
			internal.frame(160);
			assert.equal(clipCalls, 1, "only the single overlapping photo box must trigger a clip pass");
			assert.equal(drawImageCalls, 2, "expected 1 main tile blit + 1 clipped photo blit");

			// At DPR 2 and zoom 1, an outline highlight draws a 2*dpr (= 4 device px = 2 page pt) border outside the rect.
			// Placing the rect 1.5 page pt from photo box 1's right edge (x = 101.5) overlaps the photo by 0.5 page pt
			// and must trigger the photo clip pass; placing it at 2.5 page pt away (x = 102.5) must skip it.
			const glWithClip = internal.gl as unknown as { clip(r: unknown): void };
			const origGlClip = glWithClip.clip.bind(glWithClip);
			let photoClipCalls = 0;
			glWithClip.clip = (rect: unknown) => {
				if (rect) photoClipCalls++;
				return origGlClip(rect);
			};
			core.handle({ type: "resize", w: 800, h: 600, dpr: 2 });
			core.command({ type: "highlights", items: [{ id: "h1", page: 0, style: "outline", rects: [{ x: 101.5, y: 20, w: 60, h: 20 }] }] });
			photoClipCalls = 0;
			internal.frame(180);
			assert.equal(photoClipCalls, 1, "DPR 2 outline stroke 1.5 page pt from a photo edge must trigger the photo clip pass");

			core.command({ type: "highlights", items: [{ id: "h1", page: 0, style: "outline", rects: [{ x: 102.5, y: 20, w: 60, h: 20 }] }] });
			photoClipCalls = 0;
			internal.frame(200);
			assert.equal(photoClipCalls, 0, "DPR 2 outline stroke >2 page pt from a photo edge must skip the photo clip pass");
			glWithClip.clip = origGlClip;
		} finally {
			core.dispose();
		}

		// swapCanvas from WebGL2 -> Canvas2D in dark mode must drop queued unbaked WebGL2 tiles and bake new ones cleanly.
		const glProxy = new Proxy(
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
		const glCanvas = Object.assign(new EventTarget(), { width: 800, height: 600, getContext: () => glProxy });
		const swapPort = new FakePort();
		const swapCore = new ViewerCore(
			glCanvas as unknown as OffscreenCanvas,
			[swapPort as unknown as MessagePort],
			() => {},
			() => {},
			{ compositor: "webgl2", dark: true, initialZoom: 1 },
		);
		try {
			swapCore.handle({ type: "resize", w: 800, h: 600, dpr: 1 });
			swapPort.reply({
				t: "opened",
				pageCount: 1,
				sizes: [[0, 612, 792]],
				info: { pageCount: 1, encrypted: false, hasForm: false },
			});
			const glTileJob = swapPort.sent.find((m): m is Extract<ToRaster, { t: "tile" }> => m.t === "tile");
			assert.ok(glTileJob && !glTileJob.bake, "WebGL2 requests unbaked tiles");
			const swapInternal = swapCore as unknown as { arrived: unknown[]; tiles: Map<string, unknown>; frame(now: number): void };
			// Switch to Canvas2D before the in-flight unbaked WebGL2 tile returns.
			swapCore.swapCanvas(makeTrackedCanvas() as unknown as OffscreenCanvas);
			swapPort.reply({ t: "tile", id: glTileJob.id, buf: new ArrayBuffer(glTileJob.w * glTileJob.h * 4), w: glTileJob.w, h: glTileJob.h, ms: 2, heap: 0 });
			assert.equal(swapInternal.arrived.length, 0, "stale unbaked WebGL2 tile arriving after swapCanvas must be dropped");
		} finally {
			swapCore.dispose();
		}
		// Quick dark -> light -> dark toggle while a dark tile render is in flight must deliver
		// the returning dark pixels to the newly recreated live tile rather than stranding it blank.
		const togglePort = new FakePort();
		let toggleFrames = 0;
		const toggleCore = new ViewerCore(
			makeTrackedCanvas() as unknown as OffscreenCanvas,
			[togglePort as unknown as MessagePort],
			() => {},
			() => {
				toggleFrames++;
			},
			{ compositor: "canvas2d", dark: true, initialZoom: 1 },
		);
		try {
			toggleCore.handle({ type: "resize", w: 800, h: 600, dpr: 1 });
			togglePort.reply({
				t: "opened",
				pageCount: 1,
				sizes: [[0, 612, 792]],
				info: { pageCount: 1, encrypted: false, hasForm: false },
			});
			const darkJob = togglePort.sent.find((m): m is Extract<ToRaster, { t: "tile" }> => m.t === "tile");
			assert.ok(darkJob && darkJob.bake, "initial dark tile job must be in flight");
			const ti = toggleCore as unknown as {
				arrived: { tile: { key: string; arrived: boolean }; pixels: unknown }[];
				tiles: Map<string, { key: string; arrived: boolean; tex: unknown }>;
				frame(now: number): void;
			};
			// Toggle dark -> light (drops dark tile while job is still running), then back to dark (recreates tile under same key).
			toggleCore.command({ type: "options", options: { dark: false } });
			toggleCore.command({ type: "options", options: { dark: true } });
			ti.frame(120);
			const recreated = [...ti.tiles.values()].find((t) => t.key.startsWith("0:"));
			assert.ok(recreated, "recreated dark tile must exist after dark->light->dark");
			togglePort.reply({
				t: "tile",
				id: darkJob.id,
				buf: new ArrayBuffer(darkJob.w * darkJob.h * 4),
				w: darkJob.w,
				h: darkJob.h,
				ms: 2,
				heap: 0,
				baked: true,
			});
			assert.ok(recreated.arrived || recreated.tex, "recreated live tile must adopt returning dark render");
			if (!recreated.tex) {
				assert.equal(ti.arrived.length, 1, "adopted pixels must be queued for upload");
				ti.frame(136);
			}
			assert.ok(recreated.tex, "adopted pixels must upload cleanly onto the recreated live tile");
		} finally {
			toggleCore.dispose();
		}
	} finally {
		env.restore();
	}
});

test("2D tries the GPU first unless the caller asks for CPU memory or WebGL2 just failed, and only a CPU canvas warms bitmaps", () => {
	const env = installFake2dGlobals();
	try {
		const make = (...args: [want: "canvas2d" | "webgl2", fallback: boolean, cpu2d?: boolean]) =>
			createCompositor(new env.FakeOffscreenCanvas(8, 8) as unknown as OffscreenCanvas, args[0], args[1], undefined, args[2]) as InstanceType<typeof Canvas2DCompositor>;
		// `auto` (fallback allowed) resolved to canvas2d, and a canvas2d the host pinned
		assert.equal(make("canvas2d", true).cpu, false);
		assert.equal(make("canvas2d", false).cpu, false);
		assert.equal(make("canvas2d", false, true).cpu, true);
		assert.equal(make("webgl2", true).cpu, true);
		assert.throws(() => make("webgl2", false));

		const bitmap = { width: 8, height: 8 } as unknown as ImageBitmap;
		make("canvas2d", true).warm(bitmap);
		assert.equal(env.counters.drawImage, 0, "no read-back of a GPU bitmap");
		make("canvas2d", true, true).warm(bitmap);
		assert.equal(env.counters.drawImage, 1);
	} finally {
		env.restore();
	}
});
