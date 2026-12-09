import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { RasterPool } from "../src/raster-pool.ts";
import { capWasmMemory, classifyOpenError, instantiateCappedWasm, isOutOfMemory, LOW_MEMORY_CAPS, trapKind } from "../src/wasm-trap.ts";

test("WebAssembly traps, aborts and allocation failures are told apart from ordinary errors", () => {
	assert.equal(trapKind(new WebAssembly.RuntimeError("unreachable")), "trap");
	assert.equal(trapKind(new WebAssembly.RuntimeError("Aborted(native code called abort())")), "abort");
	assert.equal(trapKind(new RangeError("Array buffer allocation failed")), "oom");
	assert.equal(trapKind(new RangeError("WebAssembly.Memory.grow(): Maximum memory size exceeded")), null);
	assert.equal(trapKind(new RangeError("Maximum call stack size exceeded")), "trap");
	assert.equal(trapKind(new RangeError("Invalid array length")), null);
	assert.equal(trapKind(new TypeError("x is undefined")), null);
	assert.equal(trapKind("unreachable"), null);
});

test("a real trap from a wasm module is recognised", async () => {
	// (module (func (export "boom") unreachable))
	const bytes = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0, 3, 2, 1, 0, 7, 8, 1, 4, 98, 111, 111, 109, 0, 0, 10, 5, 1, 3, 0, 0, 11]);
	const { instance } = await WebAssembly.instantiate(bytes);
	assert.throws(() => (instance.exports.boom as () => void)(), (err) => trapKind(err) === "trap");
});

test("out-of-memory boot failures are recognised in every browser's wording", () => {
	assert.ok(isOutOfMemory(new RangeError("WebAssembly.instantiate(): Out of memory: Cannot allocate Wasm memory for new instance")));
	assert.ok(isOutOfMemory("out of memory"));
	assert.ok(isOutOfMemory(new RangeError("Out of memory")));
	assert.ok(!isOutOfMemory(new TypeError("NetworkError when attempting to fetch resource.")));
	assert.ok(!isOutOfMemory(new Error("HTTP 404")));
});

/** [initial, maximum] pages of a module's memory section */
function memoryLimits(bytes: Uint8Array): [number, number | null] {
	let p = 8;
	const leb = () => {
		let v = 0;
		let s = 0;
		let b: number;
		do {
			b = bytes[p++]!;
			v += (b & 0x7f) * 2 ** s;
			s += 7;
		} while (b & 0x80);
		return v;
	};
	for (;;) {
		const id = bytes[p++]!;
		const size = leb();
		const end = p + size;
		if (id === 5) {
			leb();
			const flags = bytes[p++]!;
			const initial = leb();
			return [initial, flags & 1 ? leb() : null];
		}
		p = end;
	}
}

test("PDFium's memory ceiling can be lowered without recompiling the glue", async () => {
	const wasm = new Uint8Array(readFileSync(new URL("../src/pdfium/pdfium.wasm", import.meta.url)));
	const [initial, max] = memoryLimits(wasm);
	assert.equal(max, 32768);
	const capped = capWasmMemory(wasm, 16384);
	assert.deepEqual(memoryLimits(capped), [initial, 16384]);
	assert.equal(capped.length, wasm.length);
	assert.ok(WebAssembly.validate(capped));
	await WebAssembly.compile(capped);
	assert.deepEqual(memoryLimits(capWasmMemory(wasm, 1)), [initial, initial], "never below the initial size");
	assert.equal(capWasmMemory(wasm, 40000), wasm, "a higher cap changes nothing");
	assert.deepEqual(memoryLimits(wasm), [initial, 32768], "the input is untouched");
});

test("instantiateCappedWasm steps down through LOW_MEMORY_CAPS on Firefox-style OOM without re-fetching", async () => {
	const wasm = new Uint8Array(readFileSync(new URL("../src/pdfium/pdfium.wasm", import.meta.url)));
	const seen: number[] = [];
	const fakeSource = { instance: {} as WebAssembly.Instance, module: {} as WebAssembly.Module };
	const result = await instantiateCappedWasm(wasm, {}, LOW_MEMORY_CAPS[0], async (buf) => {
		const [, max] = memoryLimits(buf);
		seen.push(max!);
		// Simulate 32-bit/fragmented Firefox Windows rejecting 1GB and 512MB with a bare OOM string.
		if (max! > 4096) throw "out of memory";
		assert.ok(WebAssembly.validate(buf));
		return fakeSource;
	});
	assert.deepEqual(seen, [16384, 8192, 4096]);
	assert.equal(result.cap, 4096);
	assert.equal(result.source, fakeSource);
});

test("instantiateCappedWasm fails immediately on non-OOM errors and rethrows when every cap OOMs", async () => {
	const wasm = new Uint8Array(readFileSync(new URL("../src/pdfium/pdfium.wasm", import.meta.url)));
	let calls = 0;
	await assert.rejects(
		instantiateCappedWasm(wasm, {}, LOW_MEMORY_CAPS[0], async () => {
			calls++;
			throw new WebAssembly.CompileError("bad module");
		}),
		/bad module/,
	);
	assert.equal(calls, 1);

	const tried: number[] = [];
	await assert.rejects(
		instantiateCappedWasm(wasm, {}, 8192, async (buf) => {
			tried.push(memoryLimits(buf)[1]!);
			throw "out of memory";
		}),
		(err) => err === "out of memory",
	);
	assert.deepEqual(tried, [8192, 4096, 2048, 1024]);
});

