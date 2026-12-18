// Dark-mode scan, MRC-layer, ink-mask, and white-paper diagram classification.
const PAPER_MIN_FRACTION = 0.55;
const OPAQUE_MIN_FRACTION = 0.99;
const SATURATED_MAX_FRACTION = 0.15;
const DIAGRAM_WHITE_MIN_FRACTION = 0.75;
const DIAGRAM_BORDER_WHITE_MIN_FRACTION = 0.75;
const DIAGRAM_MONO_WHITE_MIN_FRACTION = 0.78;
const DIAGRAM_MONO_BORDER_WHITE_MIN_FRACTION = 0.5;
const DIAGRAM_SATURATED_MAX_FRACTION = 0.12;
const INK_MASK_ALPHA_MIN = 32;
const INK_MASK_VISIBLE_MAX_FRACTION = 0.45;
const INK_MASK_DARK_MIN_FRACTION = 0.55;
const INK_MASK_SATURATED_MAX_FRACTION = 0.2;
const CLEARTYPE_OPAQUE_MAX_FRACTION = 0.25;
const CLEARTYPE_VISIBLE_MAX_FRACTION = 0.62;
const CLEARTYPE_H5_SAT_MAX_FRACTION = 0.1;
const CLEARTYPE_H5_SAT_COLLAPSE_RATIO = 0.35;
const CLEARTYPE_MEAN_DELTA_MAX = 16;
const CLEARTYPE_MEAN_LUMA_MAX = 155;
const CLEARTYPE_H5_DARK_LUMA_MAX = 165;
const CLEARTYPE_H5_DARK_MIN_FRACTION = 0.7;
const MONO_STRIP_CHROMA_MAX_DELTA = 24;
const MONO_STRIP_WHITE_MIN_FRACTION = 0.55;
const MONO_STRIP_DARK_MIN_FRACTION = 0.03;
const MONO_STRIP_FOREGROUND_DARK_MIN_FRACTION = 0.2;
const MONO_STRIP_BIMODAL_MIN_FRACTION = 0.72;
const MONO_STRIP_BORDER_WHITE_MIN_FRACTION = 0.5;
const VIVID_CHROMA_MIN_DELTA = 48;
const SAMPLE_PX = 64;
const INK_MAX = 100;
const INK_MASK_LUMA_MAX = 140;
/** margin left out of sampling: rendered images carry antialiased edges and deskew wedges there */
const EDGE_MIN_PX = 4;
const EDGE_FRACTION = 0.03;

/** painted area relative to the page above which an image "papers the page" */
export const SCAN_COVERAGE_MIN = 0.58;
/** strip/grid-encoded scans: smallest tile, and how densely the tiles fill their union box */
export const SCAN_TILE_MIN_FRACTION = 0.005;
export const SCAN_TILE_DENSITY_MIN = 0.85;
export const SCAN_MAX_TILES = 64;

/** A decoded bitmap: rows of `stride` bytes from `offset`, gray (1) or BGR(x/A) (3, 4) pixels. */
export interface BitmapView {
	data: Uint8Array;
	offset: number;
	width: number;
	height: number;
	stride: number;
	bpp: 1 | 3 | 4;
	alpha: boolean;
}

export type ImageToneKind = "paper-inked" | "paper-blank" | "ink-mask" | "diagram" | "photo";

/**
 * Classifies one rendered image for dark-mode tone-mapping in a single ~64px grid pass:
 * - `diagram`: opaque crisp pure-white digital background + white perimeter + low saturation + dark ink (plots, charts, rasterized text strips).
 * - `paper-inked`: opaque white/gray/warm-aged paper + low saturation + dark ink (full-page or tiled scans).
 * - `paper-blank`: opaque paper with no dark ink (e.g. MRC background layer whose ink lives in a masked foreground layer).
 * - `ink-mask`: sparse transparent bitmap whose visible pixels are predominantly dark low-chroma ink (MRC foreground ink layer or transparent equation bitmap).
 * - `photo`: photographs, microscopy, heatmaps, covers, colorful/translucent cut-outs — kept untoned in dark mode.
 */
