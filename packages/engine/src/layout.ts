// Page layout with sizes that may still be unknown (range loading reads them
// lazily), and the camera correction that keeps the page in view still when an
// estimated size resolves. No runtime imports: tests load this file in Node.

export interface Size {
	w: number;
	h: number;
}

export interface PageRect {
	x: number;
	y: number;
	w: number;
	h: number;
}

/** Sizes for every page: known ones as given, unknown ones as the nearest known page before (or after) them. */
export function estimateSizes(known: (Size | null | undefined)[]): { sizes: Size[]; estimated: boolean[] } {
	const n = known.length;
	const sizes: Size[] = new Array(n);
	const estimated: boolean[] = new Array(n);
	let fallback: Size | null = null;
	for (let i = 0; i < n; i++) {
		const k = known[i];
		if (k) {
			fallback = k;
			break;
		}
	}
	fallback ??= { w: 612, h: 792 };
	let last = fallback;
	for (let i = 0; i < n; i++) {
		const k = known[i];
		if (k) last = k;
		sizes[i] = k ?? last;
		estimated[i] = !k;
	}
	return { sizes, estimated };
}

export function buildLayout(sizes: Size[], gap: number): { rects: PageRect[]; docW: number; docH: number } {
	let y = gap;
	let docW = 0;
	const rects = sizes.map((p) => {
		const r = { x: -p.w / 2, y, w: p.w, h: p.h };
		y += p.h + gap;
		docW = Math.max(docW, p.w);
		return r;
	});
	return { rects, docW, docH: y };
}

export function pageAt(rects: PageRect[], y: number): number {
	let lo = 0;
	let hi = rects.length - 1;
	while (lo < hi) {
		const mid = (lo + hi + 1) >> 1;
		if (rects[mid]!.y <= y) lo = mid;
		else hi = mid - 1;
	}
	return lo;
}

/**
 * The camera y (doc points at the viewport top) that shows the same content
 * after a relayout: the doc point at the viewport's vertical centre stays at
 * the same place within its page (or in the gap after it).
 */
export function anchoredY(before: PageRect[], after: PageRect[], camY: number, viewH: number): number {
	if (!before.length || before.length !== after.length) return camY;
	const cy = camY + viewH / 2;
	const p = pageAt(before, cy);
	const a = before[p]!;
	const b = after[p]!;
	const within = cy - a.y;
	// Inside the page: same fraction of it. Below it (the gap): same distance.
	const ny = within <= a.h && a.h > 0 ? b.y + (within / a.h) * b.h : b.y + b.h + (within - a.h);
	return ny - viewH / 2;
}

export interface InitialViewHint {
	vw: number;
	vh: number;
	pageGap: number;
	initialZoom: "fit-width" | "fit-page" | number;
	minZoom: number;
	maxZoom: number;
	initialPage: number;
	initialOffset: number | null;
	initialCamera: { x: number; y: number; zoom: number } | null;
	fraction?: number;
	/** Explicit page/rect `initialTarget` takes precedence over `initialOffset`, matching `ViewerCore.initCamera`. */
	hasTargetPage?: boolean;
}

/**
 * Resolves the first visible page index for a resumed/positioned open (`initialCamera`,
 * `initialOffset`, `initialTarget.fraction`, or `initialPage`) matching `ViewerCore.initCamera`.
 */
export function resolveInitialPage(sizes: Size[], hint: InitialViewHint): number {
	const n = sizes.length;
	if (n === 0) return 0;
	const page = Math.max(0, Math.min(n - 1, Math.floor(hint.initialPage) || 0));
	const clampZoom = (z: number) => Math.min(hint.maxZoom, Math.max(hint.minZoom, z));
	const strict = hint.vh > 0;
	const firstVisible = (rects: PageRect[], camY: number): number => {
		const p = pageAt(rects, camY);
		const past = strict ? rects[p]!.y + rects[p]!.h <= camY : rects[p]!.y + rects[p]!.h < camY;
		return past && p + 1 < n ? p + 1 : p;
	};
	if (hint.initialCamera) {
		const { rects, docH } = buildLayout(sizes, hint.pageGap);
		const zoom = clampZoom(hint.initialCamera.zoom);
		const viewH = hint.vh > 0 ? hint.vh / zoom : 0;
		const camY = docH <= viewH ? (docH - viewH) / 2 : Math.min(Math.max(hint.initialCamera.y, 0), docH - viewH);
		return firstVisible(rects, camY);
	}
	const hasFraction = hint.fraction !== undefined && Number.isFinite(hint.fraction);
	const hasOffset = !hint.hasTargetPage && hint.initialOffset != null && Number.isFinite(hint.initialOffset);
	if (hasFraction || hasOffset) {
		const { rects, docW, docH } = buildLayout(sizes, hint.pageGap);
		let rawZoom: number;
		if (hint.initialZoom === "fit-width") {
			rawZoom = docW > 0 ? Math.min((hint.vw - 32) / docW, 2) : 1;
		} else if (hint.initialZoom === "fit-page") {
			const r = rects[page]!;
			rawZoom =
				r.w > 0 && r.h > 0
					? Math.min((hint.vw - 32) / r.w, (hint.vh - 2 * hint.pageGap) / r.h)
					: docW > 0
						? Math.min((hint.vw - 32) / docW, 2)
						: 1;
		} else {
			rawZoom = Number.isFinite(hint.initialZoom) && hint.initialZoom > 0 ? hint.initialZoom : 1;
		}
		const zoom = clampZoom(rawZoom);
		const viewH = hint.vh > 0 ? hint.vh / zoom : 0;
		const rawY = hasFraction ? Math.max(0, Math.min(1, hint.fraction!)) * Math.max(0, docH - viewH) : hint.initialOffset! / zoom;
		const camY = docH <= viewH ? (docH - viewH) / 2 : Math.min(Math.max(rawY, 0), docH - viewH);
		return firstVisible(rects, camY);
	}
	return page;
}
