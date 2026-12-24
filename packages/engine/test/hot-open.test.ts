import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire, register } from "node:module";
import { test } from "node:test";
import { resolveInitialPage } from "../src/layout.ts";
import { StandbyWorkerPool, type StandbyKey } from "../src/worker-pool.ts";
import { startWorker } from "../src/worker-start.ts";

register(
	`data:text/javascript,${encodeURIComponent(
		"export async function resolve(s, c, n) { try { return await n(s, c); } catch (e) { if (s.startsWith('.') && !s.endsWith('.ts')) return n(s + '.ts', c); throw e; } }",
	)}`,
);

const { ViewerCore } = await import("../src/core.ts");
const { PDFDocument, StandardFonts } = createRequire(import.meta.url)("pdf-lib");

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
	emitMessage(data: unknown) {
		for (const l of [...(this.listeners.get("message") ?? [])]) l({ data });
		this.onmessage?.({ data });
	}
	fail(message = "worker error") {
		for (const l of [...(this.listeners.get("error") ?? [])]) l({ message });
	}
}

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
			TEXTURE_WRAP_T: 0x2803,
			LINEAR: 0x2601,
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

function spawnBuiltRasterWorker(
	wasmBytes: Uint8Array,
	hooks?: {
		createImageBitmap?: (src: unknown) => Promise<unknown>;
		ImageData?: new (data: Uint8ClampedArray, w: number, h: number) => unknown;
		/** pass `undefined` for a worker without FileReaderSync (Safari Lockdown Mode) */
		FileReaderSync?: unknown;
		wrapExports?: (exports: WebAssembly.Exports) => WebAssembly.Exports;
	},
) {
	const workerSource = readFileSync(new URL("../dist/raster-worker.js", import.meta.url), "utf8");
	const posted: unknown[] = [];
	const trackedPorts: MessagePort[] = [];
	const trackedTimers = new Set<ReturnType<typeof setTimeout>>();
	const trackedIntervals = new Set<ReturnType<typeof setInterval>>();
	let fetches = 0;
	let instantiations = 0;

	class TrackedMessageChannel extends MessageChannel {
		constructor() {
			super();
			trackedPorts.push(this.port1, this.port2);
		}
	}
	class SyncBlob {
		private data: Uint8Array<ArrayBuffer>;
		readonly size: number;
		constructor(bytes: Uint8Array<ArrayBuffer>) {
			this.data = bytes;
			this.size = bytes.byteLength;
		}
		slice(start = 0, end = this.size) {
			return new SyncBlob(this.data.slice(start, end));
		}
		async arrayBuffer() {
			return this.data.slice().buffer;
		}
		_bytes() {
			return this.data;
		}
	}
	class FakeFileReaderSync {
		readAsArrayBuffer(blob: SyncBlob) {
			return blob._bytes().slice().buffer;
		}
	}
	const fakeWebAssembly = {
		Module: WebAssembly.Module,
		Instance: WebAssembly.Instance,
		Memory: WebAssembly.Memory,
		Table: WebAssembly.Table,
		CompileError: WebAssembly.CompileError,
		LinkError: WebAssembly.LinkError,
		RuntimeError: WebAssembly.RuntimeError,
		validate: WebAssembly.validate.bind(WebAssembly),
		compile: WebAssembly.compile.bind(WebAssembly),
		instantiate: (src: BufferSource | WebAssembly.Module, imports: WebAssembly.Imports = {}) => {
			instantiations++;
			return WebAssembly.instantiate(src as BufferSource, imports).then((result) => {
				if (!hooks?.wrapExports) return result;
				const instance = { exports: hooks.wrapExports(result.instance.exports) };
				return { ...result, instance };
			});
		},
	};
	const fakeSelf: Record<string, unknown> = {
		postMessage: (m: unknown) => posted.push(m),
		onmessage: null as ((ev: MessageEvent) => void) | null,
		location: { href: "https://example.test/raster-worker.js" },
	};
	fakeSelf.self = fakeSelf;
	const fakeFetch = async () => {
		fetches++;
		return {
			ok: true,
			status: 200,
			headers: new Headers({ "Content-Type": "application/wasm" }),
			arrayBuffer: async () => wasmBytes.slice().buffer,
		};
	};
	const runner = new Function(
		"self",
		"fetch",
		"WebAssembly",
		"MessageChannel",
		"FileReaderSync",
		"console",
		"location",
		"setTimeout",
		"clearTimeout",
		"setInterval",
		"clearInterval",
		"createImageBitmap",
		"ImageData",
		workerSource,
	);
	runner(
		fakeSelf,
		fakeFetch,
		fakeWebAssembly,
		TrackedMessageChannel,
		hooks && "FileReaderSync" in hooks ? hooks.FileReaderSync : FakeFileReaderSync,
		{ ...console, error: () => {} },
		fakeSelf.location,
		((fn: (...a: unknown[]) => void, ms?: number, ...rest: unknown[]) => {
			const id = setTimeout((...a: unknown[]) => {
				trackedTimers.delete(id);
				fn(...a);
			}, ms, ...rest);
			trackedTimers.add(id);
			return id;
		}) as typeof setTimeout,
		((id: ReturnType<typeof setTimeout>) => {
			trackedTimers.delete(id);
			clearTimeout(id);
		}) as typeof clearTimeout,
		((fn: (...a: unknown[]) => void, ms?: number, ...rest: unknown[]) => {
			const id = setInterval(fn, ms, ...rest);
			trackedIntervals.add(id);
			return id;
		}) as typeof setInterval,
		((id: ReturnType<typeof setInterval>) => {
			trackedIntervals.delete(id);
			clearInterval(id);
		}) as typeof clearInterval,
		hooks?.createImageBitmap,
		hooks?.ImageData,
	);
	return {
		posted,
		get fetches() {
			return fetches;
		},
		get instantiations() {
			return instantiations;
		},
		blob(bytes: Uint8Array<ArrayBuffer>) {
			return new SyncBlob(bytes);
		},
		send(data: unknown) {
			(fakeSelf.onmessage as (ev: MessageEvent) => void)({ data } as MessageEvent);
		},
		dispose() {
			for (const id of trackedTimers) clearTimeout(id);
			for (const id of trackedIntervals) clearInterval(id);
			for (const p of trackedPorts) p.close();
		},
	};
}

