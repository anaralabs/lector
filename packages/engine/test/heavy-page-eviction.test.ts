import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";

const require = createRequire(import.meta.url);
const { PDFDocument } = require("pdf-lib") as {
	PDFDocument: { create(): Promise<{ addPage(size?: [number, number]): { drawText(text: string, opts: Record<string, unknown>): void }; save(): Promise<Uint8Array> }> };
};

async function makeTwoPagePdf(): Promise<Uint8Array<ArrayBuffer>> {
	const doc = await PDFDocument.create();
	doc.addPage([612, 792]).drawText("heavy scan page 1", { x: 40, y: 720, size: 16 });
	doc.addPage([612, 792]).drawText("heavy scan page 2", { x: 40, y: 720, size: 16 });
	return new Uint8Array(await doc.save());
}

function spawnBuiltRasterWorker(opts: {
	wasmBytes: Uint8Array<ArrayBuffer>;
	onInstantiate: (
		src: BufferSource | WebAssembly.Module,
		imports: WebAssembly.Imports,
		real: typeof WebAssembly.instantiate,
	) => Promise<WebAssembly.WebAssemblyInstantiatedSource | WebAssembly.Instance>;
}) {
	const workerSource = readFileSync(new URL("../dist/raster-worker.js", import.meta.url), "utf8");
	const trackedPorts: MessagePort[] = [];
	const trackedTimers = new Set<ReturnType<typeof setTimeout>>();
	const trackedIntervals = new Set<ReturnType<typeof setInterval>>();
	const trackedSetTimeout = ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
		const id = setTimeout(() => {
			trackedTimers.delete(id);
			fn(...args);
		}, ms);
		trackedTimers.add(id);
		return id;
	}) as typeof setTimeout;
	const trackedClearTimeout = ((id: ReturnType<typeof setTimeout>) => {
		trackedTimers.delete(id);
		clearTimeout(id);
	}) as typeof clearTimeout;
	const trackedSetInterval = ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
		const id = setInterval(fn, ms, ...args);
		trackedIntervals.add(id);
		return id;
	}) as typeof setInterval;
	const trackedClearInterval = ((id: ReturnType<typeof setInterval>) => {
		trackedIntervals.delete(id);
		clearInterval(id);
	}) as typeof clearInterval;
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
		instantiate: (src: BufferSource | WebAssembly.Module, imports: WebAssembly.Imports = {}) =>
			opts.onInstantiate(src, imports, WebAssembly.instantiate.bind(WebAssembly)),
	};
	const fakeSelf: Record<string, unknown> = {
		postMessage: () => {},
		onmessage: null as ((ev: MessageEvent) => void) | null,
		location: { href: "https://example.test/raster-worker.js" },
	};
	fakeSelf.self = fakeSelf;
	const fakeFetch = async () => ({
		ok: true,
		status: 200,
		headers: new Headers({ "Content-Type": "application/wasm" }),
		arrayBuffer: async () => opts.wasmBytes.slice().buffer,
	});
	const fakeConsole = console;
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
		workerSource,
	);
	runner(
		fakeSelf,
		fakeFetch,
		fakeWebAssembly,
		TrackedMessageChannel,
		FakeFileReaderSync,
		fakeConsole,
		fakeSelf.location,
		trackedSetTimeout,
		trackedClearTimeout,
		trackedSetInterval,
		trackedClearInterval,
	);
	return {
		blob(bytes: Uint8Array<ArrayBuffer>) {
			return new SyncBlob(bytes);
		},
		send(data: unknown) {
			(fakeSelf.onmessage as (ev: MessageEvent) => void)({ data } as MessageEvent);
		},
		dispose() {
			for (const id of trackedTimers) clearTimeout(id);
			trackedTimers.clear();
			for (const id of trackedIntervals) clearInterval(id);
			trackedIntervals.clear();
			for (const p of trackedPorts) p.close();
		},
	};
}