test("classifyOpenError preserves Firefox bare-string OOM as wasm-trap/oom", () => {
	assert.deepEqual(classifyOpenError("out of memory"), { code: "wasm-trap", trap: "oom" });
	assert.deepEqual(classifyOpenError(new RangeError("Out of memory")), { code: "wasm-trap", trap: "oom" });
	assert.deepEqual(classifyOpenError(new WebAssembly.RuntimeError("unreachable")), { code: "wasm-trap", trap: "trap" });
	assert.deepEqual(classifyOpenError(new Error("unexpected")), { code: "unknown" });
});

async function makeTinyPdf(): Promise<Uint8Array<ArrayBuffer>> {
	const { PDFDocument } = createRequire(import.meta.url)("pdf-lib");
	const doc = await PDFDocument.create();
	doc.addPage([612, 792]);
	return new Uint8Array(await doc.save());
}

/** Runs the built `dist/raster-worker.js` in the same V8 realm with controllable WASM instantiation, fetch, and port cleanup. */
function spawnBuiltRasterWorker(opts: {
	wasmBytes: Uint8Array<ArrayBuffer>;
	onInstantiate: (
		source: BufferSource | WebAssembly.Module,
		imports: WebAssembly.Imports,
		real: typeof WebAssembly.instantiate,
	) => Promise<WebAssembly.WebAssemblyInstantiatedSource | WebAssembly.Instance>;
	onFetch?: (
		url: string,
		init: RequestInit | undefined,
		attempt: number,
	) => Promise<{ ok: boolean; status: number; headers: Headers; arrayBuffer: () => Promise<ArrayBuffer> }>;
	online?: () => boolean;
	onPostMessage?: (msg: unknown) => void;
	fastTimers?: boolean;
}) {
	const workerSource = readFileSync(new URL("../dist/raster-worker.js", import.meta.url), "utf8");
	let fetches = 0;
	const fetchCalls: { url: string; init: RequestInit | undefined }[] = [];
	const scheduledDelays: number[] = [];
	const posted: unknown[] = [];
	const trackedPorts: MessagePort[] = [];
	const trackedTimers = new Set<ReturnType<typeof setTimeout>>();
	const trackedIntervals = new Set<ReturnType<typeof setInterval>>();
	const trackedSetTimeout = ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
		scheduledDelays.push(ms ?? 0);
		const id = setTimeout(() => {
			trackedTimers.delete(id);
			fn(...args);
		}, opts.fastTimers ? 1 : ms);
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
	const fakeTarget = new EventTarget();
	const fakeSelf: Record<string, unknown> = {
		postMessage: (m: unknown) => {
			posted.push(m);
			opts.onPostMessage?.(m);
		},
		onmessage: null as ((ev: MessageEvent) => void) | null,
		location: { href: "https://example.test/raster-worker.js" },
		addEventListener: fakeTarget.addEventListener.bind(fakeTarget),
		removeEventListener: fakeTarget.removeEventListener.bind(fakeTarget),
	};
	fakeSelf.self = fakeSelf;
	const fakeGlobal = new Proxy(globalThis, {
		get(target, prop, receiver) {
			if (prop === "addEventListener") return fakeSelf.addEventListener;
			if (prop === "removeEventListener") return fakeSelf.removeEventListener;
			if (prop === "navigator") return fakeNavigator;
			const v = Reflect.get(target, prop, receiver);
			return typeof v === "function" ? v.bind(target) : v;
		},
	});
	const fakeFetch = async (url: string, init?: RequestInit) => {
		const attempt = fetches++;
		fetchCalls.push({ url, init });
		if (opts.onFetch) return opts.onFetch(url, init, attempt);
		return {
			ok: true,
			status: 200,
			headers: new Headers({ "Content-Type": "application/wasm" }),
			arrayBuffer: async () => opts.wasmBytes.slice().buffer,
		};
	};
	const fakeNavigator = opts.online
		? {
				get onLine() {
					return opts.online!();
				},
			}
		: globalThis.navigator;
	const fakeConsole = { ...console, error: () => {} };
	const runner = new Function(
		"globalThis",
		"self",
		"fetch",
		"WebAssembly",
		"MessageChannel",
		"FileReaderSync",
		"console",
		"location",
		"navigator",
		"setTimeout",
		"clearTimeout",
		"setInterval",
		"clearInterval",
		workerSource,
	);
	runner(
		fakeGlobal,
		fakeSelf,
		fakeFetch,
		fakeWebAssembly,
		TrackedMessageChannel,
		FakeFileReaderSync,
		fakeConsole,
		fakeSelf.location,
		fakeNavigator,
		trackedSetTimeout,
		trackedClearTimeout,
		trackedSetInterval,
		trackedClearInterval,
	);
	return {
		blob(bytes: Uint8Array<ArrayBuffer>) {
			return new SyncBlob(bytes);
		},
		get fetches() {
			return fetches;
		},
		get fetchCalls() {
			return fetchCalls;
		},
		get scheduledDelays() {
			return scheduledDelays;
		},
		get posted() {
			return posted;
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

test("built raster-worker steps down lowMemory caps on one fetch and triggers RasterPool lowMemory restart on OOM", async () => {
	const wasmBytes = new Uint8Array(readFileSync(new URL("../src/pdfium/pdfium.wasm", import.meta.url)));
	const pdfBytes = await makeTinyPdf();

	// 1. Default worker hits Firefox bare-string OOM -> RasterPool restarts the last lane with lowMemory=true.
	// 2. The lowMemory worker fetches pdfium.wasm once, steps down 16384 -> 8192 -> 4096, and opens the PDF.
	const ch0 = new MessageChannel();
	const openPorts: MessagePort[] = [ch0.port1];
	const workers: ReturnType<typeof spawnBuiltRasterWorker>[] = [];
	const pool = new RasterPool([ch0.port2]);
	const restarts: { index: number; lowMemory: boolean }[] = [];
	const errors: { message: string; code: string; phase: string }[] = [];
	let openedPages = 0;
	let lowMemWorker: ReturnType<typeof spawnBuiltRasterWorker> | null = null;
	const seenCaps: number[] = [];

	const done = new Promise<void>((resolve, reject) => {
		pool.onError = (message, code, phase) => {
			errors.push({ message, code, phase });
			reject(new Error(`unexpected pool error: ${code}/${phase} ${message}`));
		};
		pool.onOpened = (pageCount) => {
			openedPages = pageCount;
			resolve();
		};
		pool.onRestart = (index, lowMemory) => {
			restarts.push({ index, lowMemory });
			const ch1 = new MessageChannel();
			openPorts.push(ch1.port1);
			pool.replace(index, ch1.port2);
			lowMemWorker = spawnBuiltRasterWorker({
				wasmBytes,
				onInstantiate: async (src, imports, real) => {
					const buf = src instanceof Uint8Array ? src : new Uint8Array(src as ArrayBuffer);
					const [, max] = memoryLimits(buf);
					seenCaps.push(max!);
					if (max! > 4096) throw "out of memory";
					return real(buf, imports);
				},
			});
			workers.push(lowMemWorker);
			lowMemWorker.send({
				t: "init",
				source: { kind: "blob", blob: lowMemWorker.blob(pdfBytes) },
				port: ch1.port1,
				wasmUrl: "https://example.test/pdfium.wasm",
				sizes: { all: true },
				lowMemory,
			});
		};
	});

	const firstWorker = spawnBuiltRasterWorker({
		wasmBytes,
		onInstantiate: async () => {
			throw "out of memory";
		},
	});
	workers.push(firstWorker);
	firstWorker.send({
		t: "init",
		source: { kind: "blob", blob: firstWorker.blob(pdfBytes) },
		port: ch0.port1,
		wasmUrl: "https://example.test/pdfium.wasm",
		sizes: { all: true },
	});

	try {
		await done;
	} finally {
		pool.dispose();
		for (const p of openPorts) p.close();
		for (const w of workers) w.dispose();
	}
	assert.deepEqual(errors, []);
	assert.deepEqual(restarts, [{ index: 0, lowMemory: true }]);
	assert.equal(lowMemWorker!.fetches, 1, "lowMemory cap ladder must reuse one fetched binary");
	assert.deepEqual(seenCaps, [16384, 8192, 4096]);
	assert.equal(openedPages, 1);
});

test("built raster-worker preserves trap: oom through attemptOpen and startOver into RasterPool lowMemory restart", async () => {
	const wasmBytes = new Uint8Array(readFileSync(new URL("../src/pdfium/pdfium.wasm", import.meta.url)));
	const pdfBytes = await makeTinyPdf();

	for (const mode of ["attemptOpen-oom", "startOver-oom"] as const) {
		const ch = new MessageChannel();
		const sentErrors: Record<string, unknown>[] = [];
		const origPost = ch.port1.postMessage.bind(ch.port1);
		ch.port1.postMessage = ((msg: unknown, ...rest: unknown[]) => {
			if (msg && typeof msg === "object" && (msg as { t?: string }).t === "error") {
				sentErrors.push(msg as Record<string, unknown>);
			}
			return (origPost as (...a: unknown[]) => void)(msg, ...rest);
		}) as typeof ch.port1.postMessage;
		const pool = new RasterPool([ch.port2]);
		const restarts: { index: number; lowMemory: boolean }[] = [];
		const fatal: string[] = [];

		const restarted = new Promise<void>((resolve, reject) => {
			pool.onError = (message, code, phase) => {
				fatal.push(`${code}/${phase}: ${message}`);
				reject(new Error(`unexpected fatal error in ${mode}: ${code}/${phase}: ${message}`));
			};
			pool.onRestart = (index, lowMemory) => {
				restarts.push({ index, lowMemory });
				resolve();
			};
		});

		let instantiateCount = 0;
		const worker = spawnBuiltRasterWorker({
			wasmBytes,
			onInstantiate: async (src, imports, real) => {
				instantiateCount++;
				if (mode === "startOver-oom" && instantiateCount === 2) {
					throw "out of memory";
				}
				const res = await real(src as BufferSource, imports);
				const inst = "instance" in res ? res.instance : res;
				const wrappedExports = Object.assign({}, inst.exports, {
					FPDF_LoadCustomDocument: () => {
						if (mode === "attemptOpen-oom") throw new RangeError("Array buffer allocation failed");
						throw new WebAssembly.RuntimeError("unreachable");
					},
				});
				const wrappedInstance = Object.create(WebAssembly.Instance.prototype, {
					exports: { value: wrappedExports },
				}) as WebAssembly.Instance;
				return "instance" in res ? { instance: wrappedInstance, module: res.module } : wrappedInstance;
			},
		});

		worker.send({
			t: "init",
			source: { kind: "blob", blob: worker.blob(pdfBytes) },
			port: ch.port1,
			wasmUrl: "https://example.test/pdfium.wasm",
			sizes: { all: true },
		});

		try {
			await restarted;
		} finally {
			pool.dispose();
			ch.port1.close();
			worker.dispose();
		}
		assert.equal(instantiateCount, 2, `${mode}: expected initial load + startOver re-instantiation`);
		assert.equal(sentErrors.length, 1, mode);
		assert.equal(sentErrors[0]!.code, "wasm-trap", mode);
		assert.equal(sentErrors[0]!.phase, "document-load", mode);
		assert.equal(sentErrors[0]!.trap, "oom", mode);
		assert.deepEqual(fatal, [], mode);
		assert.deepEqual(restarts, [{ index: 0, lowMemory: true }], mode);
	}
});

test("built raster-worker falls back to pdfiumFallbackJsUrl after exhausting every lowMemory WASM cap with OOM", async () => {
	const wasmBytes = new Uint8Array(readFileSync(new URL("../src/pdfium/pdfium.wasm", import.meta.url)));
	const pdfBytes = await makeTinyPdf();
	const pdfiumJsFileUrl = new URL("../dist/pdfium.asm.js", import.meta.url).href;
	const ch = new MessageChannel();
	const pool = new RasterPool([ch.port2]);
	const seenCaps: number[] = [];
	const errors: string[] = [];
	let openedPages = 0;

	const opened = new Promise<void>((resolve, reject) => {
		pool.onError = (message, code, phase) => {
			errors.push(`${code}/${phase}: ${message}`);
			reject(new Error(`unexpected error: ${code}/${phase}: ${message}`));
		};
		pool.onOpened = (pageCount) => {
			openedPages = pageCount;
			resolve();
		};
	});

	const worker = spawnBuiltRasterWorker({
		wasmBytes,
		onInstantiate: async (src) => {
			const buf = src instanceof Uint8Array ? src : new Uint8Array(src as ArrayBuffer);
			const [, max] = memoryLimits(buf);
			seenCaps.push(max!);
			throw new RangeError("WebAssembly.instantiate(): Out of memory: Cannot allocate Wasm memory for new instance");
		},
	});
	worker.send({
		t: "init",
		source: { kind: "blob", blob: worker.blob(pdfBytes) },
		port: ch.port1,
		wasmUrl: "https://example.test/pdfium.wasm",
		pdfiumFallbackJsUrl: pdfiumJsFileUrl,
		sizes: { all: true },
		lowMemory: true,
	});

	try {
		await opened;
	} finally {
		pool.dispose();
		ch.port1.close();
		worker.dispose();
	}
	assert.deepEqual(errors, []);
	assert.deepEqual(seenCaps, [...LOW_MEMORY_CAPS], "must try every lowMemory WASM cap (down to 64 MiB) before asm.js fallback");
	assert.equal(LOW_MEMORY_CAPS.at(-1), 1024);
	assert.equal(openedPages, 1);
});

test("built raster-worker does not fall back to asm.js when recover() OOMs after booting capped WASM", async () => {
	const wasmBytes = new Uint8Array(readFileSync(new URL("../src/pdfium/pdfium.wasm", import.meta.url)));
	const pdfBytes = await makeTinyPdf();
	const pdfiumJsFileUrl = new URL("../dist/pdfium.asm.js", import.meta.url).href;
	const ch = new MessageChannel();
	let instantiateCalls = 0;

	const worker = spawnBuiltRasterWorker({
		wasmBytes,
		onInstantiate: async (src, imports, realInstantiate) => {
			instantiateCalls++;
			if (instantiateCalls === 1) {
				const res = await realInstantiate(src as BufferSource, imports);
				const exports = { ...res.instance.exports };
				exports.FPDFText_LoadPage = () => {
					throw new WebAssembly.RuntimeError("memory access out of bounds");
				};
				return { instance: { exports } as unknown as WebAssembly.Instance, module: res.module };
			}
			throw new RangeError("WebAssembly.instantiate(): Out of memory: Cannot allocate Wasm memory for new instance");
		},
	});

	const messages: Record<string, unknown>[] = [];
	const gotError = new Promise<Record<string, unknown>>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("timed out waiting for wasm-trap error")), 10_000);
		ch.port2.onmessage = (ev: MessageEvent<Record<string, unknown>>) => {
			messages.push(ev.data);
			if (ev.data.t === "opened") {
				ch.port2.postMessage({ t: "text", id: 1, page: 0 });
			} else if (ev.data.t === "error") {
				clearTimeout(timer);
				resolve(ev.data);
			}
		};
	});

	worker.send({
		t: "init",
		source: { kind: "blob", blob: worker.blob(pdfBytes) },
		port: ch.port1,
		wasmUrl: "https://example.test/pdfium.wasm",
		pdfiumFallbackJsUrl: pdfiumJsFileUrl,
		sizes: { all: true },
		lowMemory: true,
	});

	let errMsg: Record<string, unknown>;
	try {
		errMsg = await gotError;
	} finally {
		ch.port1.close();
		ch.port2.close();
		worker.dispose();
	}
	assert.equal(instantiateCalls, 2, "initial capped WASM boot + one failed recover() re-instantiation");
	assert.equal(errMsg.code, "wasm-trap");
	assert.equal(errMsg.recovered, false, "recover() OOM must report recovered:false for fresh worker restart instead of switching permanently to asm.js");
});