export function classifyScanImage(b: BitmapView): ImageToneKind {
	const { data, offset, stride, bpp, alpha } = b;
	if (b.width <= 0 || b.height <= 0) return "photo";
	const ix = inset(b.width);
	const iy = inset(b.height);
	const w = b.width - 2 * ix;
	const h = b.height - 2 * iy;
	if (w <= 0 || h <= 0) return "photo";
	const scale = Math.min(1, SAMPLE_PX / Math.max(w, h));
	const gw = Math.max(1, Math.round(w * scale));
	const gh = Math.max(1, Math.round(h * scale));
	// Block sums: r, g, b, alpha, count
	const acc = new Float64Array(gw * gh * 5);
	const darkest = new Uint8Array(gw * gh).fill(255);
	// Reading every pixel of a big rendered image is wasteful: step so each block gets ~8x8 reads.
	const step = Math.max(1, Math.floor(Math.max(w / gw, h / gh) / 8));
	let pxTotal = 0;
	let pxVisible = 0;
	let pxDarkVisible = 0;
	let pxSatVisible = 0;
	const lumaThresh = INK_MASK_LUMA_MAX * 256;
	for (let y = 0; y < h; y += step) {
		const by = Math.min(gh - 1, Math.floor(y * scale));
		const row = offset + (iy + y) * stride;
		const rowBlock = by * gw;
		for (let x = 0; x < w; x += step) {
			const block = rowBlock + Math.min(gw - 1, Math.floor(x * scale));
			const o = row + (ix + x) * bpp;
			const k = block * 5;
			const r = bpp === 1 ? data[o]! : data[o + 2]!;
			const g = bpp === 1 ? r : data[o + 1]!;
			const bl = bpp === 1 ? r : data[o]!;
			const al = alpha && bpp === 4 ? data[o + 3]! : 255;
			acc[k] += r;
			acc[k + 1] += g;
			acc[k + 2] += bl;
			acc[k + 3] += al;
			acc[k + 4]++;
			const max = r > g ? (r > bl ? r : bl) : g > bl ? g : bl;
			const min = r < g ? (r < bl ? r : bl) : g < bl ? g : bl;
			pxTotal++;
			if (al >= 250 && max < darkest[block]!) darkest[block] = max;
			if (al >= INK_MASK_ALPHA_MIN) {
				pxVisible++;
				if (77 * r + 150 * g + 29 * bl < lumaThresh) pxDarkVisible++;
				// Require an absolute RGB spread > 48 so dark sepia ink and ClearType fringes are not treated as vivid color.
				if (max > 60 && max - min > VIVID_CHROMA_MIN_DELTA && (max - min) * 20 > max * 7) pxSatVisible++;
			}
		}
	}
	const total = gw * gh;
	let paper = 0;
	let pureWhite = 0;
	let borderTotal = 0;
	let borderPureWhite = 0;
	let opaque = 0;
	let saturated = 0;
	let ink = 0;
	for (let by = 0; by < gh; by++) {
		for (let bx = 0; bx < gw; bx++) {
			const block = by * gw + bx;
			const k = block * 5;
			const n = acc[k + 4]!;
			if (!n || acc[k + 3]! / n < 250) continue;
			opaque++;
			const r = acc[k]! / n;
			const g = acc[k + 1]! / n;
			const bl = acc[k + 2]! / n;
			const max = Math.max(r, g, bl);
			const min = Math.min(r, g, bl);
			const lum = 0.299 * r + 0.587 * g + 0.114 * bl;
			const chroma = max > 0 ? (max - min) / max : 0;
			const isPureW = min > 215 && max - min < 22;
			// Warm aged parchment allows darker lum >= 155; neutral grayscale keeps the near-white bar (min > 200)
			// so high-key light-grey B&W photos stay untoned while white scans and aged paper still classify as paper.
			const warm = r - bl >= 15;
			const isPaper = (warm ? lum >= 155 : min > 200) && r >= g - 10 && g >= bl - 10 && chroma <= 0.32;
			if (isPaper) paper++;
			if (isPureW) pureWhite++;
			if (bx === 0 || by === 0 || bx === gw - 1 || by === gh - 1) {
				borderTotal++;
				if (isPureW) borderPureWhite++;
			}
			if (!isPureW && max > 60 && chroma > 0.35) saturated++;
			if (darkest[block]! < INK_MAX) ink++;
		}
	}
	if (opaque / total >= OPAQUE_MIN_FRACTION) {
		const pwFrac = pureWhite / total;
		const bwFrac = borderTotal > 0 ? borderPureWhite / borderTotal : 0;
		const satFrac = saturated / total;
		if (
			ink >= 1 &&
			((pwFrac >= DIAGRAM_WHITE_MIN_FRACTION && bwFrac >= DIAGRAM_BORDER_WHITE_MIN_FRACTION && satFrac <= DIAGRAM_SATURATED_MAX_FRACTION) ||
				(satFrac === 0 && pwFrac >= DIAGRAM_MONO_WHITE_MIN_FRACTION && bwFrac >= DIAGRAM_MONO_BORDER_WHITE_MIN_FRACTION) ||
				(satFrac === 0 && isOpaqueMonoBimodal(b, ix, iy, w, h)))
		) {
			return "diagram";
		}
		if (paper / total >= PAPER_MIN_FRACTION && satFrac <= SATURATED_MAX_FRACTION) {
			return ink >= 1 ? "paper-inked" : "paper-blank";
		}
		return "photo";
	}
	if (alpha && bpp === 4 && pxTotal > 0 && pxVisible > 0) {
		const satRatio = pxSatVisible / pxVisible;
		if (
			pxVisible / pxTotal <= INK_MASK_VISIBLE_MAX_FRACTION &&
			pxDarkVisible / pxVisible >= INK_MASK_DARK_MIN_FRACTION &&
			satRatio <= INK_MASK_SATURATED_MAX_FRACTION
		) {
			return "ink-mask";
		}
		if (satRatio >= INK_MASK_SATURATED_MAX_FRACTION && isClearTypeInkMask(b, ix, iy, w, h)) {
			return "ink-mask";
		}
	}
	return "photo";
}

