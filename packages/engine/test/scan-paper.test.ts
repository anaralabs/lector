import assert from "node:assert/strict";
import { test } from "node:test";
import { performance } from "node:perf_hooks";
import { type BitmapView, mayBeStencilMask, paperVerdict } from "../src/scan-paper.ts";

type Px = (x: number, y: number) => [number, number, number, number];

function bitmap(width: number, height: number, bpp: 1 | 4, px: Px): BitmapView {
	const stride = width * bpp;
	const data = new Uint8Array(stride * height);
	for (let y = 0; y < height; y++)
		for (let x = 0; x < width; x++) {
			const [r, g, b, a] = px(x, y);
			const o = y * stride + x * bpp;
			if (bpp === 1) data[o] = r;
			else data.set([b, g, r, a], o);
		}
	return { data, offset: 0, width, height, stride, bpp, alpha: bpp === 4 };
}

// 300 dpi book page: 2px strokes, 7px glyph pitch, 40px line pitch, wide margins.
const textScan: Px = (x, y) => {
	const inText =
		x > 300 && x < 2000 && y > 300 && y < 2900 && y % 40 < 22 && x % 7 < 2;
	const v = inText ? 0 : 255;
	return [v, v, v, 255];
};

test("a 1-bit text scan is inked paper", () => {
	assert.deepEqual(paperVerdict(bitmap(2288, 3227, 1, textScan)), {
		inked: true,
	});
});

const renderedScan =
	(w: number, h: number, edge: number): Px =>
	(x, y) => {
		const onEdge = x < edge || y >= h - edge;
		const ink = y % 14 < 8 && x % 3 === 0 && x > 10 && x < w - 10;
		const v = ink ? 0 : 255;
		return [v, v, v, onEdge ? 120 : 255];
	};

test("a rendered scan's antialiased edge, up to 3px, does not make it a cut-out", () => {
	assert.deepEqual(
		paperVerdict(bitmap(793, 613, 4, renderedScan(793, 613, 3))),
		{ inked: true },
	);
});

test("a short strip tile with an antialiased edge is still paper", () => {
	assert.deepEqual(
		paperVerdict(bitmap(2480, 96, 4, renderedScan(2480, 96, 2))),
		{ inked: true },
	);
});

test("a slightly rotated (deskewed) scan's transparent corner wedges do not make it a cut-out", () => {
	const w = 550;
	const h = 775;
	const wedge: Px = (x, y) => {
		const [r, g, b] = renderedScan(w, h, 0)(x, y);
		return [r, g, b, y < 9 - x / 60 || x < 12 - y / 60 ? 0 : 255];
	};
	assert.deepEqual(paperVerdict(bitmap(w, h, 4, wedge)), { inked: true });
});

test("transparent padding wider than an antialiased edge is a cut-out", () => {
	assert.equal(
		paperVerdict(bitmap(400, 400, 4, renderedScan(400, 400, 40))),
		null,
	);
});

test("blank paper is paper without ink", () => {
	assert.deepEqual(
		paperVerdict(bitmap(600, 800, 1, () => [250, 250, 250, 255])),
		{ inked: false },
	);
});

test("a cut-out with transparent interior is not paper", () => {
	const cut = bitmap(400, 400, 4, (x, y) =>
		Math.hypot(x - 200, y - 200) < 120 ? [0, 0, 0, 0] : [255, 255, 255, 255],
	);
	assert.equal(paperVerdict(cut), null);
});

test("a colourful photo is not paper", () => {
	const photo = bitmap(320, 220, 4, (x, y) => [
		Math.round((255 * x) / 320),
		80,
		Math.round((255 * y) / 220),
		255,
	]);
	assert.equal(paperVerdict(photo), null);
});