test("built raster-worker evicts render-heavy decoded pages before loading the next page", async () => {
	const wasmBytes = new Uint8Array(readFileSync(new URL("../src/pdfium/pdfium.wasm", import.meta.url)));
	const pdfBytes = await makeTwoPagePdf();
	const lifecycle: string[] = [];
	const handleToPage = new Map<number, number>();
	let grewForPage0 = false;

	const worker = spawnBuiltRasterWorker({
		wasmBytes,
		onInstantiate: async (src, imports, real) => {
			const res = await real(src as BufferSource, imports);
			const inst = res instanceof WebAssembly.Instance ? res : res.instance;
			const exports = inst.exports as Record<string, unknown>;
			const origMalloc = exports.malloc as (bytes: number) => number;
			const origFree = exports.free as (ptr: number) => void;
			const origLoad = exports.FPDF_LoadPage as (doc: number, index: number) => number;
			const origClose = exports.FPDF_ClosePage as (page: number) => void;
			const origStart = exports.FPDF_RenderPageBitmap_Start as (...args: number[]) => number;
			const wrappedExports: Record<string, unknown> = {
				...exports,
				FPDF_LoadPage: (doc: number, index: number) => {
					const handle = origLoad(doc, index);
					handleToPage.set(handle, index);
					lifecycle.push(`load:${index}`);
					return handle;
				},
				FPDF_ClosePage: (page: number) => {
					const idx = handleToPage.get(page);
					lifecycle.push(`close:${idx ?? "?"}`);
					origClose(page);
				},
				FPDF_RenderPageBitmap_Start: (...args: number[]) => {
					const pageHandle = args[1]!;
					const status = origStart(...args);
					// Simulate PDFium lazily decoding a >16 MiB JPEG/JPX/JBIG2 scan image during render via Emscripten's allocator.
					if (!grewForPage0 && handleToPage.get(pageHandle) === 0) {
						grewForPage0 = true;
						// Allocate enough to guarantee WASM linear memory grows by >16 MiB beyond initial free heap.
						const ptr = origMalloc(40 * 1024 * 1024);
						if (ptr) origFree(ptr);
					}
					return status;
				},
			};
			const wrappedInst = { exports: wrappedExports } as unknown as WebAssembly.Instance;
			return res instanceof WebAssembly.Instance ? wrappedInst : { module: res.module, instance: wrappedInst };
		},
	});

	const ch = new MessageChannel();
	const waitMsg = (pred: (m: Record<string, unknown>) => boolean) =>
		new Promise<Record<string, unknown>>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error("timed out waiting for raster-worker message")), 5000);
			const prev = ch.port2.onmessage;
			ch.port2.onmessage = (ev: MessageEvent<Record<string, unknown>>) => {
				if (ev.data?.t === "error") {
					clearTimeout(timer);
					ch.port2.onmessage = prev;
					reject(new Error(`worker error: ${JSON.stringify(ev.data)}`));
					return;
				}
				if (pred(ev.data)) {
					clearTimeout(timer);
					ch.port2.onmessage = prev;
					resolve(ev.data);
				}
			};
		});

	try {
		const opened = waitMsg((m) => m.t === "opened");
		worker.send({
			t: "init",
			source: { kind: "blob", blob: worker.blob(pdfBytes) },
			port: ch.port1,
			wasmUrl: "https://example.test/pdfium.wasm",
			sizes: { all: true },
		});
		await opened;

		// Render page 0: triggers 19.2 MiB WASM growth during FPDF_RenderPageBitmap_Start.
		const tile0 = waitMsg((m) => m.t === "tile" && m.id === 1);
		ch.port2.postMessage({ t: "tile", id: 1, page: 0, scale: 1, x: 0, y: 0, w: 612, h: 792 });
		await tile0;

		// Render page 1: page 0 MUST be closed before FPDF_LoadPage(doc, 1) so two heavy pages never coexist.
		const tile1 = waitMsg((m) => m.t === "tile" && m.id === 2);
		ch.port2.postMessage({ t: "tile", id: 2, page: 1, scale: 1, x: 0, y: 0, w: 612, h: 792 });
		await tile1;

		const close0At = lifecycle.indexOf("close:0");
		const load1At = lifecycle.indexOf("load:1");
		assert.ok(close0At >= 0, `expected heavy page 0 to be evicted before loading page 1; lifecycle=${JSON.stringify(lifecycle)}`);
		assert.ok(close0At < load1At, `expected close:0 before load:1; lifecycle=${JSON.stringify(lifecycle)}`);
	} finally {
		ch.port1.close();
		ch.port2.close();
		worker.dispose();
	}
});