/**
 * Fallback for opaque strictly-achromatic white-background text/equation strips and B&W schematics
 * whose thin strokes get smeared by the 64px block grid above. Samples up to ~128x128 pixels directly
 * and requires pixel-level achromaticity plus a crisp bimodal white + dark-ink distribution.
 */
function isOpaqueMonoBimodal(b: BitmapView, ix: number, iy: number, w: number, h: number): boolean {
	const { data, offset, stride, bpp, alpha } = b;
	const stepX = Math.max(1, Math.floor(w / 128));
	const stepY = Math.max(1, Math.floor(h / 128));
	const lastX = Math.floor((w - 1) / stepX) * stepX;
	const lastY = Math.floor((h - 1) / stepY) * stepY;
	let total = 0;
	let white = 0;
	let dark = 0;
	let borderTotal = 0;
	let borderWhite = 0;
	for (let y = 0; y < h; y += stepY) {
		const row = offset + (iy + y) * stride;
		const onRowBorder = y === 0 || y === lastY;
		for (let x = 0; x < w; x += stepX) {
			const o = row + (ix + x) * bpp;
			if (alpha && bpp === 4 && data[o + 3]! < 250) continue;
			const r = bpp === 1 ? data[o]! : data[o + 2]!;
			const g = bpp === 1 ? r : data[o + 1]!;
			const bl = bpp === 1 ? r : data[o]!;
			const max = r > g ? (r > bl ? r : bl) : g > bl ? g : bl;
			const min = r < g ? (r < bl ? r : bl) : g < bl ? g : bl;
			if (max - min > MONO_STRIP_CHROMA_MAX_DELTA) return false;
			total++;
			const isWhite = min > 215;
			if (isWhite) white++;
			else if (max < INK_MAX) dark++;
			if (onRowBorder || x === 0 || x === lastX) {
				borderTotal++;
				if (isWhite) borderWhite++;
			}
		}
	}
	if (!total || !borderTotal) return false;
	const whiteFrac = white / total;
	const darkFrac = dark / total;
	const nonWhite = total - white;
	return (
		whiteFrac >= MONO_STRIP_WHITE_MIN_FRACTION &&
		darkFrac >= MONO_STRIP_DARK_MIN_FRACTION &&
		nonWhite > 0 &&
		dark / nonWhite >= MONO_STRIP_FOREGROUND_DARK_MIN_FRACTION &&
		whiteFrac + darkFrac >= MONO_STRIP_BIMODAL_MIN_FRACTION &&
		borderWhite / borderTotal >= MONO_STRIP_BORDER_WHITE_MIN_FRACTION
	);
}

/**
 * Fallback for transparent ClearType subpixel-antialiased RGB + /SMask equation/text bitmaps.
 * Windows ClearType puts vivid orange/cyan 1px fringes on opposing sides of thin black strokes
 * that fail raw pixel saturation, but cancel locally under a 5px horizontal alpha-weighted box filter
 * (unlike multi-pixel two-color logos whose saturation stays high after 5px horizontal smoothing).
 */
