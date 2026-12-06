import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { matchesPageBitmapCache, PAGE_BITMAP_CACHE_MAX_BYTES, REDECODE_BASE_MS, REDECODE_TILE_MS, shouldCacheWholePage, slicePageBitmap } from "../src/scan-cache.ts";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

test("shouldCacheWholePage enables caching only for partial reduce=1 tiles on redecode pages within the 24 MiB cap", () => {
	const redecode = new Set([2]);
	const seen = { page: 2, scale: 2, pw: 1500, ph: 2000 };
	assert.equal(shouldCacheWholePage({ page: 2, scale: 2, pw: 1500, ph: 2000, w: 512, h: 512, reduce: 1, redecodePages: redecode, seenPartial: seen }), true);
	// First partial tile on a worker stays tile-sized so 4-worker 4-tile splits never overwork
	assert.equal(shouldCacheWholePage({ page: 2, scale: 2, pw: 1500, ph: 2000, w: 512, h: 512, reduce: 1, redecodePages: redecode, seenPartial: null }), false);
	// Non-redecode page stays uncached
	assert.equal(shouldCacheWholePage({ page: 0, scale: 2, pw: 1500, ph: 2000, w: 512, h: 512, reduce: 1, redecodePages: redecode, seenPartial: { page: 0, scale: 2, pw: 1500, ph: 2000 } }), false);
	// Whole-page request (base tile) does not duplicate into cache
	assert.equal(shouldCacheWholePage({ page: 2, scale: 1, pw: 600, ph: 800, w: 600, h: 800, reduce: 1, redecodePages: redecode, seenPartial: { page: 2, scale: 1, pw: 600, ph: 800 } }), false);
	// Reduced-resolution motion tile skips whole-page cache
	assert.equal(shouldCacheWholePage({ page: 2, scale: 2, pw: 1500, ph: 2000, w: 512, h: 512, reduce: 2, redecodePages: redecode, seenPartial: seen }), false);
	// Oversized zoomed page exceeding 24 MiB cap stays uncached to bound JS heap
	assert.equal(shouldCacheWholePage({ page: 2, scale: 4, pw: 3000, ph: 3000, w: 512, h: 512, reduce: 1, redecodePages: redecode, seenPartial: { page: 2, scale: 4, pw: 3000, ph: 3000 } }), false);
	assert.equal(PAGE_BITMAP_CACHE_MAX_BYTES, 24 * 1024 * 1024);
	assert.ok(REDECODE_TILE_MS > 0 && REDECODE_BASE_MS >= REDECODE_TILE_MS);
});

test("matchesPageBitmapCache validates page, scale, pw, and ph strictly", () => {
	const entry = { page: 1, scale: 2, pw: 1200, ph: 1600, pixels: new Uint8Array(4) };
	assert.equal(matchesPageBitmapCache(entry, 1, 2, 1200, 1600), true);
	assert.equal(matchesPageBitmapCache(entry, 2, 2, 1200, 1600), false);
	assert.equal(matchesPageBitmapCache(entry, 1, 2.5, 1200, 1600), false);
	assert.equal(matchesPageBitmapCache(entry, 1, 2, 1201, 1600), false);
	assert.equal(matchesPageBitmapCache(null, 1, 2, 1200, 1600), false);
});

test("slicePageBitmap copies exact RGBA sub-rectangles and pads out-of-bounds pixels with opaque white", () => {
	const pw = 6;
	const ph = 4;
	const src = new Uint8Array(pw * ph * 4);
	for (let y = 0; y < ph; y++) {
		for (let x = 0; x < pw; x++) {
			const off = (y * pw + x) * 4;
			src[off] = x * 10;
			src[off + 1] = y * 20;
			src[off + 2] = x + y;
			src[off + 3] = 255;
		}
	}
	// Exact interior slice [2, 5) x [1, 3)
	const inner = new Uint8Array(slicePageBitmap(src, pw, ph, 2, 1, 3, 2));
	for (let y = 0; y < 2; y++) {
		for (let x = 0; x < 3; x++) {
			const off = (y * 3 + x) * 4;
			assert.deepEqual([...inner.subarray(off, off + 4)], [(x + 2) * 10, (y + 1) * 20, x + 2 + y + 1, 255]);
		}
	}
	// Edge-crossing slice extending past pw and ph: out-of-bounds pixels stay 0xff
	const edge = new Uint8Array(slicePageBitmap(src, pw, ph, 5, 3, 2, 2));
	assert.deepEqual([...edge.subarray(0, 4)], [50, 60, 8, 255]);
	assert.deepEqual([...edge.subarray(4, 8)], [255, 255, 255, 255]);
	assert.deepEqual([...edge.subarray(8, 12)], [255, 255, 255, 255]);
	assert.deepEqual([...edge.subarray(12, 16)], [255, 255, 255, 255]);
});

