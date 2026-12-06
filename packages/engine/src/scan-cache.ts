// Whole-page raster cache policy and pixel slicer for re-decode-heavy scanned/image pages.
// When a page embeds a decoded image larger than PDFium's internal ~100 MB render cache,
// PDFium re-decodes the full image on every 512x512 tile; rendering the page once and
// slicing tiles in JS avoids Nx redundant decodes while keeping output byte-identical.

/** Maximum JS-heap bytes for the 1-entry whole-page RGBA cache per worker (24 MiB). */
export const PAGE_BITMAP_CACHE_MAX_BYTES = 24 * 1024 * 1024;
/** Partial-tile render time (ms) on an image page that signals PDFium render-cache misses. */
export const REDECODE_TILE_MS = 120;
/** Whole-page (base/eager) render time (ms) on an image page that pre-marks it for whole-page caching. */
export const REDECODE_BASE_MS = 250;

export interface PageBitmapCacheEntry {
	page: number;
	scale: number;
	pw: number;
	ph: number;
	pixels: Uint8Array;
}

export interface WholePageCacheQuery {
	page: number;
	scale: number;
	pw: number;
	ph: number;
	w: number;
	h: number;
	reduce: number;
	redecodePages: ReadonlySet<number>;
	/** Set when this worker already rendered a slow partial tile for this `(page, scale, pw, ph)`. */
	seenPartial?: { page: number; scale: number; pw: number; ph: number } | null;
	maxBytes?: number;
}

/**
 * True when a second partial tile on the same worker for a known re-decode-heavy image page
 * fits the whole-page cache budget. Requiring a prior partial tile on this worker avoids
 * whole-page overwork when 4 workers split a 4-tile viewport one tile each.
 */
export function shouldCacheWholePage(q: WholePageCacheQuery): boolean {
	if (q.reduce !== 1) return false;
	if (!q.redecodePages.has(q.page)) return false;
	if (q.seenPartial !== undefined) {
		if (!q.seenPartial || q.seenPartial.page !== q.page || q.seenPartial.scale !== q.scale || q.seenPartial.pw !== q.pw || q.seenPartial.ph !== q.ph) {
			return false;
		}
	}
	if (q.pw <= 0 || q.ph <= 0 || q.w <= 0 || q.h <= 0) return false;
	if (q.w >= q.pw && q.h >= q.ph) return false;
	const limit = q.maxBytes ?? PAGE_BITMAP_CACHE_MAX_BYTES;
	return q.pw * q.ph * 4 <= limit;
}

/** True when a cached whole-page RGBA buffer matches the requested `(page, scale, pw, ph)`. */
export function matchesPageBitmapCache(
	entry: PageBitmapCacheEntry | null,
	page: number,
	scale: number,
	pw: number,
	ph: number,
): entry is PageBitmapCacheEntry {
	return !!entry && entry.page === page && entry.scale === scale && entry.pw === pw && entry.ph === ph;
}

/**
 * Slices a `w`×`h` RGBA tile at `(x, y)` from a `pw`×`ph` whole-page RGBA buffer.
 * Out-of-bounds pixels (if a tile extends past page edges) stay opaque white (`0xff`),
 * matching `FPDFBitmap_FillRect(..., 0xffffffff)` before rendering.
 */
export function slicePageBitmap(pixels: Uint8Array, pw: number, ph: number, x: number, y: number, w: number, h: number): ArrayBuffer {
	const out = new Uint8Array(w * h * 4);
	out.fill(0xff);
	const x0 = Math.max(0, x);
	const y0 = Math.max(0, y);
	const x1 = Math.min(pw, x + w);
	const y1 = Math.min(ph, y + h);
	if (x1 <= x0 || y1 <= y0) return out.buffer;
	const copyBytes = (x1 - x0) * 4;
	const srcStride = pw * 4;
	const dstStride = w * 4;
	const dstXOffset = (x0 - x) * 4;
	for (let row = y0; row < y1; row++) {
		const srcStart = row * srcStride + x0 * 4;
		const dstStart = (row - y) * dstStride + dstXOffset;
		out.set(pixels.subarray(srcStart, srcStart + copyBytes), dstStart);
	}
	return out.buffer;
}
