// Feature detection: WebGL2 on a hardware GPU composites, anything else uses Canvas 2D. Chrome 80, Firefox 114, Safari 15.

import type { CompositorKind } from "./gl";

export type EngineFeature =
	| "webgl2"
	| "canvas2d"
	/** no longer reported: without WebAssembly PDFium runs as JS (`pdfiumJsUrl`) */
	| "wasm"
	| "workers"
	/** no longer reported: without module workers the engine starts classic ones */
	| "module-workers"
	| "message-channel"
	| "resize-observer"
	| "pointer-events";

export interface EngineSupport {
	supported: boolean;
	/** what is missing; empty when supported */
	missing: EngineFeature[];
	/** the compositor `auto` picks: webgl2 on a hardware GPU, canvas2d without WebGL2 or on a software rasteriser */
	compositor: CompositorKind;
	/** WebGL2 works here, even if only in software */
	webgl2: boolean;
	/** unmasked WebGL renderer string, when the browser exposes it */
	renderer: string | null;
	/** WebGL2 runs on a CPU rasteriser (SwiftShader, WARP / Basic Render Driver, llvmpipe) */
	softwareGL: boolean;
	/** the chosen compositor also works on an OffscreenCanvas, so it can run in a worker */
	offscreen: boolean;
	/** per compositor, for hosts that force one */
	offscreenBy: Record<CompositorKind, boolean>;
	/** workers can be modules; otherwise the engine starts its workers as classic scripts */
	moduleWorkers: boolean;
	/** "js" where WebAssembly is off (Lockdown Mode, JIT-less policies): PDFium runs from `pdfiumJsUrl`, slower */
	pdfium: "wasm" | "js";
	/** WebAssembly supports the modern instruction set used by `pdfium-modern.wasm` (SIMD128, legacy EH, bulk-memory, nontrapping-fptoint, sign-ext, mutable-globals, reference-types, multivalue) */
	modernWasm: boolean;
}

let cached: EngineSupport | null = null;

const SOFTWARE_GL = /swiftshader|llvmpipe|softpipe|basic render|microsoft basic|\bwarp\b|software/i;

// 92-byte Wasm module exercising every feature required by pdfium-modern.wasm
// (mutable-globals, sign-ext, nontrapping-fptoint, bulk-memory, simd128,
// legacy exception-handling, reference-types, multivalue — no atomics).
const MODERN_WASM_PROBE = new Uint8Array([
	0, 97, 115, 109, 1, 0, 0, 0, 1, 10, 2, 96, 0, 2, 127, 127, 96, 1, 127, 0, 3, 2, 1, 0, 5, 3, 1, 0, 1, 13, 3, 1, 0, 1, 6, 6, 1, 127, 1, 65, 0, 11, 7, 5, 1, 1, 103, 3, 0, 10, 41, 1, 39, 2, 1, 123, 1, 111, 65, 1, 253, 17, 33, 0, 65, 0, 65, 0, 65, 1, 252, 11, 0, 6, 127, 67, 0, 0, 128, 63, 252, 0, 7, 0, 192, 11, 32, 0, 253, 27, 0, 11,
]);

/** True when this browser can instantiate `pdfium-modern.wasm`. */
export function supportsModernWasm(): boolean {
	try {
		return typeof WebAssembly === "object" && typeof WebAssembly.validate === "function" && WebAssembly.validate(MODERN_WASM_PROBE);
	} catch {
		return false;
	}
}

function supportsPdfiumWasm(): boolean {
	try {
		if (typeof WebAssembly !== "object" || typeof WebAssembly.instantiate !== "function" || typeof WebAssembly.validate !== "function") return false;
		// (module (memory 1) (func (memory.copy (i32.const 0) (i32.const 0) (i32.const 0))))
		return WebAssembly.validate(new Uint8Array([
			0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0, 3, 2, 1, 0, 5, 3, 1, 0, 1,
			10, 14, 1, 12, 0, 65, 0, 65, 0, 65, 0, 252, 10, 0, 0, 11,
		]));
	} catch {
		return false;
	}
}