async function makePdf(pageCount: number, tag: string, landscapePages?: ReadonlySet<number>): Promise<Uint8Array<ArrayBuffer>> {
	const pdf = await PDFDocument.create();
	const font = await pdf.embedFont(StandardFonts.Helvetica);
	for (let i = 0; i < pageCount; i++) {
		const dims: [number, number] = landscapePages?.has(i) ? [792, 611.28] : [612, 792];
		pdf.addPage(dims).drawText(`${tag} page ${i + 1}`, { x: 72, y: dims[1] - 92, size: 16, font });
	}
	return new Uint8Array(await pdf.save());
}

test("resolveInitialPage resolves initialCamera, initialOffset, fraction, and initialPage identically to ViewerCore.initCamera", () => {
	const sizes = Array.from({ length: 20 }, (_, i) => ({ w: 612, h: i % 2 === 0 ? 792 : 600 }));
	const base = { vw: 1280, vh: 860, pageGap: 12, initialZoom: "fit-width" as const, minZoom: 0.1, maxZoom: 24, initialPage: 0, initialOffset: null, initialCamera: null };

	// initialCamera at page 7 top (each pair of pages = 792 + 12 + 600 + 12 = 1416pt)
	assert.equal(resolveInitialPage(sizes, { ...base, initialCamera: { x: -306, y: 12 + 3 * 1416 + 792 + 12, zoom: 1.5 } }), 7);
	// initialCamera sitting in the pageGap just below page 0 selects the next page (index 1)
	assert.equal(resolveInitialPage(sizes, { ...base, initialCamera: { x: -306, y: 12 + 792 + 6, zoom: 1.5 } }), 1);
	// initialOffset converts css px to doc points using fit-width zoom ((1280-32)/612 = 2 -> clamped to 2)
	assert.equal(resolveInitialPage(sizes, { ...base, initialOffset: (12 + 1416 * 2 + 20) * 2 }), 4);
	// fraction 0 -> page 0, fraction 1 -> last visible page near doc end
	assert.equal(resolveInitialPage(sizes, { ...base, fraction: 0 }), 0);
	const atEnd = resolveInitialPage(sizes, { ...base, fraction: 1 });
	assert.ok(atEnd >= 18 && atEnd <= 19, `expected near end page, got ${atEnd}`);
	// initialPage clamped cleanly; empty sizes returns 0
	assert.equal(resolveInitialPage(sizes, { ...base, initialPage: 99 }), 19);
	assert.equal(resolveInitialPage([], { ...base, initialPage: 5 }), 0);

	// 1. Exact viewport-edge boundary: page 0 bottom = 12 + 792 = 804 (0px visible -> page 1, matching ViewerCore.pagesIn).
	const uniform = Array.from({ length: 10 }, () => ({ w: 612, h: 792 }));
	assert.equal(
		resolveInitialPage(uniform, { ...base, vw: 800, vh: 600, initialZoom: 1, initialOffset: 804 }),
		1,
		"exact bottom edge of page 0 has 0px visible and must resolve to page 1",
	);
	assert.equal(
		resolveInitialPage(uniform, { ...base, vw: 800, vh: 600, initialZoom: 1, initialOffset: 803.5 }),
		0,
		"0.5pt inside page 0 bottom must still resolve to page 0",
	);

	// 2. Explicit initialTarget page takes precedence over saved initialOffset (matching ViewerCore.initCamera).
	assert.equal(
		resolveInitialPage(uniform, { ...base, vw: 800, vh: 600, initialZoom: 1, initialPage: 7, initialOffset: 0, hasTargetPage: true }),
		7,
		"explicit target page must take precedence over saved initialOffset",
	);
	assert.equal(
		resolveInitialPage(uniform, { ...base, vw: 800, vh: 600, initialZoom: 1, initialPage: 7, initialOffset: 0, hasTargetPage: true, initialCamera: { x: 0, y: 1620, zoom: 1 } }),
		2,
		"initialCamera must still take precedence over explicit target page",
	);

	// 3. fit-page on mixed-size pages uses rects[initialPage] (not rects[0]), matching ViewerCore.fitZoom("page", page).
	const mixed = [
		{ w: 1400, h: 1800 }, // page 0 tall/wide -> fitZoom("page", 0) ≈ 0.376
		{ w: 612, h: 792 },
		{ w: 612, h: 792 },
		{ w: 612, h: 792 }, // page 3 -> fitZoom("page", 3) ≈ 0.854
		{ w: 612, h: 792 },
		{ w: 612, h: 792 },
		{ w: 612, h: 792 },
		{ w: 612, h: 792 },
	];
	// At vw=900, vh=700, pageGap=12:
	//   rects[0].h=1800 -> y1=1824, y2=2628, y3=3432; fitZoom("page", 3) = (700 - 24)/792 = 0.853535...
	//   initialOffset = 3440 * 0.853535 ≈ 2936 -> camY = 3440 -> page 3! (Whereas rects[0] gave zoom=0.3755 -> camY=7817 -> page 7!)
	assert.equal(
		resolveInitialPage(mixed, { ...base, vw: 900, vh: 700, initialZoom: "fit-page", initialPage: 3, initialOffset: 2936 }),
		3,
		"fit-page with initialPage=3 must compute zoom from rects[3], not rects[0]",
	);
});

