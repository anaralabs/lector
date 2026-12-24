import { Canvas2DCompositor } from "./canvas2d";
import { type Compositor, type CompositorKind, GLCompositor } from "./gl";

/** `want`, or 2D when WebGL2 fails here and `fallback` allows it (a canvas whose WebGL2 context fails can still take a 2D one). 2D stays off the GPU after a GL failure or with `cpu2d`; otherwise it tries the GPU first. */
export function createCompositor(canvas: HTMLCanvasElement | OffscreenCanvas, want: CompositorKind | "auto", fallback = want === "auto", tilePoolMax?: number, cpu2d = false): Compositor {
	if (want !== "canvas2d") {
		try {
			return new GLCompositor(canvas, tilePoolMax);
		} catch (err) {
			if (!fallback) throw err;
		}
		return new Canvas2DCompositor(canvas, true);
	}
	return new Canvas2DCompositor(canvas, cpu2d);
}