function moduleWorkers(): boolean {
	if (typeof Worker === "undefined") return false;
	// The options dictionary is read before the URL is parsed, so an invalid
	// URL tells us whether `type` is understood without starting a worker.
	let supported = false;
	try {
		new Worker("blob://", {
			get type() {
				supported = true;
				return "module" as const;
			},
		}).terminate();
	} catch {
		// expected: the URL is invalid
	}
	return supported;
}

function probeWebgl2(canvas: HTMLCanvasElement | OffscreenCanvas): { ok: boolean; renderer: string | null } {
	try {
		const gl = canvas.getContext("webgl2") as WebGL2RenderingContext | null;
		if (!gl) return { ok: false, renderer: null };
		const info = gl.getExtension("WEBGL_debug_renderer_info");
		const renderer = String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER) ?? "") || null;
		// Give the context back now instead of waiting for GC (browsers cap live contexts).
		gl.getExtension("WEBGL_lose_context")?.loseContext();
		return { ok: true, renderer };
	} catch {
		return { ok: false, renderer: null };
	}
}

function canvas2d(canvas: HTMLCanvasElement | OffscreenCanvas): boolean {
	try {
		return !!canvas.getContext("2d");
	} catch {
		return false;
	}
}

/** WebGL2 on a hardware GPU composites with WebGL2; no WebGL2 or a CPU rasteriser behind it gets Canvas 2D. */
export function classifyCompositor(webgl2: boolean, renderer: string | null): { compositor: CompositorKind; softwareGL: boolean } {
	const softwareGL = webgl2 && !!renderer && SOFTWARE_GL.test(renderer);
	return { compositor: webgl2 && !softwareGL ? "webgl2" : "canvas2d", softwareGL };
}

/**
 * What this browser supports. Synchronous and cached; the only work it does is
 * create (and immediately release) a throwaway WebGL2 context or two.
 */
export function getEngineSupport(): EngineSupport {
	if (cached) return cached;
	const missing: EngineFeature[] = [];
	const hasDom = typeof document !== "undefined";
	const pdfium = supportsPdfiumWasm() ? "wasm" : "js";
	const modernWasm = pdfium === "wasm" && supportsModernWasm();
	if (typeof Worker === "undefined") missing.push("workers");
	if (typeof MessageChannel === "undefined") missing.push("message-channel");
	if (typeof ResizeObserver === "undefined") missing.push("resize-observer");
	if (typeof PointerEvent === "undefined") missing.push("pointer-events");
	// Safari 16.4-16.x has OffscreenCanvas and transferControlToOffscreen but
	// no WebGL on it, so probe the context rather than the constructor.
	// Probing OffscreenCanvas WebGL2 first avoids creating a redundant DOM WebGL2
	// context (and two 2D contexts) on the ~98% of browsers that support it.
	const transferable =
		hasDom &&
		missing.length === 0 &&
		typeof OffscreenCanvas !== "undefined" &&
		typeof HTMLCanvasElement !== "undefined" &&
		typeof HTMLCanvasElement.prototype.transferControlToOffscreen === "function";
	const hasGlCtor = typeof WebGL2RenderingContext !== "undefined";
	const offGl = transferable && hasGlCtor ? probeWebgl2(new OffscreenCanvas(1, 1)) : { ok: false, renderer: null };
	const gl = offGl.ok ? offGl : hasDom && hasGlCtor ? probeWebgl2(document.createElement("canvas")) : { ok: false, renderer: null };
	const has2d = gl.ok ? true : hasDom && canvas2d(document.createElement("canvas"));
	if (!gl.ok && !has2d) missing.push("canvas2d");
	const { compositor, softwareGL } = classifyCompositor(gl.ok, gl.renderer);
	const offscreenBy = {
		webgl2: transferable && missing.length === 0 && offGl.ok,
		canvas2d: transferable && missing.length === 0 && canvas2d(new OffscreenCanvas(1, 1)),
	};
	cached = { supported: missing.length === 0, missing, compositor, webgl2: gl.ok, renderer: gl.renderer, softwareGL, offscreen: offscreenBy[compositor], offscreenBy, moduleWorkers: moduleWorkers(), pdfium, modernWasm };
	return cached;
}

/** True when `createViewer` can run here. Sync and cheap (cached after the first call). */
export function isEngineSupported(): boolean {
	return getEngineSupport().supported;
}