test("StandbyWorkerPool.park recycles workers with reset-token barrier without displacing fresh standby workers or breaking replenish", () => {
	const pool = new StandbyWorkerPool({ defaultIdleMs: 60_000, replenishDelayMs: 50 });
	const key: StandbyKey = { kind: "raster", url: "https://example.test/raster-worker.js", workerType: "module", wasmUrl: "https://example.test/pdfium.wasm" };

	// 1. Park a recycled worker with an in-flight reset token; claiming before reset-done preserves the token.
	const w1 = new FakeWorker();
	assert.equal(pool.park(key, w1 as unknown as Worker, { resetToken: 7 }), true);
	assert.equal(pool.has("raster", key), true);
	const c1 = pool.claim(key);
	assert.ok(c1);
	assert.equal(c1.worker, w1);
	assert.equal(c1.booted, true);
	assert.equal(c1.pendingResetToken, 7);

	// 2. If reset-done arrives while parked, pendingResetToken clears to 0 before claim.
	const w2 = new FakeWorker();
	assert.equal(pool.park(key, w2 as unknown as Worker, { resetToken: 8 }), true);
	w2.emitMessage({ t: "reset-done", token: 999 }); // wrong token ignored
	w2.emitMessage({ t: "reset-done", token: 8 });
	const c2 = pool.claim(key);
	assert.ok(c2);
	assert.equal(c2.pendingResetToken, 0);

	// 3. A recycled worker never displaces a fresh never-used standby worker.
	const fresh = new FakeWorker();
	pool.warm(key, () => fresh as unknown as Worker);
	const recycled = new FakeWorker();
	assert.equal(pool.park(key, recycled as unknown as Worker, { resetToken: 9 }), false);
	assert.equal(pool.claim(key)?.worker, fresh);

	// 4. Error while parked evicts and terminates the parked worker cleanly.
	const bad = new FakeWorker();
	assert.equal(pool.park(key, bad as unknown as Worker, { resetToken: 10 }), true);
	bad.fail("crash");
	assert.equal(bad.terminated, true);
	assert.equal(pool.claim(key), null);

	pool.dispose();
});

test("startWorker.detach removes error and boot listeners before recycling a worker", async () => {
	const w = new FakeWorker();
	let crashes = 0;
	const started = startWorker({
		create: () => w as unknown as Worker,
		adopted: { worker: w as unknown as Worker, booted: true },
		onLoadFailed: () => assert.fail("unexpected load failure"),
		onCrashed: () => crashes++,
		stopped: () => false,
	});
	assert.equal(await started.booted, w);
	assert.equal(w.listeners.get("error")?.length, 1);
	started.detach();
	assert.equal(w.listeners.get("error")?.length, 0);
	w.fail("later crash in next viewer");
	assert.equal(crashes, 0, "detached error listener must never fire after worker handoff");
});