test("RasterPool retries a fresh lowMemory worker when startOver() OOMs on the last lane after capped WASM booted", async () => {
	const wasmBytes = new Uint8Array(readFileSync(new URL("../src/pdfium/pdfium.wasm", import.meta.url)));
	const pdfBytes = await makeTinyPdf();
	const pdfiumJsFileUrl = new URL("../dist/pdfium.asm.js", import.meta.url).href;
	const ch0 = new MessageChannel();
	const pool = new RasterPool([ch0.port2]);
	const restarts: { index: number; lowMemory: boolean; lastLane: boolean }[] = [];
	const errors: string[] = [];
	const workers: ReturnType<typeof spawnBuiltRasterWorker>[] = [];
	const channels: MessageChannel[] = [ch0];
	let openedPages = 0;

	const opened = new Promise<void>((resolve, reject) => {
		pool.onError = (message, code, phase) => {
			errors.push(`${code}/${phase}: ${message}`);
			reject(new Error(`unexpected error: ${code}/${phase}: ${message}`));
		};
		pool.onOpened = (pageCount) => {
			openedPages = pageCount;
			resolve();
		};
	});

	pool.onRestart = (index, lowMemory, lastLane) => {
		restarts.push({ index, lowMemory, lastLane });
		const ch = new MessageChannel();
		channels.push(ch);
		pool.replace(index, ch.port2);
		const attemptNum = restarts.length;
		let instantiateCalls = 0;
		const worker = spawnBuiltRasterWorker({
			wasmBytes,
			onInstantiate: async (src, imports, realInstantiate) => {
				instantiateCalls++;
				if (attemptNum === 1) {
					if (instantiateCalls === 1) {
						// First lowMemory worker boots capped WASM, then traps on FPDF_LoadCustomDocument.
						const res = await realInstantiate(src as BufferSource, imports);
						const exports = { ...res.instance.exports };
						exports.FPDF_LoadCustomDocument = () => {
							throw new WebAssembly.RuntimeError("memory access out of bounds");
						};
						return { instance: { exports } as unknown as WebAssembly.Instance, module: res.module };
					}
					// startOver() OOMs trying to re-instantiate the cached module while the trapped instance is still live.
					throw new RangeError("WebAssembly.instantiate(): Out of memory: Cannot allocate Wasm memory for new instance");
				}
				// Second fresh lowMemory worker opens cleanly on capped WASM.
				return realInstantiate(src as BufferSource, imports);
			},
		});
		workers.push(worker);
		worker.send({
			t: "init",
			source: { kind: "blob", blob: worker.blob(pdfBytes) },
			port: ch.port1,
			wasmUrl: "https://example.test/pdfium.wasm",
			...(lowMemory && lastLane && { pdfiumFallbackJsUrl: pdfiumJsFileUrl }),
			sizes: { all: true },
			lowMemory,
		});
	};

	// Initial full-heap worker fails engine-load with OOM -> triggers lowMemory + lastLane restart #1.
	const w0 = spawnBuiltRasterWorker({
		wasmBytes,
		onInstantiate: async () => {
			throw new RangeError("WebAssembly.instantiate(): Out of memory: Cannot allocate Wasm memory for new instance");
		},
	});
	workers.push(w0);
	w0.send({
		t: "init",
		source: { kind: "blob", blob: w0.blob(pdfBytes) },
		port: ch0.port1,
		wasmUrl: "https://example.test/pdfium.wasm",
		sizes: { all: true },
	});

	try {
		await opened;
	} finally {
		pool.dispose();
		for (const ch of channels) {
			ch.port1.close();
			ch.port2.close();
		}
		for (const w of workers) w.dispose();
	}
	assert.deepEqual(errors, []);
	assert.equal(openedPages, 1);
	assert.deepEqual(restarts, [
		{ index: 0, lowMemory: true, lastLane: true },
		{ index: 0, lowMemory: true, lastLane: true },
	]);
});


