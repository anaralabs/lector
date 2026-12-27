export function isSplitPrimaryModule(mod: WebAssembly.Module): boolean {
	return WebAssembly.Module.imports(mod).some(({ module, name }) => module === "__ws_split" && name === "load");
}

// The worker also runs as plain JS in browsers with WebAssembly disabled.
export class ColdWasmModuleError extends (globalThis.WebAssembly?.RuntimeError ?? Error) {
	constructor(message: string, cause?: unknown) {
		super(message);
		this.cause = cause;
	}
}

export async function instantiateMaybeSplit(
	primaryMod: WebAssembly.Module,
	imports: WebAssembly.Imports,
	loadColdModule?: () => WebAssembly.Module,
	onColdLoadFailed?: (error: unknown) => void,
): Promise<WebAssembly.Instance> {
	if (!isSplitPrimaryModule(primaryMod)) return WebAssembly.instantiate(primaryMod, imports);
	if (!loadColdModule) throw new ColdWasmModuleError("Missing loader for split WebAssembly module");

	// The cold module's active element segments populate the primary's dispatch table.
	// Only the compiled module can be shared across resets, never the linked instance.
	const load = () => {
		try {
			const loaded = primary.exports.__ws_loaded as WebAssembly.Global;
			if (loaded.value) return;
			new WebAssembly.Instance(loadColdModule(), { ...imports, __ws_prim: primary.exports });
			loaded.value = 1;
		} catch (cause) {
			onColdLoadFailed?.(cause);
			const message = String((cause as Error)?.message ?? cause);
			if (/out of memory|could not allocate|allocation failed/i.test(message)) {
				throw cause instanceof RangeError ? cause : new RangeError(message);
			}
			throw new ColdWasmModuleError("Could not load the PDFium cold module", cause);
		}
	};
	const primary = await WebAssembly.instantiate(primaryMod, { ...imports, __ws_split: { load } });
	return primary;
}
