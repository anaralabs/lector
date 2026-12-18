// Page geometry and char boxes straight from PDFium. The raster worker and the
// Node entry both read text through here, so their PageText is the same.

import type { Pdfium } from "./pdfium/pdfium.js";

export type Xf = (x: number, y: number) => [number, number];

export type Affine = readonly [number, number, number, number, number, number];
const affineOf = new WeakMap<Xf, Affine>();

/** Returns the cached affine matrix `[ox, oy, a, b, c, d]` for a transform created by `pageTransform`, if any. */
export function getAffine(xf: Xf): Affine | undefined {
	return affineOf.get(xf);
}

/**
 * PDF user space -> page points with a top-left origin, as displayed: applies
 * /Rotate and the crop box offset (PDFium's own page-to-device mapping).
 * Also returns the inverse.
 */
export function pageTransform(P: Pdfium, heap: () => Uint8Array, page: number, w: number, h: number): { xf: Xf; inverse: Xf } {
	const K = 64; // device units per point: 1/64pt precision from integer output
	const out = P.pdfium.wasmExports.malloc(8);
	const map = (x: number, y: number): [number, number] => {
		P.FPDF_PageToDevice(page, 0, 0, Math.round(w * K), Math.round(h * K), 0, x, y, out, out + 4);
		const v = new Int32Array(heap().buffer, out, 2);
		return [v[0]! / K, v[1]! / K];
	};
	const o = map(0, 0);
	const ax = map(1000, 0);
	const ay = map(0, 1000);
	P.pdfium.wasmExports.free(out);
	const a = (ax[0] - o[0]) / 1000;
	const b = (ax[1] - o[1]) / 1000;
	const c = (ay[0] - o[0]) / 1000;
	const d = (ay[1] - o[1]) / 1000;
	const det = a * d - b * c || 1;
	const xf: Xf = (x, y) => [o[0] + a * x + c * y, o[1] + b * x + d * y];
	affineOf.set(xf, [o[0], o[1], a, b, c, d]);
	return {
		xf,
		inverse: (x, y) => [(d * (x - o[0]) - c * (y - o[1])) / det, (a * (y - o[1]) - b * (x - o[0])) / det],
	};
}

/** Axis-aligned box (l, t, r, b) in page points from a user-space rect. */
export function boxFor(xf: Xf, x0: number, y0: number, x1: number, y1: number): [number, number, number, number] {
	const [ax, ay] = xf(x0, y0);
	const [bx, by] = xf(x1, y1);
	return [Math.min(ax, bx), Math.min(ay, by), Math.max(ax, bx), Math.max(ay, by)];
}

/**
 * Converts a PDF destination's user-space Y coordinate to top-down page points
 * using only the page height (avoiding an eager FPDF_LoadPage on unvisited pages).
 */
export function destTopFromHeight(h: number, y: number): number | undefined {
	if (!Number.isFinite(h) || h <= 0 || !Number.isFinite(y)) return undefined;
	const top = h - y;
	if (top > h) return undefined;
	return Math.max(0, top);
}

/** FPDFText_LoadPage in reading order: PDFium orders a /Rotate page's text by its displayed layout. Char boxes stay in user space. */
export function loadTextPage(P: Pdfium, page: number): number {
	const rotation = P.FPDFPage_GetRotation(page);
	if (rotation <= 0) return P.FPDFText_LoadPage(page);
	P.FPDFPage_SetRotation(page, 0);
	const tp = P.FPDFText_LoadPage(page);
	P.FPDFPage_SetRotation(page, rotation);
	return tp;
}

/** Tall math operators, radicals, and extensible delimiter pieces whose legitimate height can exceed 3x their width. */
function isTallMathOperator(code: number): boolean {
	return (
		code === 0x220f || // ∏
		code === 0x2210 || // ∐
		code === 0x2211 || // ∑
		code === 0x221a || // √
		(code >= 0x222b && code <= 0x2233) || // ∫ ∬ ∭ ∮ ∯ ∰ ∱ ∲ ∳
		(code >= 0x2308 && code <= 0x23b3) // ⌈ ⌉ ⌊ ⌋ ⎧ ⎨ ⎩ ⎪ ...
	);
}