test("built raster-worker retries transient pdfium.wasm drops, 503, and 429 with cache-busted no-store URLs", async () => {
	const wasmBytes = new Uint8Array(readFileSync(new URL("../src/pdfium/pdfium.wasm", import.meta.url)));
	const pdfBytes = await makeTinyPdf();
	const ch = new MessageChannel();
	const pool = new RasterPool([ch.port2]);
	let openedPages = 0;

	const opened = new Promise<void>((resolve, reject) => {
		pool.onError = (message, code, phase) => reject(new Error(`unexpected error: ${code}/${phase}: ${message}`));
		pool.onOpened = (pageCount) => {
			openedPages = pageCount;
			resolve();
		};
	});

	const worker = spawnBuiltRasterWorker({
		wasmBytes,
		onFetch: async (_url, _init, attempt) => {
			if (attempt === 0) throw new TypeError("Failed to fetch");
			if (attempt === 1) return { ok: false, status: 503, headers: new Headers(), arrayBuffer: async () => new ArrayBuffer(0) };
			if (attempt === 2) return { ok: false, status: 429, headers: new Headers(), arrayBuffer: async () => new ArrayBuffer(0) };
			return {
				ok: true,
				status: 200,
				headers: new Headers({ "Content-Type": "application/wasm" }),
				arrayBuffer: async () => wasmBytes.slice().buffer,
			};
		},
		onInstantiate: (src, imports, real) => real(src as BufferSource, imports),
	});
	worker.send({
		t: "init",
		source: { kind: "blob", blob: worker.blob(pdfBytes) },
		port: ch.port1,
		wasmUrl: "https://example.test/pdfium.wasm",
		sizes: { all: true },
	});

	try {
		await opened;
	} finally {
		pool.dispose();
		ch.port1.close();
		worker.dispose();
	}
	assert.equal(openedPages, 1);
	assert.equal(worker.fetchCalls.length, 4);
	assert.equal(worker.fetchCalls[0]!.url, "https://example.test/pdfium.wasm");
	assert.equal(worker.fetchCalls[0]!.init?.cache, undefined);
	for (let i = 1; i <= 3; i++) {
		assert.match(worker.fetchCalls[i]!.url, new RegExp(`^https://example\\.test/pdfium\\.wasm\\?lector-retry=${i}-`));
		assert.equal(worker.fetchCalls[i]!.init?.cache, "no-store");
	}
	// Backoffs must follow the exponential retry schedule (retry 1: 125-250ms, retry 2: 250-500ms, retry 3: 500-1000ms).
	const retryDelays = worker.scheduledDelays.filter((ms) => ms >= 100 && ms <= 1000);
	assert.equal(retryDelays.length, 3, `expected 3 exponential backoff waits, got ${JSON.stringify(retryDelays)}`);
	assert.ok(retryDelays[0]! >= 125 && retryDelays[0]! <= 250, `retry 1 backoff out of range: ${retryDelays[0]}`);
	assert.ok(retryDelays[1]! >= 250 && retryDelays[1]! <= 500, `retry 2 backoff out of range: ${retryDelays[1]}`);
	assert.ok(retryDelays[2]! >= 500 && retryDelays[2]! <= 1000, `retry 3 backoff out of range: ${retryDelays[2]}`);
});

