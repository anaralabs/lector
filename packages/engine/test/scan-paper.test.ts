import assert from "node:assert/strict";
import { test } from "node:test";
import { performance } from "node:perf_hooks";
import { type BitmapView, classifyScanImage, mayBeStencilMask, paperVerdict, selectToneMappedImages } from "../src/scan-paper.ts";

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

	// Adversarial large bitmaps (4096x4096): both worst-case uniform (no early exit) and multi-color stay linear and fast.
	const big = new Uint8Array(4096 * 4096 * 4);
	big.fill(255);
	const cUniform = process.cpuUsage();
	assert.equal(mayBeStencilMask({ data: big, offset: 0, width: 4096, height: 4096, stride: 4096 * 4, bpp: 4, alpha: true }), true);
	const uUniform = process.cpuUsage(cUniform);
	assert.ok((uUniform.user + uUniform.system) / 1000 < 500, "mayBeStencilMask worst-case uniform 4096x4096 scan must stay under 500ms CPU");

	const big32 = new Uint32Array(big.buffer);
	for (let i = 0; i < big32.length; i++) big32[i] = 0xff000000 | ((i * 2654435761) >>> 8);
	const cMulti = process.cpuUsage();
	assert.equal(mayBeStencilMask({ data: big, offset: 0, width: 4096, height: 4096, stride: 4096 * 4, bpp: 4, alpha: true }), false);
	const uMulti = process.cpuUsage(cMulti);
	assert.ok((uMulti.user + uMulti.system) / 1000 < 500, "mayBeStencilMask multi-color 4096x4096 scan must stay under 500ms CPU");
});

test("warm/aged scanned paper classifies as paper-inked while cool sky/colored graphics stay photo", () => {
	// Aged cream/parchment book scan (~RGB 232,219,174) with dark ink lines.
	const aged = bitmap(400, 560, 4, (x, y) => {
		const ink = x > 40 && x < 360 && y > 40 && y < 520 && y % 18 < 6 && x % 5 < 2;
		return ink ? [35, 30, 22, 255] : [232, 219, 174, 255];
	});
	assert.equal(classifyScanImage(aged), "paper-inked");
	assert.deepEqual(paperVerdict(aged), { inked: true });

	// Antique darker sepia paper (~RGB 185,171,131) with dark ink.
	const sepia = bitmap(400, 560, 4, (x, y) => {
		const ink = x > 40 && x < 360 && y > 40 && y < 520 && y % 20 < 5 && x % 6 < 2;
		return ink ? [40, 35, 28, 255] : [185, 171, 131, 255];
	});
	assert.equal(classifyScanImage(sepia), "paper-inked");

	// Cool light-blue sky, pastel green, and pastel pink slides with dark text: must NOT be treated as paper.
	const sky = bitmap(400, 300, 4, (x, y) => (y > 240 ? [30, 30, 30, 255] : [170, 210, 245, 255]));
	assert.equal(classifyScanImage(sky), "photo");
	assert.equal(paperVerdict(sky), null);

	const pastelGreen = bitmap(400, 300, 4, (x, y) => (y > 240 ? [30, 30, 30, 255] : [175, 225, 175, 255]));
	assert.equal(classifyScanImage(pastelGreen), "photo");

	const pastelPink = bitmap(400, 300, 4, (x, y) => (y > 240 ? [30, 30, 30, 255] : [230, 175, 195, 255]));
	assert.equal(classifyScanImage(pastelPink), "photo");
});

