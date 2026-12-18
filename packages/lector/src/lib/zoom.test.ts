import type { PageViewport } from "pdfjs-dist";
import { describe, expect, it } from "vitest";

import { getFitWidthZoom, zoomScalesClientRects } from "./zoom";

describe("zoomScalesClientRects", () => {
	it("detects standardized CSS zoom in the test browser", () => {
		expect(zoomScalesClientRects(document)).toBe(true);
	});

	it("leaves no probe behind", () => {
		const before = document.documentElement.childElementCount;
		zoomScalesClientRects(document);
		expect(document.documentElement.childElementCount).toBe(before);
	});
});

describe("getFitWidthZoom", () => {
	it("handles very large viewport arrays without call-stack overflow", () => {
		const viewports = Array.from(
			{ length: 200_000 },
			(_, i) => ({ width: i === 123_456 ? 800 : 600 }) as PageViewport,
		);
		expect(
			getFitWidthZoom(1000, viewports, { minZoom: 0.25, maxZoom: 4 }),
		).toBe(1.25);
	});
});