function isClearTypeInkMask(b: BitmapView, ix: number, iy: number, w: number, h: number): boolean {
	const { data, offset, stride, width } = b;
	const stepX = Math.max(1, Math.floor(w / 256));
	const stepY = Math.max(1, Math.floor(h / 64));
	let total = 0;
	let opq = 0;
	let vis = 0;
	let rawSat = 0;
	let h5Sat = 0;
	let h5Dark = 0;
	let sumR = 0;
	let sumG = 0;
	let sumB = 0;
	let sumA = 0;
	for (let y = 0; y < h; y += stepY) {
		const row = offset + (iy + y) * stride;
		for (let x = 0; x < w; x += stepX) {
			const cx = ix + x;
			const o = row + cx * 4;
			const al = data[o + 3]!;
			total++;
			if (al >= 250) opq++;
			if (al < INK_MASK_ALPHA_MIN) continue;
			vis++;
			const r = data[o + 2]!;
			const g = data[o + 1]!;
			const bl = data[o]!;
			const max = r > g ? (r > bl ? r : bl) : g > bl ? g : bl;
			const min = r < g ? (r < bl ? r : bl) : g < bl ? g : bl;
			if (max > 60 && max - min > VIVID_CHROMA_MIN_DELTA && (max - min) * 20 > max * 7) rawSat++;
			sumR += r * al;
			sumG += g * al;
			sumB += bl * al;
			sumA += al;
			const kMin = cx > 2 ? cx - 2 : 0;
			const kMax = cx + 2 < width ? cx + 2 : width - 1;
			let wR = 0;
			let wG = 0;
			let wB = 0;
			let wA = 0;
			for (let kx = kMin; kx <= kMax; kx++) {
				const ko = row + kx * 4;
				const ka = data[ko + 3]!;
				if (ka < INK_MASK_ALPHA_MIN) continue;
				wR += data[ko + 2]! * ka;
				wG += data[ko + 1]! * ka;
				wB += data[ko]! * ka;
				wA += ka;
			}
			const sr = wR / wA;
			const sg = wG / wA;
			const sb = wB / wA;
			const sMax = sr > sg ? (sr > sb ? sr : sb) : sg > sb ? sg : sb;
			const sMin = sr < sg ? (sr < sb ? sr : sb) : sg < sb ? sg : sb;
			if (sMax > 60 && sMax - sMin > VIVID_CHROMA_MIN_DELTA && (sMax - sMin) * 20 > sMax * 7) h5Sat++;
			if (0.299 * sr + 0.587 * sg + 0.114 * sb < CLEARTYPE_H5_DARK_LUMA_MAX) h5Dark++;
		}
	}
	if (!total || !vis || !sumA) return false;
	if (opq / total > CLEARTYPE_OPAQUE_MAX_FRACTION || vis / total > CLEARTYPE_VISIBLE_MAX_FRACTION) return false;
	const rawSatFrac = rawSat / vis;
	const h5SatFrac = h5Sat / vis;
	if (
		rawSatFrac < INK_MASK_SATURATED_MAX_FRACTION ||
		h5SatFrac > CLEARTYPE_H5_SAT_MAX_FRACTION ||
		h5SatFrac > rawSatFrac * CLEARTYPE_H5_SAT_COLLAPSE_RATIO
	) {
		return false;
	}
	const mr = sumR / sumA;
	const mg = sumG / sumA;
	const mb = sumB / sumA;
	const meanDelta = Math.max(mr, mg, mb) - Math.min(mr, mg, mb);
	const meanLuma = 0.299 * mr + 0.587 * mg + 0.114 * mb;
	return meanDelta <= CLEARTYPE_MEAN_DELTA_MAX && meanLuma <= CLEARTYPE_MEAN_LUMA_MAX && h5Dark / vis >= CLEARTYPE_H5_DARK_MIN_FRACTION;
}

/**
 * Null when the image is not paper (photo, colourful, cut-out), else whether it
 * carries dark ink. Colour and coverage come from a block-averaged ~64px grid;
 * ink from each block's darkest sample, since thin text strokes average out to grey.
 */
export function paperVerdict(b: BitmapView): { inked: boolean } | null {
	const kind = classifyScanImage(b);
	if (kind === "diagram" || kind === "paper-inked") return { inked: true };
	if (kind === "paper-blank") return { inked: false };
	return null;
}

export interface ToneCandidate {
	box: [number, number, number, number];
	kind?: ImageToneKind;
}

const isScanLayerKind = (k: ImageToneKind) => k === "paper-inked" || k === "paper-blank" || k === "diagram" || k === "ink-mask";
const carriesInkKind = (k: ImageToneKind) => k === "paper-inked" || k === "diagram" || k === "ink-mask";

function boxesOverlap(a: ToneCandidate["box"], b: ToneCandidate["box"]): boolean {
	return a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];
}