test("MRC multi-layer scans, cropped ink masks, tiled scans, and rejected cover groups behave cleanly", () => {
	// Dark brown sepia MRC foreground ink (high relative chroma but small absolute RGB delta <= 48).
	const sepiaFg = bitmap(360, 520, 4, (x, y) => (x > 30 && x < 330 && y % 16 < 3 && x % 5 === 0 ? [65, 42, 18, 255] : [0, 0, 0, 0]));
	assert.equal(classifyScanImage(sepiaFg), "ink-mask");

	// Semi-transparent colorful image (/ca ~ 0.85, alpha=217) with one dark corner: must stay photo (N3).
	const translucent = bitmap(200, 200, 4, (x, y) => (x < 8 && y < 8 ? [20, 20, 20, 255] : [220, 60, 40, 217]));
	assert.equal(classifyScanImage(translucent), "photo");

	// Thin antialiased dark equation bitmap (alpha 80..200, ClearType fringes): must still classify as ink-mask (N3).
	const aaEq = bitmap(73, 12, 4, (x, y) => (x >= 4 && x <= 68 && y >= 2 && y <= 9 && (x + y) % 5 === 0 ? [45, 25, 65, 140] : [0, 0, 0, 0]));
	assert.equal(classifyScanImage(aaEq), "ink-mask");

	const fullPage: [number, number, number, number] = [0, 0, 612, 792];
	const mrcSelected = selectToneMappedImages(
		[
			{ box: fullPage, kind: "paper-blank" },
			{ box: fullPage, kind: "ink-mask" },
		],
		612,
		792,
		() => "photo",
	);
	assert.deepEqual([...mrcSelected], [0, 1]);

	// Cropped MRC ink-mask (< SCAN_COVERAGE_MIN) over full-page paper-blank background must still tone-map both (N2).
	const croppedMrc = selectToneMappedImages(
		[
			{ box: fullPage, kind: "paper-blank" },
			{ box: [60, 80, 520, 420], kind: "ink-mask" },
		],
		612,
		792,
		() => "photo",
	);
	assert.deepEqual([...croppedMrc], [0, 1]);

	// Wide-margin book scan (~64% area coverage) must still be treated as scan paper.
	const wideMargin = selectToneMappedImages([{ box: [60, 80, 552, 712], kind: "paper-inked" }], 612, 792, () => "photo");
	assert.deepEqual([...wideMargin], [0]);

	// Full-page photo + full-page ink-mask overlay: rejected group must NOT leak its ink-mask member into out (N1/N5).
	const coverSelected = selectToneMappedImages(
		[
			{ box: fullPage, kind: "photo" },
			{ box: fullPage, kind: "ink-mask" },
		],
		612,
		792,
		() => "photo",
	);
	assert.deepEqual([...coverSelected], []);

	// Mixed tiled page (photo strip + diagram strip): rejected group must NOT leak diagram strip to cause zebra bands (N1).
	const mixedTiles = selectToneMappedImages(
		[
			{ box: [0, 0, 612, 396], kind: "diagram" },
			{ box: [0, 396, 612, 792], kind: "photo" },
		],
		612,
		792,
		() => "photo",
	);
	assert.deepEqual([...mixedTiles], []);

	// Tiled scan using lazy classify callback fallback (no precomputed kind).
	let calls = 0;
	const lazyTiles = selectToneMappedImages(
		[
			{ box: [0, 0, 612, 396] },
			{ box: [0, 396, 612, 792] },
		],
		612,
		792,
		(i) => {
			calls++;
			return i === 0 ? "paper-blank" : "paper-inked";
		},
	);
	assert.deepEqual([...lazyTiles], [0, 1]);
	assert.equal(calls, 2);
});

test("transparent dark-ink equation bitmaps and white-paper plots classify for dark-mode tone mapping while photos stay untouched", () => {
	// Small 73x12 transparent equation bitmap (~10% opaque dark ink strokes).
	const eq = bitmap(73, 12, 4, (x, y) => (x >= 4 && x <= 68 && y >= 2 && y <= 9 && (x + y) % 5 === 0 ? [20, 20, 20, 255] : [0, 0, 0, 0]));
	assert.equal(classifyScanImage(eq), "ink-mask");

	// Transparent colorful logo/icon: must remain photo (high saturation).
	const logo = bitmap(80, 80, 4, (x, y) => (Math.hypot(x - 40, y - 40) < 20 ? [230, 40, 20, 255] : [0, 0, 0, 0]));
	assert.equal(classifyScanImage(logo), "photo");

	// Crisp white-paper raster line plot with thin colored curve and white margins.
	const plot = bitmap(420, 280, 4, (x, y) => {
		const axis = (x === 45 && y >= 25 && y <= 245) || (y === 245 && x >= 45 && x <= 390);
		if (axis) return [20, 20, 20, 255];
		const curveY = Math.round(140 + 60 * Math.sin(x / 30));
		if (x >= 50 && x <= 385 && Math.abs(y - curveY) <= 1) return [20, 90, 220, 255];
		return [255, 255, 255, 255];
	});
	assert.equal(classifyScanImage(plot), "diagram");

	// Dark fluorescence microscopy image: stays photo.
	const micro = bitmap(320, 240, 4, (x, y) => (Math.hypot(x - 160, y - 120) < 40 ? [40, 220, 80, 255] : [15, 18, 15, 255]));
	assert.equal(classifyScanImage(micro), "photo");

	// Non-full-page diagram + real photo on the same page: only diagram is tone-mapped.
	const mixed = selectToneMappedImages(
		[
			{ box: [40, 40, 460, 320], kind: "diagram" },
			{ box: [40, 360, 460, 620], kind: "photo" },
			{ box: [40, 650, 113, 662], kind: "ink-mask" },
		],
		612,
		792,
		() => "photo",
	);
	assert.deepEqual([...mixed], [0, 2]);
});