test("built raster-worker resets cleanly across rapid open/close/reopen without re-instantiating WASM and preserves exact mixed-size dims", async () => {
	const wasmBytes = new Uint8Array(readFileSync(new URL("../src/pdfium/pdfium.wasm", import.meta.url)));
	const pdfA = await makePdf(3, "DocA");
	const pdfB = await makePdf(2, "DocB");
	const pdfC = await makePdf(70, "DocC", new Set([9]));

	const worker = spawnBuiltRasterWorker(wasmBytes);
	const portsToClose: MessagePort[] = [];
	try {
		// 1. Open DocA (3 pages) with eager tile on page 0.
		const chA = new MessageChannel();
		portsToClose.push(chA.port1, chA.port2);
		const openedA = new Promise<Record<string, unknown>>((resolve) => {
			chA.port2.onmessage = (ev) => {
				if (ev.data?.t === "opened") resolve(ev.data);
			};
		});
		worker.send({
			t: "init",
			source: { kind: "blob", blob: worker.blob(pdfA) },
			port: chA.port1,
			wasmUrl: "https://example.test/pdfium.wasm",
			sizes: { all: true },
			eagerTile: { page: 0, bakeTag: "" },
		});
		const resA = await openedA;
		assert.equal(resA.pageCount, 3);
		assert.equal(worker.instantiations, 1);

		// 2. Rapid close + superseded open (DocB) + close + resumed open (DocC, 70 pages, initialCamera at page 5).
		// DocB must be skipped cleanly; DocC must reuse the warm PDFium instance (0 extra WASM instantiations),
		// stop sequential size reading early via `untilY`, and eagerly render page 5!
		const chB = new MessageChannel();
		const chC = new MessageChannel();
		portsToClose.push(chB.port1, chB.port2, chC.port1, chC.port2);
		const seenB: unknown[] = [];
		chB.port2.onmessage = (ev) => seenB.push(ev.data);

		let openedC: Record<string, unknown> | null = null;
		let eagerC: Record<string, unknown> | null = null;
		let textC = "";
		const doneC = new Promise<void>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error("DocC timed out")), 10_000);
			chC.port2.onmessage = (ev) => {
				const d = ev.data as Record<string, unknown>;
				if (d.t === "error") {
					clearTimeout(timer);
					reject(new Error(String(d.message)));
				}
				if (d.t === "opened") openedC = d;
				if (d.t === "eager-tile") {
					eagerC = d;
					chC.port2.postMessage({ t: "text", id: 99, page: 5, images: false });
				}
				if (d.t === "text" && d.id === 99) {
					textC = String.fromCodePoint(...(d.codes as Uint32Array));
					clearTimeout(timer);
					resolve();
				}
			};
		});

		const page5Y = 12 + 5 * (792 + 12);
		worker.send({ t: "reset", token: 1 });
		worker.send({
			t: "init",
			source: { kind: "blob", blob: worker.blob(pdfB) },
			port: chB.port1,
			wasmUrl: "https://example.test/pdfium.wasm",
			sizes: { all: true },
		});
		worker.send({ t: "reset", token: 2 });
		worker.send({
			t: "init",
			source: { kind: "blob", blob: worker.blob(pdfC) },
			port: chC.port1,
			wasmUrl: "https://example.test/pdfium.wasm",
			sizes: { all: true },
			eagerTile: {
				page: 0,
				view: {
					vw: 1280,
					vh: 860,
					pageGap: 12,
					initialZoom: "fit-width",
					minZoom: 0.1,
					maxZoom: 24,
					initialPage: 0,
					initialOffset: null,
					initialCamera: { x: -306, y: page5Y, zoom: 1.5 },
				},
				bakeTag: "",
			},
		});

		await doneC;
		assert.equal(worker.instantiations, 1, "recycling raster worker must reuse warm PDFium without re-instantiating WASM");
		assert.equal(worker.fetches, 1, "recycling raster worker must not re-fetch pdfium.wasm");
		assert.deepEqual(seenB, [], "superseded DocB init must never post messages to its port");
		assert.ok(worker.posted.some((m) => (m as { t?: string; token?: number }).t === "reset-done" && (m as { token?: number }).token === 1));
		assert.ok(worker.posted.some((m) => (m as { t?: string; token?: number }).t === "reset-done" && (m as { token?: number }).token === 2));
		assert.equal(openedC!.pageCount, 70);
		const sizesC = openedC!.sizes as [number, number, number][];
		assert.equal(sizesC.length, 70, "whole-file blob open must report exact dimensions for all 70 pages");
		const page9 = sizesC.find((s) => s[0] === 9);
		assert.ok(page9 && Math.abs(page9[1] - 792) < 0.1 && Math.abs(page9[2] - 611.28) < 0.1, `expected landscape page 9 (792x611.28), got ${JSON.stringify(page9)}`);
		assert.equal((openedC!.eager as { page: number }).page, 5, "eagerTile.view must resolve resumed initialCamera to page 5");
		assert.equal(eagerC!.page, 5);
		assert.equal(eagerC!.failed, undefined);
		assert.match(textC, /DocC page 6/, "reused worker must read DocC text cleanly with zero leakage from DocA/DocB");
	} finally {
		for (const p of portsToClose) p.close();
		worker.dispose();
	}
});