function overlapArea(a: ToneCandidate["box"], b: ToneCandidate["box"]): number {
	const w = Math.min(a[2], b[2]) - Math.max(a[0], b[0]);
	const h = Math.min(a[3], b[3]) - Math.max(a[1], b[1]);
	return w > 0 && h > 0 ? w * h : 0;
}

function boxesAbutOrTouch(a: ToneCandidate["box"], b: ToneCandidate["box"], tol = 4): boolean {
	return a[0] <= b[2] + tol && b[0] <= a[2] + tol && a[1] <= b[3] + tol && b[1] <= a[3] + tol;
}

function sameSpanAbuttingStrips(a: ToneCandidate["box"], b: ToneCandidate["box"], tol = 2): boolean {
	// Horizontally-stacked strips sharing width, or vertically-stacked strips sharing height.
	const horiz = Math.abs(a[0] - b[0]) <= tol && Math.abs(a[2] - b[2]) <= tol && a[1] <= b[3] + tol && b[1] <= a[3] + tol;
	if (horiz) return true;
	return Math.abs(a[1] - b[1]) <= tol && Math.abs(a[3] - b[3]) <= tol && a[0] <= b[2] + tol && b[0] <= a[2] + tol;
}

/**
 * Picks image indices that should be tone-mapped in dark mode (excluded from the
 * untoned photo boxes):
 * 1. Full-page scans & multi-layer MRC scans (all layers covering >= `SCAN_COVERAGE_MIN`,
 *    plus any abutting non-overlapping sibling strips such as 62%/38% two-strip scans,
 *    when every layer is paper or ink-mask and at least one layer — or an overlapping
 *    cropped `ink-mask` foreground — carries ink).
 * 2. Strip/grid-encoded scans that densely tile the page.
 * 3. Inline rasterized text strips, transparent dark-ink equations (`ink-mask`),
 *    and crisp white-paper plots/diagrams (`diagram`) outside rejected scan groups,
 *    with abutting same-span strip clusters decided atomically to prevent zebra bands.
 */