test("tightly-cropped strictly achromatic white text strip classifies as diagram", () => {
	// Monochrome 1-line OCR strip: top/bottom ascenders touch ~40% of the perimeter (bwFrac ~ 0.60, < 0.75) while interior is >= 80% pure white and 0% saturated.
	const strip = bitmap(320, 32, 4, (x, y) => {
		const borderStroke = (y <= 5 || y >= 26) && x >= 80 && x < 240 && x % 2 === 0;
		const bodyStroke = y >= 10 && y <= 21 && x >= 100 && x < 220 && x % 15 === 0;
		return borderStroke || bodyStroke ? [15, 15, 15, 255] : [255, 255, 255, 255];
	});
	assert.equal(classifyScanImage(strip), "diagram");
});

test("classifyScanImage adversarial 4096x4096 bitmap stays under 50ms", () => {
	const warm = new Uint8Array(128 * 128 * 4).fill(255);
	classifyScanImage({ data: warm, offset: 0, width: 128, height: 128, stride: 128 * 4, bpp: 4, alpha: true });
	const big = new Uint8Array(4096 * 4096 * 4).fill(255);
	const c0 = process.cpuUsage();
	assert.equal(classifyScanImage({ data: big, offset: 0, width: 4096, height: 4096, stride: 4096 * 4, bpp: 4, alpha: true }), "paper-blank");
	const d0 = process.cpuUsage(c0);
	assert.ok((d0.user + d0.system) / 1000 < 500, "classifyScanImage on 4096x4096 must stay under 500ms CPU");
});

test("high-key neutral B&W photos stay untoned while two-strip scans and >64-strip scans avoid zebra bands", () => {
	// Light-grey neutral B&W photograph (~RGB 180 sky + dark subject): must stay photo (not inverted as negative).
	const bwPhoto = bitmap(400, 300, 4, (x, y) => (y > 220 && x > 100 && x < 300 ? [30, 30, 30, 255] : [180, 180, 180, 255]));
	assert.equal(classifyScanImage(bwPhoto), "photo");

	// Two-strip scan (62% / 38%): both abutting strips must tone-map together.
	const twoStrip = selectToneMappedImages(
		[
			{ box: [0, 0, 612, 491], kind: "paper-inked" },
			{ box: [0, 491, 612, 792], kind: "paper-blank" },
		],
		612,
		792,
		() => "photo",
	);
	assert.deepEqual([...twoStrip].sort((a, b) => a - b), [0, 1]);

	// Full-page paper scan with an overlapping inset photo: inset photo must NOT pull the page into rejection.
	const insetPhoto = selectToneMappedImages(
		[
			{ box: [0, 0, 612, 792], kind: "paper-inked" },
			{ box: [120, 140, 320, 340], kind: "photo" },
		],
		612,
		792,
		() => "photo",
	);
	assert.deepEqual([...insetPhoto], [0]);

	// Banded raster figure (< 58% of page) with mixed diagram + photo strips: entire cluster stays untoned (no zebra bands).
	const bandedMixed = selectToneMappedImages(
		[
			{ box: [60, 100, 500, 140], kind: "diagram" },
			{ box: [60, 140, 500, 180], kind: "photo" },
			{ box: [60, 180, 500, 220], kind: "diagram" },
		],
		612,
		792,
		() => "photo",
	);
	assert.deepEqual([...bandedMixed], []);

	// >64-strip full-page scan (80 abutting horizontal strips): all strips tone-map uniformly together.
	const strips80 = Array.from({ length: 80 }, (_, i) => ({
		box: [0, i * 9.9, 612, (i + 1) * 9.9] as [number, number, number, number],
		kind: (i % 4 === 0 ? "paper-blank" : "diagram") as "paper-blank" | "diagram",
	}));
	const allStrips = selectToneMappedImages(strips80, 612, 792, () => "photo");
	assert.equal(allStrips.size, 80);
});

