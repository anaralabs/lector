// No runtime imports: tests load this file directly in Node.
// Runtime loader for wasmshake split primary + on-demand cold WebAssembly pairs.
// Primary boots immediately with only the hot functions; the first call into any
// cold trampoline synchronously compiles and links the cold module into the primary's
// shared memory and bridge table (`__ws_cold_tbl`).

export function isSplitPrimaryModule(module: WebAssembly.Module): boolean {
	try {
		return WebAssembly.Module.imports(module).some(
			(imp) => imp.module === "__ws_split" && imp.name === "load",
		);
	} catch {
		return false;
	}
}

export interface SplitInstantiation {
	module: WebAssembly.Module;
	instance: WebAssembly.Instance;
	readonly coldLoaded: boolean;
}

/**
 * Instantiates a wasmshake split primary module, wiring `__ws_split.load` so the
 * first cold trampoline call synchronously links the secondary module from
 * `loadColdModule()`. For non-split modules, instantiates directly unchanged.
 */
export async function instantiateMaybeSplit(
	module: WebAssembly.Module,
	baseImports: WebAssembly.Imports,
	loadColdModule?: () => WebAssembly.Module,
): Promise<SplitInstantiation> {
	if (!isSplitPrimaryModule(module)) {
		const instance = await WebAssembly.instantiate(module, baseImports);
		return { module, instance, coldLoaded: false };
	}
	if (!loadColdModule) {
		throw new Error("lector-engine: split pdfium primary module requires a cold-module loader");
	}
	let primaryInstance: WebAssembly.Instance | null = null;
	let coldLoaded = false;

	const loadCold = () => {
		if (coldLoaded) return;
		if (!primaryInstance) {
			throw new WebAssembly.RuntimeError("lector-engine: cold PDFium module triggered before primary instantiation finished");
		}
		try {
			const coldMod = loadColdModule();
			const coldImports: WebAssembly.Imports = {
				...baseImports,
				__ws_prim: primaryInstance.exports as WebAssembly.ModuleImports,
			};
			new WebAssembly.Instance(coldMod, coldImports);
			coldLoaded = true;
		} catch (err) {
			// Unwinding out of a cold trampoline skips C++ destructors and leaves Emscripten's
			// __stack_pointer unwound; rethrow as WebAssembly.RuntimeError so trapKind() marks
			// this PDFium instance corrupt and the worker discards and rebuilds it.
			if (err instanceof WebAssembly.RuntimeError) throw err;
			const msg = err instanceof Error ? err.message : String(err);
			throw new WebAssembly.RuntimeError(`lector-engine: cold PDFium load failed (${msg})`);
		}
	};

	const primImports: WebAssembly.Imports = {
		...baseImports,
		__ws_split: { load: loadCold },
	};
	primaryInstance = await WebAssembly.instantiate(module, primImports);
	return {
		module,
		instance: primaryInstance,
		get coldLoaded() {
			return coldLoaded;
		},
	};
}

const COLD_XHR_TIMEOUT_MS = 15_000;

/**
 * Synchronously fetches a cold .wasm companion inside a Web Worker.
 * Pass `retry` (e.g. `retryingSync` from `./retry`) for backoff and offline awareness.
 */
export function syncFetchColdModule(
	url: string,
	retry: <T extends { status: number }>(request: () => T) => T = (req) => req(),
): WebAssembly.Module {
	let sameOrigin = false;
	if (typeof location !== "undefined") {
		try {
			sameOrigin = new URL(url, location.href).origin === location.origin;
		} catch {
			sameOrigin = false;
		}
	}
	const res = retry(() => {
		try {
			const xhr = new XMLHttpRequest();
			xhr.open("GET", url, false);
			xhr.timeout = COLD_XHR_TIMEOUT_MS;
			xhr.responseType = "arraybuffer";
			xhr.withCredentials = sameOrigin;
			xhr.send();
			return { status: xhr.status, buf: xhr.response as ArrayBuffer | null, err: null as unknown };
		} catch (err) {
			return { status: 0, buf: null as ArrayBuffer | null, err };
		}
	});
	if (res.err) throw res.err;
	if (res.status < 200 || res.status >= 300) {
		throw new Error(`HTTP ${res.status} loading cold PDFium module`);
	}
	if (!res.buf || res.buf.byteLength < 8) {
		throw new Error("Empty cold PDFium module response");
	}
	return new WebAssembly.Module(res.buf);
}
