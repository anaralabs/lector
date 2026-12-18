import type { RenderColorMap } from "./dark-mode";
import {
	classifyScanPaper,
	SCAN_COVERAGE_MIN,
	SCAN_TILE_DENSITY_MIN,
	SCAN_TILE_MIN_FRACTION,
	sourceSize,
} from "./scan-invert";

const RECOLOR_CLEANUP = Symbol("lectorRecolorCleanup");
const RECOLOR_PAINTED = Symbol("lectorRecolorPainted");

type RecolorableContext = CanvasRenderingContext2D & {
	[RECOLOR_CLEANUP]?: () => void;
	/** True once any draw on this context actually swapped a color. */
	[RECOLOR_PAINTED]?: boolean;
};

type AnyFn = (this: CanvasRenderingContext2D, ...args: never[]) => unknown;

const FILL_METHODS = ["fill", "fillRect", "fillText"] as const;
const STROKE_METHODS = ["stroke", "strokeRect", "strokeText"] as const;
const GRADIENT_METHODS = [
	"createLinearGradient",
	"createRadialGradient",
] as const;

// NTSC weights — the same ones pdf.js's luminosity SVG filter uses.
function ntscLuma(r: number, g: number, b: number): number {
	return 0.3 * r + 0.59 * g + 0.11 * b;
}