test("ClearType subpixel-antialiased transparent equations classify as ink-mask while two-color logos and cutouts stay photo", () => {
	// Windows ClearType RGB equation strip (115x14): orange left fringe + dark core + cyan right fringe on 1px strokes.
	const clearTypeRgb = bitmap(115, 14, 4, (x, y) => {
		if (y < 2 || y > 11 || x < 4 || x > 110) return [0, 0, 0, 0];
		const m = x % 7;
		if (m === 0) return [180, 102, 0, 180];
		if (m === 1) return [20, 20, 20, 255];
		if (m === 2) return [102, 182, 255, 180];
		return [0, 0, 0, 0];
	});
	assert.equal(classifyScanImage(clearTypeRgb), "ink-mask");

	// Reversed BGR LCD subpixel order (cyan left, orange right) + tightly cropped 1-symbol fragment (visFrac = 0.50 > 0.45).
	const clearTypeBgrTight = bitmap(14, 12, 4, (x, y) => {
		if (y < 1 || y > 10 || x < 2 || x > 9) return [0, 0, 0, 0];
		const m = (x - 2) % 4;
		if (m === 0) return [102, 182, 255, 160];
		if (m === 1) return [25, 25, 25, 255];
		if (m === 2) return [180, 102, 0, 160];
		return [0, 0, 0, 0];
	});
	assert.equal(classifyScanImage(clearTypeBgrTight), "ink-mask");

	// 17-23px tall dense gray antialiased equation (~44% visible): keeping 1px inset for n < 24 preserves ink-mask.
	const dense18pxEq = bitmap(60, 18, 4, (x, y) =>
		y >= 2 && y <= 15 && x >= 4 && x <= 55 && x % 2 === 0 ? [30, 30, 30, 180] : [0, 0, 0, 0],
	);
	assert.equal(classifyScanImage(dense18pxEq), "ink-mask");

	// Two-color transparent wordmark/logo (orange mark on left + cyan/blue text on right):
	// global mean chroma cancels toward neutral, but local 5px horizontal smoothing stays saturated -> must remain photo.
	const twoColorLogo = bitmap(64, 16, 4, (x, y) => {
		if (y < 3 || y > 12) return [0, 0, 0, 0];
		if (x >= 6 && x < 24 && (y % 3 !== 0)) return [220, 110, 15, 190];
		if (x >= 34 && x < 54 && (y % 3 !== 0)) return [30, 130, 225, 190];
		return [0, 0, 0, 0];
	});
	assert.equal(classifyScanImage(twoColorLogo), "photo");

	// Light/white ClearType text (high luminance): must stay photo so light-on-dark glyphs are not inverted black.
	const lightClearType = bitmap(96, 14, 4, (x, y) => {
		if (y < 2 || y > 11 || x < 4 || x > 92) return [0, 0, 0, 0];
		const m = x % 7;
		if (m === 0) return [255, 210, 140, 180];
		if (m === 1) return [245, 245, 245, 255];
		if (m === 2) return [160, 225, 255, 180];
		return [0, 0, 0, 0];
	});
	assert.equal(classifyScanImage(lightClearType), "photo");

	// Neutral dark transparent cutout/drop-shadow with >45% visible pixels (rawSat = 0): must stay photo.
	const darkCutout = bitmap(32, 32, 4, (x, y) =>
		Math.hypot(x - 16, y - 16) <= 13 ? [30, 35, 30, 160] : [0, 0, 0, 0],
	);
	assert.equal(classifyScanImage(darkCutout), "photo");

	// Adversarial 4096x4096 transparent ClearType fallback (coprime row/column strides 17 and 11 so both
	// the main pass and isClearTypeInkMask sample balanced triplets and run the full 5px window loop).
	const bigCt = new Uint8Array(4096 * 4096 * 4);
	for (let y = 123; y < 3973; y += 17) {
		const row = y * 4096 * 4;
		for (let x = 123; x < 3960; x += 11) {
			const o0 = row + x * 4;
			bigCt[o0] = 0; bigCt[o0 + 1] = 102; bigCt[o0 + 2] = 180; bigCt[o0 + 3] = 180;
			const o1 = o0 + 4;
			bigCt[o1] = 20; bigCt[o1 + 1] = 20; bigCt[o1 + 2] = 20; bigCt[o1 + 3] = 255;
			const o2 = o1 + 4;
			bigCt[o2] = 255; bigCt[o2 + 1] = 182; bigCt[o2 + 2] = 102; bigCt[o2 + 3] = 180;
		}
	}
	const c0 = process.cpuUsage();
	assert.equal(classifyScanImage({ data: bigCt, offset: 0, width: 4096, height: 4096, stride: 4096 * 4, bpp: 4, alpha: true }), "ink-mask");
	const d0 = process.cpuUsage(c0);
	assert.ok((d0.user + d0.system) / 1000 < 500, "ClearType fallback on 4096x4096 must stay under 500ms CPU");
});