test("built raster-worker aborts an offline pdfium.wasm wait immediately on reset and shares offline budget across warmup and init", async () => {
	const wasmBytes = new Uint8Array(readFileSync(new URL("../src/pdfium/pdfium.wasm", import.meta.url)));
	const pdfBytes = await makeTinyPdf();

	// 1. Real-timer reset during an offline wait must complete immediately (< 500ms, not 15,000ms).
	{
		let resolveReset!: () => void;
		const resetDone = new Promise<void>((resolve) => {
			resolveReset = resolve;
		});
		const worker = spawnBuiltRasterWorker({
			wasmBytes,
			online: () => false,
			onFetch: async () => {
				throw new TypeError("Failed to fetch");
			},
			onInstantiate: (src, imports, real) => real(src as BufferSource, imports),
			onPostMessage: (m) => {
				if (m && typeof m === "object" && (m as { t?: string; token?: number }).t === "reset-done" && (m as { token?: number }).token === 7) {
					resolveReset();
				}
			},
		});
		const ch = new MessageChannel();
		worker.send({
			t: "init",
			source: { kind: "blob", blob: worker.blob(pdfBytes) },
			port: ch.port1,
			wasmUrl: "https://example.test/pdfium.wasm",
			sizes: { all: true },
		});
		let resetGuard: ReturnType<typeof setTimeout> | undefined;
		let elapsed = 0;
		let offlineDelays: number[] = [];
		try {
			await new Promise((r) => setTimeout(r, 30));
			const t0 = performance.now();
			worker.send({ t: "reset", token: 7 });
			await Promise.race([
				resetDone,
				new Promise<never>((_, reject) => {
					resetGuard = setTimeout(() => reject(new Error("reset-done stalled behind offline wait")), 1000);
				}),
			]);
			elapsed = performance.now() - t0;
			offlineDelays = worker.scheduledDelays.filter((ms) => ms >= 10_000);
		} finally {
			if (resetGuard) clearTimeout(resetGuard);
			ch.port1.close();
			ch.port2.close();
			worker.dispose();
		}
		assert.equal(offlineDelays.length, 1, "expected worker to actually enter the 15s offline wait before reset");
		assert.ok(elapsed < 500, `reset-done took ${elapsed.toFixed(1)}ms instead of aborting immediately`);
	}

	// 2. Persistently offline warmup + adopted init shares one offline budget and does not re-run a second retry storm.
	{
		const ch = new MessageChannel();
		const pool = new RasterPool([ch.port2]);
		const errors: { code: string; phase: string }[] = [];
		const failed = new Promise<void>((resolve) => {
			pool.onError = (_msg, code, phase) => {
				errors.push({ code, phase });
				resolve();
			};
		});
		const worker = spawnBuiltRasterWorker({
			wasmBytes,
			online: () => false,
			fastTimers: true,
			onFetch: async () => {
				throw new TypeError("Failed to fetch");
			},
			onInstantiate: (src, imports, real) => real(src as BufferSource, imports),
		});
		worker.send({ t: "warmup", wasmUrl: "https://example.test/pdfium.wasm" });
		worker.send({
			t: "init",
			source: { kind: "blob", blob: worker.blob(pdfBytes) },
			port: ch.port1,
			wasmUrl: "https://example.test/pdfium.wasm",
			sizes: { all: true },
		});
		try {
			await failed;
		} finally {
			pool.dispose();
			ch.port1.close();
			ch.port2.close();
			worker.dispose();
		}
		const scheduledOfflineWaits = worker.scheduledDelays.filter((ms) => ms >= 5000);
		assert.deepEqual(errors, [{ code: "wasm", phase: "engine-load" }]);
		assert.equal(worker.fetches, 4, "offline init adopting failed warmup must not start a second 4-try storm");
		assert.equal(scheduledOfflineWaits.length, 1, `expected exactly 1 shared offline wait, got ${scheduledOfflineWaits.length}`);
	}

	// 3. Connectivity flickering online through warmup's final rejection then dropping before init still shares the spent budget.
	{
		const ch = new MessageChannel();
		const pool = new RasterPool([ch.port2]);
		const errors: { code: string; phase: string }[] = [];
		const failed = new Promise<void>((resolve) => {
			pool.onError = (_msg, code, phase) => {
				errors.push({ code, phase });
				resolve();
			};
		});
		let isOnline = false;
		let warmupFourthFetch!: () => void;
		const warmupSettled = new Promise<void>((resolve) => {
			warmupFourthFetch = resolve;
		});
		const worker = spawnBuiltRasterWorker({
			wasmBytes,
			online: () => isOnline,
			fastTimers: true,
			onFetch: async (_url, _init, attempt) => {
				if (attempt === 3) {
					isOnline = true;
					warmupFourthFetch();
				}
				throw new TypeError("Failed to fetch");
			},
			onInstantiate: (src, imports, real) => real(src as BufferSource, imports),
		});
		worker.send({ t: "warmup", wasmUrl: "https://example.test/pdfium.wasm" });
		await warmupSettled;
		await new Promise((r) => setTimeout(r, 0));
		isOnline = false;
		worker.send({
			t: "init",
			source: { kind: "blob", blob: worker.blob(pdfBytes) },
			port: ch.port1,
			wasmUrl: "https://example.test/pdfium.wasm",
			sizes: { all: true },
		});
		try {
			await failed;
		} finally {
			pool.dispose();
			ch.port1.close();
			ch.port2.close();
			worker.dispose();
		}
		const scheduledOfflineWaits = worker.scheduledDelays.filter((ms) => ms >= 5000);
		assert.deepEqual(errors, [{ code: "wasm", phase: "engine-load" }]);
		assert.equal(worker.fetches, 4, "flickered-online warmup must still carry spent attempts into adopted init");
		assert.equal(scheduledOfflineWaits.length, 1, `expected exactly 1 offline wait across flicker, got ${scheduledOfflineWaits.length}`);
	}

	// 4. Adopted offline warmup failure still opens when connectivity returns before init (one bounded fetch, zero extra offline waits).
	{
		const ch = new MessageChannel();
		const pool = new RasterPool([ch.port2]);
		let openedPages = 0;
		const opened = new Promise<void>((resolve, reject) => {
			pool.onError = (message, code, phase) => reject(new Error(`unexpected error: ${code}/${phase}: ${message}`));
			pool.onOpened = (pageCount) => {
				openedPages = pageCount;
				resolve();
			};
		});
		let isOnline = false;
		let warmupFourthFetch!: () => void;
		const warmupSettled = new Promise<void>((resolve) => {
			warmupFourthFetch = resolve;
		});
		const worker = spawnBuiltRasterWorker({
			wasmBytes,
			online: () => isOnline,
			fastTimers: true,
			onFetch: async (_url, _init, attempt) => {
				if (attempt === 3) warmupFourthFetch();
				if (!isOnline) throw new TypeError("Failed to fetch");
				return {
					ok: true,
					status: 200,
					headers: new Headers({ "Content-Type": "application/wasm" }),
					arrayBuffer: async () => wasmBytes.slice().buffer,
				};
			},
			onInstantiate: (src, imports, real) => real(src as BufferSource, imports),
		});
		worker.send({ t: "warmup", wasmUrl: "https://example.test/pdfium.wasm" });
		await warmupSettled;
		await new Promise((r) => setTimeout(r, 0));
		isOnline = true;
		worker.send({
			t: "init",
			source: { kind: "blob", blob: worker.blob(pdfBytes) },
			port: ch.port1,
			wasmUrl: "https://example.test/pdfium.wasm",
			sizes: { all: true },
		});
		try {
			await opened;
		} finally {
			pool.dispose();
			ch.port1.close();
			ch.port2.close();
			worker.dispose();
		}
		const scheduledOfflineWaits = worker.scheduledDelays.filter((ms) => ms >= 5000);
		assert.equal(openedPages, 1);
		assert.equal(worker.fetches, 5, "reconnected init should allow one bounded fetch after exhausted offline warmup");
		assert.equal(scheduledOfflineWaits.length, 1, `expected exactly 1 offline wait total, got ${scheduledOfflineWaits.length}`);
	}

	// 5. Adopted offline warmup failure still uses a compiled WebAssembly.Module supplied by init with zero extra fetches.
	{
		const compiled = await WebAssembly.compile(wasmBytes);
		const ch = new MessageChannel();
		const pool = new RasterPool([ch.port2]);
		let openedPages = 0;
		let usedCompiled = 0;
		const opened = new Promise<void>((resolve, reject) => {
			pool.onError = (message, code, phase) => reject(new Error(`unexpected error: ${code}/${phase}: ${message}`));
			pool.onOpened = (pageCount) => {
				openedPages = pageCount;
				resolve();
			};
		});
		let warmupFourthFetch!: () => void;
		const warmupSettled = new Promise<void>((resolve) => {
			warmupFourthFetch = resolve;
		});
		const worker = spawnBuiltRasterWorker({
			wasmBytes,
			online: () => false,
			fastTimers: true,
			onFetch: async (_url, _init, attempt) => {
				if (attempt === 3) warmupFourthFetch();
				throw new TypeError("Failed to fetch");
			},
			onInstantiate: async (src, imports, real) => {
				if (src instanceof WebAssembly.Module) usedCompiled++;
				return real(src as BufferSource, imports);
			},
		});
		worker.send({ t: "warmup", wasmUrl: "https://example.test/pdfium.wasm" });
		await warmupSettled;
		await new Promise((r) => setTimeout(r, 0));
		worker.send({
			t: "init",
			source: { kind: "blob", blob: worker.blob(pdfBytes) },
			port: ch.port1,
			wasmUrl: "https://example.test/pdfium.wasm",
			module: compiled,
			sizes: { all: true },
		});
		try {
			await opened;
		} finally {
			pool.dispose();
			ch.port1.close();
			ch.port2.close();
			worker.dispose();
		}
		assert.equal(openedPages, 1);
		assert.equal(usedCompiled, 1, "adopted init must still instantiate its supplied compiled module");
		assert.equal(worker.fetches, 4, "init with compiled module must not issue any extra fetches");
	}

	// 6. Offline cold/lowMemory fetch runs the first attempt immediately so HTTP cache / service worker hits do not stall for 15s.
	{
		const ch = new MessageChannel();
		const pool = new RasterPool([ch.port2]);
		let openedPages = 0;
		const opened = new Promise<void>((resolve, reject) => {
			pool.onError = (message, code, phase) => reject(new Error(`unexpected error: ${code}/${phase}: ${message}`));
			pool.onOpened = (pageCount) => {
				openedPages = pageCount;
				resolve();
			};
		});
		const worker = spawnBuiltRasterWorker({
			wasmBytes,
			online: () => false,
			onFetch: async () => ({
				ok: true,
				status: 200,
				headers: new Headers({ "Content-Type": "application/wasm" }),
				arrayBuffer: async () => wasmBytes.slice().buffer,
			}),
			onInstantiate: (src, imports, real) => real(src as BufferSource, imports),
		});
		const t0 = performance.now();
		worker.send({
			t: "init",
			source: { kind: "blob", blob: worker.blob(pdfBytes) },
			port: ch.port1,
			wasmUrl: "https://example.test/pdfium.wasm",
			sizes: { all: true },
			lowMemory: true,
		});
		let guard: ReturnType<typeof setTimeout> | undefined;
		try {
			await Promise.race([
				opened,
				new Promise<never>((_, reject) => {
					guard = setTimeout(() => reject(new Error("offline cached pdfium.wasm stalled behind 15s offline wait")), 2000);
				}),
			]);
		} finally {
			if (guard) clearTimeout(guard);
			pool.dispose();
			ch.port1.close();
			ch.port2.close();
			worker.dispose();
		}
		const elapsed = performance.now() - t0;
		const offlineDelays = worker.scheduledDelays.filter((ms) => ms >= 1000);
		assert.equal(openedPages, 1);
		assert.equal(worker.fetches, 1);
		assert.equal(worker.fetchCalls[0]!.init?.cache, undefined, "first attempt must allow HTTP cache / SW hit");
		assert.equal(offlineDelays.length, 0, `expected zero offline waits for cached wasm, got ${offlineDelays.length}`);
		assert.ok(elapsed < 2000, `expected immediate open from cached wasm while offline, took ${elapsed.toFixed(1)}ms`);
	}

	// 7. Reset sent while the final lowMemory cap is instantiating must not fall back to pdfiumFallbackJsUrl after abort.
	{
		const ch = new MessageChannel();
		let resolveReset!: () => void;
		const resetDone = new Promise<void>((resolve) => {
			resolveReset = resolve;
		});
		const markerKey = `__lectorResetAsmFallback_${Date.now()}`;
		(globalThis as Record<string, unknown>)[markerKey] = 0;
		const sentinelFallbackUrl = `data:text/javascript,globalThis[${JSON.stringify(markerKey)}]++;export function asmFunc(){return {};}`;
		let capCount = 0;
		const worker = spawnBuiltRasterWorker({
			wasmBytes,
			onInstantiate: async () => {
				capCount++;
				if (capCount === LOW_MEMORY_CAPS.length) {
					worker.send({ t: "reset", token: 99 });
				}
				throw new RangeError("WebAssembly.instantiate(): Out of memory: Cannot allocate Wasm memory for new instance");
			},
			onPostMessage: (m) => {
				if (m && typeof m === "object" && (m as { t?: string; token?: number }).t === "reset-done" && (m as { token?: number }).token === 99) {
					resolveReset();
				}
			},
		});
		let guard: ReturnType<typeof setTimeout> | undefined;
		try {
			worker.send({
				t: "init",
				source: { kind: "blob", blob: worker.blob(pdfBytes) },
				port: ch.port1,
				wasmUrl: "https://example.test/pdfium.wasm",
				pdfiumFallbackJsUrl: sentinelFallbackUrl,
				sizes: { all: true },
				lowMemory: true,
			});
			await Promise.race([
				resetDone,
				new Promise<never>((_, reject) => {
					guard = setTimeout(() => reject(new Error("reset-done stalled during final-cap OOM")), 2000);
				}),
			]);
			assert.equal((globalThis as Record<string, unknown>)[markerKey], 0, "aborted reset must skip pdfiumFallbackJsUrl OOM fallback");
		} finally {
			delete (globalThis as Record<string, unknown>)[markerKey];
			if (guard) clearTimeout(guard);
			ch.port1.close();
			ch.port2.close();
			worker.dispose();
		}
	}
});