export function selectToneMappedImages(
	images: readonly ToneCandidate[],
	pw: number,
	ph: number,
	classify: (index: number) => ImageToneKind,
): Set<number> {
	const area = pw * ph;
	const out = new Set<number>();
	if (!images.length || area <= 0) return out;
	const frac = (b: ToneCandidate["box"]) =>
		(Math.max(0, Math.min(pw, b[2]) - Math.max(0, b[0])) * Math.max(0, Math.min(ph, b[3]) - Math.max(0, b[1]))) / area;
	const kindOf = (i: number) => {
		const im = images[i]!;
		return im.kind !== undefined ? im.kind : classify(i);
	};

	const bigs: number[] = [];
	for (let i = 0; i < images.length; i++) {
		if (frac(images[i]!.box) >= SCAN_COVERAGE_MIN) bigs.push(i);
	}
	let group: number[] = [];
	let groupUnion: ToneCandidate["box"] | null = null;
	if (bigs.length > 0) {
		group = [...bigs];
		const bigSet = new Set(bigs);
		let x0 = Infinity;
		let y0 = Infinity;
		let x1 = -Infinity;
		let y1 = -Infinity;
		for (const i of bigs) {
			const b = images[i]!.box;
			x0 = Math.min(x0, b[0]);
			y0 = Math.min(y0, b[1]);
			x1 = Math.max(x1, b[2]);
			y1 = Math.max(y1, b[3]);
		}
		// Include abutting non-overlapping sibling strips (e.g. a 62%/38% two-strip scan)
		// without pulling in inset photos or cropped MRC overlays that sit inside a full-page image.
		// Track which group entries each candidate has already been checked against so each (cand, group) pair
		// is tested at most once across the fixed-point growth (O(N * |group|) worst case, O(N) when all insets fail against bigs).
		const candIdx: number[] = [];
		const candArea: number[] = [];
		for (let i = 0; i < images.length; i++) {
			if (bigSet.has(i)) continue;
			const b = images[i]!.box;
			if (frac(b) >= SCAN_TILE_MIN_FRACTION) {
				candIdx.push(i);
				candArea.push(Math.max(1e-6, (b[2] - b[0]) * (b[3] - b[1])));
			}
		}
		if (candIdx.length > 0) {
			const checkedUpTo = new Int32Array(candIdx.length);
			// Pre-prune candidates that already overlap an initial big image by > 15% (they can never join `group` since `group` only grows).
			let activeLen = 0;
			for (let k = 0; k < candIdx.length; k++) {
				const i = candIdx[k]!;
				const b = images[i]!.box;
				const bArea = candArea[k]!;
				let blocked = false;
				for (let g = 0; g < group.length; g++) {
					if (overlapArea(b, images[group[g]!]!.box) / bArea > 0.15) {
						blocked = true;
						break;
					}
				}
				if (!blocked) {
					candIdx[activeLen] = i;
					candArea[activeLen] = bArea;
					checkedUpTo[activeLen] = group.length;
					activeLen++;
				}
			}
			let grew = activeLen > 0;
			while (grew) {
				grew = false;
				const curUnion: ToneCandidate["box"] = [x0, y0, x1, y1];
				for (let idx = activeLen - 1; idx >= 0; idx--) {
					const i = candIdx[idx]!;
					const b = images[i]!.box;
					if (!boxesAbutOrTouch(b, curUnion)) continue;
					const bArea = candArea[idx]!;
					let blocked = false;
					const fromG = checkedUpTo[idx]!;
					for (let g = fromG; g < group.length; g++) {
						if (overlapArea(b, images[group[g]!]!.box) / bArea > 0.15) {
							blocked = true;
							break;
						}
					}
					if (blocked) {
						// Once overlapped by any group member, it can never join in any later round; remove O(1) via swap-pop?
						// Wait: iteration order matters if two candidates overlap each other (reverse index order).
						// Mark dead instead of swapping so remaining candidates keep exact reverse order!
						candIdx[idx] = -1;
						continue;
					}
					checkedUpTo[idx] = group.length;
					group.push(i);
					candIdx[idx] = -1;
					if (b[0] < x0) x0 = b[0];
					if (b[1] < y0) y0 = b[1];
					if (b[2] > x1) x1 = b[2];
					if (b[3] > y1) y1 = b[3];
					grew = true;
				}
				// Compact removed candidates in order.
				if (grew) {
					let w = 0;
					for (let k = 0; k < activeLen; k++) {
						if (candIdx[k]! >= 0) {
							candIdx[w] = candIdx[k]!;
							candArea[w] = candArea[k]!;
							checkedUpTo[w] = checkedUpTo[k]!;
							w++;
						}
					}
					activeLen = w;
				}
			}
		}
		groupUnion = [x0, y0, x1, y1];
	} else {
		const tiles = images.map((_, i) => i).filter((i) => frac(images[i]!.box) >= SCAN_TILE_MIN_FRACTION);
		if (tiles.length >= 2 && tiles.length <= SCAN_MAX_TILES) {
			let x0 = Infinity;
			let y0 = Infinity;
			let x1 = -Infinity;
			let y1 = -Infinity;
			let sum = 0;
			for (const i of tiles) {
				const b = images[i]!.box;
				x0 = Math.min(x0, b[0]);
				y0 = Math.min(y0, b[1]);
				x1 = Math.max(x1, b[2]);
				y1 = Math.max(y1, b[3]);
				sum += frac(b);
			}
			const union = frac([x0, y0, x1, y1]);
			if (union >= SCAN_COVERAGE_MIN && sum / union >= SCAN_TILE_DENSITY_MIN) {
				group = tiles;
				groupUnion = [x0, y0, x1, y1];
			}
		}
	}

	let rejected: Set<number> | null = null;
	if (group.length > 0) {
		let allScan = true;
		let hasInk = false;
		if (!groupUnion) {
			let x0 = Infinity;
			let y0 = Infinity;
			let x1 = -Infinity;
			let y1 = -Infinity;
			for (const i of group) {
				const b = images[i]!.box;
				x0 = Math.min(x0, b[0]);
				y0 = Math.min(y0, b[1]);
				x1 = Math.max(x1, b[2]);
				y1 = Math.max(y1, b[3]);
			}
			groupUnion = [x0, y0, x1, y1];
		}
		const groupSet = new Set(group);
		for (const i of group) {
			const k = kindOf(i);
			if (!isScanLayerKind(k)) {
				allScan = false;
				break;
			}
			if (carriesInkKind(k)) hasInk = true;
		}
		// MRC scans often pair a full-page pure-white background with a cropped or stripped `ink-mask` foreground.
		if (allScan && !hasInk) {
			for (let i = 0; i < images.length; i++) {
				if (groupSet.has(i)) continue;
				if (images[i]!.kind === "ink-mask" && boxesOverlap(images[i]!.box, groupUnion)) {
					hasInk = true;
					break;
				}
			}
		}
		if (allScan && hasInk) {
			for (const i of group) out.add(i);
		} else {
			rejected = groupSet;
		}
	}

	// Non-full-page white-paper diagrams, rasterized OCR text strips, transparent dark-ink bitmaps,
	// and abutting strip-encoded clusters (> SCAN_MAX_TILES or < SCAN_COVERAGE_MIN).
	// Abutting same-span strips are decided atomically so banded images never produce light/dark zebra stripes.
	const rest: number[] = [];
	for (let i = 0; i < images.length; i++) {
		if (!out.has(i) && !rejected?.has(i)) rest.push(i);
	}
	if (rest.length > 0) {
		const parent = new Int32Array(rest.length);
		for (let i = 0; i < rest.length; i++) parent[i] = i;
		const find = (x: number): number => {
			while (parent[x]! !== x) {
				parent[x] = parent[parent[x]!]!;
				x = parent[x]!;
			}
			return x;
		};
		const unite = (a: number, b: number) => {
			const ra = find(a);
			const rb = find(b);
			if (ra !== rb) parent[rb] = ra;
		};
		// Sweep sorted strips by `axis`, bucketed by 2pt-quantized perpendicular span for larger pages
		// (O(N log N) even when hundreds/thousands of strips share the same Y band at distinct X positions).
		const linkAxis = (axis: 0 | 1) => {
			if (rest.length <= 256) {
				const order: number[] = new Array(rest.length);
				for (let i = 0; i < rest.length; i++) order[i] = i;
				order.sort((a, b) => images[rest[a]!]!.box[axis] - images[rest[b]!]!.box[axis]);
				const axisEnd = (axis + 2) as 2 | 3;
				const perp = (1 - axis) as 0 | 1;
				const perpEnd = (perp + 2) as 2 | 3;
				for (let i = 0; i < order.length; i++) {
					const ai = order[i]!;
					const ab = images[rest[ai]!]!.box;
					const limit = ab[axisEnd] + 2;
					for (let j = i + 1; j < order.length; j++) {
						const bi = order[j]!;
						const bb = images[rest[bi]!]!.box;
						if (bb[axis] > limit) break;
						if (Math.abs(ab[perp] - bb[perp]) <= 2 && Math.abs(ab[perpEnd] - bb[perpEnd]) <= 2) unite(ai, bi);
					}
				}
				return;
			}
			const perp = (1 - axis) as 0 | 1;
			const perpEnd = (perp + 2) as 2 | 3;
			const axisEnd = (axis + 2) as 2 | 3;
			const buckets = new Map<number, number[]>();
			for (let idx = 0; idx < rest.length; idx++) {
				const b = images[rest[idx]!]!.box;
				const k0 = Math.floor(b[perp] * 0.5);
				const k1 = Math.floor(b[perpEnd] * 0.5);
				// Pack (k0, k1) into a single exact 53-bit integer key (26 bits each with bias) to avoid nested Maps.
				const key = (k0 + 0x2000000) * 0x4000000 + (k1 + 0x2000000);
				let list = buckets.get(key);
				if (!list) {
					list = [];
					buckets.set(key, list);
				}
				list.push(idx);
			}
			const sweepLists = (aList: number[], bList: number[] | null) => {
				if (bList === null) {
					if (aList.length <= 1) return;
					for (let i = 0; i < aList.length; i++) {
						const ai = aList[i]!;
						const ab = images[rest[ai]!]!.box;
						const limit = ab[axisEnd] + 2;
						for (let j = i + 1; j < aList.length; j++) {
							const bi = aList[j]!;
							const bb = images[rest[bi]!]!.box;
							if (bb[axis] > limit) break;
							if (Math.abs(ab[perp] - bb[perp]) <= 2 && Math.abs(ab[perpEnd] - bb[perpEnd]) <= 2) unite(ai, bi);
						}
					}
					return;
				}
				const bMaxEnd = new Float64Array(bList.length);
				let mx = -Infinity;
				for (let j = 0; j < bList.length; j++) {
					const e = images[rest[bList[j]!]!]!.box[axisEnd];
					if (e > mx) mx = e;
					bMaxEnd[j] = mx;
				}
				let jStart = 0;
				for (let i = 0; i < aList.length; i++) {
					const ai = aList[i]!;
					const ab = images[rest[ai]!]!.box;
					const lo = ab[axis] - 2;
					const hi = ab[axisEnd] + 2;
					while (jStart < bList.length && bMaxEnd[jStart]! < lo) jStart++;
					for (let j = jStart; j < bList.length; j++) {
						const bi = bList[j]!;
						const bb = images[rest[bi]!]!.box;
						if (bb[axis] > hi) break;
						if (bb[axisEnd] + 2 >= ab[axis] && Math.abs(ab[perp] - bb[perp]) <= 2 && Math.abs(ab[perpEnd] - bb[perpEnd]) <= 2) {
							unite(ai, bi);
						}
					}
				}
			};
			for (const list of buckets.values()) {
				if (list.length > 1) list.sort((a, b) => images[rest[a]!]!.box[axis] - images[rest[b]!]!.box[axis]);
			}
			// Sweep within each bucket and with its 4 forward-neighboring quantized (k0, k1) buckets (covers |Δ| <= 2).
			const neighborDeltas = [1, 0x4000000 - 1, 0x4000000, 0x4000000 + 1];
			for (const [key, list] of buckets) {
				sweepLists(list, null);
				for (let o = 0; o < neighborDeltas.length; o++) {
					const nb = buckets.get(key + neighborDeltas[o]!);
					if (nb) sweepLists(list, nb);
				}
			}
		};
		if (rest.length > 1) {
			linkAxis(1);
			linkAxis(0);
		}
		const clusters = new Map<number, number[]>();
		for (let i = 0; i < rest.length; i++) {
			const r = find(i);
			let list = clusters.get(r);
			if (!list) {
				list = [];
				clusters.set(r, list);
			}
			list.push(rest[i]!);
		}
		for (const members of clusters.values()) {
			if (members.length === 1) {
				const i = members[0]!;
				const k = images[i]!.kind;
				if (k === "diagram" || k === "ink-mask") out.add(i);
				continue;
			}
			let allScan = true;
			let hasInk = false;
			let hasInlineKind = false;
			let x0 = Infinity;
			let y0 = Infinity;
			let x1 = -Infinity;
			let y1 = -Infinity;
			for (const i of members) {
				const k = images[i]!.kind;
				if (!k || !isScanLayerKind(k)) {
					allScan = false;
					break;
				}
				if (carriesInkKind(k)) hasInk = true;
				if (k === "diagram" || k === "ink-mask") hasInlineKind = true;
				const b = images[i]!.box;
				x0 = Math.min(x0, b[0]);
				y0 = Math.min(y0, b[1]);
				x1 = Math.max(x1, b[2]);
				y1 = Math.max(y1, b[3]);
			}
			if (allScan && hasInk && (hasInlineKind || frac([x0, y0, x1, y1]) >= SCAN_COVERAGE_MIN)) {
				for (const i of members) out.add(i);
			}
		}
	}
	return out;
}