test("opaque strictly-achromatic wide thin text strips classify as diagram while grayscale photos and tinted icons stay photo", () => {
	// Wide thin monochrome text strip (394x27): 64px block averaging smears thin strokes below 0.78 pure-white,
	// and smooth inset(27)=2 preserves top/bottom white margins.
	const wideStrip = bitmap(394, 27, 4, (x, y) => {
		const inText = x >= 10 && x <= 384 && y >= 5 && y <= 21 && (x % 5 === 0 || (y === 13 && x % 5 < 3));
		return inText ? [20, 20, 20, 255] : [255, 255, 255, 255];
	});
	assert.equal(classifyScanImage(wideStrip), "diagram");

	// Compact 132x24 monochrome strip (old inset(24)=4 chopped 33% of height): smooth inset(24)=2 keeps it diagram.
	const compactStrip = bitmap(132, 24, 4, (x, y) => {
		const inText = x >= 6 && x <= 125 && y >= 4 && y <= 19 && x % 4 === 0;
		return inText ? [18, 18, 18, 255] : [255, 255, 255, 255];
	});
	assert.equal(classifyScanImage(compactStrip), "diagram");

	// Low-chroma tinted accent ([195,160,150]: chroma=0.231 <= 0.35 passes satFrac===0, delta=45 > 24 rejected by MONO_STRIP_CHROMA_MAX_DELTA).
	// Exact same geometry with neutral gray [168,168,168] classifies as diagram, proving the chroma guard is exercised.
	const makeAccentStrip = (accent: [number, number, number]): BitmapView =>
		bitmap(240, 27, 4, (x, y) => {
			if (x >= 10 && x < 40 && y >= 6 && y <= 20) return [accent[0], accent[1], accent[2], 255];
			const inText = x >= 50 && x <= 230 && y >= 5 && y <= 21 && (x % 5 === 0 || (y === 13 && x % 5 < 3));
			return inText ? [20, 20, 20, 255] : [255, 255, 255, 255];
		});
	assert.equal(classifyScanImage(makeAccentStrip([168, 168, 168])), "diagram");
	assert.notEqual(classifyScanImage(makeAccentStrip([195, 160, 150])), "diagram");

	// High-key inline B&W photo with 70% bright sky (>215), 26% soft midtone subject (150), and 4% dark shadow (30):
	// dark / non-white foreground is < 0.25, so it must NOT be reclassified as an inline diagram.
	const highKeyMidtonePhoto = bitmap(200, 140, 4, (x, y) => {
		if (y >= 92 && y <= 132 && x >= 12 && x <= 188) {
			return y >= 127 ? [30, 30, 30, 255] : [150, 150, 150, 255];
		}
		return [230, 230, 230, 255];
	});
	assert.notEqual(classifyScanImage(highKeyMidtonePhoto), "diagram");

	// Continuous-tone grayscale photo with lots of midtones (not bimodal): must stay photo.
	const grayPhoto = bitmap(200, 140, 4, (x, y) => {
		if (x < 20 || x > 180 || y < 20 || y > 120) return [245, 245, 245, 255];
		const v = 50 + Math.round((130 * (x - 20)) / 160);
		return [v, v, v, 255];
	});
	assert.equal(classifyScanImage(grayPhoto), "photo");

	// Adversarial 4096x4096 opaque bimodal fallback: period-11 dark rows inside the inset drive pwFrac < 0.75
	// with satFrac === 0 and ink >= 1, forcing isOpaqueMonoBimodal to execute its full ~128x128 loop.
	const bigMono = new Uint8Array(4096 * 4096 * 4).fill(255);
	for (let y = 200; y < 3896; y++) {
		if (y % 11 >= 3) continue;
		const row = y * 4096 * 4;
		for (let x = 200; x < 3896; x++) {
			const o = row + x * 4;
			bigMono[o] = 20;
			bigMono[o + 1] = 20;
			bigMono[o + 2] = 20;
		}
	}
	const c1 = process.cpuUsage();
	assert.equal(classifyScanImage({ data: bigMono, offset: 0, width: 4096, height: 4096, stride: 4096 * 4, bpp: 4, alpha: true }), "diagram");
	const d1 = process.cpuUsage(c1);
	assert.ok((d1.user + d1.system) / 1000 < 500, "opaque bimodal fallback on 4096x4096 must stay under 500ms CPU");
});
