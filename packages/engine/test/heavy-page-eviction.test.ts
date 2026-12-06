import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { RasterPool } from "../src/raster-pool.ts";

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
					// Simulate PDFium lazily decoding a heavy scan image under >= 128 MiB WASM heap pressure.
					if (!grewForPage0 && handleToPage.get(pageHandle) === 0) {
						grewForPage0 = true;
						const ptr = origMalloc(132 * 1024 * 1024);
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
		const tile1Msg = await tile1;

		const close0At = lifecycle.indexOf("close:0");
		const load1At = lifecycle.indexOf("load:1");
		assert.ok(close0At >= 0, `expected heavy page 0 to be evicted before loading page 1; lifecycle=${JSON.stringify(lifecycle)}`);
		assert.ok(close0At < load1At, `expected close:0 before load:1; lifecycle=${JSON.stringify(lifecycle)}`);
		assert.deepEqual(tile1Msg.openPages, [1], "worker reply must report exact post-eviction openPages");
	} finally {
		ch.port1.close();
		ch.port2.close();
		worker.dispose();
	}
});

test("RasterPool syncs warm lane.pages from worker openPages so evicted neighbours stop routing as warm", () => {
	const ports: { posted: Record<string, unknown>[]; onmessage: ((ev: MessageEvent) => void) | null; send: (m: Record<string, unknown>) => void }[] = [];
	const makePort = () => {
		const p = {
			posted: [] as Record<string, unknown>[],
			onmessage: null as ((ev: MessageEvent) => void) | null,
			postMessage(m: Record<string, unknown>) {
				this.posted.push(m);
			},
			send(m: Record<string, unknown>) {
				this.onmessage?.({ data: m } as MessageEvent);
			},
		};
		ports.push(p);
		return p as unknown as MessagePort;
	};
	const pool = new RasterPool([makePort(), makePort()]);
	pool.now = () => 1000;
	const opened = { t: "opened", pageCount: 4, sizes: Array.from({ length: 4 }, () => ({ w: 612, h: 792 })), info: {}, heap: 40e6, wasmBytes: 40e6, cacheBytes: 0, openPages: [] };
	ports[0]!.send(opened);
	ports[1]!.send(opened);

	// Warm lane 0 on page 0 at 140 MiB (pageCacheLimit === 2).
	pool.request("0:base", 0, { t: "tile", page: 0, scale: 1, x: 0, y: 0, w: 612, h: 792 }, () => {}, 1);
	pool.pump();
	const id0 = (ports[0]!.posted.at(-1) as { id: number }).id;
	ports[0]!.send({ t: "tile", id: id0, buf: new ArrayBuffer(4), w: 1, h: 1, ms: 300, heap: 140e6, wasmBytes: 140e6, cacheBytes: 0, openPages: [0] });

	// Now run page 1 on lane 0 while lane 1 is busy on page 2; worker reports openPages: [1] (page 0 evicted).
	pool.request("1:a", 0, { t: "tile", page: 1, scale: 1, x: 0, y: 0, w: 612, h: 792 }, () => {}, 1);
	pool.request("2:b", 1, { t: "tile", page: 2, scale: 1, x: 0, y: 0, w: 612, h: 792 }, () => {}, 1);
	pool.pump();
	const id1 = (ports[0]!.posted.at(-1) as { id: number }).id;
	const id2 = (ports[1]!.posted.at(-1) as { id: number }).id;
	ports[0]!.send({ t: "tile", id: id1, buf: new ArrayBuffer(4), w: 1, h: 1, ms: 50, heap: 140e6, wasmBytes: 140e6, cacheBytes: 0, openPages: [1] });
	// Lane 1 finishes with page 0 warm.
	ports[1]!.send({ t: "tile", id: id2, buf: new ArrayBuffer(4), w: 1, h: 1, ms: 50, heap: 80e6, wasmBytes: 80e6, cacheBytes: 0, openPages: [0] });

	// Request page 0 again: because lane 0 reported openPages: [1] (not [1, 0]), page 0 must route to lane 1 (warm on 0).
	const before1 = ports[1]!.posted.length;
	pool.request("0:next", 0, { t: "tile", page: 0, scale: 1, x: 0, y: 0, w: 612, h: 792 }, () => {}, 0.25);
	pool.pump();
	assert.equal(ports[1]!.posted.length, before1 + 1, "page 0 must route to lane 1 since openPages cleared 0 from lane 0");
});