test("built raster-worker closes orphaned ImageBitmap and avoids closed-port writes when reset arrives mid-createImageBitmap", async () => {
	const wasmBytes = new Uint8Array(readFileSync(new URL("../src/pdfium/pdfium.wasm", import.meta.url)));
	const pdfA = await makePdf(2, "DarkA");
	const pdfB = await makePdf(2, "LightB");

	let releaseBitmap!: () => void;
	let bitmapStarted!: () => void;
	const bitmapStartedPromise = new Promise<void>((r) => {
		bitmapStarted = r;
	});
	const createdBitmaps: { closed: boolean; close(): void }[] = [];
	const worker = spawnBuiltRasterWorker(wasmBytes, {
		ImageData: class FakeImageData {
			data: Uint8ClampedArray;
			width: number;
			height: number;
			constructor(data: Uint8ClampedArray, width: number, height: number) {
				this.data = data;
				this.width = width;
				this.height = height;
			}
		},
		createImageBitmap: () => {
			const bmp = {
				closed: false,
				close() {
					this.closed = true;
				},
			};
			createdBitmaps.push(bmp);
			if (createdBitmaps.length === 1) {
				bitmapStarted();
				return new Promise((resolve) => {
					releaseBitmap = () => resolve(bmp);
				});
			}
			return Promise.resolve(bmp);
		},
	});
	const portsToClose: MessagePort[] = [];
	try {
		const chA = new MessageChannel();
		portsToClose.push(chA.port1, chA.port2);
		const seenA: Record<string, unknown>[] = [];
		chA.port2.onmessage = (ev) => seenA.push(ev.data as Record<string, unknown>);
		worker.send({
			t: "init",
			source: { kind: "blob", blob: worker.blob(pdfA) },
			port: chA.port1,
			wasmUrl: "https://example.test/pdfium.wasm",
			sizes: { all: true },
			eagerTile: {
				page: 0,
				bakeTag: "dark",
				bake: { gamma: 1, tone: [18, 18, 20, 232, 232, 236] },
			},
		});
		// Wait until DocA's baked eager tile is deterministically paused inside createImageBitmap.
		let startTimer: ReturnType<typeof setTimeout> | null = null;
		try {
			await Promise.race([
				bitmapStartedPromise,
				new Promise<never>((_, reject) => {
					startTimer = setTimeout(() => reject(new Error("timed out waiting for createImageBitmap to start")), 5_000);
				}),
			]);
		} finally {
			if (startTimer) clearTimeout(startTimer);
		}
		assert.equal(createdBitmaps.length, 1);

		// Now send reset + DocB init WHILE createImageBitmap is still pending.
		const chB = new MessageChannel();
		portsToClose.push(chB.port1, chB.port2);
		const openedB = new Promise<Record<string, unknown>>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error("DocB timed out")), 10_000);
			chB.port2.onmessage = (ev) => {
				const d = ev.data as Record<string, unknown>;
				if (d.t === "error") {
					clearTimeout(timer);
					reject(new Error(String(d.message)));
				}
				if (d.t === "eager-tile") {
					clearTimeout(timer);
					resolve(d);
				}
			};
		});
		worker.send({ t: "reset", token: 42 });
		worker.send({
			t: "init",
			source: { kind: "blob", blob: worker.blob(pdfB) },
			port: chB.port1,
			wasmUrl: "https://example.test/pdfium.wasm",
			sizes: { all: true },
			eagerTile: { page: 0, bakeTag: "" },
		});

		// Resolve DocA's orphaned createImageBitmap after reset was queued.
		releaseBitmap();
		const eagerB = await openedB;
		assert.equal(createdBitmaps[0]!.closed, true, "orphaned ImageBitmap from pre-reset epoch must be closed");
		assert.equal(
			seenA.some((m) => m.t === "eager-tile" || m.t === "error"),
			false,
			`pre-reset DocA port must not receive eager-tile or error after reset; got ${JSON.stringify(seenA)}`,
		);
		assert.ok(worker.posted.some((m) => (m as { t?: string; token?: number }).t === "reset-done" && (m as { token?: number }).token === 42));
		assert.equal(eagerB.page, 0);
		assert.equal(eagerB.baked, undefined);
		assert.equal(worker.instantiations, 1, "mid-bake reset must preserve warm PDFium instance");
	} finally {
		for (const p of portsToClose) p.close();
		worker.dispose();
	}
});