function parseHexLuma(color: string): number | null {
	// Opaque poles only: a translucent paper pole is ill-defined for the
	// difference fill (vector fills composite their alpha; a fill cannot),
	// so translucent palettes keep scans un-inverted, like mask correction.
	if (!/^#[0-9a-f]{6}$/i.test(color)) return null;
	return ntscLuma(
		Number.parseInt(color.slice(1, 3), 16),
		Number.parseInt(color.slice(3, 5), 16),
		Number.parseInt(color.slice(5, 7), 16),
	);
}

/**
 * pdf.js composes a luminosity soft mask by drawing the mask canvas through
 * a luminosity SVG filter with `destination-in`: pixel luma BECOMES alpha.
 * The mask artwork was painted through the recolor map (white flipped to the
 * dark background and vice versa), so its luma — and therefore the mask's
 * alpha — would be inverted: visible content disappears, hidden content
 * appears. This produces a copy of the mask with the neutral luma ramp
 * un-mapped (mapped-white luma back to 255, mapped-black back to 0) for the
 * filter to consume. Exact for neutral/binary masks; midtones land within a
 * few percent (the OKLab ramp is not affine in luma).
 *
 * Only called for mask canvases that actually painted recolored content
 * (RECOLOR_PAINTED): the un-map ramp is itself an inversion, so applying it
 * to never-recolored pixels — image-based masks, drawn via the untouched
 * drawImage — would invert THEIR alpha instead. Masks mixing recolored
 * vector art with images remain imperfect for the image part.
 */
function correctLuminosityMask(
	source: CanvasImageSource,
	mappedWhiteLuma: number,
	mappedBlackLuma: number,
): HTMLCanvasElement | null {
	if (typeof document === "undefined") return null;
	if (
		!(
			typeof HTMLCanvasElement !== "undefined" &&
			source instanceof HTMLCanvasElement
		) &&
		!(
			typeof OffscreenCanvas !== "undefined" &&
			source instanceof OffscreenCanvas
		)
	) {
		return null;
	}
	const width = source.width;
	const height = source.height;
	if (!width || !height) return null;
	const span = mappedWhiteLuma - mappedBlackLuma;
	if (Math.abs(span) < 1) return null;

	const tmp = document.createElement("canvas");
	tmp.width = width;
	tmp.height = height;
	const tmpCtx = tmp.getContext("2d", { willReadFrequently: true });
	if (!tmpCtx) {
		tmp.width = 0;
		tmp.height = 0;
		return null;
	}
	tmpCtx.drawImage(source, 0, 0);
	let image: ImageData;
	try {
		image = tmpCtx.getImageData(0, 0, width, height);
	} catch {
		tmp.width = 0;
		tmp.height = 0;
		return null;
	}
	const data = image.data;
	for (let i = 0; i < data.length; i += 4) {
		const luma = ntscLuma(data[i]!, data[i + 1]!, data[i + 2]!);
		const t = (luma - mappedBlackLuma) / span;
		const gray = t <= 0 ? 0 : t >= 1 ? 255 : Math.round(t * 255);
		data[i] = data[i + 1] = data[i + 2] = gray;
	}
	tmpCtx.putImageData(image, 0, 0);
	return tmp;
}

export interface RecolorContextOptions {
	/**
	 * Full-page area in the context's device space (viewport.width × height).
	 * When provided, image draws that paper the page (≥ SCAN_COVERAGE_MIN of
	 * this area) with near-white pixels — scanned pages — are inverted toward
	 * the palette poles. Omit on pdf.js scratch canvases, whose device space
	 * is not the page; a page-covering scan painted through one is still
	 * caught when the scratch canvas is composed back onto a page context.
	 */
	pageArea?: number;
}

/**
 * Recolors a 2D context at draw time: every fill/stroke whose style is a
 * string is painted with `map(style)` and the original style is restored
 * right after, so pdf.js readbacks (`ctx.fillStyle`, `copyCtxState`,
 * save/restore) always observe original-document colors and nothing is ever
 * mapped twice. Gradients are recolored per stop at creation. `drawImage`
 * and `putImageData` keep image pixels untouched — photos stay photos — with
 * two exceptions: a drawImage that composes a luminosity soft mask
 * (destination-in through a pdf.js `*_luminosity_map_*` filter) draws a
 * luma-corrected copy of the mask so the recoloring doesn't invert the
 * mask's alpha, and a drawImage that papers the page with near-white pixels
 * (a scanned page) is inverted toward the palette poles right after painting
 * (policy in ./scan-invert.ts).
 *
 * Wrapping installs own properties on the context instance (the prototype is
 * never modified). Returns a cleanup that restores the pristine context; pass
 * finalizeRender=true only when the render completed naturally, which lets a
 * papered-but-inkless page finalize as a genuinely blank scanned page.
 */
export function applyContextRecolor(
	ctx: CanvasRenderingContext2D,
	map: RenderColorMap,
	options?: RecolorContextOptions,
): (finalizeRender?: boolean) => void {
	const target = ctx as RecolorableContext;
	// Re-wrapping replaces the previous map instead of stacking wrappers.
	target[RECOLOR_CLEANUP]?.();

	// Luma poles of the map's neutral ramp, in pixel space: where pure white
	// and pure black land after recoloring.
	const mappedWhiteLuma = parseHexLuma(map("#ffffff"));
	const mappedBlackLuma = parseHexLuma(map("#000000"));

	const pageArea = options?.pageArea;
	const scanEnabled =
		!!pageArea &&
		pageArea > 0 &&
		mappedWhiteLuma !== null &&
		mappedBlackLuma !== null;
	// Difference-filling with this gray sends scan paper (255) exactly to the
	// mapped white pole's luma; an affine luma remap then pins ink to the
	// foreground pole (paper is a fixed point of the remap), and a final
	// color-blend fill tints the neutral result toward the palette background
	// so tinted palettes match vector pages instead of landing on plain gray.
	const scanInvertGray = scanEnabled ? 255 - Math.round(mappedWhiteLuma) : null;
	const scanTintCss = scanEnabled ? map("#ffffff") : null;
	let inkScaleGray = 255;
	let inkOffsetGray = 0;
	if (scanEnabled) {
		const inkLuma = 255 - mappedWhiteLuma; // where ink lands post-difference
		const span = inkLuma - mappedWhiteLuma;
		if (span > 8) {
			const scale = Math.min(
				1,
				Math.max(0, (mappedBlackLuma - mappedWhiteLuma) / span),
			);
			inkScaleGray = Math.round(scale * 255);
			inkOffsetGray = Math.round(mappedWhiteLuma * (1 - scale));
		}
	}
	const needsInkRemap = inkScaleGray < 253 || inkOffsetGray > 2;
	// Captured pre-wrap: the inversion fills must not run through the
	// style-mapping fillRect wrapper installed below.
	const pristineFillRect = target.fillRect;

	type DestRect = [number, number, number, number];
	type DeviceBounds = [number, number, number, number];

	const destRect = (args: readonly unknown[]): DestRect | null => {
		if (args.length >= 9) {
			return [args[5], args[6], args[7], args[8]] as DestRect;
		}
		if (args.length >= 5) {
			return [args[1], args[2], args[3], args[4]] as DestRect;
		}
		const size = sourceSize(args[0] as CanvasImageSource);
		if (!size) return null;
		return [
			(args[1] as number) ?? 0,
			(args[2] as number) ?? 0,
			size.width,
			size.height,
		];
	};

	// A candidate draw paints white paper under a plain composite. Checks run
	// cheapest-first; pixel sampling (isScanPaperSource) comes last, and for
	// cropped draws it samples exactly the drawn source region.
	const scanCandidate = (
		self: CanvasRenderingContext2D,
		args: readonly unknown[],
	): {
		rect: DestRect;
		areaFraction: number;
		clipped: boolean;
		inked: boolean;
	} | null => {
		if (!scanEnabled || !pageArea) return null;
		if (self.globalCompositeOperation !== "source-over") return null;
		if (self.globalAlpha < 0.99) return null;
		const filter = self.filter;
		if (typeof filter === "string" && filter !== "none" && filter !== "")
			return null;
		const rect = destRect(args);
		if (!rect) return null;
		const t = self.getTransform();
		const painted =
			Math.abs(t.a * t.d - t.b * t.c) * Math.abs(rect[2] * rect[3]);
		const areaFraction = painted / pageArea;
		if (areaFraction < SCAN_TILE_MIN_FRACTION) return null;
		const crop =
			args.length >= 9
				? {
						sx: args[1] as number,
						sy: args[2] as number,
						sw: args[3] as number,
						sh: args[4] as number,
					}
				: undefined;
		const paper = classifyScanPaper(args[0] as CanvasImageSource, crop);
		if (!paper) return null;
		return { rect, areaFraction, clipped: clipActive(), inked: paper.inked };
	};

	const grayCss = (value: number) => `rgb(${value}, ${value}, ${value})`;

	// Canvas 2D has no clip readback, so track whether ANY clip is active:
	// inversion fills inherit a clipped draw's clip (correct by construction),
	// but clipped geometry can't participate in tile/covered bookkeeping —
	// its true painted footprint is unknown.
	const clipFlags: boolean[] = [false];
	const clipActive = () => clipFlags[clipFlags.length - 1] === true;
	const pristineSave = target.save;
	const pristineRestore = target.restore;
	const pristineClip = target.clip;

	const invertScanRect = (
		self: CanvasRenderingContext2D,
		rect: DestRect,
		matrix: DOMMatrix,
	) => {
		const setRawFill = (color: string) => {
			if (canShadowStyles) fillDesc!.set!.call(self, color);
			else self.fillStyle = color;
		};
		pristineSave.call(self);
		self.setTransform(matrix);
		self.globalAlpha = 1;
		// Shadow state from the image draw must not smear the fills.
		self.shadowColor = "rgba(0, 0, 0, 0)";
		self.shadowBlur = 0;
		self.shadowOffsetX = 0;
		self.shadowOffsetY = 0;
		self.globalCompositeOperation = "difference";
		setRawFill(grayCss(scanInvertGray ?? 0));
		pristineFillRect.call(self, rect[0], rect[1], rect[2], rect[3]);
		if (needsInkRemap) {
			self.globalCompositeOperation = "multiply";
			setRawFill(grayCss(inkScaleGray));
			pristineFillRect.call(self, rect[0], rect[1], rect[2], rect[3]);
			if (inkOffsetGray > 0) {
				self.globalCompositeOperation = "lighter";
				setRawFill(grayCss(inkOffsetGray));
				pristineFillRect.call(self, rect[0], rect[1], rect[2], rect[3]);
			}
		}
		if (scanTintCss) {
			// Keep the inverted luma, adopt the palette's hue/chroma.
			self.globalCompositeOperation = "color";
			setRawFill(scanTintCss);
			pristineFillRect.call(self, rect[0], rect[1], rect[2], rect[3]);
		}
		pristineRestore.call(self);
	};

	// Tiled scans: some raster PDFs paint a page as strips whose areas only
	// paper the page in sum. Pending white tiles accumulate (per render pass —
	// the wrapper is re-applied per render) and are inverted retroactively
	// once they sum to page coverage AND tile densely (summed area ≈ their
	// union box), which scattered white screenshots on a text page never do.
	// Inverted regions are remembered: a later white draw landing on already
	// inverted paper (a logo, a QR block, an MRC layer restating the page) is
	// left alone — a second difference fill would un-invert it. Small strip
	// overlaps (seam-avoidance in real rasterizers) stay within the tolerance.
	interface PendingTile {
		rect: DestRect;
		matrix: DOMMatrix;
		bounds: DeviceBounds;
		/** Non-overlapping area contributed toward coverage, as a page fraction. */
		area: number;
		inked: boolean;
		/** paintSerial at draw time — tiles older than a foreign paint are unsafe. */
		serial: number;
	}
	const OVERLAP_TOLERANCE = 0.2;
	let pendingTileArea = 0;
	let pendingHasInk = false;
	const pendingTiles: PendingTile[] = [];
	const coveredBounds: DeviceBounds[] = [];
	// Bumped on every paint that is not scan paper (vector fills/strokes,
	// photos, figures): a retroactive tile fill is only safe when nothing
	// else was painted since the first pending strip.
	let paintSerial = 0;
	let pendingBaselineSerial = 0;

	const tileBounds = (matrix: DOMMatrix, rect: DestRect): DeviceBounds => {
		const corners = [
			matrix.transformPoint({ x: rect[0], y: rect[1] }),
			matrix.transformPoint({ x: rect[0] + rect[2], y: rect[1] }),
			matrix.transformPoint({ x: rect[0], y: rect[1] + rect[3] }),
			matrix.transformPoint({ x: rect[0] + rect[2], y: rect[1] + rect[3] }),
		];
		return [
			Math.min(...corners.map((c) => c.x)),
			Math.min(...corners.map((c) => c.y)),
			Math.max(...corners.map((c) => c.x)),
			Math.max(...corners.map((c) => c.y)),
		];
	};

	const boundsArea = (b: DeviceBounds) =>
		Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);

	// Overlap beyond a fraction of the smaller box; 1px seam overlaps pass.
	const overlapsAny = (bounds: DeviceBounds, others: DeviceBounds[]) =>
		others.some((other) => {
			const intersection: DeviceBounds = [
				Math.max(bounds[0], other[0]),
				Math.max(bounds[1], other[1]),
				Math.min(bounds[2], other[2]),
				Math.min(bounds[3], other[3]),
			];
			const smaller = Math.min(boundsArea(bounds), boundsArea(other));
			return (
				smaller > 0 && boundsArea(intersection) > OVERLAP_TOLERANCE * smaller
			);
		});

	const AXIS_EPS = 1e-6;
	const isAxisAligned = (m: DOMMatrix) =>
		Math.abs(m.b) < AXIS_EPS && Math.abs(m.c) < AXIS_EPS;
	const IDENTITY_MATRIX =
		typeof DOMMatrix !== "undefined" ? new DOMMatrix() : null;

	// Subtract a hole from each rect, keeping the up-to-4 remainder pieces.
	const subtractBounds = (
		rects: DeviceBounds[],
		hole: DeviceBounds,
	): DeviceBounds[] => {
		const out: DeviceBounds[] = [];
		for (const r of rects) {
			const ix0 = Math.max(r[0], hole[0]);
			const iy0 = Math.max(r[1], hole[1]);
			const ix1 = Math.min(r[2], hole[2]);
			const iy1 = Math.min(r[3], hole[3]);
			if (ix0 >= ix1 || iy0 >= iy1) {
				out.push(r);
				continue;
			}
			if (r[1] < iy0) out.push([r[0], r[1], r[2], iy0]);
			if (iy1 < r[3]) out.push([r[0], iy1, r[2], r[3]]);
			if (r[0] < ix0) out.push([r[0], iy0, ix0, iy1]);
			if (ix1 < r[2]) out.push([ix1, iy0, r[2], iy1]);
		}
		return out;
	};

	// Invert only the parts of a tile that no earlier fill already inverted —
	// a second difference fill would flip overlap pixels back. Device-space
	// remainders need an axis-aligned tile; rotated tiles (rare) fall back to
	// a full-rect fill and accept the seam.
	const invertTileRemainder = (
		self: CanvasRenderingContext2D,
		tile: PendingTile,
		holes: DeviceBounds[],
	) => {
		if (!isAxisAligned(tile.matrix) || !IDENTITY_MATRIX) {
			invertScanRect(self, tile.rect, tile.matrix);
			return;
		}
		let pieces: DeviceBounds[] = [tile.bounds];
		for (const hole of holes) pieces = subtractBounds(pieces, hole);
		for (const piece of pieces) {
			if (piece[2] - piece[0] < 0.5 || piece[3] - piece[1] < 0.5) continue;
			invertScanRect(
				self,
				[piece[0], piece[1], piece[2] - piece[0], piece[3] - piece[1]],
				IDENTITY_MATRIX,
			);
		}
	};

	const pendingTriggerReady = (requireInk = true) => {
		if (pendingTileArea < SCAN_COVERAGE_MIN) return false;
		if (requireInk && !pendingHasInk) return false;
		const union: DeviceBounds = [
			Math.min(...pendingTiles.map((t) => t.bounds[0])),
			Math.min(...pendingTiles.map((t) => t.bounds[1])),
			Math.max(...pendingTiles.map((t) => t.bounds[2])),
			Math.max(...pendingTiles.map((t) => t.bounds[3])),
		];
		const unionArea = boundsArea(union);
		if (unionArea <= 0) return false;
		return (
			(pendingTileArea * (pageArea ?? 0)) / unionArea >= SCAN_TILE_DENSITY_MIN
		);
	};

	// Content painted between strips (annotations, watermarks, photos) would
	// be inverted by a retroactive fill — but only tiles OLDER than the last
	// foreign paint are unsafe. Keep the clean suffix so a scan painted after
	// a watermark still accumulates and inverts.
	const prunePendingToCleanSuffix = () => {
		if (paintSerial === pendingBaselineSerial) return;
		const kept = pendingTiles.filter((t) => t.serial === paintSerial);
		pendingTiles.length = 0;
		pendingTiles.push(...kept);
		pendingTileArea = kept.reduce((sum, t) => sum + t.area, 0);
		pendingHasInk = kept.some((t) => t.inked);
		pendingBaselineSerial = paintSerial;
	};

	const flushPendingTiles = (self: CanvasRenderingContext2D) => {
		if (paintSerial !== pendingBaselineSerial) {
			prunePendingToCleanSuffix();
			if (pendingTiles.length === 0 || !pendingTriggerReady()) return;
		}
		for (const pending of pendingTiles) {
			invertTileRemainder(self, pending, coveredBounds);
			coveredBounds.push(pending.bounds);
		}
		pendingTiles.length = 0;
		pendingTileArea = 0;
		pendingHasInk = false;
	};

	const handleScanCandidate = (
		self: CanvasRenderingContext2D,
		candidate: {
			rect: DestRect;
			areaFraction: number;
			clipped: boolean;
			inked: boolean;
		},
	) => {
		const matrix = self.getTransform();
		const bounds = tileBounds(matrix, candidate.rect);
		// An unclipped page-covering draw repaints the canvas beneath it:
		// covered state that lies (mostly) inside it is stale and must not
		// bounce it as an "overlay" or block later strips in that area.
		if (candidate.areaFraction >= SCAN_COVERAGE_MIN && !candidate.clipped) {
			for (let i = coveredBounds.length - 1; i >= 0; i--) {
				const covered = coveredBounds[i]!;
				const intersection: DeviceBounds = [
					Math.max(bounds[0], covered[0]),
					Math.max(bounds[1], covered[1]),
					Math.min(bounds[2], covered[2]),
					Math.min(bounds[3], covered[3]),
				];
				const coveredArea = boundsArea(covered);
				if (coveredArea > 0 && boundsArea(intersection) >= 0.8 * coveredArea) {
					coveredBounds.splice(i, 1);
				}
			}
		}
		// A clipped page-covering draw repaints scan paper under its clip —
		// possibly over already-inverted regions. The fill inherits the same
		// live clip, so inverting NOW is exact: inside the clip everything was
		// just repainted, outside it the fill cannot reach. It must run before
		// the overlay guard (its bounds overlap covered state by definition on
		// a rescan) and its unknown footprint never enters covered/pending
		// geometry; pending strips may lie under it, so abandon them.
		if (candidate.areaFraction >= SCAN_COVERAGE_MIN && candidate.clipped) {
			if (candidate.inked) {
				invertScanRect(self, candidate.rect, matrix);
			}
			pendingTiles.length = 0;
			pendingTileArea = 0;
			pendingHasInk = false;
			return;
		}
		// SMALL white content mostly inside already-inverted regions is an
		// overlay (logo, QR block): its freshly repainted pixels must stay
		// un-inverted. Size disambiguates the rest — a LARGE mostly-inside
		// draw is a restated scan layer, and any strip merely brushing
		// covered area is a continuation; both repainted their whole rect, so
		// the full-rect fill below is exact even across the overlap.
		if (coveredBounds.length > 0 && candidate.areaFraction <= 0.2) {
			const candidateArea = boundsArea(bounds);
			let insideArea = 0;
			for (const covered of coveredBounds) {
				const intersection: DeviceBounds = [
					Math.max(bounds[0], covered[0]),
					Math.max(bounds[1], covered[1]),
					Math.min(bounds[2], covered[2]),
					Math.min(bounds[3], covered[3]),
				];
				insideArea += boundsArea(intersection);
			}
			if (candidateArea > 0 && insideArea >= 0.8 * candidateArea) return;
		}
		// Disjoint white paper arriving on a page already proven to be a scan
		// is a continuation strip (blank margins included) — invert in place.
		// The draw just repainted its whole rect, so no earlier fill survives
		// under it and the inversion applies to the full rect.
		if (coveredBounds.length > 0 && !candidate.clipped) {
			invertScanRect(self, candidate.rect, matrix);
			coveredBounds.push(bounds);
			return;
		}
		if (candidate.areaFraction >= SCAN_COVERAGE_MIN && candidate.inked) {
			invertScanRect(self, candidate.rect, matrix);
			coveredBounds.push(bounds);
			// Strips that accumulated before the page-covering draw appeared:
			// invert whatever parts of them it did not repaint.
			flushPendingTiles(self);
			return;
		}
		if (candidate.clipped) {
			// It painted pixels we can't track (unknown clip footprint): a
			// later retroactive fill over them would alter content, so it
			// invalidates pending accumulation like any interleaved paint.
			paintSerial++;
			return;
		}
		if (candidate.areaFraction >= SCAN_COVERAGE_MIN) {
			// A page-covering pure-white raster can't invert on its own: its
			// ink may live in a separate MRC layer that must stay readable, or
			// the page may simply be blank. It joins the tiling as a blank
			// tile after pruning only the pending strips it actually repainted
			// — disjoint inked strips keep their evidence ('inked strip + big
			// blank band' scans complete), while a dark MRC ink layer is a
			// non-paper draw that bumps the paint serial and discards the
			// accumulation.
			for (let i = pendingTiles.length - 1; i >= 0; i--) {
				const pending = pendingTiles[i]!;
				const intersection: DeviceBounds = [
					Math.max(bounds[0], pending.bounds[0]),
					Math.max(bounds[1], pending.bounds[1]),
					Math.min(bounds[2], pending.bounds[2]),
					Math.min(bounds[3], pending.bounds[3]),
				];
				const pendingArea = boundsArea(pending.bounds);
				if (pendingArea > 0 && boundsArea(intersection) >= 0.8 * pendingArea) {
					pendingTiles.splice(i, 1);
				}
			}
			pendingTileArea = pendingTiles.reduce((sum, t) => sum + t.area, 0);
			pendingHasInk = pendingTiles.some((t) => t.inked);
		}
		// Overlapping tiles are fine — the fills subtract already-filled
		// regions — but only the non-overlapping remainder counts toward
		// coverage, so restated layers can't inflate the sum.
		let contributedArea = candidate.areaFraction;
		if (isAxisAligned(matrix) && pageArea) {
			let pieces: DeviceBounds[] = [bounds];
			for (const pending of pendingTiles) {
				pieces = subtractBounds(pieces, pending.bounds);
			}
			contributedArea =
				pieces.reduce((sum, piece) => sum + boundsArea(piece), 0) / pageArea;
		} else if (
			overlapsAny(
				bounds,
				pendingTiles.map((t) => t.bounds),
			)
		) {
			// Rotated tiles can't be subtracted exactly — keep the reject.
			return;
		}
		if (pendingTiles.length === 0) pendingBaselineSerial = paintSerial;
		pendingTiles.push({
			rect: candidate.rect,
			matrix,
			bounds,
			area: contributedArea,
			inked: candidate.inked,
			serial: paintSerial,
		});
		pendingTileArea += contributedArea;
		pendingHasInk ||= candidate.inked;
		// Blank tiles count toward coverage, but a page only inverts when its
		// strips carry ink somewhere (pure-white stacks are MRC backgrounds).
		if (!pendingTriggerReady()) return;
		flushPendingTiles(self);
	};

	const withImageHandling = (original: AnyFn) =>
		function (this: CanvasRenderingContext2D, ...args: never[]): unknown {
			if (
				mappedWhiteLuma !== null &&
				mappedBlackLuma !== null &&
				this.globalCompositeOperation === "destination-in" &&
				typeof this.filter === "string" &&
				this.filter.includes("luminosity")
			) {
				const source = args[0] as unknown as CanvasImageSource;
				// Un-map only masks whose context actually painted recolored
				// content; never-recolored sources (image-based masks) would
				// get their alpha inverted by the correction instead.
				const sourcePainted =
					((typeof HTMLCanvasElement !== "undefined" &&
						source instanceof HTMLCanvasElement) ||
						(typeof OffscreenCanvas !== "undefined" &&
							source instanceof OffscreenCanvas)) &&
					(source.getContext("2d") as RecolorableContext | null)?.[
						RECOLOR_PAINTED
					] === true;
				const corrected = sourcePainted
					? correctLuminosityMask(source, mappedWhiteLuma, mappedBlackLuma)
					: null;
				// A destination-in compose mutates pixels under pending strips
				// — it invalidates retroactive fills like any paint.
				paintSerial++;
				if (corrected) {
					const next = [corrected, ...args.slice(1)] as never[];
					try {
						return original.apply(this, next);
					} finally {
						// Release backing store immediately instead of retaining full-res mask until GC.
						corrected.width = 0;
						corrected.height = 0;
					}
				}
				return original.apply(this, args);
			}

			const candidate = scanCandidate(this, args);
			// Non-paper draws (photos, figures) invalidate retroactive fills
			// the same way vector paints do.
			if (!candidate) paintSerial++;
			const result = original.apply(this, args);
			if (candidate) handleScanCandidate(this, candidate);
			return result;
		};

	const proto = Object.getPrototypeOf(
		target,
	) as CanvasRenderingContext2D | null;
	const fillDesc = proto
		? Object.getOwnPropertyDescriptor(proto, "fillStyle")
		: undefined;
	const strokeDesc = proto
		? Object.getOwnPropertyDescriptor(proto, "strokeStyle")
		: undefined;
	const canShadowStyles = Boolean(
		fillDesc?.get &&
			fillDesc.set &&
			fillDesc.configurable &&
			strokeDesc?.get &&
			strokeDesc.set &&
			strokeDesc.configurable &&
			!Object.hasOwn(target, "fillStyle") &&
			!Object.hasOwn(target, "strokeStyle"),
	);

	// Track logical (original-document) vs actual (mapped) fillStyle/strokeStyle
	// on a stack synchronized with save()/restore(). That keeps ctx.fillStyle
	// readbacks in original document colors while avoiding 2x style writes per
	// draw call (every glyph/path in pdf.js).
	const initialFill = target.fillStyle;
	const initialStroke = target.strokeStyle;
	type StyleSlot = {
		orig: string | CanvasGradient | CanvasPattern;
		mapped: string | CanvasGradient | CanvasPattern;
		applied: boolean;
	};
	type StyleState = {
		fill: StyleSlot;
		stroke: StyleSlot;
	};
	const makeSlot = (
		value: string | CanvasGradient | CanvasPattern,
	): StyleSlot => ({
		orig: value,
		mapped: typeof value === "string" ? map(value) : value,
		applied: false,
	});
	const styleStack: StyleState[] = [
		{ fill: makeSlot(initialFill), stroke: makeSlot(initialStroke) },
	];
	let styleTop = styleStack[0]!;
	let trackedCanvasW = target.canvas?.width ?? -1;
	let trackedCanvasH = target.canvas?.height ?? -1;

	// Resizing a canvas (e.g. `canvas.width = ...`) resets the native 2D context
	// state back to `#000000` and clears the save/restore stack. Detect that so
	// shadowed fillStyle/strokeStyle never desync or write stale styles on cleanup.
	const syncCanvasReset = (self: CanvasRenderingContext2D): boolean => {
		const canvas = self.canvas;
		if (!canvas) return false;
		const w = canvas.width;
		const h = canvas.height;
		if (w === trackedCanvasW && h === trackedCanvasH) return false;
		trackedCanvasW = w;
		trackedCanvasH = h;
		const curFill = fillDesc!.get!.call(self);
		const curStroke = strokeDesc!.get!.call(self);
		styleStack.length = 1;
		styleStack[0] = { fill: makeSlot(curFill), stroke: makeSlot(curStroke) };
		styleTop = styleStack[0]!;
		clipFlags.length = 1;
		clipFlags[0] = false;
		return true;
	};

	const syncUnderlyingStyle = (
		self: CanvasRenderingContext2D,
		isFill: boolean,
	): string | CanvasGradient | CanvasPattern => {
		syncCanvasReset(self);
		const slot = isFill ? styleTop.fill : styleTop.stroke;
		if (slot.mapped !== slot.orig) {
			(self as RecolorableContext)[RECOLOR_PAINTED] = true;
		}
		if (!slot.applied) {
			(isFill ? fillDesc! : strokeDesc!).set!.call(self, slot.mapped);
			slot.applied = true;
		}
		return slot.orig;
	};

	const restoreUnderlyingStyles = () => {
		if (!canShadowStyles) return;
		if (syncCanvasReset(target)) return;
		if (
			styleTop.fill.applied &&
			styleTop.fill.mapped !== styleTop.fill.orig &&
			fillDesc!.get!.call(target) === styleTop.fill.mapped
		) {
			fillDesc!.set!.call(target, styleTop.fill.orig);
		}
		if (
			styleTop.stroke.applied &&
			styleTop.stroke.mapped !== styleTop.stroke.orig &&
			strokeDesc!.get!.call(target) === styleTop.stroke.mapped
		) {
			strokeDesc!.set!.call(target, styleTop.stroke.orig);
		}
	};

	const installStyleShadow = (
		prop: "fillStyle" | "strokeStyle",
		desc: PropertyDescriptor,
		isFill: boolean,
	) => {
		const nativeGet = desc.get!;
		const nativeSet = desc.set!;
		Object.defineProperty(target, prop, {
			configurable: true,
			enumerable: true,
			get() {
				syncCanvasReset(this);
				return (isFill ? styleTop.fill : styleTop.stroke).orig;
			},
			set(value: string | CanvasGradient | CanvasPattern) {
				syncCanvasReset(this);
				const slot = isFill ? styleTop.fill : styleTop.stroke;
				if (typeof value === "string") {
					if (value === slot.orig) return;
					// Fast path for canonical #rrggbb: skip native parser round-trip.
					if (
						value.length === 7 &&
						value.charCodeAt(0) === 35 &&
						/^#[0-9a-f]{6}$/.test(value)
					) {
						slot.orig = value;
						slot.mapped = map(value);
						slot.applied = false;
						return;
					}
					// Non-canonical string: delegate once to native parser for spec normalization
					// and invalid-color rejection, then mark applied=false so the next draw writes mapped.
					if (slot.applied && slot.mapped !== slot.orig) {
						nativeSet.call(this, slot.orig);
					}
					nativeSet.call(this, value);
					const actual = nativeGet.call(this);
					slot.orig = actual;
					slot.mapped = typeof actual === "string" ? map(actual) : actual;
					slot.applied = slot.mapped === slot.orig;
				} else {
					nativeSet.call(this, value);
					const actual = nativeGet.call(this);
					slot.orig = actual;
					slot.mapped = actual;
					slot.applied = true;
				}
			},
		});
	};

	if (canShadowStyles) {
		installStyleShadow("fillStyle", fillDesc!, true);
		installStyleShadow("strokeStyle", strokeDesc!, false);
	}

	const checkPaintSerial = (
		self: CanvasRenderingContext2D,
		style: string | CanvasGradient | CanvasPattern,
	) => {
		// Only check invisible-paint guards when pending scan tiles exist or
		// scan inversion is enabled — avoids 2 C++ DOM getters per glyph when
		// there are no pending tiles to protect.
		if (!scanEnabled || pendingTiles.length === 0) {
			paintSerial++;
			return;
		}
		// Paints that cannot touch pixels (invisible OCR overlays) must
		// not invalidate pending scan strips: zero global alpha or any
		// zero-alpha color (canvas readback normalizes to 'rgba(r, g, b,
		// 0)', keeping the channels). Only source-over is harmless —
		// zero-alpha ERASES under composites like destination-in.
		const invisible =
			self.globalCompositeOperation === "source-over" &&
			(self.globalAlpha === 0 ||
				style === "transparent" ||
				(typeof style === "string" &&
					style.startsWith("rgba(") &&
					style.endsWith(", 0)")));
		if (!invisible) paintSerial++;
	};

	const withMappedStyle = (
		original: AnyFn,
		styleProp: "fillStyle" | "strokeStyle",
	) => {
		const isFill = styleProp === "fillStyle";
		if (canShadowStyles) {
			return function (
				this: CanvasRenderingContext2D,
				a?: unknown,
				b?: unknown,
				c?: unknown,
				d?: unknown,
			): unknown {
				const style = syncUnderlyingStyle(this, isFill);
				checkPaintSerial(this, style);
				// biome-ignore lint/complexity/noArguments: avoid rest-array allocation on hot draw calls
				const argc = arguments.length;
				if (argc === 0) return original.call(this);
				if (argc === 1) return original.call(this, a as never);
				if (argc === 2) return original.call(this, a as never, b as never);
				if (argc === 3)
					return original.call(this, a as never, b as never, c as never);
				if (argc === 4)
					return original.call(
						this,
						a as never,
						b as never,
						c as never,
						d as never,
					);
				// biome-ignore lint/complexity/noArguments: avoid rest-array allocation on hot draw calls
				return original.apply(this, arguments as unknown as never[]);
			};
		}
		return function (
			this: CanvasRenderingContext2D,
			...args: never[]
		): unknown {
			const style = this[styleProp];
			checkPaintSerial(this, style);
			if (typeof style === "string") {
				const mapped = map(style);
				if (mapped !== style) {
					(this as RecolorableContext)[RECOLOR_PAINTED] = true;
					this[styleProp] = mapped;
					try {
						return original.apply(this, args);
					} finally {
						this[styleProp] = style;
					}
				}
			}
			return original.apply(this, args);
		};
	};

	const withMappedStops = (original: AnyFn) =>
		function (this: CanvasRenderingContext2D, ...args: never[]): unknown {
			const gradient = original.apply(this, args) as CanvasGradient;
			const addColorStop = gradient.addColorStop.bind(gradient);
			const context = this as RecolorableContext;
			gradient.addColorStop = (offset: number, color: string) => {
				const mapped = map(color);
				if (mapped !== color) context[RECOLOR_PAINTED] = true;
				addColorStop(offset, mapped);
			};
			return gradient;
		};

	const record = target as unknown as Record<string, unknown>;
	for (const name of FILL_METHODS)
		record[name] = withMappedStyle(target[name] as AnyFn, "fillStyle");
	for (const name of STROKE_METHODS)
		record[name] = withMappedStyle(target[name] as AnyFn, "strokeStyle");
	for (const name of GRADIENT_METHODS)
		record[name] = withMappedStops(target[name] as AnyFn);
	record.drawImage = withImageHandling(target.drawImage as AnyFn);
	const pristinePutImageData = target.putImageData as AnyFn;
	record.putImageData = function (
		this: CanvasRenderingContext2D,
		...args: never[]
	) {
		// Direct pixel writes invalidate retroactive fills like any paint.
		paintSerial++;
		return pristinePutImageData.apply(this, args);
	};
	const pristineClearRect = target.clearRect as AnyFn;
	record.clearRect = function (
		this: CanvasRenderingContext2D,
		...args: never[]
	) {
		// Erasing pixels invalidates retroactive fills like any paint.
		paintSerial++;
		return pristineClearRect.apply(this, args);
	};
	record.save = function (this: CanvasRenderingContext2D) {
		clipFlags.push(clipFlags[clipFlags.length - 1]!);
		if (canShadowStyles) {
			styleTop = {
				fill: { ...styleTop.fill },
				stroke: { ...styleTop.stroke },
			};
			styleStack.push(styleTop);
		}
		return pristineSave.call(this);
	};
	record.restore = function (this: CanvasRenderingContext2D) {
		if (clipFlags.length > 1) clipFlags.pop();
		if (canShadowStyles && styleStack.length > 1) {
			styleStack.pop();
			styleTop = styleStack[styleStack.length - 1]!;
			styleTop.fill.applied = false;
			styleTop.stroke.applied = false;
		}
		return pristineRestore.call(this);
	};
	record.clip = function (this: CanvasRenderingContext2D, ...args: never[]) {
		clipFlags[clipFlags.length - 1] = true;
		return (pristineClip as AnyFn).apply(this, args);
	};

	const finalizeBlankScanPage = () => {
		// The render is over: pending white tiles that paper the page with no
		// foreign paint since (paint serial unchanged) are a genuinely BLANK
		// scanned page — no MRC ink layer ever arrived — so it goes dark like
		// its sibling pages. The ink requirement existed only to wait for one.
		if (pendingTiles.length === 0) return;
		// Same clean-suffix rule as the flush path: tiles drawn after the last
		// foreign paint are safe to consider.
		prunePendingToCleanSuffix();
		if (pendingTiles.length === 0) return;
		if (!pendingTriggerReady(false)) return;
		for (const pending of pendingTiles) {
			invertTileRemainder(target, pending, coveredBounds);
			coveredBounds.push(pending.bounds);
		}
		pendingTiles.length = 0;
		pendingTileArea = 0;
		pendingHasInk = false;
	};

	// finalizeRender must be true only on NATURAL render completion: rewraps,
	// teardown and cancelled renders prove nothing about a pending blank page
	// (its ink layer may simply not have been drawn yet).
	const cleanup = (finalizeRender = false) => {
		// A later applyContextRecolor call already replaced these wrappers.
		if (target[RECOLOR_CLEANUP] !== cleanup) return;
		if (finalizeRender) finalizeBlankScanPage();
		restoreUnderlyingStyles();
		for (const name of [
			...FILL_METHODS,
			...STROKE_METHODS,
			...GRADIENT_METHODS,
			"drawImage",
			"putImageData",
			"clearRect",
			"save",
			"restore",
			"clip",
			...(canShadowStyles ? ["fillStyle", "strokeStyle"] : []),
		])
			delete record[name];
		delete target[RECOLOR_CLEANUP];
		delete target[RECOLOR_PAINTED];
	};
	target[RECOLOR_CLEANUP] = cleanup;
	return cleanup;
}

/**
 * Removes any recolor wrapper installed on the context. For long-lived
 * contexts (the visible canvas in the no-buffer fallback, thumbnails) that
 * are about to render in the light scheme: a still-pending dark render's
 * deferred restore could otherwise leave its wrapper active across the
 * scheme switch.
 */
export function removeContextRecolor(ctx: CanvasRenderingContext2D): void {
	(ctx as RecolorableContext)[RECOLOR_CLEANUP]?.();
}