function isBracketOrPipe(code: number): boolean {
	return code === 0x28 || code === 0x29 || code === 0x5b || code === 0x5d || code === 0x7b || code === 0x7c || code === 0x7d;
}

/**
 * Cleans up PDFium loose char boxes for selection & line layout:
 * 1. Drops glyphs clipped completely outside `[0, pageSize.w] x [0, pageSize.h]`
 *    (hidden overflow text from adjacent pages whose centers lie outside the page).
 * 2. Clamps pathologically tall loose boxes from math/symbol fonts with oversized
 *    `/FontBBox` ascents/descents (e.g. Cambria Math, TeX `cmex10`) while preserving
 *    genuine display headings (checked via wide same-height neighbors) and tall math
 *    delimiters/integrals.
 * 3. Clamps surviving visible char edges into `[0, pageSize.w] x [0, pageSize.h]`.
 */
export function sanitizeCharBoxes(
	codes: Uint32Array,
	boxes: Float32Array,
	pageSize?: { w: number; h: number },
): { codes: Uint32Array; boxes: Float32Array } {
	const n = codes.length;
	if (n === 0) return { codes, boxes };

	// Estimate typical body glyph height (fast sampled median, ignoring tiny punctuation and giant outliers).
	const heights: number[] = [];
	const stride = Math.max(1, Math.floor(n / 512));
	for (let i = 0; i < n; i += stride) {
		const off = i * 4;
		const l = boxes[off]!;
		const t = boxes[off + 1]!;
		const r = boxes[off + 2]!;
		const b = boxes[off + 3]!;
		if (!Number.isFinite(l) || !Number.isFinite(t) || !Number.isFinite(r) || !Number.isFinite(b)) continue;
		if (!(r > l || b > t)) continue;
		const h = b - t;
		const w = r - l;
		if (h >= 4 && h <= 48 && w > 0 && h <= w * 3.5) heights.push(h);
	}
	heights.sort((a, b) => a - b);
	const medH = heights.length > 0 ? heights[heights.length >> 1]! : 12;
	const minBloatedH = Math.max(22, medH * 2.2);

	const hasValidPageSize = Boolean(
		pageSize && Number.isFinite(pageSize.w) && Number.isFinite(pageSize.h) && pageSize.w > 0 && pageSize.h > 0,
	);

	// 1. Clamp bloated loose char boxes before page-bounds culling so off-page math glyphs
	// whose bloated loose box bled onto the page don't masquerade as on-page glyphs.
	// Defer writes until after the loop so neighbor checks always see original unclamped boxes.
	const pendingClamps: number[] = [];
	const nonFiniteOffsets: number[] = [];
	let prevHadBox = false;
	let prevL = 0;
	let prevT = 0;
	let prevR = 0;
	let prevB = 0;
	let prevClampT = Number.NaN;
	let prevClampB = Number.NaN;

	for (let i = 0; i < n; i++) {
		const off = i * 4;
		const l = boxes[off]!;
		const t = boxes[off + 1]!;
		const r = boxes[off + 2]!;
		const b = boxes[off + 3]!;
		if (!Number.isFinite(l) || !Number.isFinite(t) || !Number.isFinite(r) || !Number.isFinite(b)) {
			nonFiniteOffsets.push(off);
			prevHadBox = false;
			continue;
		}
		const hasBox = r > l || b > t;
		if (!hasBox) {
			prevHadBox = false;
			continue;
		}
		// Keep identical-box multi-unit glyphs (UTF-16 surrogate pairs, ligatures) synchronized.
		if (prevHadBox && l === prevL && t === prevT && r === prevR && b === prevB) {
			if (!Number.isNaN(prevClampT)) pendingClamps.push(off, prevClampT, prevClampB);
			continue;
		}
		prevHadBox = true;
		prevL = l;
		prevT = t;
		prevR = r;
		prevB = b;
		prevClampT = Number.NaN;
		prevClampB = Number.NaN;

		const lw = r - l;
		const lh = b - t;
		const code = codes[i]!;
		const bracket = isBracketOrPipe(code);
		if (lh <= minBloatedH || lw <= 0 || lh <= lw * (bracket ? 4.5 : 3.0)) continue;
		if (isTallMathOperator(code)) continue;

		// Preserve narrow letters in large horizontal or vertical display headings (e.g. 36pt "I"
		// next to wide 36pt "n" or stacked in a 36pt vertical CJK title): scan up to 6 distinct
		// boxed neighbors each way (capped at 24 raw indices to keep O(n) worst-case runtime).
		const midX = (l + r) * 0.5;
		const midY = (t + b) * 0.5;
		let hasWideHeadingNeighbor = false;
		for (let dir = -1; dir <= 1 && !hasWideHeadingNeighbor; dir += 2) {
			let distinct = 0;
			let lastJL = l;
			let lastJT = t;
			let lastJR = r;
			let lastJB = b;
			for (let step = 1; step <= 24 && distinct < 6; step++) {
				const j = i + dir * step;
				if (j < 0 || j >= n) break;
				const jc = codes[j]!;
				if (jc === 0x0a || jc === 0x0d) break;
				const jOff = j * 4;
				const jl = boxes[jOff]!;
				const jt = boxes[jOff + 1]!;
				const jr = boxes[jOff + 2]!;
				const jb = boxes[jOff + 3]!;
				if (!Number.isFinite(jl) || !Number.isFinite(jt) || !Number.isFinite(jr) || !Number.isFinite(jb)) continue;
				if (!(jr > jl || jb > jt)) continue;
				if (jl === lastJL && jt === lastJT && jr === lastJR && jb === lastJB) continue;
				lastJL = jl;
				lastJT = jt;
				lastJR = jr;
				lastJB = jb;
				distinct++;

				const jw = jr - jl;
				const jh = jb - jt;
				if (jw <= 0 || jh < lh * 0.85 || jh > jw * 2.2) continue;
				const jMidY = (jt + jb) * 0.5;
				const sameHorizBand = Math.abs(jMidY - midY) <= lh * 0.4;
				const sameVertCol =
					Math.abs((jl + jr) * 0.5 - midX) <= Math.max(lw, jw) * 0.5 && Math.abs(jMidY - midY) <= lh * 2.5;
				if (sameHorizBand || sameVertCol) {
					hasWideHeadingNeighbor = true;
					break;
				}
			}
		}
		if (hasWideHeadingNeighbor) continue;

		const targetH = Math.min(lh, Math.max(medH * (bracket ? 2.0 : 1.35), lw * (bracket ? 2.5 : 1.8)));
		const half = targetH * 0.5;
		const newT = midY - half;
		const newB = midY + half;
		prevClampT = newT;
		prevClampB = newB;
		pendingClamps.push(off, newT, newB);
	}

	for (let k = 0; k < pendingClamps.length; k += 3) {
		const off = pendingClamps[k]!;
		boxes[off + 1] = pendingClamps[k + 1]!;
		boxes[off + 3] = pendingClamps[k + 2]!;
	}

	if (!hasValidPageSize) {
		for (let k = 0; k < nonFiniteOffsets.length; k++) {
			const off = nonFiniteOffsets[k]!;
			boxes[off] = 0;
			boxes[off + 1] = 0;
			boxes[off + 2] = 0;
			boxes[off + 3] = 0;
		}
		return { codes, boxes };
	}

	// 2. Cull glyphs whose centers lie completely outside the visible page (or have non-finite
	// boxes) and clamp visible edges.
	const pw = pageSize!.w;
	const ph = pageSize!.h;
	const pad = 2;
	let dropped = 0;
	const keep = new Uint8Array(n);
	let lastDropped = false;
	for (let i = 0; i < n; i++) {
		const off = i * 4;
		const l = boxes[off]!;
		const t = boxes[off + 1]!;
		const r = boxes[off + 2]!;
		const b = boxes[off + 3]!;
		if (!Number.isFinite(l) || !Number.isFinite(t) || !Number.isFinite(r) || !Number.isFinite(b)) {
			dropped++;
			lastDropped = true;
			continue;
		}
		const hasBox = r > l || b > t;
		if (!hasBox) {
			const c = codes[i]!;
			// Drop generated spaces/tabs belonging to a culled off-page run; keep real newlines.
			if (c === 0x0a || c === 0x0d) {
				lastDropped = false;
				keep[i] = 1;
				continue;
			}
			if (lastDropped) {
				dropped++;
				continue;
			}
			keep[i] = 1;
			continue;
		}
		const cx = (l + r) * 0.5;
		const cy = (t + b) * 0.5;
		if (cx < -pad || cx > pw + pad || cy < -pad || cy > ph + pad || r <= 0 || l >= pw || b <= 0 || t >= ph) {
			dropped++;
			lastDropped = true;
			continue;
		}
		lastDropped = false;
		keep[i] = 1;
		boxes[off] = l < 0 ? 0 : l > pw ? pw : l;
		boxes[off + 1] = t < 0 ? 0 : t > ph ? ph : t;
		boxes[off + 2] = r < 0 ? 0 : r > pw ? pw : r;
		boxes[off + 3] = b < 0 ? 0 : b > ph ? ph : b;
	}

	if (dropped === 0) return { codes, boxes };
	const outN = n - dropped;
	const outCodes = new Uint32Array(outN);
	const outBoxes = new Float32Array(outN * 4);
	let w = 0;
	for (let i = 0; i < n; i++) {
		if (!keep[i]) continue;
		outCodes[w] = codes[i]!;
		const src = i * 4;
		const dst = w * 4;
		outBoxes[dst] = boxes[src]!;
		outBoxes[dst + 1] = boxes[src + 1]!;
		outBoxes[dst + 2] = boxes[src + 2]!;
		outBoxes[dst + 3] = boxes[src + 3]!;
		w++;
	}
	return { codes: outCodes, boxes: outBoxes };
}