test("built raster-worker opens a Blob, renders and extracts text where workers have no FileReaderSync", async () => {
	const wasmBytes = new Uint8Array(readFileSync(new URL("../src/pdfium/pdfium.wasm", import.meta.url)));
	const pdf = await makePdf(3, "NoSyncReader");
	const worker = spawnBuiltRasterWorker(wasmBytes, { FileReaderSync: undefined });
	const ch = new MessageChannel();
	try {
		const seen: Record<string, unknown>[] = [];
		const done = new Promise<string>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error("timed out")), 10_000);
			ch.port2.onmessage = (ev) => {
				const d = ev.data as Record<string, unknown>;
				seen.push(d);
				if (d.t === "error") {
					clearTimeout(timer);
					reject(new Error(String(d.message)));
				}
				if (d.t === "eager-tile") ch.port2.postMessage({ t: "text", id: 7, page: 2, images: false });
				if (d.t === "text" && d.id === 7) {
					clearTimeout(timer);
					resolve(String.fromCodePoint(...(d.codes as Uint32Array)));
				}
			};
		});
		worker.send({
			t: "init",
			source: { kind: "blob", blob: worker.blob(pdf) },
			port: ch.port1,
			wasmUrl: "https://example.test/pdfium.wasm",
			sizes: { all: true },
			eagerTile: { page: 0, bakeTag: "" },
		});
		const text = await done;
		const opened = seen.find((d) => d.t === "opened")!;
		assert.equal(opened.pageCount, 3);
		const eager = seen.find((d) => d.t === "eager-tile")!;
		assert.equal(eager.failed, undefined);
		assert.equal((eager.buf as ArrayBuffer).byteLength, (eager.w as number) * (eager.h as number) * 4);
		assert.match(text, /NoSyncReader page 3/);
	} finally {
		ch.port1.close();
		ch.port2.close();
		worker.dispose();
	}
});