test("mayBeStencilMask skips full-res metadata decode on multi-color opaque & MRC masked scans while preserving 1-bit stencil masks", () => {
	// Transparent 1-bit stencil mask (alpha=0 background + single solid dark fill): must return true.
	const stencil = bitmap(200, 200, 4, (x, y) => ((x + y) % 5 === 0 ? [20, 20, 20, 255] : [0, 0, 0, 0]));
	assert.equal(mayBeStencilMask(stencil), true);

	// Solid-color opaque mask (1 unique color): must return true.
	const solid = bitmap(128, 128, 4, () => [0, 0, 0, 255]);
	assert.equal(mayBeStencilMask(solid), true);

	// 1-bit grayscale ink-on-white (2 unique colors): must return true.
	const gray2 = bitmap(256, 256, 1, (x, y) => ((x & 1) === 0 ? [0, 0, 0, 255] : [255, 255, 255, 255]));
	assert.equal(mayBeStencilMask(gray2), true);

	// Degenerate 0x0 and 1x1 bitmaps: conservative true.
	assert.equal(mayBeStencilMask({ data: new Uint8Array(0), offset: 0, width: 0, height: 0, stride: 0, bpp: 4, alpha: true }), true);
	assert.equal(mayBeStencilMask(bitmap(1, 1, 4, () => [12, 34, 56, 255])), true);

	// Opaque multi-color photo or 24-bit scan (>4 distinct RGB values): safe to skip GetImageMetadata.
	const scan24 = bitmap(400, 400, 4, (x, y) => [210 + ((x * 7 + y) % 45), 205 + ((x + y * 5) % 45), 200 + ((x * 3 + y * 3) % 45), 255]);
	assert.equal(mayBeStencilMask(scan24), false);

	// Deskewed 24-bit scan with transparent corner wedges & antialiased border: inset ignores edges -> false.
	const deskewed = bitmap(400, 400, 4, (x, y) => (x < 6 || y < 6 ? [0, 0, 0, 0] : [200 + (x % 50), 195 + (y % 50), 190 + ((x + y) % 50), 255]));
	assert.equal(mayBeStencilMask(deskewed), false);

	// MRC masked 24-bit foreground scan (transparent /Mask background + multi-color opaque ink strokes): must return false!
	const mrcFg = bitmap(320, 320, 4, (x, y) => (x % 15 < 3 && y % 15 < 3 ? [20 + (x % 40), 15 + (y % 40), 10 + ((x + y) % 40), 255] : [0, 0, 0, 0]));
	assert.equal(mayBeStencilMask(mrcFg), false);

	// BGR (bpp=3) and BGRx (bpp=4, alpha=false with byte 3 = 0) with non-zero offset and padded stride.
	const bgrStride = 64 * 3 + 16;
	const bgrBuf = new Uint8Array(32 + bgrStride * 64);
	for (let y = 0; y < 64; y++) {
		for (let x = 0; x < 64; x++) {
			const o = 32 + y * bgrStride + x * 3;
			bgrBuf[o] = (x * 3) & 255;
			bgrBuf[o + 1] = (y * 3) & 255;
			bgrBuf[o + 2] = ((x + y) * 2) & 255;
		}
	}
	assert.equal(mayBeStencilMask({ data: bgrBuf, offset: 32, width: 64, height: 64, stride: bgrStride, bpp: 3, alpha: false }), false);

	const bgrxStride = 64 * 4 + 8;
	const bgrxBuf = new Uint8Array(16 + bgrxStride * 64);
	for (let y = 0; y < 64; y++) {
		for (let x = 0; x < 64; x++) {
			const o = 16 + y * bgrxStride + x * 4;
			bgrxBuf[o] = (x * 5) & 255;
			bgrxBuf[o + 1] = (y * 5) & 255;
			bgrxBuf[o + 2] = 128;
			bgrxBuf[o + 3] = 0; // ignored when alpha=false (BGRx)
		}
	}
	assert.equal(mayBeStencilMask({ data: bgrxBuf, offset: 16, width: 64, height: 64, stride: bgrxStride, bpp: 4, alpha: false }), false);

	// Adversarial large bitmaps (4096x4096): both worst-case uniform (no early exit) and multi-color stay well under 50ms.
	const big = new Uint8Array(4096 * 4096 * 4);
	big.fill(255);
	const tUniform = performance.now();
	assert.equal(mayBeStencilMask({ data: big, offset: 0, width: 4096, height: 4096, stride: 4096 * 4, bpp: 4, alpha: true }), true);
	assert.ok(performance.now() - tUniform < 50, "mayBeStencilMask worst-case uniform 4096x4096 scan must stay well under 50ms");

	const big32 = new Uint32Array(big.buffer);
	for (let i = 0; i < big32.length; i++) big32[i] = 0xff000000 | ((i * 2654435761) >>> 8);
	const tMulti = performance.now();
	assert.equal(mayBeStencilMask({ data: big, offset: 0, width: 4096, height: 4096, stride: 4096 * 4, bpp: 4, alpha: true }), false);
	assert.ok(performance.now() - tMulti < 50, "mayBeStencilMask multi-color 4096x4096 scan must stay well under 50ms");
});
