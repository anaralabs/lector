import { describe, expect, it, vi } from "vitest";

import { createRecolorCanvasFactory } from "./recolor-canvas-factory";
import { applyContextRecolor } from "./recolor-context";

const DARK = "#181a1b";

const testMap = (color: string) =>
	color === "#ffffff" || color === "white" ? DARK : color;

function pixel(ctx: CanvasRenderingContext2D): string {
	const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
	return `#${[r, g, b].map((c) => c!.toString(16).padStart(2, "0")).join("")}`;
}

// pdf.js 6.5+ calls getNoAlphaContext for the page canvas on every render.
describe("RecolorCanvasFactory.getNoAlphaContext", () => {
	it("asks for the same opaque 2D context as pdf.js's own factory", () => {
		const Factory = createRecolorCanvasFactory({ current: null });
		const factory = new Factory({ enableHWA: true });
		const canvas = document.createElement("canvas");
		const getContext = vi.spyOn(canvas, "getContext");

		const ctx = factory.getNoAlphaContext(canvas);

		// WebKit ignores `alpha: false` on 2D canvases, so this checks the request instead of the pixels.
		expect(getContext).toHaveBeenCalledWith("2d", {
			alpha: false,
			willReadFrequently: false,
		});
		expect(ctx).toBeInstanceOf(CanvasRenderingContext2D);
	});

	it("returns the context the render hooks already recolored", () => {
		const Factory = createRecolorCanvasFactory({ current: testMap });
		const factory = new Factory({ enableHWA: true });
		const canvas = document.createElement("canvas");
		canvas.width = 4;
		canvas.height = 4;
		const renderCtx = canvas.getContext("2d");
		if (!renderCtx) throw new Error("no 2d context");
		applyContextRecolor(renderCtx, testMap);

		const ctx = factory.getNoAlphaContext(canvas);

		expect(ctx).toBe(renderCtx);
		ctx!.fillStyle = "#ffffff";
		ctx!.fillRect(0, 0, 4, 4);
		expect(pixel(ctx!)).toBe(DARK);
	});
});