/** Minimal valid 1-page PDF encrypted with Standard Security Handler (V=1, R=2, 40-bit RC4). */
function makeEncryptedPdf(userPassword: string): Uint8Array<ArrayBuffer> {
	const pad = Uint8Array.from([
		0x28, 0xbf, 0x4e, 0x5e, 0x4e, 0x75, 0x8a, 0x41, 0x64, 0x00, 0x4e, 0x56, 0xff, 0xfa, 0x01, 0x08,
		0x2e, 0x2e, 0x00, 0xb6, 0xd0, 0x68, 0x3e, 0x80, 0x2f, 0x0c, 0xa9, 0xfe, 0x64, 0x53, 0x69, 0x7a,
	]);
	const padPwd = (s: string) => {
		const raw = new TextEncoder().encode(s);
		const out = new Uint8Array(32);
		const n = Math.min(32, raw.length);
		out.set(raw.subarray(0, n));
		if (n < 32) out.set(pad.subarray(0, 32 - n), n);
		return out;
	};
	const rc4 = (key: Uint8Array, data: Uint8Array) => {
		const s = Uint8Array.from({ length: 256 }, (_, i) => i);
		for (let i = 0, j = 0; i < 256; i++) {
			j = (j + s[i]! + key[i % key.length]!) & 0xff;
			[s[i], s[j]] = [s[j]!, s[i]!];
		}
		const out = new Uint8Array(data.length);
		for (let k = 0, i = 0, j = 0; k < data.length; k++) {
			i = (i + 1) & 0xff;
			j = (j + s[i]!) & 0xff;
			[s[i], s[j]] = [s[j]!, s[i]!];
			out[k] = data[k]! ^ s[(s[i]! + s[j]!) & 0xff]!;
		}
		return out;
	};
	const id = Uint8Array.from([0x01, 0x23, 0x45, 0x67, 0x89, 0xab, 0xcd, 0xef, 0x10, 0x32, 0x54, 0x76, 0x98, 0xba, 0xdc, 0xfe]);
	const perm = -4;
	const permBytes = new Uint8Array(4);
	new DataView(permBytes.buffer).setInt32(0, perm, true);
	const oKey = createHash("md5").update(padPwd("owner-key")).digest().subarray(0, 5);
	const oVal = rc4(oKey, padPwd(userPassword));
	const fileKey = createHash("md5").update(padPwd(userPassword)).update(oVal).update(permBytes).update(id).digest().subarray(0, 5);
	const uVal = rc4(fileKey, pad);
	const hex = (b: Uint8Array) => Array.from(b, (v) => v.toString(16).padStart(2, "0")).join("");

	const objs = [
		"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
		"2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
		"3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>\nendobj\n",
		`4 0 obj\n<< /Filter /Standard /V 1 /R 2 /O <${hex(oVal)}> /U <${hex(uVal)}> /P ${perm} >>\nendobj\n`,
	];
	let body = "%PDF-1.4\n";
	const offsets = [0];
	for (const obj of objs) {
		offsets.push(body.length);
		body += obj;
	}
	const xrefAt = body.length;
	body += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
	for (let i = 1; i < offsets.length; i++) body += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
	body += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R /Encrypt 4 0 R /ID [<${hex(id)}> <${hex(id)}>] >>\nstartxref\n${xrefAt}\n%%EOF\n`;
	return new Uint8Array(new TextEncoder().encode(body));
}

test("built raster-worker buffers unlock arriving during async blob read on fresh and reset-reused workers", async () => {
	const wasmBytes = new Uint8Array(readFileSync(new URL("../src/pdfium/pdfium.wasm", import.meta.url)));
	const password = "open-sesame";
	const pdf = makeEncryptedPdf(password);
	const worker = spawnBuiltRasterWorker(wasmBytes, { FileReaderSync: undefined });
	const portsToClose: MessagePort[] = [];

	const openWithDelayedUnlock = async () => {
		const ch = new MessageChannel();
		portsToClose.push(ch.port1, ch.port2);
		let releaseRead!: () => void;
		let readStarted!: () => void;
		const readStartedPromise = new Promise<void>((r) => {
			readStarted = r;
		});
		const delayedBlob = {
			size: pdf.byteLength,
			arrayBuffer: () => {
				readStarted();
				return new Promise<ArrayBuffer>((resolve) => {
					releaseRead = () => resolve(pdf.slice().buffer);
				});
			},
		};
		const opened = new Promise<Record<string, unknown>>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error("timed out waiting for opened")), 10_000);
			ch.port2.onmessage = (ev) => {
				const d = ev.data as Record<string, unknown>;
				if (d.t === "error") {
					clearTimeout(timer);
					reject(new Error(`unexpected error (${String(d.code)}): ${String(d.message)}`));
				}
				if (d.t === "opened") {
					clearTimeout(timer);
					resolve(d);
				}
			};
		});
		worker.send({
			t: "init",
			source: { kind: "blob", blob: delayedBlob },
			port: ch.port1,
			wasmUrl: "https://example.test/pdfium.wasm",
			sizes: { all: true },
		});
		// Wait until PDFium is loaded and readBlobWhole() is awaiting blob.arrayBuffer().
		await readStartedPromise;
		ch.port2.postMessage({ t: "unlock", password });
		// Give MessagePort delivery a macrotask turn to execute port.onmessage before releasing the read.
		await new Promise((r) => setTimeout(r, 20));
		releaseRead();
		return opened;
	};

	try {
		// 1. Fresh worker (P set, fileAccess === 0): unlock must be saved to pendingPassword, not silently dropped.
		const first = await openWithDelayedUnlock();
		assert.equal(first.pageCount, 1);

		// 2. Reused worker after reset (P and fileAccess both preserved, blobCopy === null):
		//    unlock must wait for readBlobWhole instead of running loadDocument before blobCopy exists.
		worker.send({ t: "reset", token: 99 });
		const deadline = Date.now() + 5_000;
		while (!worker.posted.some((m) => (m as { t?: string; token?: number }).t === "reset-done" && (m as { token?: number }).token === 99)) {
			if (Date.now() > deadline) throw new Error("timed out waiting for reset-done");
			await new Promise((r) => setTimeout(r, 10));
		}
		const second = await openWithDelayedUnlock();
		assert.equal(second.pageCount, 1);
	} finally {
		for (const p of portsToClose) p.close();
		worker.dispose();
	}
});

test("standby primes only an idle worker and releases the dummy render before opening a real PDF", { timeout: 10000 }, async () => {
	const bytes = new Uint8Array(readFileSync(new URL("../src/pdfium/pdfium.wasm", import.meta.url)));
	const pdf = await makePdf(2, "Standby");
	const wasmUrl = "https://example.test/pdfium.wasm";
	let coldHeap = 0;
	for (const mode of ["claimed", "idle", "trap"]) {
		const calls: string[] = [];
		const initialized = Promise.withResolvers<void>();
		const worker = spawnBuiltRasterWorker(bytes, {
			wrapExports(exports) {
				const wrapped = { ...exports };
				for (const name of ["PDFiumExt_Init", "FPDF_LoadCustomDocument", "FPDF_LoadPage", "FPDFBitmap_Create", "FPDF_RenderPageBitmap_Start",
					"FPDF_RenderPage_Close", "FPDFBitmap_Destroy", "FPDF_ClosePage", "FPDF_CloseDocument"]) {
					wrapped[name] = (...args: number[]) => {
						calls.push(name);
						if (name === "PDFiumExt_Init") setImmediate(initialized.resolve);
						if (name === "FPDFBitmap_Create") calls.push(args.slice(0, 2).join("x"));
						if (mode === "trap" && name === "FPDF_RenderPageBitmap_Start" && args[4] === 64) throw new WebAssembly.RuntimeError("unreachable");
						const result = (exports[name] as Function)(...args);
						if (name === "FPDF_RenderPageBitmap_Start") calls.push(String(result));
						return result;
					};
				}
				return wrapped;
			},
		});
		const ch = new MessageChannel();
		try {
			worker.send({ t: "warmup", wasmUrl });
			if (mode !== "claimed") await initialized.promise;
			const tile = Promise.withResolvers<ArrayBuffer>();
			let opened: { pageCount: number; openPages: number[]; cacheBytes: number; wasmBytes: number } | undefined;
			ch.port2.onmessage = ({ data }) => {
				if (data.t === "error" || data.failed) tile.reject(new Error(data.message ?? "render failed"));
				if (data.t === "opened") opened = data;
				if (data.t === "eager-tile") tile.resolve(data.buf);
			};
			worker.send({ t: "init", wasmUrl, source: { kind: "blob", blob: worker.blob(pdf) }, port: ch.port1, eagerTile: { page: 0 } });
			const pixels = await tile.promise;
			assert.ok(opened);
			assert.equal(opened.pageCount, 2);
			assert.deepEqual(opened.openPages, []);
			assert.equal(opened.cacheBytes, pdf.length);
			if (mode === "claimed") coldHeap = opened.wasmBytes;
			assert.equal(opened.wasmBytes, coldHeap);
			assert.equal(worker.instantiations, mode === "trap" ? 2 : 1);
			// Frozen eager RGBA output from 0960cd2.
			assert.equal(createHash("sha256").update(new Uint8Array(pixels)).digest("hex"), "885a639978183234900cb5397868f35bde2c62147fe597d6ff1a9c76c657582b");
			const beforeOpen = calls.slice(0, calls.lastIndexOf("FPDF_LoadCustomDocument"));
			if (mode === "claimed") assert.deepEqual(beforeOpen, ["PDFiumExt_Init"]);
			if (mode === "idle") {
				assert.deepEqual(beforeOpen, ["PDFiumExt_Init", "FPDF_LoadCustomDocument", "FPDF_LoadPage", "FPDFBitmap_Create", "64x64",
					"FPDF_RenderPageBitmap_Start", "2", "FPDF_RenderPage_Close", "FPDFBitmap_Destroy", "FPDF_ClosePage", "FPDF_CloseDocument"]);
			}
		} finally {
			ch.port1.close();
			ch.port2.close();
			worker.dispose();
		}
	}
});

test("a bitmap PDFium cannot allocate fails that tile as out of memory, and pointers past 2 GB read the right pixels", { timeout: 10000 }, async () => {
	const wasm = new Uint8Array(readFileSync(new URL("../src/pdfium/pdfium.wasm", import.meta.url)));
	const pdf = await makePdf(1, "Pixels");
	const wasmUrl = "https://example.test/pdfium.wasm";
	const run = async (mode: "ok" | "null" | "high" | "outside") => {
		const calls: string[] = [];
		const worker = spawnBuiltRasterWorker(wasm, {
			wrapExports(exports) {
				const real = exports as Record<string, Function>;
				return {
					...exports,
					FPDFBitmap_Create: (...a: number[]) => (mode === "null" ? 0 : real.FPDFBitmap_Create!(...a)),
					FPDFBitmap_FillRect: (...a: number[]) => {
						calls.push("fill");
						return real.FPDFBitmap_FillRect!(...a);
					},
					FPDFBitmap_GetBuffer: (...a: number[]) => {
						if (mode === "outside") return 0x7fffff00;
						return real.FPDFBitmap_GetBuffer!(...a) - (mode === "high" ? 2 ** 32 : 0);
					},
				} as WebAssembly.Exports;
			},
		});
		const ch = new MessageChannel();
		try {
			const results: Record<string, any> = {};
			const both = Promise.withResolvers<void>();
			ch.port2.onmessage = ({ data }) => {
				if (data.t === "opened") ch.port2.postMessage({ t: "tile", id: 7, page: 0, scale: 0.1, x: 0, y: 0, w: 61, h: 79 });
				if (data.t === "eager-tile") results.eager = data;
				if (data.t === "tile" || data.t === "error") results.tile = data;
				if (results.eager && results.tile) both.resolve();
			};
			worker.send({ t: "init", wasmUrl, source: { kind: "blob", blob: worker.blob(pdf) }, port: ch.port1, eagerTile: { page: 0 } });
			await both.promise;
			return { ...results, calls } as { eager: any; tile: any; calls: string[] };
		} finally {
			ch.port2.close();
			worker.dispose();
		}
	};
	const ok = await run("ok");
	assert.equal(ok.tile.t, "tile");
	assert.ok(!ok.eager.failed);
	const high = await run("high");
	assert.deepEqual(new Uint8Array(high.tile.buf), new Uint8Array(ok.tile.buf), "a signed pointer is the same address");
	assert.deepEqual(new Uint8Array(high.eager.buf), new Uint8Array(ok.eager.buf));
	for (const mode of ["null", "outside"] as const) {
		const { eager, tile, calls } = await run(mode);
		assert.equal(eager.failed, true, mode);
		assert.equal(tile.t, "error", mode);
		assert.deepEqual([tile.code, tile.trap, tile.id], ["unknown", "oom", 7], mode);
		if (mode === "null") assert.deepEqual(calls, [], "PDFium is never handed a null bitmap");
	}
});