/**
 * Fast pre-filter for 1-bit stencil masks (`/ImageMask true`, no colour space)
 * using an already-rendered downsampled bitmap. A solid-fill 1-bit stencil mask
 * paints all opaque pixels (`alpha >= 250`) with a single solid RGB fill colour
 * (so opaque samples span at most 1 distinct colour, even when masked areas are
 * transparent). Returns `false` as soon as >4 distinct opaque RGB values are
 * seen inside the edge inset — skipping `FPDFImageObj_GetImageMetadata` (whose
 * PDFium implementation decodes huge JPX/JPEG2000 images, including MRC
 * masked foreground layers, at full native resolution into the WASM heap).
 * Note: a 1-bit mask filled with a multi-colour shading/gradient (>4 opaque
 * colours) intentionally returns `false` so multi-colour graphics keep their
 * colours in dark mode rather than being inverted as monochrome ink.
 */
export function mayBeStencilMask(b: BitmapView): boolean {
	const { data, offset, width, height, stride, bpp, alpha } = b;
	if (width <= 0 || height <= 0) return true;
	const ix = width > 16 ? inset(width) : 0;
	const iy = height > 16 ? inset(height) : 0;
	const w = width - 2 * ix;
	const h = height - 2 * iy;
	if (w <= 0 || h <= 0) return true;
	const stepX = Math.max(1, Math.floor(w / 64));
	const stepY = Math.max(1, Math.floor(h / 64));
	const colors = new Set<number>();
	for (let y = 0; y < h; y += stepY) {
		const row = offset + (iy + y) * stride;
		for (let x = 0; x < w; x += stepX) {
			const o = row + (ix + x) * bpp;
			if (alpha && bpp === 4 && data[o + 3]! < 250) continue;
			const rgb = bpp === 1 ? data[o]! : data[o]! | (data[o + 1]! << 8) | (data[o + 2]! << 16);
			colors.add(rgb);
			if (colors.size > 4) return false;
		}
	}
	return true;
}

function inset(n: number) {
	if (n < 24) return Math.min(1, Math.floor((n - 1) / 4));
	if (n < 48) return 2;
	return Math.min(
		Math.floor((n - 1) / 2),
		Math.max(EDGE_MIN_PX, Math.ceil(n * EDGE_FRACTION)),
	);
}