test("slicePageBitmap adversarial 100 slices of 512x512 stay under CI-safe 500ms CPU budget", () => {
	const pw = 1536;
	const ph = 2048;
	const src = new Uint8Array(pw * ph * 4);
	src.fill(0xab);
	const cpu0 = process.cpuUsage();
	for (let i = 0; i < 100; i++) {
		const buf = slicePageBitmap(src, pw, ph, (i % 3) * 512, (i % 4) * 512, 512, 512);
		assert.equal(buf.byteLength, 512 * 512 * 4);
	}
	const used = process.cpuUsage(cpu0);
	const cpuMs = (used.user + used.system) / 1000;
	assert.ok(cpuMs < 500, `100 tile slices used ${cpuMs.toFixed(1)}ms CPU (budget 500ms)`);
});

/** Builds a minimal multi-page PDF containing an uncompressed RGB raster image on every page. */
function buildImagePdf(pageCount: number, imgW = 32, imgH = 32): Uint8Array {
	const objects: string[] = [];
	const imgBytes = imgW * imgH * 3;
	const raw = new Uint8Array(imgBytes);
	for (let y = 0; y < imgH; y++) {
		for (let x = 0; x < imgW; x++) {
			const off = (y * imgW + x) * 3;
			raw[off] = (x * 7) & 0xff;
			raw[off + 1] = (y * 11) & 0xff;
			raw[off + 2] = ((x + y) * 5) & 0xff;
		}
	}
	const rawStr = Buffer.from(raw).toString("latin1");
	// Obj 1: Catalog, Obj 2: Pages, per page: Page, Content, Image
	const kids: string[] = [];
	const pageObjs: string[] = [];
	for (let i = 0; i < pageCount; i++) {
		const pageId = 3 + i * 3;
		const contentId = pageId + 1;
		const imageId = pageId + 2;
		kids.push(`${pageId} 0 R`);
		const content = `q 600 0 0 800 0 0 cm /Im0 Do Q`;
		pageObjs.push(
			`${pageId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Resources << /XObject << /Im0 ${imageId} 0 R >> >> /Contents ${contentId} 0 R >>\nendobj\n`,
			`${contentId} 0 obj\n<< /Length ${content.length} >>\nstream\n${content}\nendstream\nendobj\n`,
			`${imageId} 0 obj\n<< /Type /XObject /Subtype /Image /Width ${imgW} /Height ${imgH} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length ${imgBytes} >>\nstream\n${rawStr}\nendstream\nendobj\n`,
		);
	}
	objects.push(
		`1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n`,
		`2 0 obj\n<< /Type /Pages /Kids [${kids.join(" ")}] /Count ${pageCount} >>\nendobj\n`,
		...pageObjs,
	);
	const parts: string[] = ["%PDF-1.4\n"];
	const offsets: number[] = [0];
	let pos = parts[0]!.length;
	for (const obj of objects) {
		offsets.push(pos);
		parts.push(obj);
		pos += obj.length;
	}
	const xrefPos = pos;
	parts.push(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`);
	for (let i = 1; i < offsets.length; i++) parts.push(`${String(offsets[i]!).padStart(10, "0")} 00000 n \n`);
	parts.push(`trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`);
	return Uint8Array.from(Buffer.from(parts.join(""), "latin1"));
}

test("built raster-worker evicts heavy pages after renderTile WASM growth and slices redecode-heavy image pages byte-identically", async () => {
	const workerSrc = readFileSync(join(ROOT, "dist/raster-worker.js"), "utf8");
	const wasmBytes = readFileSync(join(ROOT, "dist/pdfium.wasm"));
	const pdfBytes = buildImagePdf(3, 32, 32);

	const runWorker = async (simulateSlowRender: boolean, simulateHeavyGrowth: boolean) => {
		const sent: any[] = [];
		let renderStartCalls = 0;
		let closePageCalls = 0;
		let memoryGrowApplied = false;
		const intervals = new Set<ReturnType<typeof setInterval>>();
		const timeouts = new Set<ReturnType<typeof setTimeout>>();
		const trackedPorts: MessagePort[] = [];
		const origPerfNow = performance.now.bind(performance);
		let fakeClockOffset = 0;

		const port = {
			onmessage: null as ((ev: { data: any }) => void) | null,
			postMessage(msg: any) {
				sent.push(msg);
			},
		};
		const fakeSelf: Record<string, any> = {
			onmessage: null as ((ev: { data: any }) => void) | null,
			postMessage(msg: any) {
				sent.push(msg);
			},
			location: { href: "https://example.test/raster-worker.js" },
		};
		fakeSelf.self = fakeSelf;

		class TrackedMessageChannel extends MessageChannel {
			constructor() {
				super();
				trackedPorts.push(this.port1, this.port2);
			}
		}
		class FakeFileReaderSync {
			readAsArrayBuffer(blob: { _bytes: Uint8Array }) {
				return blob._bytes.slice().buffer;
			}
		}
		const makeBlob = (bytes: Uint8Array): any => ({
			size: bytes.byteLength,
			_bytes: bytes,
			slice(start = 0, end = bytes.byteLength) {
				return makeBlob(bytes.subarray(start, end));
			},
		});

		const wrapExports = (exportsObj: WebAssembly.Exports) => {
			const copy: Record<string, unknown> = Object.assign({}, exportsObj);
			const wasmMalloc = copy.malloc as (n: number) => number;
			const wasmFree = copy.free as (p: number) => void;
			const origRender = copy.FPDF_RenderPageBitmap_Start as (...a: unknown[]) => unknown;
			const origClose = copy.FPDF_ClosePage as (...a: unknown[]) => unknown;
			copy.FPDF_RenderPageBitmap_Start = (...a: unknown[]) => {
				renderStartCalls++;
				if (simulateSlowRender && renderStartCalls === 1) fakeClockOffset += REDECODE_BASE_MS + 30;
				if (simulateHeavyGrowth && !memoryGrowApplied && wasmMalloc && wasmFree) {
					memoryGrowApplied = true;
					// Allocate and release 40 MiB through Emscripten's real heap allocator so WASM linear memory grows >= 16 MiB
					const ptr = wasmMalloc(40 * 1024 * 1024);
					if (ptr) wasmFree(ptr);
				}
				return origRender(...a);
			};
			copy.FPDF_ClosePage = (...a: unknown[]) => {
				closePageCalls++;
				return origClose(...a);
			};
			return copy;
		};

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
			instantiate: async (buf: any, imports: any) => {
				const res: any = await WebAssembly.instantiate(buf, imports);
				const inst = "instance" in res ? res.instance : res;
				const wrapped = Object.create(WebAssembly.Instance.prototype, {
					exports: { value: wrapExports(inst.exports) },
				});
				return "instance" in res ? { instance: wrapped, module: res.module } : wrapped;
			},
		};
		const fakeFetch = async () => ({
			ok: true,
			status: 200,
			headers: new Headers({ "Content-Type": "application/wasm" }),
			arrayBuffer: async () => wasmBytes.slice().buffer,
		});
		const fakePerformance = { now: () => origPerfNow() + fakeClockOffset };
		const trackedSetInterval = ((...a: any[]) => {
			const id = (setInterval as any)(...a);
			intervals.add(id);
			return id;
		}) as typeof setInterval;
		const trackedClearInterval = ((id: any) => {
			intervals.delete(id);
			clearInterval(id);
		}) as typeof clearInterval;
		const trackedSetTimeout = ((...a: any[]) => {
			const id = (setTimeout as any)(...a);
			timeouts.add(id);
			return id;
		}) as typeof setTimeout;
		const trackedClearTimeout = ((id: any) => {
			timeouts.delete(id);
			clearTimeout(id);
		}) as typeof clearTimeout;

		try {
			const fn = new Function(
				"self",
				"location",
				"fetch",
				"WebAssembly",
				"MessageChannel",
				"FileReaderSync",
				"performance",
				"setTimeout",
				"clearTimeout",
				"setInterval",
				"clearInterval",
				workerSrc,
			);
			fn(
				fakeSelf,
				fakeSelf.location,
				fakeFetch,
				fakeWebAssembly,
				TrackedMessageChannel,
				FakeFileReaderSync,
				fakePerformance,
				trackedSetTimeout,
				trackedClearTimeout,
				trackedSetInterval,
				trackedClearInterval,
			);

			const waitFor = async (pred: (m: any) => boolean) => {
				const deadline = origPerfNow() + 5000;
				while (origPerfNow() < deadline) {
					const hit = sent.find(pred);
					if (hit) return hit;
					await new Promise((r) => setTimeout(r, 5));
				}
				throw new Error(`timed out waiting for worker message; received: ${JSON.stringify(sent.map((m) => ({ t: m.t, code: m.code, message: m.message })))}`);
			};

			fakeSelf.onmessage({
				data: {
					t: "init",
					port,
					wasmUrl: "https://example.test/pdfium.wasm",
					source: { kind: "blob", blob: makeBlob(pdfBytes) },
					sizes: { all: true, pages: [0] },
				},
			});
			await waitFor((m) => m.t === "opened");

			// 1. Render base tile of page 0 (marks page 0 redecode-heavy when simulateSlowRender=true, heavy when simulateHeavyGrowth=true)
			port.onmessage!({ data: { t: "tile", id: 1, page: 0, scale: 1, x: 0, y: 0, w: 600, h: 800 } });
			await waitFor((m) => m.t === "tile" && m.id === 1);

			// 2. Render 4 partial 512x512 tiles of page 0 at scale 2 (pw=1200, ph=1600 -> 7.68 MiB <= 24 MiB)
			const tiles: Uint8Array[] = [];
			const coords = [
				[0, 0],
				[512, 0],
				[0, 512],
				[512, 512],
			] as const;
			for (let i = 0; i < coords.length; i++) {
				const id = 10 + i;
				port.onmessage!({ data: { t: "tile", id, page: 0, scale: 2, x: coords[i]![0], y: coords[i]![1], w: 512, h: 512 } });
				const res = await waitFor((m) => m.t === "tile" && m.id === id);
				tiles.push(new Uint8Array(res.buf));
			}

			// 3. A form edit on another page (e.g. same-named field or reset) must invalidate page 0's whole-page bitmap cache
			const rendersBeforeFormEdit = renderStartCalls;
			port.onmessage!({ data: { t: "form", seq: 1, report: false, op: { kind: "reset", page: 1 } } });
			port.onmessage!({ data: { t: "tile", id: 19, page: 0, scale: 2, x: 0, y: 0, w: 512, h: 512 } });
			await waitFor((m) => m.t === "tile" && m.id === 19);
			const renderedAfterOtherPageFormEdit = renderStartCalls - rendersBeforeFormEdit;

			// 4. Render page 1: if page 0 caused heavy WASM growth during renderTile, page 0 must be closed before page 1 loads!
			const closesBeforePage1 = closePageCalls;
			port.onmessage!({ data: { t: "tile", id: 20, page: 1, scale: 1, x: 0, y: 0, w: 600, h: 800 } });
			await waitFor((m) => m.t === "tile" && m.id === 20);
			const closedOnSwitch = closePageCalls - closesBeforePage1;

			return { renderStartCalls, tiles, closedOnSwitch, renderedAfterOtherPageFormEdit };
		} finally {
			for (const id of intervals) clearInterval(id);
			for (const id of timeouts) clearTimeout(id);
			for (const p of trackedPorts) p.close();
		}
	};

	const baseline = await runWorker(false, false);
	const cached = await runWorker(true, true);

	// Baseline: 1 base + 4 partial + 1 post-form tile + 1 page1 = 7 renders;
	// Cached: 1 base + 1st partial + 2nd triggers whole-page + 0*2 cache hits + 1 post-form tile (invalidated) + 1 page1 = 5 renders
	assert.equal(baseline.renderStartCalls, 7);
	assert.equal(cached.renderStartCalls, 5, "subsequent partial tiles on same worker should hit whole-page cache");
	assert.equal(cached.renderedAfterOtherPageFormEdit, 1, "form edit on another page must invalidate cached page 0 bitmap");
	// Heavy page 0 (grown >= 16 MiB during renderTile) must be evicted when switching to page 1 (baseline keeps both in 8-page LRU)
	assert.equal(baseline.closedOnSwitch, 0);
	assert.equal(cached.closedOnSwitch, 1, "heavy page grown during renderTile must close before loading next page");
	// Every sliced tile must be byte-for-byte identical to PDFium's direct partial-tile render
	for (let i = 0; i < baseline.tiles.length; i++) {
		assert.deepEqual(cached.tiles[i], baseline.tiles[i], `sliced tile ${i} must match uncached PDFium render byte-for-byte`);
	}
});