/** Unicode code and sanitized loose box (l, t, r, b; zero for generated chars) of every visible char on a loaded page. */
export function readCharBoxes(
	P: Pdfium,
	heap: () => Uint8Array,
	page: number,
	xf: Xf,
	pageSize?: { w: number; h: number },
): { codes: Uint32Array; boxes: Float32Array } {
	const tp = loadTextPage(P, page);
	const n = Math.max(0, P.FPDFText_CountChars(tp));
	const codes = new Uint32Array(n);
	const boxes = new Float32Array(n * 4);
	const rect = P.pdfium.wasmExports.malloc(16); // FS_RECTF {left, top, right, bottom}
	let buf = heap().buffer;
	let r = new Float32Array(buf, rect, 4);
	const aff = affineOf.get(xf);
	if (aff) {
		const [o0, o1, a, b, c, d] = aff;
		for (let i = 0; i < n; i++) {
			codes[i] = P.FPDFText_GetUnicode(tp, i);
			if (P.FPDFText_IsGenerated(tp, i)) continue;
			if (!P.FPDFText_GetLooseCharBox(tp, i, rect)) continue;
			const cur = heap().buffer;
			if (cur !== buf) {
				buf = cur;
				r = new Float32Array(buf, rect, 4);
			}
			const x0 = r[0]!;
			const y0 = r[1]!;
			const x1 = r[2]!;
			const y1 = r[3]!;
			const ax = o0 + a * x0 + c * y0;
			const ay = o1 + b * x0 + d * y0;
			const bx = o0 + a * x1 + c * y1;
			const by = o1 + b * x1 + d * y1;
			const off = i * 4;
			boxes[off] = ax < bx ? ax : bx;
			boxes[off + 1] = ay < by ? ay : by;
			boxes[off + 2] = ax > bx ? ax : bx;
			boxes[off + 3] = ay > by ? ay : by;
		}
	} else {
		for (let i = 0; i < n; i++) {
			codes[i] = P.FPDFText_GetUnicode(tp, i);
			if (P.FPDFText_IsGenerated(tp, i)) continue;
			if (!P.FPDFText_GetLooseCharBox(tp, i, rect)) continue;
			const cur = heap().buffer;
			if (cur !== buf) {
				buf = cur;
				r = new Float32Array(buf, rect, 4);
			}
			const [l, t, rr, b] = boxFor(xf, r[0]!, r[1]!, r[2]!, r[3]!);
			const off = i * 4;
			boxes[off] = l;
			boxes[off + 1] = t;
			boxes[off + 2] = rr;
			boxes[off + 3] = b;
		}
	}
	P.pdfium.wasmExports.free(rect);
	P.FPDFText_ClosePage(tp);
	return sanitizeCharBoxes(codes, boxes, pageSize);
}
