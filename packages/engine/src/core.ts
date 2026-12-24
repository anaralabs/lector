// The viewer core. It owns the camera, page layout, tile pyramid, text
// selection and the WebGL frame loop. It never touches the DOM, so the same
// code runs on the main thread or inside a worker with an OffscreenCanvas.

import type { PdfAnnotation } from "./annotations";
import type { PageFigure } from "./figures";
import { markColor } from "./colors";
import { type Box, FormDirt, type FormOp, type FormWidget, widgetAt } from "./forms";
import { type AdaptiveMode, MOVE_SETTLE_MS, MotionPolicy, motionScale } from "./adaptive";
import { Canvas2DCompositor } from "./canvas2d";
import { createCompositor } from "./compositor";
import { ContextRecovery } from "./context-loss";
import type { Compositor, CompositorKind } from "./gl";
import { anchoredY, buildLayout, estimateSizes } from "./layout";
import { UploadPacer } from "./upload-pacer";
import { uploadRank } from "./upload-rank";
import type { DocumentInfo, EagerTileInfo, ErrorCode, ErrorPhase, Link, LoadFailureDetail, OpenTiming, OutlineItem, PageSize, SizeEntry } from "./protocol";
import { defaultTilePoolMax, type EagerTileResult, type ImagesResult, RasterPool, type SizesResult, type TextResult, type TileResult } from "./raster-pool";
import { TileCache } from "./tile-cache";
import { boundedDistance, extendMatchPage, foldCodes, foldCodesInto, type FoldScratch, foldQuery, insertRanked, matchPage, type RawMatch, type SearchOptions, splitLimit } from "./search";
import { PageText, type Rect, type SelectionTextOptions, type TextPoint, comparePoints, textDerivedVersion } from "./text";

export type Color = [number, number, number, number];

export interface CoreOptions {
	/** viewport background (0-1 rgb) */
	background: [number, number, number];
	/** gap between pages in PDF points */
	pageGap: number;
	/** multiplied over the page under selected text */
	selectionColor: Color;
	/** dark mode: the paper under selected text becomes this (ink stays on top) */
	selectionColorDark: Color;
	/** default highlight colour (multiplied) */
	highlightColor: Color;
	/** >1 darkens anti-aliased glyph edges (PDFium renders thin text) */
	gamma: number;
	/** GPU texture budget for tiles */
	textureBudgetMB: number;
	/** "fit-width", "fit-page" (a whole page in view) or a zoom factor */
	initialZoom: "fit-width" | "fit-page" | number;
	/** page (0-based) shown first, set before the first paint (default 0) */
	initialPage: number;
	/**
	 * Where the first view starts: page points below the top of `initialPage`
	 * (default 0, the page top with a `pageGap` margin). See also
	 * `initialOffset` and `initialCamera`.
	 */
	initialTop: number;
	/**
	 * Restore a scroll position: css px from the top of the document at the
	 * initial zoom, like lector's `initialOffset` (pairs with
	 * `viewer.scrollState().top`). Wins over `initialPage`.
	 */
	initialOffset: number | null;
	/** exact restore of a saved `camera` event (doc points + zoom); wins over the other initial options */
	initialCamera: Camera | null;
	/**
	 * Where the first view opens, before the first paint; wins over
	 * `initialPage`/`initialTop`/`initialOffset`. With range loading, this
	 * page (and its neighbours) is fetched and drawn first.
	 * - `{ page, top? }`: points below the page top; `{ page, topFraction }`: that fraction of the page's height
	 * - `{ fraction }`: like `scrollToFraction` (0-1 of the scrollable height)
	 * - `{ page, rect, align?, units? }`: like `reveal` (a citation); `units: "fraction"` for a rect in 0-1 of the page
	 */
	initialTarget: InitialTarget | null;
	minZoom: number;
	maxZoom: number;
	/** dark mode: page white maps to `paper`, ink maps to `ink` */
	dark: boolean;
	paper: [number, number, number];
	ink: [number, number, number];
	/** camera flights (animated reveal/goto) jump instantly; set from prefers-reduced-motion */
	reducedMotion: boolean;
	/** how selected text is copied (lector's `copyOptions`); false leaves Cmd/Ctrl+C to the browser */
	copyOptions: false | SelectionTextOptions;
	/** canvas2d draws without WebGL (no GPU, software GL); auto tries WebGL2 first */
	compositor: CompositorKind | "auto";
	/** WebGL2 that fails to start here (the probe passed elsewhere, e.g. on the main thread) falls back to canvas2d */
	compositorFallback: boolean;
	/** canvas2d: keep the canvas in CPU memory, which draws without a GPU (`createViewer` sets it on software GL and after this page lost its GPU context) */
	cpu2d: boolean;
	/** canvas2d: draw at 1x while the zoom moves (sharp again once it settles) */
	motionResolution: boolean;
	/**
	 * canvas2d: no look-ahead tiles while the camera moves and no new sharp tiles mid-zoom; on a machine
	 * whose motion frames run late (`auto`) or always (`true`), draw and raster at 1x while moving too
	 */
	adaptive: AdaptiveMode;
}

/** Every option's default (hosts can read `pageGap`, colours, ... from here or `viewer.options`). */
export const defaultOptions: CoreOptions = {
	background: [0.93, 0.93, 0.94],
	pageGap: 12,
	selectionColor: [0.62, 0.78, 1, 1],
	selectionColorDark: [0.16, 0.31, 0.58, 1],
	highlightColor: [1, 0.9, 0.4, 1],
	gamma: 1.25,
	textureBudgetMB: 384,
	initialZoom: "fit-width",
	initialPage: 0,
	initialTop: 0,
	initialOffset: null,
	initialCamera: null,
	initialTarget: null,
	minZoom: 0.1,
	maxZoom: 24,
	dark: false,
	paper: [0.12, 0.12, 0.13],
	ink: [0.88, 0.88, 0.86],
	reducedMotion: false,
	copyOptions: {},
	compositor: "auto",
	motionResolution: true,
	adaptive: "auto",
	compositorFallback: true,
	cpu2d: false,
};

/** `units: "fraction"`: the rect is 0-1 of the page (its size is not known before the document opens) */
export type InitialTarget =
	| { page: number; top?: number; topFraction?: number }
	| { fraction: number }
	| { page: number; rect: Rect; align?: RevealAlign; units?: "points" | "fraction" };

export type PointerKind = "mouse" | "touch" | "pen";

/**
 * Why a flight did not land: `input` (wheel, gesture, pointer down or key on the
 * viewer), `command` (the host sent zoom/fit/scroll), `jump` (a newer
 * goto/reveal), `no-target` (the destination does not exist: no such page,
 * or a non-finite rect).
 */
export type FlightCause = "input" | "command" | "jump" | "no-target";

export type InputMsg =
	| { type: "resize"; w: number; h: number; dpr: number }
	| { type: "wheel"; x: number; y: number; dx: number; dy: number; ctrl: boolean; mode: number }
	| { type: "gesture"; phase: "start" | "change" | "end"; x: number; y: number; scale: number }
	| {
			type: "pointer";
			phase: "down" | "move" | "up" | "cancel";
			id: number;
			x: number;
			y: number;
			buttons: number;
			kind: PointerKind;
			clicks: number;
			shift: boolean;
			/** the browser's first active touch: no other finger is down */
			primary?: boolean;
	  }
	| { type: "key"; key: string; mod: boolean; shift: boolean }
	| { type: "leave" };

export interface Highlight {
	id: string;
	page: number;
	/** page points, top-left origin */
	rects: Rect[];
	color?: Color;
	/** fill (default), outline (2px border) or underline (2px bar at the rect's bottom) */
	style?: "fill" | "outline" | "underline";
	/** false: drawn but not hoverable/clickable (e.g. search hits) */
	interactive?: boolean;
}

/**
 * ripple: a copy of the highlight grows outward and fades (repeat-click / landing cue).
 * flash: the highlight itself blinks in and out (whole-page citations); it stays
 * hidden after the flash until it is removed.
 */
export type PulseKind = "ripple" | "flash";

/**
 * Where a revealed rect lands: its top at this fraction of the viewport height
 * ("auto" = 0.3, like a reading position), centred, or at the top edge.
 */
export type RevealAlign = "auto" | "center" | "start" | number;

export interface SearchHit {
	/** where the match starts: page, char index (as `rects`/`select` take) and length on that page */
	page: number;
	index: number;
	length: number;
	/** the match with some surrounding context */
	snippet: string;
	/** rects on `page` */
	rects: Rect[];
	/** [start, end) of the match within `snippet` (UTF-16 offsets), for highlighting it */
	snippetMatch: [number, number];
	/** 1 for exact matches, else 1 - edits/query length */
	score: number;
	/** an exact (folded) match, not a fuzzy one */
	exact: boolean;
	/** one part per page the match covers (two when it crosses a page break); the first is `page`/`index`/`length`/`rects` */
	parts: { page: number; index: number; length: number; rects: Rect[] }[];
}

/** Like @anaralabs/lector's `useSearch` results. */
export interface SearchResults {
	exactMatches: SearchHit[];
	/** best-first */
	fuzzyMatches: SearchHit[];
	hasMoreResults: boolean;
	/** pages searched so far (equals `pageCount` in the final result unless cancelled) */
	pagesSearched: number;
	pageCount: number;
	done: boolean;
}

export type Request =
	/** exact matches only, in document order (folding as SearchOptions; default limit 500) */
	| {
			type: "search";
			query: string;
			limit?: number;
			pages?: number[];
			matchDiacritics?: boolean;
			ignoreHyphenation?: boolean;
			/** also return fuzzy matches (after the exact ones, best first) */
			fuzzy?: { threshold?: number };
	  }
	/** exact + fuzzy matches; `progress` streams `search-progress` events with partial results */
	| ({ type: "search-results"; query: string; progress?: boolean } & SearchOptions)
	| { type: "outline" }
	/** the page's markup annotations, read once per page */
	| { type: "annotations"; page: number }
	/** figures, charts and tables on the page, detected once per page */
	| { type: "figures"; page: number }
	| { type: "page-text"; page: number }
	/** page text plus, per UTF-16 unit, the char index that `rects` takes */
	| { type: "page-text-map"; page: number }
	| { type: "rects"; page: number; from: number; to: number }
	/** lines of text with their boxes, for the hidden DOM text layer */
	| { type: "text-layer"; page: number }
	| { type: "thumbnail"; page: number; width: number }
	| { type: "viewport-snapshot"; maxWidth: number; mode?: "viewport" | "smart" }
	/** the document bytes with the form edits made so far */
	| { type: "save-document" };

export type Command =
	| { type: "zoom"; zoom: number; x?: number; y?: number }
	| { type: "fit-width" }
	/** zoom so the page in view fits whole, centred */
	| { type: "fit-page" }
	/** scroll so the viewport top is at `fraction` (0-1) of the scrollable height */
	| { type: "scroll-to"; fraction: number }
	/** workers read the document over the network (true) or have the whole file (false) */
	| { type: "remote"; on: boolean; fetchingWhole?: boolean }
	/** `flight`: id echoed in the `flight` event when the camera lands (or is interrupted) */
	| { type: "goto"; page: number; top?: number; animate?: boolean; flight?: number; offset?: number }
	/** cancel any active or queued camera flight (e.g. a newer jump is prefetching before dispatching) */
	| { type: "cancel-flight" }
	/**
	 * Bring `rect` (page points) into view: its top lands at `align` (default 0.3 of
	 * the viewport height), x only moves if it does not fit, and the zoom only drops
	 * if the rect is taller than 80% of the viewport. `ifNeeded`: no move when the
	 * rect is already fully visible.
	 */
	| { type: "reveal"; page: number; rect: Rect; animate?: boolean; align?: RevealAlign; ifNeeded?: boolean; flight?: number; offset?: number }
	/** animate highlights by id (see PulseKind) */
	| { type: "pulse"; ids: string[]; kind?: PulseKind; duration?: number }
	| { type: "request"; id: number; request: Request }
	/** stop a running request (searches); it answers with `{ error: "cancelled" }` */
	| { type: "cancel"; id: number }
	| { type: "select"; page: number; from: number; to: number }
	/** select across pages (e.g. restoring a saved `SelectionInfo.range`); null clears */
	| { type: "set-selection"; range: { start: TextPoint; end: TextPoint } | null }
	| { type: "highlights"; items: Highlight[] }
	| { type: "clear-selection" }
	/** pan by css px (e.g. the browser scrolled the hidden text layer to a find match) */
	| { type: "scroll-by"; dx: number; dy: number }
	/** select all text: the current page, or the whole document when that page is already selected (Cmd/Ctrl+A) */
	| { type: "select-all"; scope?: "page" | "document" | "auto" }
	/** retry opening an encrypted document with this password */
	| { type: "unlock"; password: string }
	| { type: "options"; options: Partial<CoreOptions> }
	/** keep base page bitmaps in a persistent cache under this document key (see the viewer's `tileCache` option) */
	| { type: "tile-cache"; key: string; budgetMB: number }
	/** a form field edit (applied in every raster worker; the edited tiles re-render) */
	| { type: "form"; op: FormOp };

/**
 * Frame statistics over the last ~500ms. A frame is "wanted" when something
 * asked for it: continuous motion (the previous frame asked for the next one)
 * or an input, tile or command after idle. Frame times are measured from the
 * moment a frame was wanted, so idle time between interactions never counts.
 */
export interface Stats {
	/** frames per second during continuous motion (0 when idle) */
	fps: number;
	/** 95th percentile interval between consecutive frames of continuous motion */
	p95FrameMs: number;
	/** slowest frame in the window, from wanted to drawn (uncapped) */
	worstFrameMs: number;
	/** frames drawn in the window */
	frames: number;
	/** frames drawn more than 33ms after they were wanted (one dropped vsync at 60Hz) */
	framesOver33: number;
	framesOver50: number;
	framesOver100: number;
	/** tile pixels uploaded to the GPU in the busiest frame of the window */
	uploadPeakBytes: number;
	avgCpuMs: number;
	tiles: number;
	textureMB: number;
	pendingJobs: number;
	avgTileMs: number;
	targetScale: number;
	workers: number;
	/** PDFium memory across raster workers (WASM heaps + block caches) */
	workerMB: number;
	/** PDFium WASM linear memory across raster workers */
	workerWasmMB?: number;
	/** block cache memory across raster workers */
	workerCacheMB?: number;
	compositor: CompositorKind;
	/** lowest device pixels per CSS pixel drawn in the window (below the DPR while the 2D compositor moves at low resolution) */
	rasterScale: number;
	/** the 2D compositor draws motion at low resolution on this machine (see `adaptive`) */
	adaptive: boolean;
}

export interface Camera {
	/** doc point at the viewport's top-left */
	x: number;
	y: number;
	zoom: number;
}

export interface SelectionInfo {
	/** selected text, as copied (see `copyOptions`) */
	text: string;
	/** start (inclusive) and end (exclusive) caret positions: persist these to restore the selection with `setSelection` */
	range: { start: TextPoint; end: TextPoint };
	/** per-page rects in page points (top-left origin) */
	pages: { page: number; rects: Rect[] }[];
	/** bounding box of the selection's last line, in viewport css px (for tooltips) */
	anchor: Rect | null;
	/** the unit a multi-click or long-press snaps to (absent for plain drags and programmatic selections) */
	unit?: SelectionUnit;
}

export type SelectionUnit = "word" | "sentence" | "paragraph";

export type Cursor = "default" | "text" | "pointer";

export type CoreEvent =
	/**
	 * the document opened: page sizes (points), their layout in doc space, and its metadata.
	 * `complete: false` (range loading): some sizes are estimates; `layout` events follow as they resolve.
	 */
	| { type: "ready"; pages: PageSize[]; layout: Rect[]; info: DocumentInfo; complete: boolean; timing?: OpenTiming }
	/** estimated page sizes resolved (range loading); the camera kept the content in view where it was */
	| { type: "layout"; pages: PageSize[]; layout: Rect[]; complete: boolean }
	/** the first page bitmap reached the screen (once per document) */
	| { type: "painted"; page: number; timing?: { firstTileAt: number; paintedAt: number; cacheHits: number; firstTileRasterMs?: number } }
	/** `fitWidth`: fit-width mode (kept for compatibility); `fit`: the sticky fit mode, if any */
	| { type: "view"; zoom: number; page: number; pageCount: number; fitWidth: boolean; fit: "width" | "page" | null }
	| { type: "camera"; camera: Camera; moving: boolean }
	| { type: "selection"; selection: SelectionInfo | null; final: boolean }
	| { type: "cursor"; cursor: Cursor }
	/** the canvas buffer now matches this css size (hosts size the element after this) */
	| { type: "resized"; w: number; h: number }
	| { type: "link"; url: string }
	| { type: "highlight-click"; id: string; screen: Rect }
	| { type: "highlight-hover"; id: string | null; screen: Rect | null }
	| { type: "click"; page: number; x: number; y: number }
	| { type: "response"; id: number; result: unknown }
	/** partial results of a `search-results` request with `progress` */
	| { type: "search-progress"; id: number; results: SearchResults }
	/** Cmd/Ctrl+F while the viewer has focus, with `interceptFind` on: open the host's search */
	| { type: "find" }
	/** the browser restored a lost WebGL context (after a `gpu`/`render` error); tiles are redrawing */
	| { type: "restored" }
	/** WebGL did not come back after a context loss: the host shell hands the core a fresh canvas (`swapCanvas`) */
	| { type: "need-canvas"; reason: "context-lost" }
	/** the core composites with `kind`: after a swap, or because WebGL2 would not start in this context */
	| { type: "compositor"; kind: CompositorKind; reason: "context-lost" | "unavailable" }
	/**
	 * An animated (or instant) reveal/goto finished. `landed: false` comes with a
	 * `cause` (see FlightCause). `coverage`: share of the landing view already
	 * covered by sharp tiles; `waitMs`: how long the flight waited for bitmaps
	 * (or for the view to get a size: a goto/reveal before `ready` or while the
	 * container is hidden waits, then lands instantly).
	 */
	| { type: "flight"; id: number; landed: boolean; cause?: FlightCause; coverage: number; waitMs: number; durationMs: number }
	| { type: "stats"; stats: Stats }
	/**
	 * The view became sharp after a load, zoom or jump: every visible page is drawn
	 * at the target scale. `ms` counts from document open (`load`), the last zoom step,
	 * or from the moment a jump landed.
	 */
	| { type: "sharp"; cause: "zoom" | "jump" | "load"; ms: number }
	/** emitted by the viewer once, right after the first `painted` */
	| { type: "load"; timings: LoadTimings }
	/** `code`/`phase` say what failed and when (see ErrorCode, ErrorPhase) */
	| { type: "error"; message: string; code: ErrorCode; phase: ErrorPhase; detail?: LoadFailureDetail; status?: number }
	/**
	 * PDFium could not render this page (0-based, `render`: it stays blank with a
	 * `.lector-page-failed` placeholder and has no text) or extract its text
	 * (`text`: it renders but cannot be selected or searched). Not fatal: the rest
	 * of the document keeps working.
	 */
	| { type: "page-failed"; page: number; code: ErrorCode; phase: "render" | "text"; message: string }
	/** viewer-internal: replace raster worker `index` with a fresh one and pass its port to `replaceRaster`, or terminate it (`retire`) */
	| { type: "raster-worker"; index: number; action: "restart" | "retire"; lowMemory: boolean; lastLane?: boolean }
	/** a page's form field widgets became known (AcroForm documents; pages with fields only) */
	| { type: "form-widgets"; page: number; widgets: FormWidget[] }
	/** an edit changed a field's value (`name` is the field's full name; every widget of it shows `value`) */
	| { type: "form-change"; name: string; value: string }
	/** the page shows its edited fields: no bitmap from before the edit is drawn any more */
	| { type: "form-painted"; page: number };

/** monotonic ms offset by this thread's timeOrigin; only subtract values taken on the same thread */
export const epochNow = () => performance.timeOrigin + performance.now();

/**
 * Computes `readyMs`, `firstTileMs`, and `firstPaintMs` without subtracting timestamps across
 * different threads' `performance.timeOrigin` clocks (worker `timeOrigin` can drift ±50 ms from
 * the main thread, producing negative or biased `firstPaintMs` / `firstTileMs`). Only the
 * intra-worker delta `paintedAt - firstTileAt` is read from `timing`.
 */
export function resolvePaintTimings(
	startedAt: number,
	readyAt: number,
	mainPaintedAt: number,
	timing?: { firstTileAt: number; paintedAt: number },
): { readyMs: number; firstTileMs: number; firstPaintMs: number } {
	const readyMs = Number.isFinite(readyAt - startedAt) ? Math.max(0, readyAt - startedAt) : 0;
	const firstPaintMs = Number.isFinite(mainPaintedAt - startedAt) ? Math.max(0, mainPaintedAt - startedAt) : 0;
	const rawDelta = timing ? timing.paintedAt - timing.firstTileAt : 0;
	const tileToPaintMs = Number.isFinite(rawDelta) ? Math.max(0, rawDelta) : 0;
	const firstTileMs = Math.max(0, firstPaintMs - tileToPaintMs);
	return { readyMs, firstTileMs, firstPaintMs };
}

/** Where the time to first paint went. Durations in ms; `readyMs` and later count from `createViewer`. */
export interface LoadTimings extends Partial<OpenTiming> {
	/** downloading the document before opening (with range loading: the probe and seeds, or the whole small file; 0 for in-memory sources) */
	fetchMs: number;
	fetchBytes: number;
	/** waiting for the shared pdfium.wasm compile (`preloadPdfium`) */
	wasmWaitMs: number;
	/** spawning the first raster worker until its script ran */
	workerBootMs: number;
	readyMs: number;
	/** the first tile bitmap was ready: rendered by PDFium, or read from the `tileCache` */
	firstTileMs: number;
	firstPaintMs: number;
	/** tiles served from the `tileCache` by the first paint (0 without one) */
	tileCacheHits: number;
	/** the document opened from range requests (`loadMode: "range"` or `"race"`) */
	rangeLoading: boolean;
	/** memory: ArrayBuffer source; download: one plain GET; whole: the range probe's response was read to the end (a small file, or a mid-size one that won the race); range: block reads; race: block reads while the probe kept downloading the whole file (mid-size files), seeding them */
	loadMode: "memory" | "download" | "whole" | "range" | "race";
	/** document size (0 when unknown) */
	fileKB: number;
	/** PDF requests before the first paint: probe, HEAD, seeds and the workers' range reads */
	requestsBeforePaint: number;
	/** PDF bytes downloaded before the first paint */
	kbBeforePaint: number;
	/** `createViewer` until the first PDF response headers (0 for in-memory sources) */
	ttfbMs: number;
	/** `getEngineSupport()` probe duration (0 when already cached) */
	supportProbeMs?: number;
	/** synchronous `new Blob([bytes])` wrap duration for in-memory sources */
	blobWrapMs?: number;
	/** spawning the compositor worker until its script ran (0 on main thread) */
	coreBootMs?: number;
	/** creating the compositor (WebGL2/2D context + shaders) */
	glInitMs?: number;
	/** worker-side PDFium raster duration of the first tile */
	firstTileRasterMs?: number;
}

/** frames later than this were suspended (hidden tab), not slow */
const SUSPENDED_MS = 2000;

interface Tile {
	key: string;
	page: number;
	scale: number;
	/** device-pixel rect within the page rendered at `scale` */
	x: number;
	y: number;
	w: number;
	h: number;
	tex: unknown;
	/** pixels have arrived from a worker and are waiting for upload */
	arrived: boolean;
	lastUsed: number;
	/** frame that last planned this tile (visible or look-ahead) */
	lastWanted: number;
	/** the worker failed to render it: not requested again */
	failed?: boolean;
	/** being read from the persistent cache */
	loading?: boolean;
	/** canvas2d bake signature (`""` for WebGL2); guards against drawing or uploading stale-tone tiles */
	bakeTag?: string;
	/** canvas2d: true when the tile pixels were baked by a worker (gamma + dark tone with photos untoned) */
	baked?: boolean;
}

interface PageRect {
	x: number;
	y: number;
	w: number;
	h: number;
}

const TILE = 512;
const BASE_MAX = 1024;
/** base bitmaps that took longer than this (ms) go to the persistent cache */
const CACHE_MIN_MS = 20;
/** cache writes wait until no frame has run for this long (ms) */
const CACHE_IDLE_MS = 400;
/** a page whose base bitmap is predicted slower than this gets a quick low-res preview first */
const PREVIEW_MS = 50;
/** preview scale = base scale / PREVIEW_DIV (1/16 of the pixels) */
const PREVIEW_DIV = 4;
const ZOOM_SETTLE_MS = 180;
/** WebGL2: a zoom fed by a steady stream of events (trackpad pinch) is over after this many of its slowest gaps, at least `ZOOM_SETTLE_MIN_MS` */
const ZOOM_SETTLE_GAPS = 3;
const ZOOM_SETTLE_MIN_MS = 80;
/** zoom steps closer than this are a held key; slower ones are clicks, each rendered exactly */
const ZOOM_STEP_REPEAT_MS = 100;
const CANVAS2D_BUDGET_MB = 256;
const UPLOAD_BUDGET_MS = 2.5;
/** after a jump nothing moves, so one long frame that sharpens the view beats several short ones */
const JUMP_UPLOAD_BUDGET_MS = 8;
/** at most this much texture memory is freed per frame below the hard budget */
const EVICT_STEP = 16 * 1024 * 1024;
const CLICK_SLOP = 4;
const AUTOSCROLL_EDGE = 48;
const LONG_PRESS_MS = 450;
const TOUCH_SLOP = 8;
/** handle knob radius and touch target, css px */
const HANDLE_R = 6;
const HANDLE_HIT = 32;
/** a flight waits this long at most for destination bitmaps before it starts */
const FLIGHT_WAIT_MS = 80;
/** pages per background `sizes` job (the worker answers early after a few ms) */
const SIZES_BATCH = 48;
/** jumps longer than this many viewports cut to one viewport short, then ease in */
const FLIGHT_TELEPORT = 3;
/** css px kept between a revealed rect and the viewport edge */
const REVEAL_MARGIN = 24;
const FADE_IN_MS = 150;
const RIPPLE_MS = 1000;
const FLASH_MS = 1200;

const easeOutCubic = (t: number) => 1 - (1 - t) ** 3;
/** Pixels that fill a w x h tile exactly: a shorter buffer throws in the 2D upload (RangeError), and any other size smears. */
const fitsTile = (pixels: Uint8Array | ImageBitmap, w: number, h: number) =>
	pixels instanceof Uint8Array ? pixels.byteLength === w * h * 4 : pixels.width === w && pixels.height === h;
const PAGE_EDGE: Color = [0, 0, 0, 0.12];
const WHITE: Color = [1, 1, 1, 1];

/** pdf-fullpage-pulse keyframes (opacity relative to the peak), eased between keys */
const FLASH_KEYS: [number, number][] = [
	[0, 0],
	[0.3, 1],
	[0.5, 0.34],
	[0.7, 0.86],
	[1, 0],
];
function flashCurve(t: number) {
	for (let i = 1; i < FLASH_KEYS.length; i++) {
		const [t1, v1] = FLASH_KEYS[i]!;
		if (t > t1) continue;
		const [t0, v0] = FLASH_KEYS[i - 1]!;
		const k = (t - t0) / (t1 - t0);
		return v0 + (v1 - v0) * k * k * (3 - 2 * k);
	}
	return 0;
}

type Fit = false | "width" | "page";

interface Flight {
	/** host id echoed in the `flight` event; 0 for internal jumps (links) */
	id: number;
	from: Camera;
	to: Camera;
	/** fit mode once landed */
	fit: Fit;
	requested: number;
	/** frame time the motion began; -1 while waiting for destination bitmaps */
	start: number;
	dur: number;
	/** recomputes the destination (after a resize) */
	retarget: () => { cam: Camera; fit: Fit } | null;
}

/** A goto/reveal asked for while the view cannot place a camera (not open yet, or 0 px wide/tall). */
interface PendingJump {
	id: number;
	requested: number;
	retarget: Flight["retarget"];
}

export class ViewerCore {
	private gl: Compositor;
	private pool: RasterPool;
	private opts: CoreOptions;

	// viewport (css px) and camera (doc points at viewport top-left)
	private vw = 0;
	private vh = 0;
	private dpr = 1;
	private cam = { x: 0, y: 0, zoom: 1 };
	private camReady = false;
	/** the last width with a measurable view: a hidden viewer keeps its camera for that size */
	private measuredW = 0;
	/** fit-width/fit-page is sticky across resizes until the user zooms by hand */
	private fitMode: Fit = false;

	private pages: PageSize[] = [];
	/** sizes not read yet (range loading): laid out as a neighbour's size, never rasterised */
	private estimated: boolean[] = [];
	private unknown = 0;
	/** page -> key of the `sizes` job that will read it */
	private sizesWanted = new Map<number, string>();
	private sizesPriority = new Map<string, number>();
	/** a `scroll-to` (or initial fraction) made with estimated sizes: re-applied as they resolve, until the reader moves */
	private pendingFraction: number | null = null;
	private layout: PageRect[] = [];
	private docW = 0;
	private docH = 0;

	private tiles = new Map<string, Tile>();
	private tilesByPage = new Map<number, Set<Tile>>();
	/** tiles with !tex && !arrived && !failed && !loading, so plan() cleans up in O(placeholders) instead of O(all tiles) */
	private placeholders = new Set<Tile>();
	private arrived: { tile: Tile; pixels: Uint8Array | ImageBitmap; baked?: boolean }[] = [];
	private cache: TileCache | null = null;
	private targetScale = 1;
	private lastZoomChange = -1e9;
	/** the last zoom is already where it will stay (a single step, or a pinch whose fingers lifted): render it exactly now */
	private zoomLanded = false;
	/** a two-finger touch pinch happened during the current touch interaction; land when the last finger lifts */
	private pinchSettling = false;
	private lastZoomStep = -1e9;
	/** longest gap between this zoom's events so far; 0 until its second one */
	private zoomGap = 0;
	private lastMoveAt = -1e9;
	private scrollDir = 0;
	private movedCam: Camera = { x: 0, y: 0, zoom: 0 };
	private moveTimer: ReturnType<typeof setTimeout> | null = null;
	private hidden = false;
	private hiddenTimer: ReturnType<typeof setTimeout> | null = null;
	private recycleTimer: ReturnType<typeof setTimeout> | null = null;
	private lastRecycleAt = -1e9;
	private lastPoolActivityAt = -1e9;
	private static readonly WASM_RECYCLE_BYTES = 256 * 1024 * 1024;
	private static readonly WASM_RECYCLE_LOW_BYTES = 144 * 1024 * 1024;
	private static readonly WASM_WORKER_FLOOR_BYTES = 96 * 1024 * 1024;
	private static readonly WASM_WORKER_FLOOR_LOW_BYTES = 64 * 1024 * 1024;
	private static readonly WASM_ACTIVE_MULT = 1.25;
	private static readonly RECYCLE_IDLE_MS = 3_000;
	private static readonly RECYCLE_COOLDOWN_MS = 2_000;
	private motion!: MotionPolicy;
	private minDrawnDpr = Infinity;
	private settleTimer: ReturnType<typeof setTimeout> | null = null;

	private texts = new Map<number, PageText>();
	/** page ranges currently being loaded for selection, pinned against text LRU eviction */
	private pinnedTextRanges = new Set<{ gen: number; lo: number; hi: number }>();
	/** page -> priority of its queued text job */
	private textPending = new Map<number, number>();
	/** raster image boxes per page (l, t, r, b in points), kept in original colours in dark mode */
	private images = new Map<number, Float32Array>();
	private imagesLoaded = new Set<number>();
	private imagesPending = new Set<number>();
	private links = new Map<number, Link[]>();
	private widgets = new Map<number, FormWidget[]>();
	/** pages whose link annotations and AcroForm widgets have been extracted (offscreen search skips them with `meta: false`) */
	private metaLoaded = new Set<number>();
	/** edited regions: tiles over them are keyed by edit version, so they re-render */
	private dirt = new FormDirt();
	/** values form edits set, by field name (applied to widgets read later) */
	private fieldValues = new Map<string, string>();
	/** pages with an edit whose re-rendered bitmaps have not all been drawn yet */
	private settling = new Set<number>();
	private textWaiters = new Map<number, (() => void)[]>();

	// selection
	private selAnchor: [TextPoint, TextPoint] | null = null;
	private selRange: [TextPoint, TextPoint] | null = null;
	private selUnit: "char" | SelectionUnit = "char";
	/** set by unit gestures (multi-click, long-press, handles): drags keep to this column */
	private selFlow: { page: number; column: number } | null = null;
	/**
	 * Bumped by every selection change: programmatic selections that wait for
	 * text give up if the selection changed meanwhile (newer intent wins).
	 */
	private selGen = 0;
	private selRects: { page: number; rects: Rect[] }[] = [];
	private dragging = false;
	private pointer = { x: 0, y: 0 };
	private downAt: { x: number; y: number } | null = null;
	/** a mouse press on a page whose text had not arrived: anchored once it does (doc points) */
	private pendingPress: {
		page: number;
		x: number;
		y: number;
		clicks: number;
		shift: boolean;
		gen: number;
		release: { x: number; y: number } | null;
		/** the anchor is set; only the release point's page was still loading */
		anchored?: boolean;
	} | null = null;
	private cursor: Cursor = "default";
	private hovered: string | null = null;

	private highlights: Highlight[] = [];
	private highlightsByPage = new Map<number, Highlight[]>();
	/** when each highlight id first appeared (for the fade-in) */
	private born = new Map<string, number>();
	private pulses = new Map<string, { kind: PulseKind; start: number; dur: number }>();

	private flight: Flight | null = null;
	private pending: PendingJump | null = null;
	/** tiles a flight needs at its destination: eviction never drops these */
	private pinned = new Set<string>();

	// touch
	private touches = new Map<number, { x: number; y: number }>();
	private pinch: { dist: number; zoom: number; cx: number; cy: number } | null = null;
	private velocity = { x: 0, y: 0 };
	private samples: { t: number; x: number; y: number }[] = [];
	private gestureZoom: number | null = null;
	private press: { x: number; y: number; t: number; timer: ReturnType<typeof setTimeout> | null; waitingText?: number } | null = null;
	/** a finger is extending the selection (after a long-press or on a handle) */
	private touchSelect = false;
	/** finger -> hit-test point offset while dragging a handle */
	private grab = { dx: 0, dy: 0 };
	/** draw drag handles (the selection was made by touch) */
	private handles = false;

	// frame loop
	private dirty = false;
	private scheduled = false;
	private lastFrame = 0;
	private animating = false;
	private frameTimes: number[] = [];
	private cpuTimes: number[] = [];
	private tileMs: number[] = [];
	/** benches only (`debugProbe`): every finished tile job since the last probe */
	private tileLog: { page: number; base: boolean; ms: number; waitMs: number }[] = [];
	private lastStats = 0;
	private inFrame = false;
	private frameEnd = 0;
	/** when the scheduled frame was first wanted; the previous frame's start for continuous motion */
	private wantedAt = 0;
	private windowFrames = 0;
	private worstFrame = 0;
	private over33 = 0;
	private over50 = 0;
	private over100 = 0;
	private uploadPeak = 0;
	private uploadPacer: UploadPacer;
	private firstTileAt = 0;
	private firstTileRasterMs = 0;
	private eagerKey: string | null = null;
	private cacheHits = 0;
	private sharpWait: { cause: "zoom" | "jump" | "load"; since: number } | null = null;
	private lastView: { zoom: number; page: number; fit: Fit } = { zoom: 0, page: -1, fit: false };

	private emit: (e: CoreEvent) => void;
	private raf: (cb: (t: number) => void) => void;
	private software: boolean;

	constructor(
		canvas: HTMLCanvasElement | OffscreenCanvas,
		ports: MessagePort[],
		emit: (e: CoreEvent) => void,
		raf: (cb: (t: number) => void) => void,
		options: Partial<CoreOptions> = {},
		/** no GPU behind the browser (software GL or no WebGL2): `adaptive: "auto"` starts at low-resolution motion */
		software = false,
		/** an already-warmed WebGL2/2D compositor to adopt instead of creating a new GPU context */
		existingCompositor?: Compositor | null,
	) {
		this.emit = emit;
		this.raf = raf;
		this.software = software;
		this.opts = { ...defaultOptions, ...options };
		this.motion = new MotionPolicy(this.opts.adaptive, software);
		this.uploadPacer = new UploadPacer({ mainThread: typeof document !== "undefined" });
		const tilePoolMax = defaultTilePoolMax(this.opts.textureBudgetMB);
		if (existingCompositor && !existingCompositor.lost) {
			existingCompositor.setTilePoolMax?.(tilePoolMax);
			existingCompositor.resetState();
			this.gl = existingCompositor;
		} else {
			existingCompositor?.dispose();
			this.gl = createCompositor(canvas, this.opts.compositor, this.opts.compositorFallback, tilePoolMax, this.opts.cpu2d);
		}
		this.syncTone();
		this.pool = new RasterPool(ports);
		this.pool.onOpened = (pageCount, sizes, info, timing, eager) => this.opened(pageCount, sizes, info, timing, eager);
		this.pool.onEagerTile = (res) => this.onEagerTile(res);
		this.pool.onError = (message, code, phase, detail) => this.emit({ type: "error", message, code, phase, ...(detail && { detail }) });
		this.pool.onPageFailed = (page, failure) => this.emit({ type: "page-failed", page, ...failure });
		this.pool.onRestart = (index, lowMemory, lastLane) => this.emit({ type: "raster-worker", index, action: "restart", lowMemory, lastLane });
		this.pool.onRetire = (index) => this.emit({ type: "raster-worker", index, action: "retire", lowMemory: false });
		this.pool.onIdle = () => this.scheduleRecycle();
		this.pool.onMemoryCheck = () => this.maybeRecycleActive();
		this.bindCompositor();
		if (this.opts.compositor !== "auto" && this.gl.kind !== this.opts.compositor) queueMicrotask(() => this.emit({ type: "compositor", kind: this.gl.kind, reason: "unavailable" }));
	}

	private recovery = new ContextRecovery((e) => this.emit(e));

	private bindCompositor() {
		this.recovery.watch(this.gl, () => this.contextRestored());
	}

	/** Continues on a fresh canvas with a CPU-backed 2D compositor; tiles are fetched again. Never throws: a canvas that cannot draw asks for another, then errors. */
	swapCanvas(canvas: HTMLCanvasElement | OffscreenCanvas) {
		if (this.disposed) return;
		const next = this.recovery.swap(canvas, (c) => new Canvas2DCompositor(c, true));
		if (!next) return;
		const prev = this.gl;
		for (const { pixels } of this.arrived) this.release(pixels, true);
		this.arrived = [];
		for (const tile of this.tiles.values()) {
			if (tile.tex && prev.kind === "canvas2d") prev.free(tile.tex, tile.w, tile.h);
			tile.tex = null;
			tile.arrived = false;
		}
		this.tiles.clear();
		this.tilesByPage.clear();
		this.placeholders.clear();
		this.pool.retain(new Set());
		prev.onLost = () => {};
		prev.onRestored = () => {};
		try {
			prev.dispose();
		} catch {
			// A broken GPU context's teardown must never abort the Canvas 2D switch.
		}
		this.gl = next;
		this.syncTone();
		this.bindCompositor();
		this.drawnDpr = this.dpr;
		this.gl.resize(Math.round(this.vw * this.dpr), Math.round(this.vh * this.dpr));
		this.dirty = true;
		this.requestFrame();
		this.emit({ type: "compositor", kind: "canvas2d", reason: "context-lost" });
	}

	/** The page was hidden or shown: a lost canvas is only replaced while visible, offscreen memory is shed after 15s hidden, and returning repaints in case the compositor reclaimed the drawing buffer. */
	setHidden(hidden: boolean) {
		const wasHidden = this.hidden;
		this.hidden = hidden;
		this.recovery.setHidden(hidden);
		if (this.hiddenTimer) {
			clearTimeout(this.hiddenTimer);
			this.hiddenTimer = null;
		}
		if (hidden && !this.disposed) {
			this.hiddenTimer = setTimeout(() => {
				this.hiddenTimer = null;
				if (!this.disposed) this.shedHiddenMemory();
			}, 15_000);
		} else if (!hidden && wasHidden && !this.disposed && !this.gl.lost) {
			this.requestFrame();
		}
	}

	private wasmRecycleThreshold() {
		return this.opts.textureBudgetMB <= 128 ? ViewerCore.WASM_RECYCLE_LOW_BYTES : ViewerCore.WASM_RECYCLE_BYTES;
	}

	private wasmWorkerFloor() {
		return this.opts.textureBudgetMB <= 128 ? ViewerCore.WASM_WORKER_FLOOR_LOW_BYTES : ViewerCore.WASM_WORKER_FLOOR_BYTES;
	}

	private maybeRecycleActive() {
		const now = performance.now();
		this.lastPoolActivityAt = Math.max(this.lastPoolActivityAt, now);
		if (this.recycleTimer) {
			clearTimeout(this.recycleTimer);
			this.recycleTimer = null;
		}
		if (this.disposed || !this.painted || this.flight) return;
		if (this.pool.affinity && this.sharpWait !== null) return;
		const activeThreshold = Math.round(this.wasmRecycleThreshold() * ViewerCore.WASM_ACTIVE_MULT);
		if (this.pool.wasmHeapBytes <= activeThreshold) return;
		if (now - this.lastRecycleAt < ViewerCore.RECYCLE_COOLDOWN_MS) return;
		const visible = new Set(this.canAim() ? this.pagesIn(this.viewRect()) : []);
		if (this.pool.recycleBloated(activeThreshold, visible, false, this.wasmWorkerFloor(), false)) {
			this.lastRecycleAt = now;
		}
	}

	private scheduleRecycle(delayMs = ViewerCore.RECYCLE_IDLE_MS, resetActivity = true) {
		if (this.recycleTimer) {
			clearTimeout(this.recycleTimer);
			this.recycleTimer = null;
		}
		if (this.disposed || !this.painted) return;
		const threshold = this.wasmRecycleThreshold();
		if (this.pool.wasmHeapBytes <= threshold) return;
		if (resetActivity) this.lastPoolActivityAt = Math.max(this.lastPoolActivityAt, performance.now());
		this.recycleTimer = setTimeout(() => {
			this.recycleTimer = null;
			if (this.disposed || !this.painted || this.pool.pending > 0) return;
			if (this.animating) {
				this.scheduleRecycle(ViewerCore.RECYCLE_IDLE_MS, false);
				return;
			}
			const idleFor = performance.now() - Math.max(this.lastPoolActivityAt, this.lastMoveAt, this.lastZoomChange);
			if (idleFor < ViewerCore.RECYCLE_IDLE_MS - 1) {
				this.scheduleRecycle(Math.ceil(ViewerCore.RECYCLE_IDLE_MS - idleFor), false);
				return;
			}
			const visible = new Set(this.canAim() ? this.pagesIn(this.viewRect()) : []);
			const recycled = this.pool.recycleBloated(threshold, visible, false, this.wasmWorkerFloor(), true);
			if (recycled) {
				this.lastRecycleAt = performance.now();
				if (this.pool.wasmHeapBytes > threshold) this.scheduleRecycle();
			}
		}, delayMs);
	}

	private shedHiddenMemory() {
		const visible = new Set(this.canAim() ? this.pagesIn(this.viewRect()) : []);
		for (const tile of [...this.tiles.values()]) {
			if (tile.tex && !visible.has(tile.page)) this.dropTile(tile);
		}
		this.gl.trim?.();
		for (const [page, text] of this.texts) {
			if (!visible.has(page)) text.trimDerived();
		}
		for (const p of [...this.images.keys()]) {
			if (!visible.has(p)) {
				this.images.delete(p);
				this.imagesLoaded.delete(p);
			}
		}
		this.searchTexts.clear();
		this.searchTextBytes = 0;
		this.thumbCache.clear();
		this.pool.trim();
		const threshold = this.wasmRecycleThreshold();
		const floor = this.wasmWorkerFloor();
		while (this.pool.recycleBloated(threshold, visible, true, floor)) {
			// Recycle every eligible idle bloated worker when the tab is hidden.
		}
	}

	/** The fresh raster worker's port for a `raster-worker` restart. */
	replaceRaster(index: number, port: MessagePort) {
		if (this.disposed) {
			port.close();
			return;
		}
		this.pool.replace(index, port);
	}

	/** The host could not make a fresh canvas for `need-canvas`. */
	canvasFailed(reason: string) {
		if (!this.disposed) this.recovery.fail(reason);
	}

	private disposed = false;

	/**
	 * Stops the frame loop and timers, closes the worker ports and frees GPU
	 * resources. When `keepCompositor` is true, detaches and returns the live
	 * WebGL2 compositor (shrunk to 1x1 with textures freed) for reuse by the next
	 * viewer on the same canvas instead of losing the GPU context.
	 */
	dispose(keepCompositor = false): Compositor | null {
		if (this.disposed) return null;
		this.disposed = true;
		this.flight = null;
		this.pending = null;
		this.dragging = false;
		this.velocity = { x: 0, y: 0 };
		for (const timer of [this.settleTimer, this.moveTimer, this.hiddenTimer, this.recycleTimer, this.idleTimer, this.cacheTimer, this.press?.timer]) if (timer) clearTimeout(timer);
		this.settleTimer = this.moveTimer = this.hiddenTimer = this.recycleTimer = this.idleTimer = this.cacheTimer = null;
		this.press = null;
		this.recovery.dispose();
		this.cache?.dispose();
		this.cache = null;
		for (const fn of this.localWaiters.splice(0)) fn();
		this.pool.dispose();
		for (const tile of this.tiles.values()) if (tile.tex) this.gl.free(tile.tex, tile.w, tile.h);
		this.tiles.clear();
		this.tilesByPage.clear();
		this.thumbCache.clear();
		this.placeholders.clear();
		for (const { pixels } of this.arrived) this.release(pixels, true);
		this.arrived = [];
		this.texts.clear();
		this.searchTexts.clear();
		this.searchTextBytes = 0;
		this.pinnedTextRanges.clear();
		this.images.clear();
		this.imagesLoaded.clear();
		this.imagesPending.clear();
		this.metaLoaded.clear();
		this.highlightsByPage.clear();
		this.textWaiters.clear();
		this.annotations.clear();
		this.figures.clear();
		let kept: Compositor | null = null;
		if (keepCompositor && this.gl.kind === "webgl2" && this.gl.park?.()) {
			kept = this.gl;
		} else {
			this.gl.dispose();
		}
		this.emit = () => {};
		return kept;
	}

	/** Every texture died with the old context: tiles are fetched again; pixels waiting for upload are kept. */
	private contextRestored() {
		if (this.disposed) return;
		for (const tile of this.tiles.values()) {
			if (tile.tex) {
				if (this.gl.kind === "canvas2d") this.gl.free(tile.tex, tile.w, tile.h);
				tile.tex = null;
				if (!tile.arrived && !tile.failed && !tile.loading) this.placeholders.add(tile);
			}
		}
		this.requestFrame();
		this.emit({ type: "restored" });
	}

	// ---------------------------------------------------------------- setup

	private opened(pageCount: number, entries: SizeEntry[], info: DocumentInfo, timing?: OpenTiming, eager?: EagerTileInfo) {
		const known: (PageSize | null)[] = new Array(pageCount).fill(null);
		for (const [i, w, h] of entries) if (i >= 0 && i < pageCount) known[i] = { w, h };
		const { sizes, estimated } = estimateSizes(known);
		this.pages = sizes;
		this.estimated = estimated;
		this.unknown = estimated.filter(Boolean).length;
		this.relayout();
		this.emit({ type: "ready", pages: this.pages.map((p) => ({ ...p })), layout: this.layout.map((r) => ({ ...r })), info, complete: this.unknown === 0, timing });
		if (pageCount === 0) {
			if (!this.painted) {
				this.painted = true;
				const now = epochNow();
				this.emit({ type: "painted", page: 0, timing: { firstTileAt: now, paintedAt: now, cacheHits: 0, firstTileRasterMs: 0 } });
			}
			return;
		}
		if (eager && !this.dirt.edited(eager.page) && eager.baked === (this.gl.kind === "canvas2d") && eager.bakeTag === this.bakeTag() && eager.page >= 0 && eager.page < this.pages.length && !this.estimated[eager.page]) {
			const key = this.tileKey(eager.page, eager.scale, 0, 0);
			if (!this.tiles.has(key)) {
				const tile: Tile = { key, page: eager.page, scale: eager.scale, x: 0, y: 0, w: eager.w, h: eager.h, tex: null, arrived: false, loading: !this.cache, lastUsed: 0, lastWanted: this.frameId, bakeTag: this.bakeTag() };
				this.tiles.set(key, tile);
				if (this.cache) this.placeholders.add(tile);
				let set = this.tilesByPage.get(eager.page);
				if (!set) this.tilesByPage.set(eager.page, (set = new Set()));
				set.add(tile);
				this.eagerKey = key;
			}
		}
		this.sharpWait = { cause: "load", since: performance.now() };
		this.initCamera();
		// Plan immediately on open instead of waiting one rAF (8-16ms) before dispatching initial tiles.
		if (this.canAim() && !this.gl.lost) this.plan(performance.now());
		this.requestFrame();
	}

	private onEagerTile(res: EagerTileResult) {
		const key = this.eagerKey;
		this.eagerKey = null;
		const pixels = res.bitmap ?? (res.buf ? new Uint8Array(res.buf) : null);
		if (
			this.disposed ||
			res.failed ||
			!pixels ||
			!fitsTile(pixels, res.w, res.h) ||
			res.page < 0 ||
			res.page >= this.pages.length ||
			this.estimated[res.page] ||
			this.dirt.edited(res.page) ||
			!!res.baked !== (this.gl.kind === "canvas2d") ||
			(res.bakeTag ?? "") !== this.bakeTag()
		) {
			if (pixels) this.release(pixels, true);
			if (key) {
				const tile = this.tiles.get(key);
				if (tile) {
					tile.loading = false;
					if (!tile.tex && !tile.arrived && !tile.failed) this.placeholders.add(tile);
				}
			}
			if (!this.disposed) this.requestFrame();
			return;
		}
		const targetKey = key ?? this.tileKey(res.page, res.scale, 0, 0);
		let tile = this.tiles.get(targetKey);
		if (!tile) {
			tile = { key: targetKey, page: res.page, scale: res.scale, x: 0, y: 0, w: res.w, h: res.h, tex: null, arrived: false, lastUsed: 0, lastWanted: this.frameId, bakeTag: this.bakeTag() };
			this.tiles.set(targetKey, tile);
			let set = this.tilesByPage.get(res.page);
			if (!set) this.tilesByPage.set(res.page, (set = new Set()));
			set.add(tile);
		}
		tile.loading = false;
		this.placeholders.delete(tile);
		if (tile.tex || tile.arrived || tile.w !== res.w || tile.h !== res.h) {
			this.release(pixels, true);
			// A tile of another size under this key renders on its own.
			if (!tile.tex && !tile.arrived && !tile.failed) {
				this.placeholders.add(tile);
				this.requestFrame();
			}
			return;
		}
		this.tileMs.push(res.ms);
		const visible = this.canAim() && this.pagesIn(this.viewRect()).includes(res.page);
		if (visible && !this.firstTileAt) {
			this.firstTileAt = epochNow();
			this.firstTileRasterMs ||= res.ms;
		}
		if (this.tileLog.length < 5000) this.tileLog.push({ page: res.page, base: true, ms: res.ms, waitMs: res.ms });
		if (!res.degraded) this.maybeCacheTile(res.page, res.scale, res.w, res.h, pixels, res.ms, !!res.baked, res.bakeTag ?? "");
		tile.arrived = true;
		if (res.bitmap && res.baked) this.gl.warm?.(res.bitmap);
		this.arrived.push({ tile, pixels, baked: !!res.baked });
		if (visible) this.paintNow();
		else this.requestFrame();
	}

	private relayout() {
		const { rects, docW, docH } = buildLayout(this.pages, this.opts.pageGap);
		this.layout = rects;
		this.docW = docW;
		this.docH = docH;
	}

	/** Real sizes replace estimates; what is on screen stays where it is. */
	private applySizes(entries: SizeEntry[]) {
		let changed = false;
		const resolved: number[] = [];
		for (const [i, w, h] of entries) {
			this.sizesWanted.delete(i);
			if (!this.estimated[i]) continue;
			this.estimated[i] = false;
			this.unknown--;
			resolved.push(i);
			const p = this.pages[i]!;
			if (p.w !== w || p.h !== h) changed = true;
			this.pages[i] = { w, h };
		}
		queueMicrotask(() => {
			for (const i of resolved) {
				for (const fn of this.sizeWaiters.get(i) ?? []) fn();
				this.sizeWaiters.delete(i);
			}
		});
		// Estimated pages after a resolved one take its size: the next real size is more likely that than the old guess.
		if (changed) {
			let last: PageSize | null = null;
			for (let i = 0; i < this.pages.length; i++) {
				if (!this.estimated[i]) last = this.pages[i]!;
				else if (last) this.pages[i] = last;
			}
		}
		if (!changed && this.unknown > 0) {
			// Same layout, but these pages may be drawn now.
			if (resolved.length) this.requestFrame();
			return;
		}
		const before = this.layout;
		this.relayout();
		if (changed && this.camReady) {
			const viewH = this.vh / this.cam.zoom;
			if (this.pendingFraction !== null) this.cam.y = this.pendingFraction * Math.max(0, this.docH - viewH);
			else this.cam.y = anchoredY(before, this.layout, this.cam.y, viewH);
			const f = this.flight;
			if (f) {
				f.from = { ...f.from, y: anchoredY(before, this.layout, f.from.y, this.vh / f.from.zoom) };
				const next = f.retarget();
				if (next) {
					f.to = next.cam;
					f.fit = next.fit;
				}
			}
			this.clampCamera();
		}
		if (this.unknown === 0) this.pendingFraction = null;
		this.emit({ type: "layout", pages: this.pages.map((p) => ({ ...p })), layout: this.layout.map((r) => ({ ...r })), complete: this.unknown === 0 });
		this.requestFrame();
	}

	/** Asks for real sizes: pages in view first, then the rest in the background, nearest first. */
	private requestSizes(pages: number[], priority: number) {
		const want: number[] = [];
		for (const p of pages) {
			if (!this.estimated[p]) continue;
			const queued = this.sizesWanted.get(p);
			// Already in a job: make that job as urgent as this ask.
			if (queued && priority < (this.sizesPriority.get(queued) ?? 0)) {
				this.sizesPriority.set(queued, priority);
				this.pool.request(queued, priority, { t: "sizes", page: -1, pages: [] }, () => {});
			} else if (!queued) want.push(p);
		}
		if (!want.length) return;
		const key = `sizes:${want[0]}`;
		for (const p of want) this.sizesWanted.set(p, key);
		this.sizesPriority.set(key, priority);
		this.pool.request(key, priority, { t: "sizes", page: -1, pages: want }, (res) => {
			this.sizesPriority.delete(key);
			for (const p of want) this.sizesWanted.delete(p);
			const sizes = res.t === "sizes" ? (res as SizesResult).sizes : [];
			this.applySizes(sizes);
			// The worker stopped early: pages in view ask again on the next frame.
			if (sizes.length < want.length) this.requestFrame();
			this.backgroundSizes(this.currentPage());
			this.pool.pump();
		});
	}

	private sizeWaiters = new Map<number, (() => void)[]>();

	private knownSize(page: number): Promise<void> {
		if (!this.estimated[page]) return Promise.resolve();
		return new Promise((resolve) => {
			const list = this.sizeWaiters.get(page) ?? [];
			list.push(resolve);
			this.sizeWaiters.set(page, list);
			this.requestSizes([page], 300);
			this.pool.pump();
		});
	}

	private backgroundSizes(center: number, priority = 700) {
		// Background reads wait for the first paint (and local bytes in range mode, unless a
		// scroll-to fraction is waiting on exact doc height: scattered /Page dicts would
		// otherwise crawl most of the file over synchronous Range XHRs).
		if (this.unknown === 0) return;
		if (priority === 700 && (this.sizesWanted.size > 0 || !this.painted || (this.pool.affinity && this.pendingFraction === null))) return;
		const out: number[] = [];
		for (let d = 0; out.length < SIZES_BATCH && d < this.pages.length; d++) {
			if (this.estimated[center + d] && !this.sizesWanted.has(center + d)) out.push(center + d);
			if (d > 0 && this.estimated[center - d] && !this.sizesWanted.has(center - d)) out.push(center - d);
		}
		this.requestSizes(out, priority);
	}

	/** The camera can be aimed: the document is laid out and the view has a size. */
	private canAim() {
		return this.camReady && this.vw > 0 && this.vh > 0;
	}

	private initCamera() {
		if (this.camReady || this.vw === 0 || this.vh === 0 || this.pages.length === 0) return;
		this.camReady = true;
		const o = this.opts;
		const initial = o.initialZoom;
		this.fitMode = initial === "fit-width" ? "width" : initial === "fit-page" ? "page" : false;
		const t = o.initialTarget;
		const wanted = t && "page" in t ? t.page : o.initialPage;
		const page = Math.max(0, Math.min(this.pages.length - 1, Math.floor(wanted) || 0));
		if (o.initialCamera) {
			this.fitMode = false;
			this.cam = { ...o.initialCamera, zoom: this.clampZoom(o.initialCamera.zoom) };
		} else {
			this.cam.zoom = this.clampZoom(this.fitMode ? this.fitZoom(this.fitMode, page) : (initial as number));
			const zoom = this.cam.zoom;
			const r = this.layout[page]!;
			if (t && "rect" in t) {
				const rect = t.units === "fraction" ? { x: t.rect.x * r.w, y: t.rect.y * r.h, w: t.rect.w * r.w, h: t.rect.h * r.h } : t.rect;
				const target = this.revealTarget(page, rect, t.align ?? "auto");
				if (target) {
					this.cam = target.cam;
					this.fitMode = target.fit;
				}
			} else if (t && "fraction" in t && Number.isFinite(t.fraction)) {
				const fraction = Math.max(0, Math.min(1, t.fraction));
				this.cam.y = fraction * Math.max(0, this.docH - this.vh / zoom);
				if (this.unknown > 0) this.pendingFraction = fraction;
			} else if (t && "page" in t) {
				const top = t.topFraction !== undefined && Number.isFinite(t.topFraction) ? t.topFraction * r.h : Number.isFinite(t.top) ? t.top! : 0;
				if (this.fitMode === "page" && !top) this.cam = this.fitPageCam(page, zoom);
				else this.cam.y = r.y + top - Math.min(this.opts.pageGap, this.vh / zoom / 4);
			} else if (o.initialOffset != null) this.cam.y = o.initialOffset / zoom;
			else if (this.fitMode === "page") this.cam = this.fitPageCam(page, zoom);
			else this.cam.y = r.y + o.initialTop - Math.min(this.opts.pageGap, this.vh / zoom / 4);
		}
		this.clampCamera();
		this.landPending();
	}

	/** Camera that centres `page` at `zoom`. */
	private fitPageCam(page: number, zoom: number): Camera {
		const r = this.layout[page]!;
		return { x: r.x + r.w / 2 - this.vw / 2 / zoom, y: r.y + r.h / 2 - this.vh / 2 / zoom, zoom };
	}

	// ---------------------------------------------------------------- camera

	/** Zoom for a fit mode: the widest page fits the width, or `page` fits whole (with the 16px margins). */
	private fitZoom(kind: "width" | "page" = "width", page = this.currentPage()) {
		const width = Math.min((this.vw - 32) / this.docW, 2);
		if (kind === "width") return width;
		const r = this.layout[page];
		if (!r) return width;
		return Math.min((this.vw - 32) / r.w, (this.vh - 2 * this.opts.pageGap) / r.h);
	}

	/** The page at the viewport's vertical centre. */
	private currentPage() {
		const v = this.viewRect();
		return this.layout.length ? this.pageAtDocY((v.y0 + v.y1) / 2) : 0;
	}

	private clampZoom(z: number) {
		return Math.min(this.opts.maxZoom, Math.max(this.opts.minZoom, z));
	}

	private clampCamera() {
		this.clampCam(this.cam);
	}

	private clampCam(cam: Camera) {
		const { zoom } = cam;
		const viewW = this.vw / zoom;
		const viewH = this.vh / zoom;
		const margin = 16 / zoom;
		if (this.docW + margin * 2 <= viewW) cam.x = -viewW / 2;
		else cam.x = Math.min(Math.max(cam.x, -this.docW / 2 - margin), this.docW / 2 + margin - viewW);
		if (this.docH <= viewH) cam.y = (this.docH - viewH) / 2;
		else cam.y = Math.min(Math.max(cam.y, 0), this.docH - viewH);
		return cam;
	}

	// ---------------------------------------------------------------- flights

	/** Camera that shows `rect` on `page` (see the `reveal` command). */
	private revealTarget(page: number, rect: Rect, align: RevealAlign = "auto", ifNeeded = false, offset = 0): { cam: Camera; fit: Fit } | null {
		const r = this.layout[page];
		if (!r) return null;
		if (![rect.x, rect.y, rect.w, rect.h, offset].every(Number.isFinite)) return null;
		const m = REVEAL_MARGIN;
		const cur = this.cam;
		const dx0 = r.x + rect.x;
		const dy0 = r.y + rect.y;
		if (ifNeeded) {
			const v = this.viewRect();
			const mz = m / cur.zoom;
			if (dx0 >= v.x0 && dx0 + rect.w <= v.x1 && dy0 >= v.y0 + mz && dy0 + rect.h <= v.y1 - mz) return { cam: { ...cur }, fit: this.fitMode };
		}
		// Zoom out only when the rect cannot be read whole. Fit-page starts from
		// the zoom that fits the destination page.
		const base = this.fitMode === "page" ? this.clampZoom(this.fitZoom("page", page)) : cur.zoom;
		let zoom = base;
		if (rect.h * zoom > this.vh * 0.8) zoom = (this.vh * 0.8) / rect.h;
		if (rect.w * zoom > this.vw - 2 * m) zoom = Math.min(zoom, (this.vw - 2 * m) / rect.w);
		zoom = this.clampZoom(zoom);
		const fit = zoom === base ? this.fitMode : false;
		const viewW = this.vw / zoom;
		// Keep the horizontal centre when zooming; recentre only if the rect is cut off.
		let x = zoom === cur.zoom ? cur.x : cur.x + this.vw / 2 / cur.zoom - viewW / 2;
		const mx = m / zoom;
		if (dx0 < x + mx || dx0 + rect.w > x + viewW - mx) x = dx0 + rect.w / 2 - viewW / 2;
		const hpx = rect.h * zoom;
		let top = align === "center" ? (this.vh - hpx) / 2 : align === "start" ? m : this.vh * (typeof align === "number" ? align : 0.3);
		top = Math.max(m, Math.min(top, this.vh - hpx - m)) + offset;
		return { cam: this.clampCam({ x, y: dy0 - top / zoom, zoom }), fit };
	}

	/** `offset`: css px between the viewport top and the target (default: `pageGap` px). */
	private gotoTarget(page: number, top = 0, offset?: number): { cam: Camera; fit: Fit } | null {
		const r = this.layout[page];
		if (!r) return null;
		// Never let a bad destination (NaN from a broken link) reach the camera.
		if (!Number.isFinite(top)) top = 0;
		if (offset !== undefined && !Number.isFinite(offset)) offset = undefined;
		// Fit-page fits the destination page, whatever the size of the one in view.
		const z = this.fitMode === "page" ? this.clampZoom(this.fitZoom("page", page)) : this.cam.zoom;
		if (this.fitMode === "page" && !top && offset === undefined) return { cam: this.clampCam(this.fitPageCam(page, z)), fit: "page" };
		const x = z === this.cam.zoom ? this.cam.x : this.cam.x + this.vw / 2 / this.cam.zoom - this.vw / 2 / z;
		return { cam: this.clampCam({ x, y: r.y + top - (offset ?? this.opts.pageGap) / z, zoom: z }), fit: this.fitMode };
	}

	/** Move the camera to the target, animated unless asked otherwise or reduced motion is on. */
	private fly(id: number, animate: boolean, retarget: Flight["retarget"]) {
		const hadFlight = this.cancelFlight("jump", false);
		this.velocity = { x: 0, y: 0 };
		if (!this.canAim()) {
			this.pending = { id, requested: performance.now(), retarget };
			return;
		}
		const target = retarget();
		if (!target) {
			if (id) this.emit({ type: "flight", id, landed: false, cause: "no-target", coverage: 0, waitMs: 0, durationMs: 0 });
			if (hadFlight) this.replanNow();
			return;
		}
		const to = target.cam;
		const from = { ...this.cam };
		const centre = (c: Camera) => ({ x: c.x + this.vw / 2 / c.zoom, y: c.y + this.vh / 2 / c.zoom });
		const a = centre(from);
		const b = centre(to);
		const zoomSteps = Math.abs(Math.log2(to.zoom / from.zoom));
		let dist = Math.hypot(b.x - a.x, b.y - a.y) * to.zoom;
		if (!animate || this.opts.reducedMotion || (dist < 1 && zoomSteps < 0.01)) {
			this.land(id, target, 0);
			return;
		}
		// Long jumps cut to one viewport short of the target and ease in from
		// there: the pages in between are never drawn (or rasterised).
		if (dist > FLIGHT_TELEPORT * this.vh) {
			const k = 1 - this.vh / dist;
			const cx = a.x + (b.x - a.x) * k;
			const cy = a.y + (b.y - a.y) * k;
			from.x = cx - this.vw / 2 / from.zoom;
			from.y = cy - this.vh / 2 / from.zoom;
			dist = this.vh;
		}
		const travel = dist / this.vh + zoomSteps * 0.5;
		const dur = Math.min(600, Math.max(220, 180 + 90 * Math.log2(1 + travel)));
		this.flight = { id, from, to, fit: target.fit, requested: performance.now(), start: -1, dur, retarget };
		// Pre-queue destination tiles and drop superseded work immediately instead of waiting for the next rAF.
		this.replanNow();
		this.requestFrame();
	}

	/** Put the camera on `target` now. */
	private land(id: number, target: { cam: Camera; fit: Fit }, waitMs: number) {
		this.pendingFraction = null;
		const zoomed = target.cam.zoom !== this.cam.zoom;
		this.cam = { ...target.cam };
		this.fitMode = target.fit;
		if (zoomed) this.zoomChanged();
		this.landZoom();
		this.restCamera();
		this.sharpWait = { cause: "jump", since: performance.now() };
		this.replanNow();
		this.requestFrame();
		if (id) this.emit({ type: "flight", id, landed: true, coverage: this.coverage(this.pagesIn(this.viewRect())), waitMs, durationMs: 0 });
	}

	/** Lands instantly: the reader never saw where a waiting jump started. */
	private landPending() {
		const p = this.pending;
		if (!p || !this.canAim()) return;
		this.pending = null;
		const target = p.retarget();
		if (target) this.land(p.id, target, performance.now() - p.requested);
		else if (p.id) this.emit({ type: "flight", id: p.id, landed: false, cause: "no-target", coverage: 0, waitMs: 0, durationMs: 0 });
	}

	/** The view lost its size mid-flight: finish the move unseen and re-aim once it is back. */
	private parkFlight() {
		const f = this.flight;
		if (!f) return;
		this.flight = null;
		this.pinned.clear();
		const zoomed = f.to.zoom !== this.cam.zoom;
		this.cam = { ...f.to };
		this.fitMode = f.fit;
		if (zoomed) this.zoomChanged();
		this.pending = { id: f.id, requested: f.requested, retarget: f.retarget };
	}

	/** Stop a flight where it is (user input or another jump); a waiting jump is dropped. Returns true if an active flight was cancelled. */
	private cancelFlight(cause: FlightCause, replan = true) {
		this.pendingFraction = null;
		const p = this.pending;
		if (p) {
			this.pending = null;
			if (p.id) this.emit({ type: "flight", id: p.id, landed: false, cause, coverage: 0, waitMs: 0, durationMs: 0 });
		}
		const f = this.flight;
		if (!f) return false;
		this.flight = null;
		this.pinned.clear();
		if (this.cam.zoom !== f.from.zoom) {
			this.fitMode = false;
			this.zoomChanged();
		}
		if (f.id) this.emit({ type: "flight", id: f.id, landed: false, cause, coverage: 0, waitMs: 0, durationMs: 0 });
		if (replan) this.replanNow();
		this.requestFrame();
		return true;
	}

	/** Advance the flight for this frame; true while it is still going. */
	private stepFlight(now: number) {
		const f = this.flight;
		if (!f) return false;
		if (f.start < 0) {
			const toPages = this.pagesIn(this.viewRect(0, f.to));
			const waitPages = this.pool.affinity ? toPages : [...new Set([...toPages, ...this.pagesIn(this.viewRect(0, f.from))])];
			const ready = waitPages.every((p) => this.hasReadyPageBitmap(p));
			if (!ready && performance.now() - f.requested < FLIGHT_WAIT_MS) return true;
			f.start = now;
		}
		const t = Math.min(1, (now - f.start) / f.dur);
		if (t >= 1) {
			this.cam = { ...f.to };
			this.fitMode = f.fit;
			this.flight = null;
			this.pinned.clear();
			this.restCamera();
			this.sharpWait = { cause: "jump", since: performance.now() };
			if (f.id) {
				const waitMs = Math.max(0, f.start - f.requested);
				this.emit({ type: "flight", id: f.id, landed: true, coverage: this.coverage(this.pagesIn(this.viewRect())), waitMs, durationMs: f.dur });
			}
			return false;
		}
		const e = easeOutCubic(t);
		// Zoom moves in log space; the viewport centre moves in a straight line.
		const z = Math.exp(Math.log(f.from.zoom) + (Math.log(f.to.zoom) - Math.log(f.from.zoom)) * e);
		const ax = f.from.x + this.vw / 2 / f.from.zoom;
		const ay = f.from.y + this.vh / 2 / f.from.zoom;
		const bx = f.to.x + this.vw / 2 / f.to.zoom;
		const by = f.to.y + this.vh / 2 / f.to.zoom;
		this.cam = this.clampCam({ x: ax + (bx - ax) * e - this.vw / 2 / z, y: ay + (by - ay) * e - this.vh / 2 / z, zoom: z });
		return true;
	}

	/** Share of the visible area already drawn by tiles at the target scale (1 = sharp). */
	private coverage(pages: number[]) {
		const view = this.viewRect();
		const target = this.targetScale;
		let need = 0;
		let have = 0;
		for (const p of pages) {
			const r = this.layout[p]!;
			if (target <= this.baseScale(p)) {
				need++;
				if (this.tiles.get(this.tileKey(p, this.baseScale(p), 0, 0))?.tex) have++;
				continue;
			}
			const pw = Math.round(r.w * target);
			const ph = Math.round(r.h * target);
			const lx0 = Math.max(0, (view.x0 - r.x) * target);
			const ly0 = Math.max(0, (view.y0 - r.y) * target);
			const lx1 = Math.min(pw, (view.x1 - r.x) * target);
			const ly1 = Math.min(ph, (view.y1 - r.y) * target);
			for (let ty = Math.floor(ly0 / TILE); ty * TILE < ly1; ty++) {
				for (let tx = Math.floor(lx0 / TILE); tx * TILE < lx1; tx++) {
					need++;
					if (this.tiles.get(this.tileKey(p, target, tx * TILE, ty * TILE))?.tex) have++;
				}
			}
		}
		return need ? have / need : 1;
	}

	/** A zoom the user asked for: leaves fit-width mode. */
	private userZoom(zoom: number, sx: number, sy: number, discrete = false) {
		this.fitMode = false;
		this.zoomAt(zoom, sx, sy, discrete);
	}

	private zoomAt(zoom: number, sx: number, sy: number, discrete = false) {
		const z = this.clampZoom(zoom);
		if (z === this.cam.zoom) return;
		const px = this.cam.x + sx / this.cam.zoom;
		const py = this.cam.y + sy / this.cam.zoom;
		this.cam.zoom = z;
		this.cam.x = px - sx / z;
		this.cam.y = py - sy / z;
		this.clampCamera();
		this.zoomChanged(discrete);
	}

	/** Spaced inputs (mouse wheel notches) and the 2D compositor keep the full window, so no exact tiles are rendered between them. */
	private get zoomSettleMs() {
		if (this.gl.kind !== "webgl2" || this.zoomGap === 0) return ZOOM_SETTLE_MS;
		return Math.min(ZOOM_SETTLE_MS, Math.max(ZOOM_SETTLE_MIN_MS, this.zoomGap * ZOOM_SETTLE_GAPS));
	}

	private recentZoom(now: number) {
		return now - this.lastZoomChange < ZOOM_SETTLE_MS;
	}

	private zooming(now: number) {
		return !this.zoomLanded && now - this.lastZoomChange < this.zoomSettleMs;
	}

	private zoomChanged(step = false) {
		const now = performance.now();
		// A held key uses the same pyramid and settle window as a gesture.
		const landed = step && now - this.lastZoomStep >= ZOOM_STEP_REPEAT_MS;
		const gap = now - this.lastZoomChange;
		this.zoomGap = gap < ZOOM_SETTLE_MS ? Math.max(this.zoomGap, gap) : 0;
		this.zoomLanded = false;
		this.lastZoomStep = step ? now : -1e9;
		this.lastZoomChange = now;
		this.sharpWait = { cause: "zoom", since: now };
		if (this.settleTimer) clearTimeout(this.settleTimer);
		if (this.disposed) return;
		if (landed) this.landZoom();
		// One frame to sharpen once the zoom is over, one for look-ahead once the full window has passed.
		const arm = (ms: number) => {
			this.settleTimer = setTimeout(() => {
				this.settleTimer = null;
				const left = this.lastZoomChange + ZOOM_SETTLE_MS + 10 - performance.now();
				if (left > 1) arm(left);
				this.requestFrame();
			}, ms);
		};
		arm((this.zoomLanded ? ZOOM_SETTLE_MS : this.zoomSettleMs) + 10);
		this.requestFrame();
	}

	/** The zoom under way is over: sharpen on the next frame (off-screen look-ahead still waits for the settle timer). */
	private landZoom() {
		if (!this.zooming(performance.now())) return;
		this.zoomLanded = true;
		this.restCamera();
		this.requestFrame();
	}

	/** This camera is already at its destination, not moving through: no 1x motion pass on adaptive 2D, no motion upload cap. */
	private restCamera() {
		this.movedCam = { ...this.cam };
		this.lastMoveAt = -1e9;
	}

	private panBy(dx: number, dy: number) {
		this.pendingFraction = null;
		if (dy !== 0) this.scrollDir = Math.sign(dy);
		if (this.painted && (dx !== 0 || dy !== 0) && this.sharpWait && (this.sharpWait.cause !== "zoom" || !this.recentZoom(performance.now()))) {
			this.sharpWait = null;
		}
		this.cam.x += dx / this.cam.zoom;
		this.cam.y += dy / this.cam.zoom;
		this.clampCamera();
		this.requestFrame();
	}

	// ---------------------------------------------------------------- input

	handle(msg: InputMsg) {
		if (this.disposed) return;
		switch (msg.type) {
			case "resize": {
				const changed = msg.w !== this.vw || msg.h !== this.vh || msg.dpr !== this.dpr;
				// Keep the doc point at the top-centre of the view fixed.
				const anchorX = this.cam.x + this.measuredW / 2 / this.cam.zoom;
				const anchorY = this.cam.y;
				this.vw = msg.w;
				this.vh = msg.h;
				this.dpr = msg.dpr;
				this.drawnDpr = msg.dpr;
				this.gl.resize(Math.round(msg.w * msg.dpr), Math.round(msg.h * msg.dpr));
				const wasReady = this.camReady;
				this.initCamera();
				// A hidden view keeps its camera for the last size it had.
				if (!this.canAim()) this.parkFlight();
				else if (changed && wasReady) {
					if (this.fitMode) {
						const z = this.clampZoom(this.fitZoom(this.fitMode));
						if (z !== this.cam.zoom) {
							this.cam.zoom = z;
							this.zoomChanged();
						}
					}
					this.cam.x = anchorX - this.vw / 2 / this.cam.zoom;
					this.cam.y = anchorY;
					this.clampCamera();
					// A flight in progress re-aims at the same rect in the new viewport.
					const f = this.flight;
					const next = f?.retarget();
					if (f && next) {
						f.to = next.cam;
						f.fit = next.fit;
					}
				}
				if (this.vw > 0 && this.vh > 0) this.measuredW = this.vw;
				this.landPending();
				// Resizing clears the drawing buffer: draw synchronously so the
				// new size never shows an empty frame.
				this.dirty = true;
				this.frame(performance.now());
				this.emit({ type: "resized", w: msg.w, h: msg.h });
				return;
			}
			case "wheel": {
				const hadFlight = this.cancelFlight("input", false);
				const unit = msg.mode === 1 ? 16 : msg.mode === 2 ? this.vh : 1;
				if (msg.ctrl) {
					if (this.gestureZoom !== null) {
						if (hadFlight) this.replanNow();
						return;
					}
					const step = Math.max(-0.5, Math.min(0.5, -msg.dy * unit * 0.01));
					this.userZoom(this.cam.zoom * Math.exp(step), msg.x, msg.y);
				} else {
					this.velocity = { x: 0, y: 0 };
					this.panBy(msg.dx * unit, msg.dy * unit);
					if (this.dragging) this.updateDrag();
				}
				if (hadFlight) this.replanNow();
				return;
			}
			case "gesture": {
				const hadFlight = this.cancelFlight("input", false);
				if (msg.phase === "start") this.gestureZoom = this.cam.zoom;
				else if (msg.phase === "change" && this.gestureZoom !== null) this.userZoom(this.gestureZoom * msg.scale, msg.x, msg.y);
				else {
					const active = this.gestureZoom !== null;
					this.gestureZoom = null;
					if (msg.phase === "end" && active) this.landZoom();
				}
				if (hadFlight) this.replanNow();
				return;
			}
			case "pointer":
				if (msg.phase === "down") this.cancelFlight("input");
				if (msg.kind === "touch") this.touch(msg);
				else this.mouse(msg);
				return;
			case "key": {
				const hadFlight = this.cancelFlight("input", false);
				this.key(msg);
				if (hadFlight) this.replanNow();
				return;
			}
			case "leave":
				this.setCursor("default");
				this.setHovered(null);
				return;
		}
	}

	private touch(msg: Extract<InputMsg, { type: "pointer" }>) {
		// iOS Safari can drop the pointerup of a fast pinch; a primary down proves no other finger is still on the screen.
		if (msg.phase === "down" && msg.primary) {
			this.touches.clear();
			this.pinchSettling = false;
		}
		const prev = this.touches.get(msg.id);
		if (msg.phase === "down") {
			this.velocity = { x: 0, y: 0 };
			this.touches.set(msg.id, { x: msg.x, y: msg.y });
			this.samples = [];
			this.pinch = null;
			this.cancelPress();
			this.press = null;
			if (this.touches.size > 1) {
				// A second finger turns any selection drag into a pinch.
				this.endTouchSelect();
				return;
			}
			if (this.grabHandle(msg.x, msg.y)) return;
			this.press = { x: msg.x, y: msg.y, t: performance.now(), timer: setTimeout(() => this.longPress(), LONG_PRESS_MS) };
			return;
		}
		if (msg.phase === "up" || msg.phase === "cancel") {
			this.touches.delete(msg.id);
			if (this.pinch) this.pinchSettling = true;
			this.pinch = null;
			const press = this.press;
			this.cancelPress();
			this.press = null;
			if (this.touchSelect) {
				this.endTouchSelect();
				return;
			}
			const tap = press && performance.now() - press.t < LONG_PRESS_MS;
			if (msg.phase === "up" && tap && this.touches.size === 0) {
				this.pinchSettling = false;
				// Tap: dismiss a selection, otherwise click links and highlights.
				if (this.selRange) this.clearSelection();
				else this.click(msg.x, msg.y);
				return;
			}
			if (this.touches.size === 0) {
				this.startMomentum();
				if (this.pinchSettling) {
					this.pinchSettling = false;
					if (this.velocity.x === 0 && this.velocity.y === 0) this.landZoom();
				}
			}
			return;
		}
		if (!prev) return;
		if (this.touchSelect) {
			prev.x = msg.x;
			prev.y = msg.y;
			this.pointer = { x: msg.x + this.grab.dx, y: msg.y + this.grab.dy };
			this.updateDrag();
			return;
		}
		if (this.press && Math.hypot(msg.x - this.press.x, msg.y - this.press.y) > TOUCH_SLOP) {
			this.cancelPress();
			this.press = null;
		}
		if (this.touches.size === 1) {
			this.panBy(prev.x - msg.x, prev.y - msg.y);
			prev.x = msg.x;
			prev.y = msg.y;
			const t = performance.now();
			this.samples.push({ t, x: msg.x, y: msg.y });
			while (this.samples.length > 2 && t - this.samples[0]!.t > 80) this.samples.shift();
			return;
		}
		prev.x = msg.x;
		prev.y = msg.y;
		const [a, b] = [...this.touches.values()];
		if (!a || !b) return;
		const cx = (a.x + b.x) / 2;
		const cy = (a.y + b.y) / 2;
		const dist = Math.hypot(a.x - b.x, a.y - b.y);
		if (!this.pinch) {
			this.pinch = { dist, zoom: this.cam.zoom, cx, cy };
			return;
		}
		// Pan with the centroid, zoom about it: both at once, like a map.
		this.panBy(this.pinch.cx - cx, this.pinch.cy - cy);
		this.pinch.cx = cx;
		this.pinch.cy = cy;
		this.userZoom(this.pinch.zoom * (dist / this.pinch.dist), cx, cy);
	}

	private cancelPress() {
		if (this.press?.timer) clearTimeout(this.press.timer);
		if (this.press) this.press.timer = null;
	}

	/** Long-press on text selects the word; keep the finger down to extend it. */
	private longPress() {
		const press = this.press;
		if (!press || this.touches.size !== 1) return;
		press.timer = null;
		const at = this.toPage(press.x, press.y);
		const text = at && this.texts.get(at.page);
		if (at && !text) {
			// Text still loading: select once it arrives, if the finger is still down.
			press.waitingText = at.page;
			this.requestText(at.page, 0);
			return;
		}
		if (!at || !text || !text.isOverText(at.x, at.y)) return;
		const hit = this.hitPoint(press.x, press.y);
		if (!hit) return;
		this.press = null;
		this.velocity = { x: 0, y: 0 };
		this.selUnit = "word";
		this.selFlow = this.flowAt(hit);
		this.selAnchor = this.expand(hit);
		this.setFocus(hit);
		this.handles = true;
		this.touchSelect = true;
		this.dragging = true;
		this.grab = { dx: 0, dy: 0 };
		this.pointer = { x: press.x, y: press.y };
		this.emitSelection(false);
		this.requestFrame();
	}

	/** Touch down on a selection handle: drag that end, the other stays put. */
	private grabHandle(x: number, y: number) {
		if (!this.handles || !this.selRange) return false;
		const ends = this.handleEnds();
		if (!ends) return false;
		const [start, end] = ends;
		const ds = Math.hypot(x - start.x, y - (start.y - HANDLE_R));
		const de = Math.hypot(x - end.x, y - (end.y + end.h + HANDLE_R));
		if (Math.min(ds, de) > HANDLE_HIT) return false;
		this.selGen++;
		const moving = de <= ds ? end : start;
		const fixed = de <= ds ? this.selRange[0] : this.selRange[1];
		this.selUnit = "word";
		this.selFlow = this.flowAt(fixed);
		this.selAnchor = [fixed, fixed];
		// Hit-test at the line the handle marks, not under the finger.
		this.grab = { dx: moving.x - x, dy: moving.y + moving.h / 2 - y };
		this.pointer = { x: x + this.grab.dx, y: y + this.grab.dy };
		this.touchSelect = true;
		this.dragging = true;
		this.emit({ type: "selection", selection: null, final: false });
		this.requestFrame();
		return true;
	}

	private endTouchSelect() {
		if (!this.touchSelect) return;
		this.touchSelect = false;
		this.dragging = false;
		this.emitSelection(true);
	}

	/** Screen (css px) caret boxes at the selection's start and end. */
	private handleEnds(): [Rect, Rect] | null {
		const first = this.selRects[0];
		const last = this.selRects[this.selRects.length - 1];
		const a = first?.rects[0];
		const z = last?.rects[last.rects.length - 1];
		if (!first || !last || !a || !z) return null;
		const s = this.screenRect(first.page, [a])!;
		const e = this.screenRect(last.page, [z])!;
		return [
			{ x: s.x, y: s.y, w: 0, h: s.h },
			{ x: e.x + e.w, y: e.y, w: 0, h: e.h },
		];
	}

	private startMomentum() {
		const s = this.samples;
		if (s.length < 2) return;
		const a = s[0]!;
		const z = s[s.length - 1]!;
		const dt = z.t - a.t;
		if (dt <= 0 || performance.now() - z.t > 60) return;
		this.velocity = { x: (a.x - z.x) / dt, y: (a.y - z.y) / dt };
		this.requestFrame();
	}

	private mouse(msg: Extract<InputMsg, { type: "pointer" }>) {
		this.pointer = { x: msg.x, y: msg.y };
		if (msg.phase === "down" && msg.buttons & 1) {
			this.selGen++;
			this.downAt = { x: msg.x, y: msg.y };
			this.pendingPress = null;
			const hit = this.hitPoint(msg.x, msg.y);
			if (!hit) {
				const at = this.toPage(msg.x, msg.y);
				if (!at || !this.textPending.has(at.page)) {
					this.clearSelection();
					return;
				}
				// The page's text is on its way (raised to the front by hitPoint): keep the gesture.
				this.dragging = true;
				this.handles = false;
				// no anchor until the text arrives, so moves meanwhile cannot change the range
				this.selAnchor = null;
				if (!msg.shift) this.setRange(null);
				this.pendingPress = { page: at.page, ...this.toDoc(msg.x, msg.y), clicks: msg.clicks, shift: msg.shift, gen: this.selGen, release: null };
				this.emit({ type: "selection", selection: null, final: false });
				return;
			}
			this.startSelection(hit, msg.shift, msg.clicks);
			return;
		}
		if (msg.phase === "move") {
			if (this.dragging) this.updateDrag();
			else this.updateCursor(msg.x, msg.y);
			return;
		}
		if (msg.phase === "up" || msg.phase === "cancel") {
			const down = this.downAt;
			this.downAt = null;
			const click = msg.phase === "up" && down && Math.hypot(msg.x - down.x, msg.y - down.y) < CLICK_SLOP && msg.clicks <= 1;
			const waiting = this.pendingPress;
			if (waiting) {
				this.dragging = false;
				if ((click && !waiting.shift) || msg.phase === "cancel") {
					this.pendingPress = null;
					this.emitSelection(true);
					if (click && !this.selRange) this.click(msg.x, msg.y);
				} else waiting.release = this.toDoc(msg.x, msg.y);
				return;
			}
			if (this.dragging) {
				this.dragging = false;
				this.emitSelection(true);
			}
			if (click && !this.selRange) this.click(msg.x, msg.y);
		}
	}

	private startSelection(hit: TextPoint, shift: boolean, clicks: number) {
		this.dragging = true;
		this.handles = false;
		this.emit({ type: "selection", selection: null, final: false });
		if (shift && this.selRange) {
			this.selUnit = "char";
			this.selFlow = null;
			this.selAnchor = [this.selRange[0], this.selRange[0]];
			this.setFocus(hit);
			return;
		}
		this.selUnit = clicks >= 4 ? "paragraph" : clicks === 3 ? "sentence" : clicks === 2 ? "word" : "char";
		this.selFlow = this.selUnit === "char" ? null : this.flowAt(hit);
		this.selAnchor = this.expand(hit);
		if (this.selUnit === "char") this.setRange(null);
		else this.setFocus(hit);
	}

	/** A press that waited for this page's text starts its selection where it was made. */
	private resolvePress(page: number) {
		const p = this.pendingPress;
		if (!p || p.page !== page) return;
		this.pendingPress = null;
		if (p.gen !== this.selGen) return;
		if (!p.anchored) {
			const anchor = this.hitDoc(p.x, p.y);
			if (!anchor) return;
			const dragging = this.dragging;
			this.startSelection(anchor, p.shift, p.clicks);
			if (dragging) {
				this.updateDrag();
				return;
			}
			this.dragging = false;
		}
		const release = p.release;
		const focusPage = release ? this.pageAtDocY(release.y) : -1;
		if (release && !this.texts.has(focusPage)) {
			this.pendingPress = { ...p, page: focusPage, anchored: true, gen: this.selGen };
			this.requestText(focusPage, 0);
			return;
		}
		const focus = release && this.hitDoc(release.x, release.y);
		if (focus) this.setFocus(focus);
		this.emitSelection(true);
		this.requestFrame();
	}

	private toDoc(sx: number, sy: number) {
		return { x: this.cam.x + sx / this.cam.zoom, y: this.cam.y + sy / this.cam.zoom };
	}

	/** Doc point -> page index and page-local point. */
	private toPage(sx: number, sy: number) {
		const dx = this.cam.x + sx / this.cam.zoom;
		const dy = this.cam.y + sy / this.cam.zoom;
		const page = this.pageAtDocY(dy);
		const r = this.layout[page];
		if (!r) return null;
		return { page, x: dx - r.x, y: dy - r.y, inside: dx >= r.x && dx <= r.x + r.w && dy >= r.y && dy <= r.y + r.h };
	}

	private highlightAt(page: number, x: number, y: number) {
		const list = this.highlightsByPage.get(page);
		if (!list) return null;
		for (let i = list.length - 1; i >= 0; i--) {
			const h = list[i]!;
			if (h.interactive === false) continue;
			for (const q of h.rects) if (x >= q.x && x <= q.x + q.w && y >= q.y && y <= q.y + q.h) return h;
		}
		return null;
	}

	private linkAt(page: number, x: number, y: number) {
		for (const l of this.links.get(page) ?? []) {
			if (x >= l.rect[0] && x <= l.rect[2] && y >= l.rect[1] && y <= l.rect[3]) return l;
		}
		return null;
	}

	/** Screen (css px) bounds of page-space rects. */
	private screenRect(page: number, rects: Rect[]): Rect | null {
		const r = this.layout[page];
		if (!r || rects.length === 0) return null;
		let x0 = Infinity;
		let y0 = Infinity;
		let x1 = -Infinity;
		let y1 = -Infinity;
		for (const q of rects) {
			x0 = Math.min(x0, q.x);
			y0 = Math.min(y0, q.y);
			x1 = Math.max(x1, q.x + q.w);
			y1 = Math.max(y1, q.y + q.h);
		}
		const z = this.cam.zoom;
		return { x: (r.x + x0 - this.cam.x) * z, y: (r.y + y0 - this.cam.y) * z, w: (x1 - x0) * z, h: (y1 - y0) * z };
	}

	private click(sx: number, sy: number) {
		const at = this.toPage(sx, sy);
		if (!at || !at.inside) return;
		const h = this.highlightAt(at.page, at.x, at.y);
		if (h) {
			this.emit({ type: "highlight-click", id: h.id, screen: this.screenRect(h.page, h.rects)! });
			return;
		}
		const link = this.linkAt(at.page, at.x, at.y);
		if (link?.dest) {
			this.command({ type: "goto", page: link.dest.page, top: link.dest.top, animate: true });
			return;
		}
		if (link?.url) {
			this.emit({ type: "link", url: link.url });
			return;
		}
		this.emit({ type: "click", page: at.page, x: at.x, y: at.y });
	}

	private key(msg: Extract<InputMsg, { type: "key" }>) {
		const line = 40;
		const page = this.vh * 0.9;
		const cx = this.vw / 2;
		const cy = this.vh / 2;
		if (msg.mod && (msg.key === "=" || msg.key === "+")) this.userZoom(this.cam.zoom * 1.25, cx, cy, true);
		else if (msg.mod && msg.key === "-") this.userZoom(this.cam.zoom / 1.25, cx, cy, true);
		else if (msg.mod && msg.key === "0") this.command({ type: this.fitMode === "page" ? "fit-page" : "fit-width" });
		else if (msg.key === "ArrowDown") this.panBy(0, line);
		else if (msg.key === "ArrowUp") this.panBy(0, -line);
		else if (msg.key === "ArrowRight") this.panBy(line, 0);
		else if (msg.key === "ArrowLeft") this.panBy(-line, 0);
		else if (msg.key === "PageDown" || (msg.key === " " && !msg.shift)) this.panBy(0, page);
		else if (msg.key === "PageUp" || (msg.key === " " && msg.shift)) this.panBy(0, -page);
		else if (msg.key === "Home") this.panBy(0, -this.docH * this.cam.zoom);
		else if (msg.key === "End") this.panBy(0, this.docH * this.cam.zoom);
		else if (msg.key === "Escape") this.clearSelection();
		else if (msg.mod && (msg.key === "a" || msg.key === "A")) void this.selectAll("auto");
	}

	/**
	 * Cmd/Ctrl+A: the page in view first; again (that page already selected)
	 * extends to the whole document, loading every page's text.
	 */
	private async selectAll(scope: "page" | "document" | "auto") {
		if (!this.pages.length) return;
		const gen = ++this.selGen;
		const view = this.viewRect();
		const page = this.pageAtDocY((view.y0 + view.y1) / 2);
		const current = await this.loadText(page);
		if (gen !== this.selGen) return;
		const pageSelected =
			this.selRange && comparePoints(this.selRange[0], { page, index: 0 }) <= 0 && comparePoints(this.selRange[1], { page, index: current.length }) >= 0;
		if (scope === "page" || (scope === "auto" && !pageSelected)) {
			this.handles = false;
			this.selectRange(page, 0, current.length);
			return;
		}
		const last = this.pages.length - 1;
		const pin = { gen, lo: 0, hi: last };
		this.pinnedTextRanges.add(pin);
		try {
			const texts = await Promise.all(this.pages.map((_, i) => this.loadText(i)));
			if (gen !== this.selGen) return;
			this.handles = false;
			this.selFlow = null;
			this.selAnchor = [
				{ page: 0, index: 0 },
				{ page: 0, index: 0 },
			];
			this.setRange([
				{ page: 0, index: 0 },
				{ page: last, index: texts[last]!.length },
			]);
			this.emitSelection(true);
		} finally {
			this.pinnedTextRanges.delete(pin);
			this.trimTexts(-1);
		}
	}

	command(cmd: Command) {
		if (this.disposed) return;
		switch (cmd.type) {
			case "zoom": {
				if (!Number.isFinite(cmd.zoom)) return;
				const hadFlight = this.cancelFlight("command", false);
				this.userZoom(cmd.zoom, cmd.x ?? this.vw / 2, cmd.y ?? this.vh / 2, true);
				if (hadFlight) this.replanNow();
				return;
			}
			case "fit-width": {
				const hadFlight = this.cancelFlight("command", false);
				this.zoomAt(this.fitZoom("width"), this.vw / 2, 0, true);
				this.fitMode = "width";
				if (hadFlight) this.replanNow();
				this.requestFrame();
				return;
			}
			case "fit-page": {
				const hadFlight = this.cancelFlight("command", false);
				const page = this.currentPage();
				const zoom = this.clampZoom(this.fitZoom("page", page));
				const zoomed = zoom !== this.cam.zoom;
				this.cam = this.clampCam(this.fitPageCam(page, zoom));
				this.fitMode = "page";
				if (zoomed) this.zoomChanged(true);
				if (hadFlight) this.replanNow();
				this.requestFrame();
				return;
			}
			case "remote":
				if (cmd.on) {
					this.pool.affinity = true;
					if (cmd.fetchingWhole !== undefined) {
						this.fetchingWhole = cmd.fetchingWhole;
						if (!this.fetchingWhole) for (const fn of this.localWaiters.splice(0)) fn();
					}
					if (this.canAim()) this.requestFrame();
				} else {
					this.fetchingWhole = false;
					this.pool.releaseAffinity();
					for (const fn of this.localWaiters.splice(0)) fn();
					if (this.unknown > 0 && this.painted) {
						this.backgroundSizes(this.currentPage());
						this.pool.pump();
					}
					if (this.canAim()) this.requestFrame();
				}
				return;
			case "scroll-to": {
				if (!Number.isFinite(cmd.fraction)) return;
				const hadFlight = this.cancelFlight("command", false);
				const viewH = this.vh / this.cam.zoom;
				const prevY = this.cam.y;
				const fraction = Math.max(0, Math.min(1, cmd.fraction));
				this.cam.y = fraction * Math.max(0, this.docH - viewH);
				if (this.cam.y !== prevY) this.scrollDir = Math.sign(this.cam.y - prevY);
				if (this.painted && this.sharpWait && (this.sharpWait.cause !== "zoom" || !this.recentZoom(performance.now()))) {
					this.sharpWait = null;
				}
				this.clampCamera();
				// Exact only once every size is known: the target is re-solved as they arrive (pages around it first).
				if (this.unknown > 0) {
					this.pendingFraction = fraction;
					this.backgroundSizes(Math.floor(fraction * (this.pages.length - 1)), 100);
				}
				if (hadFlight) this.replanNow();
				this.requestFrame();
				return;
			}
			case "goto": {
				const { page, top, offset } = cmd;
				this.fly(cmd.flight ?? 0, cmd.animate ?? false, () => this.gotoTarget(page, top, offset));
				return;
			}
			case "cancel-flight": {
				this.cancelFlight("jump");
				return;
			}
			case "reveal": {
				const { page, rect, align, ifNeeded, offset } = cmd;
				let first = true;
				// ifNeeded only applies to the first aim; a resize re-aims for real.
				this.fly(cmd.flight ?? 0, cmd.animate ?? false, () => {
					const t = this.revealTarget(page, rect, align, first && ifNeeded, offset);
					first = false;
					return t;
				});
				return;
			}
			case "highlights": {
				const now = performance.now();
				const born = new Map<string, number>();
				for (const h of cmd.items) born.set(h.id, this.born.get(h.id) ?? now);
				this.born = born;
				// A finished flash keeps its highlight hidden until the host removes it.
				for (const [id, p] of this.pulses) if (!born.has(id) && now - p.start > p.dur) this.pulses.delete(id);
				this.highlights = cmd.items;
				this.highlightsByPage.clear();
				for (const h of cmd.items) {
					let list = this.highlightsByPage.get(h.page);
					if (!list) this.highlightsByPage.set(h.page, (list = []));
					list.push(h);
				}
				this.requestFrame();
				return;
			}
			case "pulse": {
				const now = performance.now();
				const kind = cmd.kind ?? "ripple";
				const dur = cmd.duration ?? (kind === "flash" ? FLASH_MS : RIPPLE_MS);
				for (const id of cmd.ids) this.pulses.set(id, { kind, start: now, dur });
				this.requestFrame();
				return;
			}
			case "select":
				void this.selectPoints({ page: cmd.page, index: cmd.from }, { page: cmd.page, index: cmd.to });
				return;
			case "set-selection":
				if (cmd.range) void this.selectPoints(cmd.range.start, cmd.range.end);
				else this.clearSelection();
				return;
			case "cancel":
				this.cancelled.add(cmd.id);
				for (const fn of this.localWaiters.splice(0)) fn();
				return;
			case "request":
				this.answer(cmd.request, cmd.id).then(
					(result) => this.emit({ type: "response", id: cmd.id, result }),
					(err) => this.emit({ type: "response", id: cmd.id, result: { error: String(err) } }),
				);
				return;
			case "clear-selection":
				this.clearSelection();
				return;
			case "unlock":
				this.pool.unlock(cmd.password);
				return;
			case "scroll-by": {
				if (!Number.isFinite(cmd.dx) || !Number.isFinite(cmd.dy)) return;
				const hadFlight = this.cancelFlight("command", false);
				this.panBy(cmd.dx, cmd.dy);
				if (hadFlight) this.replanNow();
				return;
			}
			case "select-all":
				void this.selectAll(cmd.scope ?? "auto");
				return;
			case "tile-cache": {
				if (this.cache) return;
				const cache = new TileCache(cmd.key, cmd.budgetMB * 1024 * 1024, this.opts.textureBudgetMB <= 128 ? 2 : 4);
				this.cache = cache;
				// tiles planned while it opened go to the cache now; bitmaps queued meanwhile get written
				void cache.ready.then(() => {
					if (!this.disposed && cache.enabled) this.requestFrame();
				});
				return;
			}
			case "form":
				this.formEdit(cmd.op);
				return;
			case "options": {
				const prevBakeTag = this.bakeTag();
				const copyChanged = "copyOptions" in cmd.options && JSON.stringify(cmd.options.copyOptions) !== JSON.stringify(this.opts.copyOptions);
				if (cmd.options.adaptive !== undefined && cmd.options.adaptive !== this.opts.adaptive) this.motion = new MotionPolicy(cmd.options.adaptive, this.software);
				this.opts = { ...this.opts, ...cmd.options };
				this.syncTone();
				const nextBakeTag = this.bakeTag();
				if (this.gl.kind === "canvas2d" && nextBakeTag !== prevBakeTag) this.dropMismatchedTiles(nextBakeTag);
				// The copied text follows the new options.
				if (copyChanged && this.selRange && !this.dragging) this.emitSelection(true);
				this.requestFrame();
				return;
			}
		}
	}

	// ---------------------------------------------------------------- forms

	private formEdit(op: FormOp) {
		const list = this.widgets.get(op.page);
		const target = op.k === "click" ? widgetAt(list, op.x, op.y) : (list?.find((w) => w.index === op.index) ?? null);
		this.markEdited(op.page, target?.rect ?? null);
		this.requestFrame();
		void this.pool.form(op).then((res) => {
			if (this.disposed) return;
			if (res.reset) {
				this.dirt.bumpAll();
				for (const page of this.widgets.keys()) this.settling.add(page);
			}
			for (const { name, value } of res.changed) {
				this.fieldValues.set(name, value);
				for (const [page, ws] of this.widgets) {
					for (const w of ws) {
						if (w.name !== name) continue;
						w.value = value;
						this.markEdited(page, w.rect);
					}
				}
				this.emit({ type: "form-change", name, value });
			}
			this.requestFrame();
		});
	}

	/** Re-renders the tiles over `box` (null: the whole page) from the edited document. */
	private markEdited(page: number, box: Box | null) {
		// a little past the widget: borders and focus marks are drawn on its edge
		this.dirt.bump(page, box && [box[0] - 2, box[1] - 2, box[2] + 2, box[3] + 2]);
		this.settling.add(page);
	}

	private widgetsArrived(page: number, widgets: FormWidget[]) {
		if (!widgets.length) return;
		for (const w of widgets) {
			const value = this.fieldValues.get(w.name);
			if (value === undefined) continue;
			w.value = value;
			// Drawn before the edit reached this page's fields (e.g. from the persistent cache).
			this.markEdited(page, w.rect);
		}
		this.widgets.set(page, widgets);
		this.emit({ type: "form-widgets", page, widgets });
	}

	/** a drawn tile from before an edit to its region */
	private isStale(tile: Tile) {
		return this.dirt.edited(tile.page) && tile.key !== this.tileKey(tile.page, tile.scale, tile.x, tile.y);
	}

	// ---------------------------------------------------------------- queries

	private loadText(page: number): Promise<PageText> {
		const ready = this.texts.get(page);
		if (ready) return Promise.resolve(ready);
		return new Promise((resolve) => {
			const list = this.textWaiters.get(page) ?? [];
			list.push(() => resolve(this.texts.get(page)!));
			this.textWaiters.set(page, list);
			this.requestText(page, 500 + page);
		});
	}

	private outline: Promise<OutlineItem[]> | null = null;
	private annotations = new Map<number, Promise<PdfAnnotation[]>>();
	private figures = new Map<number, Promise<PageFigure[]>>();
	private thumbs = new Map<string, { promise: Promise<{ buf: ArrayBuffer; w: number; h: number } | null>; waiters: number }>();
	private thumbCache = new Map<string, { buf: ArrayBuffer; w: number; h: number }>();

	private trimSettledCache<T>(map: Map<number, Promise<T>>, prefix: string, limit: number) {
		if (map.size <= limit) return;
		for (const page of map.keys()) {
			if (map.size <= limit) return;
			if (this.pool.has(`${prefix}:${page}`)) continue;
			map.delete(page);
		}
	}

	private cancelled = new Set<number>();
	private fetchingWhole = false;
	private localWaiters: (() => void)[] = [];
	private searchFoldKey = "";

	/** Waits until an active full-file download finishes (or falls back / search cancels / core disposes). */
	private waitForWholeDownload(searchId: number): Promise<void> {
		if (!this.pool.affinity || !this.fetchingWhole || this.disposed || this.cancelled.has(searchId)) return Promise.resolve();
		return new Promise<void>((resolve) => {
			const wake = () => {
				if (!this.pool.affinity || !this.fetchingWhole || this.disposed || this.cancelled.has(searchId)) {
					resolve();
				} else {
					this.localWaiters.push(wake);
				}
			};
			this.localWaiters.push(wake);
		});
	}
	private searchTexts = new Map<number, string>();
	private searchTextBytes = 0;

	private searchTextBudgetBytes() {
		return (this.opts.textureBudgetMB <= 128 ? 4 : 8) * 1024 * 1024;
	}

	private static searchTextEntryBytes(text: string) {
		return text.length * 2 + 64;
	}

	private dropSearchText(page: number) {
		const prev = this.searchTexts.get(page);
		if (prev === undefined) return;
		this.searchTextBytes -= ViewerCore.searchTextEntryBytes(prev);
		this.searchTexts.delete(page);
	}

	private cacheSearchText(foldKey: string, page: number, text: string) {
		if (foldKey !== this.searchFoldKey) {
			this.searchTexts.clear();
			this.searchTextBytes = 0;
			this.searchFoldKey = foldKey;
		}
		if (this.searchTexts.has(page)) return;
		const budget = this.searchTextBudgetBytes();
		const bytes = ViewerCore.searchTextEntryBytes(text);
		if (bytes > budget) return;
		while (this.searchTextBytes + bytes > budget && this.searchTexts.size > 0) {
			const oldest = this.searchTexts.keys().next().value!;
			this.searchTextBytes -= ViewerCore.searchTextEntryBytes(this.searchTexts.get(oldest)!);
			this.searchTexts.delete(oldest);
		}
		this.searchTexts.set(page, text);
		this.searchTextBytes += bytes;
	}

	/**
	 * Searches pages in document order as their text arrives (a few pages are
	 * extracted ahead), so the first matches come back before the whole
	 * document is loaded. Matches may cross line and page breaks.
	 */
	private async runSearch(
		id: number,
		query: string,
		o: SearchOptions,
		fuzzy: boolean,
		onProgress: ((r: SearchResults) => void) | null,
	): Promise<SearchResults> {
		const pages = (o.pages ?? this.pages.map((_, i) => i)).filter((p) => p >= 0 && p < this.pages.length);
		const fold = { matchDiacritics: o.matchDiacritics, ignoreHyphenation: o.ignoreHyphenation };
		const foldKey = `${o.matchDiacritics === false ? 0 : 1}:${o.ignoreHyphenation ? 1 : 0}`;
		const q = foldQuery(query, o);
		const limit = Math.max(0, Math.floor(o.limit ?? 100));
		const threshold = Math.max(0, Math.min(1, o.threshold ?? 0.7));
		const maxDistance = fuzzy ? Math.floor(q.length * (1 - threshold)) : 0;
		const distance = maxDistance > 0 ? boundedDistance(q, maxDistance) : null;
		const exact: SearchHit[] = [];
		const fuzzyHits: SearchHit[] = [];
		let exactCount = 0;
		let fuzzyCount = 0;
		let searched = 0;
		const result = (done: boolean): SearchResults => {
			const { exactLimit, fuzzyLimit } = distance ? splitLimit(exactCount, fuzzyCount, limit) : { exactLimit: limit, fuzzyLimit: 0 };
			return {
				exactMatches: exact.slice(0, exactLimit),
				fuzzyMatches: fuzzyHits.slice(0, fuzzyLimit),
				hasMoreResults: exactCount + fuzzyCount > limit,
				pagesSearched: searched,
				pageCount: pages.length,
				done,
			};
		};
		if (!q) return result(true);
		const cachedFolded = (p: number): string | null => {
			if (this.searchFoldKey === foldKey) {
				const s = this.searchTexts.get(p);
				if (s !== undefined) return s;
			}
			const pt = this.texts.get(p);
			if (pt) {
				const s = pt.peekHaystack(fold)?.text ?? foldCodes(pt.codes, fold);
				this.cacheSearchText(foldKey, p, s);
				return s;
			}
			return null;
		};
		const AHEAD = 6;
		const prefetchAhead = (fromIndex: number) => {
			// In remote Range mode (without whole-file handoff), cap look-ahead at one page per active worker (up to 4)
			// so Range XHRs stay pipelined across workers without queuing redundant pages per worker.
			const ahead = this.pool.affinity ? Math.max(1, Math.min(4, this.pool.workers)) : AHEAD;
			for (let k = fromIndex; k < Math.min(pages.length, fromIndex + ahead); k++) {
				if (cachedFolded(pages[k]!) === null) this.requestText(pages[k]!, 500 + k);
			}
		};
		// When a warm search reloads an evicted matching page from PDFium, pipeline up to `ahead` upcoming
		// cached-string matching pages across idle workers instead of awaiting each evicted page serially.
		let warmScanCursor = 0;
		const preScanned = new Map<number, { text: string; matches: { exact: RawMatch[]; fuzzy: RawMatch[] } }>();
		const prefetchWarmMatches = (fromIndex: number) => {
			if (this.pool.affinity && this.fetchingWhole) return;
			const ahead = this.pool.affinity ? Math.max(1, Math.min(4, this.pool.workers)) : AHEAD;
			let queued = 0;
			const start = Math.max(fromIndex, warmScanCursor);
			const end = Math.min(pages.length, start + 64);
			let k = start;
			for (; k < end && queued < ahead; k++) {
				const p = pages[k]!;
				if (this.texts.has(p) || this.textPending.has(p)) continue;
				const s = this.searchFoldKey === foldKey ? this.searchTexts.get(p) : undefined;
				if (s === undefined) break;
				if (!s) continue;
				let mayMatch = s.indexOf(q) !== -1;
				if (!mayMatch && distance && maxDistance > 0) {
					const matches = matchPage(s, s.length, q, maxDistance, distance);
					preScanned.set(p, { text: s, matches });
					mayMatch = matches.fuzzy.length > 0;
				}
				if (mayMatch) {
					this.requestText(p, 500 + k);
					queued++;
				}
			}
			warmScanCursor = k;
		};
		let lastProgress = performance.now();
		let sentTotal = 0;
		let slice = performance.now();
		// Single reused scratch map for the active page so cold matching pages avoid a second full fold pass,
		// while non-matching pages incur zero persistent Int32Array allocation.
		const foldScratch: FoldScratch = { map: new Int32Array(4096), len: 0 };
		let scratchPage = -1;
		let scratchModel: PageText | null = null;
		let scratchStr = "";
		for (let i = 0; i < pages.length; i++) {
			if (this.cancelled.has(id)) throw new Error("cancelled");
			const page = pages[i]!;
			let pageStr = cachedFolded(page);
			let pageModel: PageText | null = this.texts.get(page) ?? null;
			if (pageStr === null) {
				const isCurrentOrPending = (i === 0 && this.canAim() && page === this.currentPage()) || this.textPending.has(page);
				if (this.pool.affinity && this.fetchingWhole && !isCurrentOrPending) {
					await this.waitForWholeDownload(id);
					if (this.cancelled.has(id) || this.disposed) throw new Error("cancelled");
				}
				// Prefetch a window ahead (skip while waiting on whole-file download so later pages don't fire Range XHRs).
				if (!(this.pool.affinity && this.fetchingWhole)) prefetchAhead(i);
				pageModel = await this.loadText(page);
				if (this.cancelled.has(id)) throw new Error("cancelled");
				const existing = pageModel.peekHaystack(fold);
				if (existing) {
					pageStr = existing.text;
				} else {
					pageStr = foldCodesInto(pageModel.codes, fold, foldScratch);
					scratchPage = page;
					scratchModel = pageModel;
					scratchStr = pageStr;
				}
				this.cacheSearchText(foldKey, page, pageStr);
			}
			const pageLen = pageStr.length;
			// The next page's head, so a match can run across the page break.
			const nextPage = pages[i + 1] === page + 1 ? page + 1 : -1;
			let sep = 0;
			let nextHead = "";
			let nextModel: PageText | null = nextPage >= 0 ? (this.texts.get(nextPage) ?? null) : null;
			let pageHay: { text: string; map: Int32Array } | null = pageModel?.peekHaystack(fold) ?? null;
			let nextHay: { text: string; map: Int32Array } | null = nextModel?.peekHaystack(fold) ?? null;
			const ensurePage = async () => {
				if (!pageModel) {
					if (distance || exactCount < limit) prefetchWarmMatches(i + 1);
					pageModel = await this.loadText(page);
					if (this.cancelled.has(id)) throw new Error("cancelled");
				}
				if (!pageHay) {
					if (scratchPage === page && scratchModel === pageModel) {
						pageHay = { text: scratchStr, map: foldScratch.map.slice(0, foldScratch.len) };
						pageModel.setHaystack(fold, pageHay);
						scratchPage = -1;
						scratchModel = null;
					} else {
						pageHay = pageModel.haystack(fold);
					}
				}
				return { text: pageModel, map: pageHay.map };
			};
			const ensureNext = async () => {
				if (!nextModel) {
					nextModel = await this.loadText(nextPage);
					if (this.cancelled.has(id)) throw new Error("cancelled");
				}
				if (!nextHay) {
					if (scratchPage === nextPage && scratchModel === nextModel) {
						nextHay = { text: scratchStr, map: foldScratch.map.slice(0, foldScratch.len) };
						nextModel.setHaystack(fold, nextHay);
						scratchPage = -1;
						scratchModel = null;
					} else {
						nextHay = nextModel.haystack(fold);
					}
				}
				return { text: nextModel, map: nextHay.map };
			};
			const toHit = async (m: RawMatch, allowNext: boolean): Promise<SearchHit | null> => {
				if (!pageLen) return null;
				const { text, map } = await ensurePage();
				const endIdx = Math.min(m.end, pageLen) - 1;
				if (m.start >= map.length || endIdx < 0 || endIdx >= map.length) return null;
				const from = map[m.start]!;
				const to = map[endIdx]! + 1;
				const parts: SearchHit["parts"] = [{ page, index: from, length: to - from, rects: text.rects(from, to) }];
				const s0 = Math.max(0, from - 40);
				const before = text.text(s0, from);
				const tail = m.end - pageLen - sep;
				let snippet: string;
				let matchEnd: number;
				if (allowNext && nextPage >= 0 && tail > 0) {
					const next = await ensureNext();
					if (tail > next.map.length) return null;
					const nFrom = next.map[0]!;
					const nTo = next.map[tail - 1]! + 1;
					parts.push({ page: nextPage, index: nFrom, length: nTo - nFrom, rects: next.text.rects(nFrom, nTo) });
					const head = `${before}${text.text(from, text.length)}`.trimEnd();
					const nextMatch = next.text.text(nFrom, nTo);
					const nextAfter = next.text.text(nTo, Math.min(next.text.length, nTo + 40));
					snippet = `${head} ${nextMatch}${nextAfter}`;
					matchEnd = head.length + 1 + nextMatch.length;
				} else {
					const matchStr = text.text(from, to);
					const after = text.text(to, Math.min(text.length, to + 40));
					snippet = before + matchStr + after;
					matchEnd = before.length + matchStr.length;
				}
				const first = parts[0]!;
				return {
					page,
					index: first.index,
					length: first.length,
					snippet,
					snippetMatch: [before.length, matchEnd],
					rects: first.rects,
					score: m.score,
					exact: m.score === 1,
					parts,
				};
			};
			const cachedScan = preScanned.get(page);
			if (cachedScan) preScanned.delete(page);
			let local: { exact: RawMatch[]; fuzzy: RawMatch[] } | null = cachedScan && cachedScan.text === pageStr ? cachedScan.matches : null;
			if (nextPage >= 0 && q.length > 1) {
				let nextStr = cachedFolded(nextPage);
				// Exact-only: check whether page-local hits already exceed `limit` before fetching an unloaded `nextPage`.
				// Any cross-page match starts after all page-local hits, so it cannot affect `exact` or `hasMoreResults`.
				if (!distance && nextStr === null && pageLen > 0) {
					local ??= matchPage(pageStr, pageLen, q, 0, null);
					if (exactCount + local.exact.length > limit) {
						const pExact: SearchHit[] = [];
						let pExactCount = 0;
						let lastS = "";
						for (const m of local.exact) {
							if (exactCount + pExactCount > limit) {
								pExactCount++;
								continue;
							}
							const hit = await toHit(m, false);
							if (!hit) continue;
							const sp = `${hit.index}:${hit.length}`;
							if (sp === lastS) continue;
							lastS = sp;
							pExactCount++;
							if (exact.length + pExact.length < limit) pExact.push(hit);
						}
						if (exactCount + pExactCount > limit) {
							for (const h of pExact) if (exact.length < limit) exact.push(h);
							exactCount += pExactCount;
							searched = pages.length;
							break;
						}
					}
				}
				// Emit accumulated + complete page-local matches before awaiting an unloaded next page so earlier/cross-page/trailing hits aren't delayed behind slow range/scan loads.
				if (onProgress && nextStr === null) {
					const pExact: SearchHit[] = [];
					const pFuzzy: SearchHit[] = [];
					let pExactCount = 0;
					let pFuzzyCount = 0;
					if (pageLen > 0) {
						local ??= matchPage(pageStr, pageLen, q, maxDistance, distance);
						let lastS = "";
						for (const m of local.exact) {
							if (exactCount + pExactCount > limit) {
								pExactCount++;
								continue;
							}
							const hit = await toHit(m, false);
							if (!hit) continue;
							const sp = `${hit.index}:${hit.length}`;
							if (sp === lastS) continue;
							lastS = sp;
							pExactCount++;
							if (exact.length + pExact.length < limit) pExact.push(hit);
						}
						const previewFuzzyCap = limit - Math.min(exactCount + pExactCount, Math.ceil(limit / 2));
						for (const m of local.fuzzy) {
							if (
								pFuzzy.length < previewFuzzyCap ||
								(previewFuzzyCap > 0 && m.score > (pFuzzy[previewFuzzyCap - 1]?.score ?? Infinity)) ||
								exactCount + pExactCount + fuzzyCount + pFuzzyCount <= limit
							) {
								const hit = await toHit(m, false);
								if (!hit) continue;
								pFuzzyCount++;
								if (previewFuzzyCap > 0) insertRanked(pFuzzy, hit, previewFuzzyCap);
							} else {
								pFuzzyCount++;
							}
						}
					}
					const totalNow = exactCount + fuzzyCount + pExactCount + pFuzzyCount;
					if (totalNow > sentTotal) {
						const previewExact = [...exact, ...pExact];
						const previewFuzzy = [...fuzzyHits];
						for (const h of pFuzzy) insertRanked(previewFuzzy, h, limit);
						const { exactLimit, fuzzyLimit } = distance
							? splitLimit(exactCount + pExactCount, fuzzyCount + pFuzzyCount, limit)
							: { exactLimit: limit, fuzzyLimit: 0 };
						sentTotal = totalNow;
						lastProgress = performance.now();
						onProgress({
							exactMatches: previewExact.slice(0, exactLimit),
							fuzzyMatches: previewFuzzy.slice(0, fuzzyLimit),
							hasMoreResults: totalNow > limit,
							pagesSearched: i,
							pageCount: pages.length,
							done: false,
						});
					}
				}
				if (nextStr === null) {
					if (this.pool.affinity && this.fetchingWhole && !this.textPending.has(nextPage)) {
						await this.waitForWholeDownload(id);
						if (this.cancelled.has(id) || this.disposed) throw new Error("cancelled");
					}
					if (!(this.pool.affinity && this.fetchingWhole)) prefetchAhead(i + 1);
					nextModel = await this.loadText(nextPage);
					if (this.cancelled.has(id)) throw new Error("cancelled");
					const existingNext = nextModel.peekHaystack(fold);
					if (existingNext) {
						nextStr = existingNext.text;
					} else {
						// Preserve active page's scratch map if local matches need it before folding nextPage into scratch.
						if (pageModel && scratchPage === page && scratchModel === pageModel && !pageHay && pageLen > 0) {
							local ??= matchPage(pageStr, pageLen, q, maxDistance, distance);
							if (local.exact.length > 0 || local.fuzzy.length > 0) {
								pageHay = { text: scratchStr, map: foldScratch.map.slice(0, foldScratch.len) };
								pageModel.setHaystack(fold, pageHay);
							}
						}
						nextStr = foldCodesInto(nextModel.codes, fold, foldScratch);
						scratchPage = nextPage;
						scratchModel = nextModel;
						scratchStr = nextStr;
					}
					this.cacheSearchText(foldKey, nextPage, nextStr);
				}
				sep = pageStr.endsWith(" ") || !pageStr ? 0 : 1;
				nextHead = nextStr.slice(0, q.length * 2);
			}
			let found: { exact: RawMatch[]; fuzzy: RawMatch[] };
			if (!nextHead && !sep) {
				found = local ?? matchPage(pageStr, pageLen, q, maxDistance, distance);
			} else {
				const base = local ?? matchPage(pageStr, pageLen, q, maxDistance, distance);
				if (pageLen === 0) {
					found = base;
				} else {
					const tailStart = Math.max(0, pageLen - q.length + 1);
					const boundary = pageStr.slice(tailStart) + (sep ? " " : "") + nextHead;
					found = extendMatchPage(base, boundary, pageLen, q, maxDistance, distance, tailStart);
				}
			}
			let lastSpan = "";
			for (const m of found.exact) {
				if (exactCount > limit) {
					exactCount++;
					continue;
				}
				const hit = await toHit(m, true);
				if (!hit) continue;
				// "f" inside one "ﬀ" glyph: one highlight, not two.
				const span = `${hit.index}:${hit.length}`;
				if (span === lastSpan) continue;
				lastSpan = span;
				exactCount++;
				if (exact.length < limit) exact.push(hit);
			}
			const fuzzyCap = limit - Math.min(exactCount, Math.ceil(limit / 2));
			for (const m of found.fuzzy) {
				if (
					fuzzyHits.length < fuzzyCap ||
					(fuzzyCap > 0 && m.score > (fuzzyHits[fuzzyCap - 1]?.score ?? Infinity)) ||
					exactCount + fuzzyCount <= limit
				) {
					const hit = await toHit(m, true);
					if (!hit) continue;
					fuzzyCount++;
					if (limit > 0) insertRanked(fuzzyHits, hit, limit);
				} else {
					fuzzyCount++;
				}
			}
			searched = i + 1;
			// Exact-only: the first extra hit proves hasMoreResults; later pages cannot change the list.
			if (!distance && exactCount > limit) {
				searched = pages.length;
				break;
			}
			if (i + 1 < pages.length && !(this.pool.affinity && this.fetchingWhole)) prefetchAhead(i + 1);
			const now = performance.now();
			const totalHits = exactCount + fuzzyCount;
			const hasNewHits = totalHits > sentTotal;
			const nextUnloaded = i + 1 < pages.length && cachedFolded(pages[i + 1]!) === null;
			if (onProgress && ((hasNewHits && (sentTotal === 0 || nextUnloaded)) || now - lastProgress >= 60)) {
				lastProgress = now;
				sentTotal = totalHits;
				onProgress(result(false));
			}
			// Yield frequently while animating so 120Hz scroll/zoom never drops frames during search.
			if (now - slice > (this.animating ? 3 : 8)) {
				await new Promise((r) => setTimeout(r, 0));
				if (this.cancelled.has(id)) throw new Error("cancelled");
				slice = performance.now();
			}
		}
		return result(true);
	}

	private async answer(req: Request, id = 0): Promise<unknown> {
		switch (req.type) {
			case "page-text": {
				const text = await this.loadText(req.page);
				return text.text(0, text.length);
			}
			case "page-text-map": {
				const text = await this.loadText(req.page);
				return text.textWithMap();
			}
			case "rects": {
				const text = await this.loadText(req.page);
				return text.rects(req.from, req.to);
			}
			case "text-layer": {
				const text = await this.loadText(req.page);
				return text.layerLines();
			}
			case "thumbnail":
				return this.renderThumbnail(req.page, req.width);
			case "viewport-snapshot": {
				if (!Number.isFinite(req.maxWidth) || req.maxWidth <= 0) return null;
				if (!this.canAim() || this.vw <= 0 || this.vh <= 0 || !Number.isFinite(this.cam.zoom) || this.cam.zoom <= 0) return null;
				const maxWidth = Math.min(req.maxWidth, 4096);
				const view = this.viewRect();
				const analysis = this.analyzeViewport(view);
				if (!analysis) return null;
				const mode = req.mode ?? "viewport";
				if (mode === "viewport" || analysis.isCroppedOrSplit) {
					const fast = this.readViewportFromTiles(view, analysis.entries, maxWidth);
					if (fast) return { ...fast, mode: "viewport" as const, pages: analysis.pages };
					if (mode === "viewport") return null;
				}
				const pageImg = await this.renderThumbnail(analysis.primaryPage, maxWidth);
				if (!pageImg) return null;
				return { ...pageImg, mode: "page" as const, pages: [analysis.primaryPage] };
			}
			case "save-document":
				return new Uint8Array(await this.pool.save());
			case "annotations": {
				if (!Number.isInteger(req.page) || req.page < 0 || req.page >= this.pages.length) throw new Error(`no page ${req.page}`);
				let job = this.annotations.get(req.page);
				if (job) {
					this.annotations.delete(req.page);
					this.annotations.set(req.page, job);
				} else {
					job = new Promise((resolve) => {
						this.pool.request(`annots:${req.page}`, 450 + req.page / 1e4, { t: "annots", page: req.page }, (res) => {
							resolve(res.t === "annots" ? res.items : []);
							this.trimSettledCache(this.annotations, "annots", 64);
						});
						this.pool.pump();
					});
					this.annotations.set(req.page, job);
					this.trimSettledCache(this.annotations, "annots", 64);
				}
				return job;
			}
			case "figures": {
				if (!Number.isInteger(req.page) || req.page < 0 || req.page >= this.pages.length) throw new Error(`no page ${req.page}`);
				let job = this.figures.get(req.page);
				if (job) {
					this.figures.delete(req.page);
					this.figures.set(req.page, job);
				} else {
					job = new Promise((resolve) => {
						this.pool.request(`figures:${req.page}`, 460 + req.page / 1e4, { t: "figures", page: req.page }, (res) => {
							resolve(res.t === "figures" ? res.items : []);
							this.trimSettledCache(this.figures, "figures", 64);
						});
						this.pool.pump();
					});
					this.figures.set(req.page, job);
					this.trimSettledCache(this.figures, "figures", 64);
				}
				return job;
			}
			case "outline":
				this.outline ??= new Promise((resolve) => {
					this.pool.request("outline", 400, { t: "outline", page: -1 }, (res) => resolve(res.t === "outline" ? res.items : []));
					this.pool.pump();
				});
				return this.outline;
			case "search": {
				const fuzzy = !!req.fuzzy;
				const r = await this.runSearch(id, req.query, { ...req, limit: req.limit ?? 500, threshold: req.fuzzy?.threshold ?? (fuzzy ? 0.7 : 1) }, fuzzy, null).finally(() =>
					this.cancelled.delete(id),
				);
				return [...r.exactMatches, ...r.fuzzyMatches];
			}
			case "search-results": {
				const progress = req.progress ? (results: SearchResults) => this.emit({ type: "search-progress", id, results }) : null;
				return this.runSearch(id, req.query, req, true, progress).finally(() => this.cancelled.delete(id));
			}
		}
	}

	// ---------------------------------------------------------------- selection

	private pageAtDocY(y: number) {
		// binary search over the vertical stack
		let lo = 0;
		let hi = this.layout.length - 1;
		while (lo < hi) {
			const mid = (lo + hi + 1) >> 1;
			if (this.layout[mid]!.y <= y) lo = mid;
			else hi = mid - 1;
		}
		return lo;
	}

	private hitPoint(sx: number, sy: number): TextPoint | null {
		const { x, y } = this.toDoc(sx, sy);
		return this.hitDoc(x, y);
	}

	private hitDoc(dx: number, dy: number): TextPoint | null {
		if (this.layout.length === 0) return null;
		const page = this.pageAtDocY(dy);
		const r = this.layout[page]!;
		const text = this.texts.get(page);
		if (!text) {
			this.requestText(page, 0);
			return null;
		}
		if (dy > r.y + r.h) return { page, index: text.length };
		return { page, index: text.hitTest(dx - r.x, dy - r.y) };
	}

	private expand(p: TextPoint): [TextPoint, TextPoint] {
		const text = this.texts.get(p.page);
		if (!text || this.selUnit === "char") return [p, p];
		const at = (index: number, page = p.page): TextPoint => ({ page, index });
		if (this.selUnit === "word") {
			const [a, z] = text.wordAt(p.index);
			return [at(a), at(z)];
		}
		const layout = text.layout();
		if (this.selUnit === "paragraph") {
			const [a, z] = layout.paragraph(p.index);
			return [at(a), at(z)];
		}
		const s = layout.sentence(p.index);
		let start = at(s.start);
		let end = at(s.end);
		const next = s.openEnd ? this.texts.get(p.page + 1)?.layout().edgeSentence("first") : null;
		if (next?.openStart) end = at(next.end, p.page + 1);
		const prev = s.openStart ? this.texts.get(p.page - 1)?.layout().edgeSentence("last") : null;
		if (prev?.openEnd) start = at(prev.start, p.page - 1);
		return [start, end];
	}

	private flowAt(p: TextPoint) {
		const text = this.texts.get(p.page);
		return text ? { page: p.page, column: text.layout().columnAt(p.index) } : null;
	}

	/** Drag hit-test for unit selections (see PageText.flowHit). */
	private hitFlow(sx: number, sy: number): TextPoint | null {
		const { x, y } = this.toDoc(sx, sy);
		if (this.layout.length === 0) return null;
		const page = this.pageAtDocY(y);
		const r = this.layout[page]!;
		const text = this.texts.get(page);
		if (!text) {
			this.requestText(page, 0);
			return null;
		}
		const column = this.selFlow?.page === page ? this.selFlow.column : -1;
		return { page, index: text.flowHit(x - r.x, y - r.y, column) };
	}

	private setFocus(p: TextPoint) {
		if (!this.selAnchor) return;
		const [f0, f1] = this.expand(p);
		const [a0, a1] = this.selAnchor;
		const start = comparePoints(f0, a0) < 0 ? f0 : a0;
		const end = comparePoints(f1, a1) > 0 ? f1 : a1;
		this.setRange(comparePoints(start, end) === 0 ? null : [start, end]);
	}

	private updateDrag() {
		const hit = this.selFlow ? this.hitFlow(this.pointer.x, this.pointer.y) : this.hitPoint(this.pointer.x, this.pointer.y);
		if (hit) this.setFocus(hit);
		this.requestFrame();
	}

	/**
	 * Programmatic selection between two caret positions. Text for every page
	 * in the range is loaded first, so a restored selection gets its rects and
	 * text even for pages that were never on screen.
	 */
	private async selectPoints(a: TextPoint, b: TextPoint) {
		const [s, e] = comparePoints(a, b) <= 0 ? [a, b] : [b, a];
		const last = this.pages.length - 1;
		if (last < 0) return;
		const s0 = Math.max(0, Math.min(last, s.page));
		const e0 = Math.max(0, Math.min(last, e.page));
		const gen = ++this.selGen;
		const pin = { gen, lo: s0, hi: e0 };
		this.pinnedTextRanges.add(pin);
		try {
			const texts = await Promise.all(Array.from({ length: e0 - s0 + 1 }, (_, i) => this.loadText(s0 + i)));
			if (gen !== this.selGen) return;
			const clamp = (p: number, i: number) => Math.max(0, Math.min(texts[p - s0]!.length, i));
			const start = { page: s0, index: clamp(s0, s.index) };
			const end = { page: e0, index: clamp(e0, e.index) };
			this.handles = false;
			this.selFlow = null;
			this.selAnchor = [start, start];
			// Recompute rects even if the range is unchanged (text may have loaded since).
			this.setRange(comparePoints(start, end) === 0 ? null : [start, end], true);
			this.emitSelection(true);
		} finally {
			this.pinnedTextRanges.delete(pin);
			this.trimTexts(-1);
		}
	}

	/** Programmatic selection of chars [from, to) on one page (text must be loaded). */
	selectRange(page: number, from: number, to: number) {
		this.selFlow = null;
		this.selAnchor = [
			{ page, index: from },
			{ page, index: from },
		];
		this.setRange([
			{ page, index: from },
			{ page, index: to },
		]);
		this.emitSelection(true);
	}

	/** `force`: rebuild the rects even when the range is unchanged. */
	private setRange(range: [TextPoint, TextPoint] | null, force = false) {
		this.selGen++;
		const same =
			range && this.selRange && comparePoints(range[0], this.selRange[0]) === 0 && comparePoints(range[1], this.selRange[1]) === 0;
		if (!force && (same || (!range && !this.selRange))) return;
		const prevRange = this.selRange;
		this.selRange = range;
		this.selRects = [];
		if (range) {
			const [s, e] = range;
			for (let page = s.page; page <= e.page; page++) {
				const text = this.texts.get(page);
				if (!text) continue;
				const from = page === s.page ? s.index : 0;
				const to = page === e.page ? e.index : text.length;
				this.selRects.push({ page, rects: this.selPieces(page, text, from, to).flatMap(([a, z]) => text.rects(a, z)) });
			}
		}
		if (prevRange && (!range || range[0].page > prevRange[0].page || range[1].page < prevRange[1].page)) this.trimTexts(-1);
		this.requestFrame();
	}

	/** Chars [from, to) minus header/footer rows a unit selection only passes over. */
	private selPieces(page: number, text: PageText, from: number, to: number): [number, number][] {
		const range = this.selRange;
		if (!this.selFlow || !range) return [[from, to]];
		const out: [number, number][] = [];
		let a = from;
		for (const [ms, me] of text.layout().marginSpans()) {
			if (me <= a || ms >= to) continue;
			const holds = (p: TextPoint) => p.page === page && p.index >= ms && p.index <= me;
			if (holds(range[0]) || holds(range[1])) continue;
			if (ms > a) out.push([a, ms]);
			a = me;
		}
		if (a < to) out.push([a, to]);
		return out;
	}

	private clearSelection() {
		this.selGen++;
		const had = this.selRange !== null;
		this.selAnchor = null;
		this.selFlow = null;
		this.dragging = false;
		this.touchSelect = false;
		this.handles = false;
		this.setRange(null);
		if (this.pinnedTextRanges.size) this.trimTexts(-1);
		if (had) this.emitSelection(true);
	}

	private selectionScreenAnchor(): Rect | null {
		const last = this.selRects[this.selRects.length - 1];
		if (!last || last.rects.length === 0) return null;
		return this.screenRect(last.page, [last.rects[last.rects.length - 1]!]);
	}

	private emitSelection(final: boolean) {
		if (!this.selRange) {
			this.emit({ type: "selection", selection: null, final });
			return;
		}
		this.emit({
			type: "selection",
			final,
			selection: {
				text: final ? this.selectedText() : "",
				range: { start: { ...this.selRange[0] }, end: { ...this.selRange[1] } },
				pages: this.selRects.map((p) => ({ page: p.page, rects: p.rects.map((r) => ({ ...r })) })),
				anchor: this.selectionScreenAnchor(),
				...(this.selUnit !== "char" && this.selFlow && { unit: this.selUnit }),
			},
		});
	}

	private selectedText() {
		if (!this.selRange) return "";
		const copy = this.opts.copyOptions || {};
		const [s, e] = this.selRange;
		const parts: string[] = [];
		for (let page = s.page; page <= e.page; page++) {
			const text = this.texts.get(page);
			if (!text) continue;
			const pieces = this.selPieces(page, text, page === s.page ? s.index : 0, page === e.page ? e.index : text.length);
			parts.push(pieces.map(([a, z]) => text.text(a, z, copy)).join(""));
		}
		return parts.join(copy.lineBreaks === "space" ? " " : "\n");
	}

	private updateCursor(sx: number, sy: number) {
		const at = this.toPage(sx, sy);
		if (!at || !at.inside) {
			this.setHovered(null);
			this.setCursor("default");
			return;
		}
		const h = this.highlightAt(at.page, at.x, at.y);
		this.setHovered(h);
		if (h || this.linkAt(at.page, at.x, at.y)) {
			this.setCursor("pointer");
			return;
		}
		const text = this.texts.get(at.page);
		this.setCursor(text?.isOverText(at.x, at.y) ? "text" : "default");
	}

	private setHovered(h: Highlight | null) {
		const id = h?.id ?? null;
		if (id === this.hovered) return;
		this.hovered = id;
		this.emit({ type: "highlight-hover", id, screen: h ? this.screenRect(h.page, h.rects) : null });
	}

	private setCursor(c: Cursor) {
		if (c === this.cursor) return;
		this.cursor = c;
		this.emit({ type: "cursor", cursor: c });
	}

	private textTotalBytes = 0;
	private textTrackedSize = 0;
	private textTrackedDerivedVersion = -1;

	private textBudgetBytes() {
		return (this.opts.textureBudgetMB <= 128 ? 12 : 24) * 1024 * 1024;
	}

	private storeText(page: number, text: PageText) {
		const prev = this.texts.get(page);
		if (prev) {
			this.textTotalBytes -= prev.byteSize();
			this.texts.delete(page);
		}
		this.texts.set(page, text);
		this.textTotalBytes += text.byteSize();
		this.textTrackedSize = this.texts.size;
		this.trimTexts(page);
	}

	private trimTexts(keepPage: number) {
		const budget = this.textBudgetBytes();
		const dv = textDerivedVersion();
		// Fast path: when no PageText derived cache (lines/layout/haystacks) has changed and no external
		// mutation changed `this.texts.size`, the incremental `textTotalBytes` is exact (O(1) instead of O(P)).
		if (this.texts.size === this.textTrackedSize && dv === this.textTrackedDerivedVersion && this.textTotalBytes <= budget) return;
		let total = 0;
		for (const t of this.texts.values()) total += t.byteSize();
		this.textTotalBytes = total;
		this.textTrackedSize = this.texts.size;
		this.textTrackedDerivedVersion = dv;
		if (total <= budget) return;
		const canAim = this.canAim();
		const cur = canAim ? this.currentPage() : keepPage;
		const visible = canAim ? new Set(this.pagesIn(this.viewRect())) : null;
		const pinned = (p: number) => {
			if (p === keepPage || Math.abs(p - cur) <= 2 || visible?.has(p)) return true;
			if (this.selRange && p >= this.selRange[0].page && p <= this.selRange[1].page) return true;
			for (const r of this.pinnedTextRanges) if (r.gen === this.selGen && p >= r.lo && p <= r.hi) return true;
			return false;
		};
		// Pass 1: drop derived search haystacks and layout caches on offscreen pages.
		for (const [p, t] of this.texts) {
			if (total <= budget) break;
			if (pinned(p)) continue;
			const before = t.byteSize();
			t.trimDerived();
			total -= before - t.byteSize();
		}
		if (total <= budget) {
			this.textTotalBytes = total;
			this.textTrackedDerivedVersion = textDerivedVersion();
			return;
		}
		// Pass 2: evict oldest offscreen PageText objects (re-extracted on demand if visited again).
		for (const [p, t] of [...this.texts]) {
			if (total <= budget * 0.8) break;
			if (pinned(p)) continue;
			this.texts.delete(p);
			this.links.delete(p);
			this.metaLoaded.delete(p);
			this.images.delete(p);
			this.imagesLoaded.delete(p);
			total -= t.byteSize();
		}
		this.textTotalBytes = total;
		this.textTrackedSize = this.texts.size;
		this.textTrackedDerivedVersion = textDerivedVersion();
	}

	private requestImages(page: number, priority: number) {
		if (!this.opts.dark || this.imagesLoaded.has(page) || this.imagesPending.has(page)) return;
		this.imagesPending.add(page);
		this.pool.request(`images:${page}`, priority, { t: "images", page }, (res) => {
			this.imagesPending.delete(page);
			if (res.t === "error") {
				// Prevent infinite re-request loops if image extraction fails on this page.
				this.imagesLoaded.add(page);
				return;
			}
			if (res.t !== "images") return;
			const r = res as ImagesResult;
			this.imagesLoaded.add(page);
			if (r.images.length) {
				this.images.set(page, r.images);
				if (this.opts.dark) this.requestFrame();
			}
		});
		this.pool.pump();
	}

	private requestText(page: number, priority: number) {
		// Only visible/near pages (priority < 100) need link annotations, form widgets, dark-mode photo boxes,
		// or worker page LRU residency; offscreen search (priority >= 100) skips them to avoid link/form work and leaks.
		const wantMeta = priority < 100 && !this.metaLoaded.has(page);
		if (this.texts.has(page)) {
			// Refresh LRU order on active use.
			const hit = this.texts.get(page)!;
			this.texts.delete(page);
			this.texts.set(page, hit);
			if (!wantMeta) return;
		}
		const wantImages = this.opts.dark && priority < 100 && !this.imagesLoaded.has(page) && !this.texts.has(page);
		const ephemeral = priority >= 100;
		const queued = this.textPending.get(page);
		if (queued !== undefined && queued <= priority) return;
		this.textPending.set(page, priority);
		const req = {
			t: "text" as const,
			page,
			images: wantImages,
			...(wantMeta ? {} : { meta: false }),
			...(ephemeral && { ephemeral: true }),
		};
		if (queued !== undefined) {
			// already requested: only raise its priority (a press is waiting on it)
			this.pool.request(`text:${page}`, priority, req, () => {});
			this.pool.pump();
			return;
		}
		this.pool.request(`text:${page}`, priority, req, (res) => {
			this.textPending.delete(page);
			if (res.t !== "text") {
				// Extraction failed: the page has no text, and waiters (search) move on.
				if (res.t === "error") {
					// Mark metaLoaded so visible frames do not loop re-requesting a permanently failed page,
					// and preserve already-extracted PageText if only the visible meta:true reload failed.
					this.metaLoaded.add(page);
					this.links.delete(page);
					if (!this.texts.has(page)) {
						this.dropSearchText(page);
						this.storeText(page, new PageText(new Uint32Array(0), new Float32Array(0)));
					}
					for (const fn of this.textWaiters.get(page) ?? []) fn();
					this.textWaiters.delete(page);
					this.textArrived(page);
				}
				return;
			}
			const r = res as TextResult;
			if (this.estimated[page]) this.applySizes([[page, r.size.w, r.size.h]]);
			this.storeText(page, new PageText(r.codes, r.boxes, r.size.h));
			if (r.meta !== false) {
				this.metaLoaded.add(page);
				if (r.links.length) this.links.set(page, r.links);
				else this.links.delete(page);
				if (r.widgets?.length) this.widgetsArrived(page, r.widgets);
			} else if (!this.metaLoaded.has(page) && this.canAim() && this.pagesIn(this.viewRect()).includes(page)) {
				// Page became visible while an offscreen `meta: false` search job was in flight: re-plan to load links/widgets.
				this.requestFrame();
			}
			if (wantImages || r.images.length) {
				this.imagesLoaded.add(page);
				if (r.images.length) {
					this.images.set(page, r.images);
					if (this.opts.dark) this.requestFrame();
				}
			} else if (this.opts.dark && !this.imagesLoaded.has(page) && this.canAim() && this.pagesIn(this.viewRect()).includes(page)) {
				// Dark mode was toggled on while a light-mode or search text job was in flight: trigger plan() to fetch images for this visible page.
				this.requestFrame();
			}
			for (const fn of this.textWaiters.get(page) ?? []) fn();
			this.textWaiters.delete(page);
			this.textArrived(page);
		});
		this.pool.pump();
	}

	private textArrived(page: number) {
		if (this.press?.waitingText === page && this.press.timer === null && this.touches.size === 1) {
			this.press.waitingText = undefined;
			this.longPress();
			return;
		}
		if (this.pendingPress?.page === page) {
			this.resolvePress(page);
			return;
		}
		if (this.dragging) this.updateDrag();
		else this.updateCursor(this.pointer.x, this.pointer.y);
	}

	// ---------------------------------------------------------------- tiles

	private baseScale(page: number) {
		const p = this.pages[page]!;
		return 2 ** Math.floor(Math.log2(BASE_MAX / Math.max(p.w, p.h)));
	}

	/** a whole-page bitmap (base or its preview) is on the GPU */
	private hasPageBitmap(page: number) {
		const s = this.baseScale(page);
		return !!(this.tiles.get(this.tileKey(page, s, 0, 0))?.tex || this.tiles.get(this.tileKey(page, s / PREVIEW_DIV, 0, 0))?.tex);
	}

	/** a whole-page bitmap (base or its preview) is uploaded or arrived for upload this frame */
	private hasReadyPageBitmap(page: number) {
		const s = this.baseScale(page);
		const base = this.tiles.get(this.tileKey(page, s, 0, 0));
		const prev = this.tiles.get(this.tileKey(page, s / PREVIEW_DIV, 0, 0));
		return !!(base?.tex || base?.arrived || prev?.tex || prev?.arrived);
	}

	private replanNow() {
		if (this.canAim() && !this.gl.lost) this.plan(performance.now());
	}

	private async renderThumbnail(page: number, width: number): Promise<{ buf: ArrayBuffer; w: number; h: number } | null> {
		if (this.estimated[page]) await this.knownSize(page);
		const size = this.pages[page];
		if (!size) throw new Error(`no page ${page}`);
		if (!Number.isFinite(width) || width <= 0 || size.w <= 0 || size.h <= 0) return null;
		const scale = width / size.w;
		const w = Math.max(1, Math.round(size.w * scale));
		const h = Math.max(1, Math.round(size.h * scale));
		const fast = this.readPageFromTiles(page, scale, w, h);
		if (fast) return fast;
		const editVersion = this.dirt.edited(page) ? this.dirt.version(page, null) : 0;
		const cacheKey = `${page}:${w}#${editVersion}`;
		const cached = this.thumbCache.get(cacheKey);
		if (cached) {
			this.thumbCache.delete(cacheKey);
			this.thumbCache.set(cacheKey, cached);
			return { buf: cached.buf.slice(0), w: cached.w, h: cached.h };
		}
		// Concurrent requests for one thumbnail share a job (the pool keeps one
		// callback per key). Callers only read the pixels.
		const key = `thumb:${cacheKey}`;
		let entry = this.thumbs.get(key);
		if (!entry) {
			const priority = this.pagesIn(this.viewRect()).includes(page) ? 15 : 600 + page;
			const promise = new Promise<{ buf: ArrayBuffer; w: number; h: number } | null>((resolve) => {
				this.pool.request(key, priority, { t: "tile", page, scale, x: 0, y: 0, w, h }, (res) => {
					this.thumbs.delete(key);
					const out = res.t === "tile" && res.buf ? { buf: res.buf, w: res.w, h: res.h } : null;
					if (out && !this.disposed && out.buf.byteLength <= 12 * 1024 * 1024) {
						this.thumbCache.delete(cacheKey);
						this.thumbCache.set(cacheKey, { buf: out.buf.slice(0), w: out.w, h: out.h });
						while (this.thumbCache.size > 2) {
							const oldest = this.thumbCache.keys().next().value;
							if (oldest === undefined) break;
							this.thumbCache.delete(oldest);
						}
					}
					resolve(out);
				});
				this.pool.pump();
			});
			entry = { promise, waiters: 0 };
			this.thumbs.set(key, entry);
		}
		entry.waiters++;
		const res = await entry.promise;
		if (!res) return null;
		// Concurrent callers share one raster job: clone the buffer so transferring one response does not detach another's.
		return entry.waiters > 1 ? { buf: res.buf.slice(0), w: res.w, h: res.h } : res;
	}

	private analyzeViewport(view: { x0: number; y0: number; x1: number; y1: number }) {
		const visible = this.pagesIn(view);
		if (visible.length === 0) return null;
		const entries: { p: number; r: { x: number; y: number; w: number; h: number }; visW: number; visH: number; visArea: number }[] = [];
		let totalArea = 0;
		for (const p of visible) {
			const r = this.layout[p];
			if (!r || r.w <= 0 || r.h <= 0) continue;
			const visW = Math.max(0, Math.min(r.x + r.w, view.x1) - Math.max(r.x, view.x0));
			const visH = Math.max(0, Math.min(r.y + r.h, view.y1) - Math.max(r.y, view.y0));
			const visArea = visW * visH;
			if (visArea <= 0) continue;
			entries.push({ p, r, visW, visH, visArea });
			totalArea += visArea;
		}
		if (entries.length === 0 || totalArea <= 0) return null;
		entries.sort((a, b) => b.visArea - a.visArea || a.p - b.p);
		const primary = entries[0]!;
		const primaryShare = primary.visArea / totalArea;
		const widthRatio = primary.visW / primary.r.w;
		const heightRatio = primary.visH / primary.r.h;
		const isCroppedOrSplit = (entries.length > 1 && primaryShare < 0.75) || widthRatio < 0.75 || heightRatio < 0.5;
		return { entries, primaryPage: primary.p, pages: entries.map((e) => e.p), isCroppedOrSplit };
	}

	private readViewportFromTiles(
		view: { x0: number; y0: number; x1: number; y1: number },
		entries: readonly { p: number; r: { x: number; y: number; w: number; h: number } }[],
		maxWidth: number,
	): { buf: ArrayBuffer; w: number; h: number } | null {
		if (!Number.isFinite(maxWidth) || maxWidth <= 0 || this.gl.lost || typeof this.gl.readTextures !== "function") return null;
		if (this.gl.kind === "canvas2d" && this.opts.dark) return null;

		let minX = Infinity;
		let minY = Infinity;
		let maxX = -Infinity;
		let maxY = -Infinity;
		for (const { r } of entries) {
			if (r.x < minX) minX = r.x;
			if (r.y < minY) minY = r.y;
			if (r.x + r.w > maxX) maxX = r.x + r.w;
			if (r.y + r.h > maxY) maxY = r.y + r.h;
		}
		const cropX0 = Math.max(view.x0, minX);
		const cropY0 = Math.max(view.y0, minY);
		const cropX1 = Math.min(view.x1, maxX);
		const cropY1 = Math.min(view.y1, maxY);
		const cropW = cropX1 - cropX0;
		const cropH = cropY1 - cropY0;
		if (!Number.isFinite(cropW) || !Number.isFinite(cropH) || cropW <= 0 || cropH <= 0) return null;

		const maxH = Math.max(1, Math.round(maxWidth * 1.5));
		const scaleToOut = Math.min(maxWidth / cropW, maxH / cropH);
		const outW = Math.max(1, Math.round(cropW * scaleToOut));
		const outH = Math.max(1, Math.round(cropH * scaleToOut));
		const kx = outW / cropW;
		const ky = outH / cropH;
		const target = this.targetScale;

		const draw: { tex: unknown; x: number; y: number; w: number; h: number }[] = [];
		const orderedPages = [...entries].sort((a, b) => a.p - b.p);
		for (const { p, r } of orderedPages) {
			const pageTiles = this.tilesByPage.get(p);
			if (!pageTiles || pageTiles.size === 0) return null;
			const vx0 = cropX0 - r.x;
			const vy0 = cropY0 - r.y;
			const vx1 = cropX1 - r.x;
			const vy1 = cropY1 - r.y;
			const lx0 = Math.max(0, vx0);
			const ly0 = Math.max(0, vy0);
			const lx1 = Math.min(r.w, vx1);
			const ly1 = Math.min(r.h, vy1);
			if (lx1 <= lx0 || ly1 <= ly0) continue;

			const ready: Tile[] = [];
			const scales = new Set<number>();
			for (const t of pageTiles) {
				if (!t.tex) continue;
				if (t.key !== this.tileKey(p, t.scale, t.x, t.y)) continue;
				if (t.x / t.scale >= lx1 || (t.x + t.w) / t.scale <= lx0 || t.y / t.scale >= ly1 || (t.y + t.h) / t.scale <= ly0) continue;
				ready.push(t);
				scales.add(t.scale);
			}
			if (ready.length === 0) return null;

			const base = this.baseScale(p);
			let covered = false;
			for (const s of scales) {
				if (s <= base) {
					if (this.tiles.get(this.tileKey(p, s, 0, 0))?.tex) {
						covered = true;
						break;
					}
					continue;
				}
				const pw = Math.round(r.w * s);
				const ph = Math.round(r.h * s);
				const px0 = Math.max(0, lx0 * s);
				const py0 = Math.max(0, ly0 * s);
				const px1 = Math.min(pw, lx1 * s);
				const py1 = Math.min(ph, ly1 * s);
				let complete = px1 > px0 && py1 > py0;
				for (let ty = Math.floor(py0 / TILE); ty * TILE < py1 && complete; ty++) {
					for (let tx = Math.floor(px0 / TILE); tx * TILE < px1; tx++) {
						if (!this.tiles.get(this.tileKey(p, s, tx * TILE, ty * TILE))?.tex) {
							complete = false;
							break;
						}
					}
				}
				if (complete) {
					covered = true;
					break;
				}
			}
			if (!covered) return null;

			ready.sort((a, b) => (a.scale === target ? 1 : 0) - (b.scale === target ? 1 : 0) || a.scale - b.scale);
			const sx = (r.x - cropX0) * kx;
			const sy = (r.y - cropY0) * ky;
			for (const t of ready) {
				draw.push({
					tex: t.tex,
					x: sx + (t.x / t.scale) * kx,
					y: sy + (t.y / t.scale) * ky,
					w: (t.w / t.scale) * kx,
					h: (t.h / t.scale) * ky,
				});
			}
		}
		if (draw.length === 0) return null;
		const clear: readonly [number, number, number] | undefined = entries.length > 1 ? [0.94, 0.94, 0.95] : undefined;
		const buf = this.gl.readTextures(draw, outW, outH, clear);
		return buf ? { buf, w: outW, h: outH } : null;
	}

	/** Composite `page` from already-uploaded light-mode tiles when a complete set covers it at >= 85% of `reqScale`. */
	private readPageFromTiles(page: number, reqScale: number, w: number, h: number): { buf: ArrayBuffer; w: number; h: number } | null {
		if (!Number.isFinite(reqScale) || reqScale <= 0 || this.gl.lost || typeof this.gl.readTextures !== "function") return null;
		if (this.gl.kind === "canvas2d" && this.opts.dark) return null;
		const size = this.pages[page];
		const pageTiles = this.tilesByPage.get(page);
		if (!size || !pageTiles || pageTiles.size === 0) return null;

		const minScale = reqScale * 0.85;
		const scales = new Set<number>();
		for (const tile of pageTiles) {
			if (tile.tex && tile.scale >= minScale) scales.add(tile.scale);
		}
		if (scales.size === 0) return null;

		const base = this.baseScale(page);
		const sorted = [...scales].sort((a, b) => a - b);
		for (const s of sorted) {
			if (s <= base) {
				const tile = this.tiles.get(this.tileKey(page, s, 0, 0));
				if (!tile?.tex) continue;
				const buf = this.gl.readTextures([{ tex: tile.tex, x: 0, y: 0, w, h }], w, h);
				if (buf) return { buf, w, h };
				continue;
			}
			const pw = Math.round(size.w * s);
			const ph = Math.round(size.h * s);
			const cols = Math.ceil(pw / TILE);
			const rows = Math.ceil(ph / TILE);
			const kx = w / pw;
			const ky = h / ph;
			const draw: { tex: unknown; x: number; y: number; w: number; h: number }[] = [];
			let complete = true;
			for (let ty = 0; ty < rows && complete; ty++) {
				for (let tx = 0; tx < cols; tx++) {
					const tile = this.tiles.get(this.tileKey(page, s, tx * TILE, ty * TILE));
					if (!tile?.tex) {
						complete = false;
						break;
					}
					draw.push({ tex: tile.tex, x: tile.x * kx, y: tile.y * ky, w: tile.w * kx, h: tile.h * ky });
				}
			}
			if (!complete || draw.length === 0) continue;
			const buf = this.gl.readTextures(draw, w, h);
			if (buf) return { buf, w, h };
		}
		return null;
	}

	private tileKey(page: number, scale: number, x: number, y: number, tag = this.bakeTag()) {
		const key = `${page}:${scale}:${x}:${y}${tag}`;
		if (!this.dirt.edited(page)) return key;
		const box: Box | null = scale <= this.baseScale(page) ? null : [x / scale, y / scale, (x + TILE) / scale, (y + TILE) / scale];
		const v = this.dirt.version(page, box);
		return v ? `${key}#${v}` : key;
	}

	/** 2D tiles are baked by the workers, so a gamma or tone change makes them different tiles. */
	private cachedBakeTag = "";
	private cachedBakeGamma = NaN;
	private cachedBakeDark = false;
	private cachedBakePaper: readonly [number, number, number] | null = null;
	private cachedBakeInk: readonly [number, number, number] | null = null;
	private bakeTag() {
		if (this.gl.kind !== "canvas2d") return "";
		const { gamma, dark, paper, ink } = this.opts;
		if (
			this.cachedBakeGamma === gamma &&
			this.cachedBakeDark === dark &&
			(!dark ||
				(this.cachedBakePaper !== null &&
					this.cachedBakeInk !== null &&
					this.cachedBakePaper[0] === paper[0] &&
					this.cachedBakePaper[1] === paper[1] &&
					this.cachedBakePaper[2] === paper[2] &&
					this.cachedBakeInk[0] === ink[0] &&
					this.cachedBakeInk[1] === ink[1] &&
					this.cachedBakeInk[2] === ink[2]))
		) {
			return this.cachedBakeTag;
		}
		this.cachedBakeGamma = gamma;
		this.cachedBakeDark = dark;
		this.cachedBakePaper = dark ? [paper[0], paper[1], paper[2]] : null;
		this.cachedBakeInk = dark ? [ink[0], ink[1], ink[2]] : null;
		this.cachedBakeTag = dark ? `@${gamma}|${paper.join()}|${ink.join()}` : `@${gamma}`;
		return this.cachedBakeTag;
	}

	private bake() {
		if (this.gl.kind !== "canvas2d") return undefined;
		const { gamma, dark, paper, ink } = this.opts;
		return { gamma, tone: dark ? [...paper, ...ink] : null };
	}

	/** 2D tiles live in the renderer's RAM, next to everything else, so they get a smaller budget than GPU textures. */
	private budgetBytes() {
		const mb = this.gl.kind === "canvas2d" ? Math.min(this.opts.textureBudgetMB, CANVAS2D_BUDGET_MB) : this.opts.textureBudgetMB;
		return mb * 1024 * 1024;
	}

	/** GL uploads copy an ImageBitmap; Canvas 2D owns its ImageBitmap and closes it in free(). */
	private release(pixels: Uint8Array | ImageBitmap, alwaysClose = false) {
		if (!(pixels instanceof Uint8Array) && (alwaysClose || this.gl.kind === "webgl2")) pixels.close();
	}

	private syncTone() {
		this.gl.setTone(this.opts.dark ? { paper: this.opts.paper, ink: this.opts.ink } : null);
	}

	private tileMatchesBakeTag(tile: Tile, tag: string) {
		return tile.bakeTag === undefined || tile.bakeTag === tag;
	}

	private dropMismatchedTiles(tag: string) {
		if (this.arrived.length > 0) {
			this.arrived = this.arrived.filter(({ tile, pixels }) => {
				if (this.tileMatchesBakeTag(tile, tag)) return true;
				this.release(pixels, true);
				tile.arrived = false;
				return false;
			});
		}
		for (const tile of [...this.tiles.values()]) {
			if (!this.tileMatchesBakeTag(tile, tag)) this.dropTile(tile);
		}
	}

	private ensureTile(page: number, scale: number, x: number, y: number, w: number, h: number, priority: number, keep: Set<string>, pin = false, precomputedKey?: string) {
		const tag = this.bakeTag();
		const key = precomputedKey ?? this.tileKey(page, scale, x, y, tag);
		if (pin) this.pinned.add(key);
		const existing = this.tiles.get(key);
		if (existing) existing.lastWanted = this.frameId;
		if (existing && (existing.tex || existing.arrived || existing.failed || existing.loading)) return;
		let tile = existing;
		if (!tile) {
			tile = { key, page, scale, x, y, w, h, tex: null, arrived: false, lastUsed: 0, lastWanted: this.frameId, bakeTag: tag };
			this.tiles.set(key, tile);
			this.placeholders.add(tile);
			let set = this.tilesByPage.get(page);
			if (!set) this.tilesByPage.set(page, (set = new Set()));
			set.add(tile);
		}
		// Not kept for the pool while it loads from the cache: a queued raster job for it is dropped.
		if (scale === this.baseScale(page) && !this.dirt.edited(page) && this.cache?.has(page, scale, w, h, tag)) {
			this.loadCached(tile);
			return;
		}
		if (this.eagerKey === key) return;
		keep.add(key);
		this.requestTile(tile, priority);
	}

	private loadCached(tile: Tile) {
		tile.loading = true;
		this.placeholders.delete(tile);
		const tag = this.bakeTag();
		void this.cache!.get(tile.page, tile.scale, tile.w, tile.h, tag).then((bitmap) => {
			tile.loading = false;
			if (this.disposed || this.tiles.get(tile.key) !== tile || tag !== this.bakeTag() || tile.tex || tile.arrived || !bitmap || bitmap.width !== tile.w || bitmap.height !== tile.h) {
				if (bitmap) this.release(bitmap, true);
				if (this.disposed) return;
				if (this.tiles.get(tile.key) === tile && tag !== this.bakeTag() && !tile.tex) {
					this.dropTile(tile);
				} else if (this.tiles.get(tile.key) === tile && !tile.tex && !tile.arrived && !tile.failed) {
					this.placeholders.add(tile);
				}
				// a miss renders it as usual on the next plan
				this.requestFrame();
				return;
			}
			this.firstTileAt ||= epochNow();
			this.cacheHits++;
			tile.arrived = true;
			if (tag) this.gl.warm?.(bitmap);
			this.arrived.push({ tile, pixels: bitmap, baked: tag !== "" });
			this.paintNow();
		});
	}

	private maybeCacheTile(page: number, scale: number, w: number, h: number, pixels: Uint8Array | ImageBitmap, ms: number, baked: boolean, tag: string) {
		// Slow pages are worth keeping for the next open; cheap ones render faster than they decode.
		// Never after an edit: the cache holds the document as it was opened.
		if (!this.cache || this.dirt.any || ms < CACHE_MIN_MS || scale !== this.baseScale(page)) return;
		if (pixels instanceof Uint8Array) {
			this.cache.put(page, scale, pixels, w, h, baked ? tag : "");
			if (this.cache.queued) this.cacheWhenIdle();
		} else if (typeof createImageBitmap === "function") {
			// Give TileCache its own ImageBitmap handle so Canvas2DCompositor.free() can deterministically close its copy.
			void createImageBitmap(pixels).then(
				(copy) => {
					if (!this.disposed && this.cache && !this.dirt.any) {
						this.cache.put(page, scale, copy, w, h, baked ? tag : "", true);
						if (this.cache.queued) this.cacheWhenIdle();
					} else copy.close();
				},
				() => {},
			);
		}
	}

	/** Uploads and draws immediately on first-tile arrival instead of waiting an extra vsync rAF. */
	private paintNow() {
		if (!this.painted && this.canAim() && !this.gl.lost && !this.inFrame && (this.gl.kind === "webgl2" || typeof OffscreenCanvas !== "undefined" || typeof document !== "undefined")) {
			const now = performance.now();
			this.wantedAt = now;
			this.dirty = true;
			this.frame(now);
		} else {
			this.requestFrame();
		}
	}

	private requestTile(tile: Tile, priority: number) {
		const { key, page, scale, x, y, w, h } = tile;
		const asked = performance.now();
		const size = this.pages[page]!;
		const frac = (w * h) / Math.max(1, Math.round(size.w * scale) * Math.round(size.h * scale));
		const bake = this.bake();
		const tag = this.bakeTag();
		this.pool.request(key, priority, { t: "tile", page, scale, x, y, w, h, ...(bake && { bake }) }, (res) => {
			if (res.t === "error") {
				const cur = this.tiles.get(key) ?? tile;
				cur.failed = true;
				this.placeholders.delete(cur);
				this.placeholders.delete(tile);
				this.requestFrame();
			}
			if (res.t !== "tile") return;
			const r = res as TileResult;
			this.tileMs.push(r.ms);
			if (!this.firstTileAt && (!this.canAim() || this.pagesIn(this.viewRect()).includes(page))) {
				this.firstTileAt = epochNow();
				this.firstTileRasterMs ||= r.ms;
			}
			if (this.tileLog.length < 5000) this.tileLog.push({ page, base: scale <= this.baseScale(page), ms: r.ms, waitMs: performance.now() - asked });
			const pixels = r.bitmap ?? new Uint8Array(r.buf!);
			if (!fitsTile(pixels, w, h)) {
				// The worker answered with the wrong size: blank rather than crash the compositor.
				this.release(pixels, true);
				if (this.tiles.get(key) === tile && !tile.tex && !tile.arrived) {
					tile.failed = true;
					this.placeholders.delete(tile);
				}
				this.requestFrame();
				return;
			}
			// The pool answers the first request for a key: the tile there now may have been made again at another size.
			const live = this.tiles.get(key);
			const target = live && !live.tex && !live.arrived && !live.failed && live.w === w && live.h === h && tag === this.bakeTag() ? live : null;
			if (!target) {
				this.release(pixels, true);
				if (live === tile && tag !== this.bakeTag() && !tile.tex) this.dropTile(tile);
				else if (live && !live.tex && !live.arrived && !live.failed) this.requestFrame();
				return;
			}
			if (!r.degraded) this.maybeCacheTile(page, scale, w, h, pixels, r.ms, !!r.baked, tag);
			target.arrived = true;
			this.placeholders.delete(target);
			if (r.bitmap && r.baked) this.gl.warm?.(r.bitmap);
			this.arrived.push({ tile: target, pixels, baked: !!r.baked });
			this.paintNow();
		}, Math.min(1, frac));
	}

	/** Visible doc-space rect, optionally grown by a fraction of the viewport. */
	private viewRect(grow = 0, cam: Camera = this.cam) {
		const w = this.vw / cam.zoom;
		const h = this.vh / cam.zoom;
		return { x0: cam.x - w * grow, y0: cam.y - h * grow, x1: cam.x + w * (1 + grow), y1: cam.y + h * (1 + grow) };
	}

	private pagesIn(v: { y0: number; y1: number }) {
		const out: number[] = [];
		if (this.layout.length === 0) return out;
		const strict = v.y1 > v.y0;
		for (let p = this.pageAtDocY(v.y0); p < this.layout.length; p++) {
			const r = this.layout[p]!;
			if (strict ? r.y >= v.y1 : r.y > v.y1) break;
			if (strict ? r.y + r.h > v.y0 : r.y + r.h >= v.y0) out.push(p);
		}
		return out;
	}

	private plan(now: number) {
		// A flight plans for where the camera is going, not where it is: the
		// destination's bitmaps and sharp tiles are fetched while it moves.
		const flight = this.flight;
		const cam = flight ? flight.to : this.cam;
		const S = cam.zoom * this.motionDpr(now);
		const zooming = !flight && this.zooming(now);
		// Even a single step defers offscreen work. A late rAF timestamp can precede the timer.
		const recentZoom = this.recentZoom(now);
		if (recentZoom && !flight && !this.settleTimer) this.requestFrame();
		const adaptive = this.adaptive;
		const moving = this.moving(now);
		// While the zoom is moving, quantize down to a half-octave pyramid (sqrt(2) steps) so
		// tiles are reused across frames without 2x-linear (up to 3.7x-area) VRAM oversampling;
		// once zoom settles, render at the exact scale.
		const raw = zooming ? 2 ** (Math.floor(Math.log2(S) * 2 + 1e-6) / 2) : S;
		this.targetScale = Math.round(raw * 4096) / 4096;
		const keep = new Set<string>();
		this.pinned.clear();
		// Near the texture budget, keep what is cached ahead but stop fetching more.
		// Off-screen base tiles check non-evictable drawn bytes plus planned whole-page (base/preview)
		// bytes rather than total textureBytes: old LRU tiles and off-screen sharp look-ahead tiles
		// never block the next page's base bitmap, while drawn + planned base tiles (including sharp
		// tiles still drawn on visible pages after zooming out) still stop zoomed-out thrashing.
		const budgetBytes = this.budgetBytes();
		const roomAhead = this.gl.textureBytes < budgetBytes * 0.8;
		// When total textureBytes is already below 80% of budget, plannedBaseBytes (a subset) is guaranteed below 80% too.
		let baseRoomAhead = roomAhead;
		if (!baseRoomAhead) {
			let plannedBaseBytes = 0;
			const limit = budgetBytes * 0.8;
			const prevFrame = this.frameId - 1;
			for (const t of this.tiles.values()) {
				if (t.tex && (t.lastUsed >= prevFrame || (t.lastWanted >= prevFrame && t.scale <= this.baseScale(t.page)))) {
					plannedBaseBytes += t.w * t.h * 4;
					if (plannedBaseBytes >= limit) break;
				}
			}
			baseRoomAhead = plannedBaseBytes < limit;
		}
		const remote = this.pool.affinity;
		// While remote pages are still opening, flying, or waiting to paint sharp — or during a
		// programmatic jump flight / post-jump sharp wait — dedicate all workers to the landing target
		// instead of rasterising intermediate scrolled-past pages or offscreen neighbours.
		const remoteBusy = remote && (!this.painted || this.sharpWait !== null || !!flight);
		const jumpFocus = !!flight || this.sharpWait?.cause === "jump";
		const focusOnly = remoteBusy || jumpFocus;
		const view = this.viewRect(0, cam);
		const grow = focusOnly ? 0 : remote || this.uploadPacer.throttled ? 0.25 : 0.75;
		const ahead = this.viewRect(grow, cam);
		let arrivedBytes = 0;
		for (const item of this.arrived) arrivedBytes += item.tile.w * item.tile.h * 4;
		const uploadBackpressure = this.uploadPacer.backpressured(this.arrived.length, arrivedBytes);
		const visible = this.pagesIn(this.viewRect());
		const targetVisible = flight ? this.pagesIn(view) : visible;
		const near = focusOnly ? targetVisible : this.pagesIn(ahead);
		const cx = (view.x0 + view.x1) / 2;
		const cy = (view.y0 + view.y1) / 2;
		const shown = new Set(targetVisible);
		const remoteScroll = remote && !focusOnly && moving;
		const padBefore = focusOnly ? 0 : !remote ? 3 : remoteScroll && this.scrollDir < 0 ? 3 : 1;
		const padAfter = focusOnly ? 0 : !remote ? 3 : remoteScroll && this.scrollDir > 0 ? 3 : 1;
		const first = Math.max(0, (near[0] ?? 0) - padBefore);
		const last = Math.min(this.layout.length - 1, (near[near.length - 1] ?? 0) + padAfter);
		// Pages whose size is still an estimate get their size first, and no tiles until then.
		this.requestSizes(targetVisible, -2);
		if (!focusOnly && this.unknown > 0) {
			const lookAheadSizes: number[] = [];
			for (let p = first; p <= last; p++) {
				if (!shown.has(p) && this.estimated[p]) lookAheadSizes.push(p);
			}
			if (lookAheadSizes.length) {
				lookAheadSizes.sort((a, b) => Math.abs(this.layout[a]!.y + this.layout[a]!.h / 2 - cy) - Math.abs(this.layout[b]!.y + this.layout[b]!.h / 2 - cy));
				this.requestSizes(lookAheadSizes, remoteScroll ? 8 : 14);
			}
		}
		if (!jumpFocus) this.backgroundSizes(visible[0] ?? 0);
		const tag = this.bakeTag();
		const baseTile = (p: number, priority: number, pin = false) => {
			if (this.estimated[p]) return;
			const s = this.baseScale(p);
			const size = this.pages[p]!;
			const w = Math.round(size.w * s);
			const h = Math.round(size.h * s);
			const key = this.tileKey(p, s, 0, 0, tag);
			if (keep.has(key)) return;
			// A heavy page about to be blank shows a coarse pass while its base renders; scans gain nothing (decode-bound).
			const base = this.tiles.get(key);
			if (!pin && !shown.has(p) && !baseRoomAhead && !base) return;
			if ((pin || shown.has(p)) && !base?.tex && !base?.arrived && !base?.loading) {
				const cost = this.pool.predict(p);
				const ps = s / PREVIEW_DIV;
				if (cost.ms > PREVIEW_MS && cost.overhead < cost.ms * 0.3) this.ensureTile(p, ps, 0, 0, Math.max(1, Math.round(size.w * ps)), Math.max(1, Math.round(size.h * ps)), priority - 0.5, keep, pin);
			}
			this.ensureTile(p, s, 0, 0, w, h, priority, keep, pin, key);
		};

		// 0. flight: pin and prioritise destination base bitmaps first; on local docs also pin the
		// ease-in start view's base bitmaps right behind them (no intermediate sharp tiles or neighbours)
		// so long teleported flights never slide in across a blank page.
		if (flight) {
			for (const p of targetVisible) baseTile(p, -1 + Math.abs(this.layout[p]!.y + this.layout[p]!.h / 2 - cy) / 1e6, true);
			if (!remote) {
				for (const p of this.pagesIn(this.viewRect(0, flight.from))) baseTile(p, -0.5 + Math.abs(this.layout[p]!.y + this.layout[p]!.h / 2 - cy) / 1e6, true);
			}
		}

		// 1. a whole-page base bitmap for everything near the viewport: never blank.
		// Visible base tiles run first (0); while actively scrolling a remote PDF, upcoming base tiles run ahead of visible sharp tiles (10).
		const nearSet = new Set(near);
		const firstShown = targetVisible[0] ?? 0;
		const lastShown = targetVisible[targetVisible.length - 1] ?? -1;
		for (let p = first; p <= last; p++) {
			const aheadInDir = remoteScroll && (this.scrollDir > 0 ? p > lastShown : this.scrollDir < 0 ? p < firstShown : false);
			const basePrio = shown.has(p) ? 0 : aheadInDir ? 9 : nearSet.has(p) ? 15 : 25;
			baseTile(p, basePrio + Math.abs(this.layout[p]!.y + this.layout[p]!.h / 2 - cy) / 1e6);
		}

		// 2. sharp tiles: destination/visible first (by distance from centre), then look-ahead.
		// Skip intermediate scrolled-past pages during flight, offscreen look-ahead while focused on a jump/remote target,
		// recent zoom (a repeated command may change scale again), when arrived uploads already back up behind the per-frame
		// upload pacer, during active remote scrolling, and on 2D adaptive motion where raster competes with frame blits.
		const sharpPasses = [
			...(adaptive && zooming ? [] : [[targetVisible, view, 10] as const]),
			...(focusOnly || recentZoom || uploadBackpressure || remoteScroll || (adaptive && moving) ? [] : [[near, ahead, 30] as const]),
		];
		for (const [pages, region, base] of sharpPasses) {
			for (const p of pages) {
				if (base === 10 && !jumpFocus) {
					this.requestText(p, 20);
					if (this.opts.dark && this.texts.has(p)) this.requestImages(p, 25);
				}
				if (this.estimated[p]) continue;
				const s = this.targetScale;
				if (s <= this.baseScale(p)) continue;
				const r = this.layout[p]!;
				const pw = Math.round(r.w * s);
				const ph = Math.round(r.h * s);
				const lx0 = Math.max(0, (region.x0 - r.x) * s);
				const ly0 = Math.max(0, (region.y0 - r.y) * s);
				const lx1 = Math.min(pw, (region.x1 - r.x) * s);
				const ly1 = Math.min(ph, (region.y1 - r.y) * s);
				if (lx1 <= lx0 || ly1 <= ly0) continue;
				for (let ty = Math.floor(ly0 / TILE); ty * TILE < ly1; ty++) {
					for (let tx = Math.floor(lx0 / TILE); tx * TILE < lx1; tx++) {
						const x = tx * TILE;
						const y = ty * TILE;
						const dx = r.x + (x + TILE / 2) / s - cx;
						const dy = r.y + (y + TILE / 2) / s - cy;
						const key = this.tileKey(p, s, x, y, tag);
						// A later pass must not demote a tile an earlier one asked for (the pool keeps the last priority).
						if (base !== 10 && keep.has(key)) continue;
						if (base !== 10 && !roomAhead && !this.tiles.has(key)) continue;
						const prio = base + Math.hypot(dx, dy) * cam.zoom * 1e-4;
						this.ensureTile(p, s, x, y, Math.min(TILE, pw - x), Math.min(TILE, ph - y), prio, keep, !!flight && base === 10, key);
					}
				}
			}
		}
		this.pool.retain(keep);
		this.pool.pump();
		// Placeholder tiles that will never be rendered are forgotten.
		if (this.placeholders.size > 0) {
			for (const tile of this.placeholders) {
				if (!tile.tex && !tile.arrived && !tile.failed && !tile.loading && tile.key !== this.eagerKey && !keep.has(tile.key) && !this.pool.has(tile.key)) this.dropTile(tile);
			}
		}
		return visible;
	}

	/** Frees the pre-edit bitmaps a fresh tile replaces (a whole-page bitmap replaces the coarser preview too). */
	private dropReplaced(fresh: Tile) {
		if (this.isStale(fresh)) return;
		const whole = fresh.scale === this.baseScale(fresh.page);
		for (const t of this.tilesByPage.get(fresh.page) ?? []) {
			if (t === fresh || !t.tex || !this.isStale(t)) continue;
			if ((t.scale === fresh.scale && t.x === fresh.x && t.y === fresh.y) || (whole && t.scale < fresh.scale)) this.dropTile(t);
		}
	}

	private dropTile(tile: Tile) {
		if (this.tiles.get(tile.key) === tile) this.tiles.delete(tile.key);
		this.placeholders.delete(tile);
		this.tilesByPage.get(tile.page)?.delete(tile);
		if (tile.tex) {
			this.gl.free(tile.tex, tile.w, tile.h);
			tile.tex = null;
		}
	}


	/** Uploads arrived tiles, most visible first, within a paced byte & time budget so one frame never carries a burst. */
	private uploadArrived(visible: number[], moving: boolean) {
		const t0 = performance.now();
		let bytes = 0;
		const bakeTag = this.bakeTag();
		// Ensure Canvas 2D sees the active tone before uploading any unbaked tile so tone baking stays budgeted here, not in drawTexture().
		this.syncTone();
		// Off-screen pixels nothing plans any more (and stale canvas2d bake variants) are dropped; on-screen ones still serve as fallbacks.
		const stale = (tile: Tile) =>
			!this.tileMatchesBakeTag(tile, bakeTag) ||
			(tile.lastWanted !== this.frameId && (!visible.includes(tile.page) || tile.scale === this.targetScale));
		if (this.arrived.some((a) => stale(a.tile))) {
			this.arrived = this.arrived.filter(({ tile, pixels }) => {
				if (!stale(tile)) return true;
				this.release(pixels, true);
				tile.arrived = false;
				if (this.tiles.get(tile.key) === tile && !tile.tex) this.dropTile(tile);
				return false;
			});
		}
		const priorityPages = this.flight ? this.pagesIn(this.viewRect(0, this.flight.to)) : visible;
		const rankOf = (t: Tile) => uploadRank(t, priorityPages, this.frameId, this.baseScale(t.page), this.targetScale);
		if (this.arrived.length > 1) {
			this.arrived.sort((a, b) => rankOf(a.tile) - rankOf(b.tile));
		}
		const jump = !moving && this.sharpWait?.cause === "jump";
		const budgetMs = jump ? JUMP_UPLOAD_BUDGET_MS : UPLOAD_BUDGET_MS;
		while (this.arrived.length > 0 && (bytes === 0 || performance.now() - t0 < budgetMs)) {
			const next = this.arrived[0]!;
			const tileBytes = next.tile.w * next.tile.h * 4;
			const nextRank = rankOf(next.tile);
			if (!this.uploadPacer.canUpload(nextRank, tileBytes, bytes, moving, jump)) break;
			this.arrived.shift();
			const { tile, pixels, baked } = next;
			tile.arrived = false;
			if (this.tiles.get(tile.key) !== tile || tile.tex) {
				this.release(pixels, true);
				continue;
			}
			if (!fitsTile(pixels, tile.w, tile.h)) {
				this.release(pixels, true);
				if (!tile.failed && !tile.loading) this.placeholders.add(tile);
				continue;
			}
			tile.tex = this.gl.upload(pixels, tile.w, tile.h, this.opts.gamma, baked);
			// Canvas 2D only retains ownership of an ImageBitmap when `baked` is true and upload succeeded; otherwise close it immediately.
			this.release(pixels, !tile.tex || (this.gl.kind === "canvas2d" && !baked));
			// Lost mid-frame: fetch it again after the restore.
			if (!tile.tex) {
				if (!tile.failed && !tile.loading) this.placeholders.add(tile);
				break;
			}
			tile.baked = !!baked;
			if (this.dirt.edited(tile.page)) this.dropReplaced(tile);
			bytes += tileBytes;
		}
		// A jump's burst goes past the paced budget on purpose: how late it runs says nothing about that budget.
		this.uploadPacer.recordUpload(jump ? 0 : bytes);
		if (bytes > this.uploadPeak) this.uploadPeak = bytes;
	}

	/**
	 * Over the texture budget, drop least recently drawn tiles back to 85% of
	 * it, a few MB per frame: freeing a whole batch at once is a GPU burst. Over
	 * the hard budget everything needed goes at once.
	 */
	private evict(frameId: number) {
		const budget = this.budgetBytes();
		if (this.gl.textureBytes > budget || this.evicting > 0) this.gl.trim?.();
		if (this.gl.textureBytes <= this.evicting) this.evicting = 0;
		if (this.gl.textureBytes <= budget) {
			if (this.evicting === 0) return;
		} else if (this.evicting === 0) this.evicting = budget * 0.85;
		const floor = Math.max(this.evicting, this.gl.textureBytes - EVICT_STEP);
		const target1 = Math.min(floor, budget);
		// Tiles this frame drew or planned (look-ahead) stay: evicting a planned
		// tile only makes the next plan request it again.
		// `this.tiles` is kept in LRU order on draw, so one forward pass visits oldest first;
		// free() may park 512x512 textures in the pool (counted in textureBytes) or free 2x bytes
		// for toned 2D tiles, so track minimum freed bytes and trim once after the pass.
		const evictPass = (targetBytes: number, ahead: boolean) => {
			if (this.gl.textureBytes <= targetBytes) return;
			let bytes = this.gl.textureBytes;
			let dropped = 0;
			for (const t of this.tiles.values()) {
				if (bytes <= targetBytes) break;
				if (!t.tex || t.lastUsed === frameId || (ahead ? this.pinned.has(t.key) : t.lastWanted === frameId)) continue;
				const before = this.gl.textureBytes;
				const tileBytes = t.w * t.h * 4;
				this.dropTile(t);
				const delta = before - this.gl.textureBytes;
				bytes -= delta > tileBytes ? delta : tileBytes;
				dropped++;
			}
			if (dropped > 0) this.gl.trim?.();
		};
		evictPass(target1, false);
		if (this.gl.textureBytes <= this.evicting) this.evicting = 0;
		// Still over: give up look-ahead tiles too (never what is on screen, nor a
		// flight's destination).
		evictPass(budget, true);
	}

	private evicting = 0;

	// ---------------------------------------------------------------- frame

	requestFrame() {
		this.dirty = true;
		if (this.scheduled || this.disposed) return;
		this.scheduled = true;
		const t = performance.now();
		// Input queued behind a long frame is handled the moment it ends: that frame is late, not idle.
		this.wantedAt = this.inFrame || t - this.frameEnd < 2 ? this.lastFrame : t;
		this.raf((t) => {
			this.scheduled = false;
			if (!this.disposed) this.frame(t);
		});
	}

	private frameId = 0;
	private painted = false;

	private get adaptive() {
		return this.gl.kind === "canvas2d" && this.opts.adaptive !== false;
	}

	private moving(now: number) {
		return !this.flight && now - this.lastMoveAt < MOVE_SETTLE_MS;
	}

	/** Device pixels per CSS pixel for this frame's sharp tiles and 2D canvas. */
	private motionDpr(now: number) {
		return this.adaptive ? motionScale(this.dpr, this.motion.low, this.moving(now)) : this.dpr;
	}

	private trackMotion(now: number) {
		const c = this.cam;
		const m = this.movedCam;
		if (c.x === m.x && c.y === m.y && c.zoom === m.zoom) return;
		this.movedCam = { ...c };
		this.lastMoveAt = now;
		// A frame once the camera rests brings back full resolution and look-ahead.
		if ((!this.adaptive && !this.pool.affinity) || this.disposed) return;
		if (this.moveTimer) clearTimeout(this.moveTimer);
		this.moveTimer = setTimeout(() => {
			this.moveTimer = null;
			this.requestFrame();
		}, MOVE_SETTLE_MS + 10);
	}

	private frame(now: number) {
		// A lost context draws nothing; `contextRestored` asks for a frame.
		if (!this.dirty || !this.canAim() || this.disposed || this.gl.lost) return;
		const cpu0 = performance.now();
		const dt = this.lastFrame ? Math.min(64, now - this.lastFrame) : 16;
		if (this.lastFrame) this.recordFrame(now);
		this.lastFrame = now;
		this.dirty = false;
		this.frameId++;
		this.inFrame = true;

		let moving = this.stepFlight(now);
		// touch momentum
		if (Math.abs(this.velocity.x) + Math.abs(this.velocity.y) > 0.02) {
			this.panBy(this.velocity.x * dt, this.velocity.y * dt);
			const decay = Math.exp(-dt / 325);
			this.velocity.x *= decay;
			this.velocity.y *= decay;
			moving = true;
		}
		// selection autoscroll
		if (this.dragging) {
			const { x, y } = this.pointer;
			const edge = (v: number, max: number) =>
				v < AUTOSCROLL_EDGE ? v - AUTOSCROLL_EDGE : v > max - AUTOSCROLL_EDGE ? v - (max - AUTOSCROLL_EDGE) : 0;
			const ex = edge(x, this.vw);
			const ey = edge(y, this.vh);
			if (ex || ey) {
				this.panBy(ex * dt * 0.02, ey * dt * 0.02);
				this.updateDrag();
				moving = true;
			}
		}

		this.trackMotion(now);
		const visible = this.plan(now);
		const activeMotion = moving || this.moving(now) || this.zooming(now);
		this.uploadArrived(visible, activeMotion);
		const { sharp, settled } = this.draw(visible, now);
		if (this.marksAnimating(now)) moving = true;
		this.evict(this.frameId);
		const fullDpr = this.motionDpr(now) === this.dpr;
		this.reportSharp(sharp && fullDpr, settled && fullDpr, now);

		this.cpuTimes.push(performance.now() - cpu0);
		this.reportView(visible);
		this.reportStats(now);

		this.animating = moving || this.arrived.length > 0 || this.dirty;
		if (this.cache?.queued) this.cacheWhenIdle();
		if (this.animating) this.requestFrame();
		this.inFrame = false;
		this.frameEnd = performance.now();
		if (this.debugFrames && this.debugFrames.length < 20000) {
			const c = this.cam;
			const d = this.debugCam;
			this.debugFrames.push(c.x !== d.x || c.y !== d.y || c.zoom !== d.zoom ? this.frameEnd : -this.frameEnd);
			this.debugCam = { ...c };
			const work = this.frameEnd - cpu0;
			const ch = new MessageChannel();
			ch.port1.onmessage = () => this.debugWork?.push([work, performance.now() - this.frameEnd]);
			ch.port2.postMessage(0);
		}
	}

	/** device pixels per css pixel of the canvas buffer (below `dpr` mid-zoom on the 2D compositor) */
	private drawnDpr = 1;

	/** benches only: when each frame finished (negative: the camera did not move), when set to an array */
	debugFrames: number[] | null = null;
	/** benches only: per frame, ms in frame() and ms until the thread is free after it (the canvas commit, queued messages) */
	debugWork: [number, number][] | null = null;
	private debugCam: Camera = { x: 0, y: 0, zoom: 0 };

	private recordFrame(now: number) {
		const continuous = this.wantedAt === this.lastFrame;
		const ms = now - (continuous ? this.lastFrame : Math.min(now, this.wantedAt));
		if (ms > SUSPENDED_MS) return;
		// Wheel and touch input after a gap is not continuous, but a late frame there is just as visible.
		if (this.adaptive && this.lastMoveAt === this.lastFrame) this.motion.observe(ms);
		if (continuous) this.frameTimes.push(ms);
		this.uploadPacer.observeFrame(ms, continuous);
		this.windowFrames++;
		if (ms > this.worstFrame) this.worstFrame = ms;
		if (ms > 33) this.over33++;
		if (ms > 50) this.over50++;
		if (ms > 100) this.over100++;
	}

	private reportSharp(sharp: boolean, settled: boolean, now: number) {
		const wait = this.sharpWait;
		if (!wait || this.flight) return;
		const t = performance.now();
		if (t - wait.since > 15000) {
			this.sharpWait = null;
			if (this.pool.affinity || wait.cause === "jump") this.requestFrame();
		} else if (!this.zooming(now)) {
			if (sharp) {
				this.sharpWait = null;
				this.emit({ type: "sharp", cause: wait.cause, ms: t - wait.since });
				if (this.pool.affinity || wait.cause === "jump") this.requestFrame();
			} else if (settled) {
				// Visible pages finished (some tiles failed): release jump/remote focus without emitting a false sharp event.
				this.sharpWait = null;
				if (this.pool.affinity || wait.cause === "jump") this.requestFrame();
			}
		}
	}

	/** Highlight opacity from its fade-in and any flash pulse. */
	private markAlpha(id: string, now: number) {
		let a = 1;
		const born = this.born.get(id);
		if (born !== undefined && now - born < FADE_IN_MS) a *= easeOutCubic(Math.max(0, now - born) / FADE_IN_MS);
		const p = this.pulses.get(id);
		if (p?.kind === "flash") a *= flashCurve(Math.max(0, now - p.start) / p.dur);
		return a;
	}

	private marksAnimating(now: number) {
		for (const born of this.born.values()) if (now - born < FADE_IN_MS) return true;
		for (const [id, p] of this.pulses) {
			if (now - p.start < p.dur) return true;
			if (p.kind === "ripple") this.pulses.delete(id);
		}
		return false;
	}

	/** Returns whether every visible page is drawn at target scale (`sharp`), and whether all visible target tiles have either drawn or failed (`settled`). */
	private draw(visible: number[], now: number) {
		let sharp = true;
		let settled = true;
		const gl = this.gl;
		const zooming = !!this.flight || this.zooming(now);
		// 2D mid-zoom: a CPU's bilinear blits cost per pixel, so draw at most 1x and let the browser stretch it until the zoom settles.
		const dpr = gl.kind === "canvas2d" && zooming && this.opts.motionResolution ? Math.min(this.dpr, 1) : this.motionDpr(now);
		if (gl.kind === "canvas2d" && dpr !== this.drawnDpr) {
			gl.resize(Math.round(this.vw * dpr), Math.round(this.vh * dpr));
			this.drawnDpr = dpr;
		}
		this.minDrawnDpr = Math.min(this.minDrawnDpr, dpr);
		const S = this.cam.zoom * dpr;
		const target = this.targetScale;
		const { background, selectionColor, selectionColorDark, highlightColor, gamma, dark, paper, ink } = this.opts;
		gl.setTone(dark ? { paper, ink } : null);
		// Marks sit behind the text in both modes. Light: multiply, so black ink
		// stays black. Dark: lighten (per-channel max), so the dark paper takes
		// the colour while light ink stays on top, untinted.
		// Light: the colour composited over white, so alpha still reads as strength.
		// Dark: a deep version of the colour over the paper, so light ink keeps its
		// contrast. Alpha is boosted: light-mode alphas (~0.35) read too faint on dark.
		const mark = (c: Color, dark: boolean): Color => markColor(c, dark ? paper : null);
		const px = dpr;
		gl.begin(background);
		const view = this.viewRect();
		const bakeTag = this.bakeTag();
		const paperColor: Color = dark ? [paper[0], paper[1], paper[2], 1] : WHITE;
		for (const p of visible) {
			const r = this.layout[p]!;
			const sx = (r.x - this.cam.x) * S;
			const sy = (r.y - this.cam.y) * S;
			const pw = r.w * S;
			const ph = r.h * S;
			// The 1px page edge as four strips: a blended quad under the whole page costs a full-page blend on fill-bound GPUs.
			gl.drawRect(sx - 1, sy - 1, pw + 2, 1, PAGE_EDGE, "alpha");
			gl.drawRect(sx - 1, sy + ph, pw + 2, 1, PAGE_EDGE, "alpha");
			gl.drawRect(sx - 1, sy, 1, ph, PAGE_EDGE, "alpha");
			gl.drawRect(sx + pw, sy, 1, ph, PAGE_EDGE, "alpha");
			gl.drawRect(sx, sy, pw, ph, paperColor);

			// Visible part of the page in page points, to skip off-screen tiles.
			const vx0 = view.x0 - r.x;
			const vy0 = view.y0 - r.y;
			const vx1 = view.x1 - r.x;
			const vy1 = view.y1 - r.y;
			const ready: Tile[] = [];
			const settledTiles: Tile[] = [];
			const edited = this.dirt.edited(p);
			let stale: Set<Tile> | null = null;
			const base = this.baseScale(p);
			for (const t of this.tilesByPage.get(p) ?? []) {
				if (!t.tex && !t.failed) continue;
				if (!this.tileMatchesBakeTag(t, bakeTag)) continue;
				// Match the planner's pixel-space bounds even when division would round onto an edge.
				if (t.x >= vx1 * t.scale || t.x + t.w <= vx0 * t.scale || t.y >= vy1 * t.scale || t.y + t.h <= vy0 * t.scale) continue;
				if (t.failed) {
					settledTiles.push(t);
					continue;
				}
				if (edited && this.isStale(t)) {
					// A pre-edit tile only stands in for its own replacement, never from another zoom level.
					if (t.scale !== target && t.scale > base) continue;
					stale ??= new Set();
					stale.add(t);
				}
				ready.push(t);
				settledTiles.push(t);
			}
			if (this.settling.has(p) && (!stale || stale.size === 0)) {
				this.settling.delete(p);
				this.emit({ type: "form-painted", page: p });
			}
			// Coarse first, the target scale last so it ends up on top; a pre-edit tile under its replacement.
			if (ready.length > 1) {
				ready.sort((a, b) => (a.scale === target ? 1 : 0) - (b.scale === target ? 1 : 0) || a.scale - b.scale || (stale?.has(a) ? 0 : 1) - (stale?.has(b) ? 0 : 1));
			}
			// If the target scale fully covers the view, skip the fallbacks.
			const covered = this.coveredByTarget(p, ready, target, view);
			let start = covered ? ready.findIndex((t) => t.scale === target) : 0;
			let end = ready.length;
			// Every layer is a full blit on a CPU: start from the finest scale that covers the view, and mid-zoom draw only that one.
			if (!covered && this.gl.kind === "canvas2d") {
				start = this.firstCovering(p, ready, view);
				if (zooming) while (end > start + 1 && ready[end - 1]!.scale !== ready[start]!.scale) end--;
			}
			const pageSharp = !this.estimated[p] && (covered || (target <= base && ready.some((t) => t.scale === base)));
			if (!pageSharp) {
				sharp = false;
				const pageSettled =
					!this.estimated[p] &&
					(this.coveredByTarget(p, settledTiles, target, view) || (target <= base && settledTiles.some((t) => t.scale === base)));
				if (!pageSettled) settled = false;
			}
			// 2D, at rest: the target tiles go down first and the fallbacks only fill the target's holes, so no pixel is blitted twice.
			const holes = this.gl.kind === "canvas2d" && !covered && !zooming ? this.targetHoles(p, ready, target, sx, sy, S, view) : null;
			const order = holes ? [...ready.slice(start, end).filter((t) => t.scale === target), ...ready.slice(start, end).filter((t) => t.scale !== target)] : ready;
			const firstFallback = holes ? order.findIndex((t) => t.scale !== target) : -1;
			const drawTiles = (clipped = false, cl = -Infinity, ct = -Infinity, cr = Infinity, cb = Infinity) => {
				const reordered = !!holes && !clipped;
				const list = reordered ? order : ready;
				const to = reordered ? order.length : end;
				for (let i = reordered ? 0 : Math.max(0, start); i < to; i++) {
					const t = list[i]!;
					if (clipped) {
						const pad = 1 / S;
						if (t.x / t.scale > cr + pad || (t.x + t.w) / t.scale < cl - pad || t.y / t.scale > cb + pad || (t.y + t.h) / t.scale < ct - pad) continue;
					}
					if (reordered && i === firstFallback) {
						if (!holes!.length) break;
						gl.clipRects?.(holes);
					}
					const k = S / t.scale;
					let x = sx + t.x * k;
					let y = sy + t.y * k;
					if (Math.abs(k - 1) < 1e-3) {
						// Exact scale: pin to whole device pixels so glyphs stay crisp.
						x = Math.round(x);
						y = Math.round(y);
					}
					gl.drawTexture(t.tex!, x, y, t.w * k, t.h * k, gamma);
					if (t.lastUsed !== this.frameId) {
						t.lastUsed = this.frameId;
						// Touch in Map for O(1) LRU eviction.
						this.tiles.delete(t.key);
						this.tiles.set(t.key, t);
					}
					if (!this.painted) {
						this.painted = true;
						this.emit({ type: "painted", page: p, timing: { firstTileAt: this.firstTileAt || epochNow(), paintedAt: epochNow(), cacheHits: this.cacheHits, firstTileRasterMs: this.firstTileRasterMs } });
						// Unlock look-ahead tiles, visible text extraction, and background page sizes on the next frame.
						this.requestFrame();
					}
				}
				if (reordered && firstFallback >= 0) gl.clipRects?.(null);
			};
			const pageHighlights = this.highlightsByPage.get(p);
			const pageSel = this.selRects.some((sel) => sel.page === p);
			const drawMarks = (dark: boolean) => {
				if (!pageHighlights && !pageSel) return;
				const markBlend = dark ? "lighten" : "multiply";
				const drawHighlight = (h: Highlight, alpha: number, grow: number) => {
					if (alpha <= 0.002) return;
					const base = h.color ?? highlightColor;
					const c: Color = [base[0], base[1], base[2], base[3] * alpha];
					const color = mark(c, dark);
					const style = h.style ?? "fill";
					// A ripple grows each rect outward by `grow` points, except on sides
					// that touch the next line (overlapping fills would stripe).
					const touches = (q: Rect, edge: "top" | "bottom") =>
						h.rects.some(
							(o) => o !== q && o.x < q.x + q.w && q.x < o.x + o.w && Math.abs(edge === "top" ? o.y + o.h - q.y : q.y + q.h - o.y) < 1,
						);
					for (const q of h.rects) {
						let x = sx + q.x * S;
						let y = sy + q.y * S;
						let w = q.w * S;
						let hh = q.h * S;
						if (grow > 0) {
							const g = grow * S;
							const gt = touches(q, "top") ? 0 : g;
							const gb = touches(q, "bottom") ? 0 : g;
							x -= g;
							w += 2 * g;
							y -= gt;
							hh += gt + gb;
						}
						if (style === "fill") gl.drawRect(x, y, w, hh, color, markBlend);
						else if (style === "underline") gl.drawRect(x, y + hh - 2 * px, w, 2 * px, c, "alpha");
						else {
							const b = 2 * px;
							gl.drawRect(x - b, y - b, w + 2 * b, b, c, "alpha");
							gl.drawRect(x - b, y + hh, w + 2 * b, b, c, "alpha");
							gl.drawRect(x - b, y, b, hh, c, "alpha");
							gl.drawRect(x + w, y, b, hh, c, "alpha");
						}
					}
				};
				if (pageHighlights) {
					for (const h of pageHighlights) {
						const alpha = this.markAlpha(h.id, now);
						drawHighlight(h, alpha, 0);
						const pulse = this.pulses.get(h.id);
						if (pulse?.kind !== "ripple") continue;
						const t = Math.max(0, now - pulse.start) / pulse.dur;
						if (t >= 1) continue;
						// Outward expansion plus fade: up to ~12% of the highlight's size.
						const e = easeOutCubic(t);
						let x0 = Infinity;
						let y0 = Infinity;
						let x1 = -Infinity;
						let y1 = -Infinity;
						for (const q of h.rects) {
							x0 = Math.min(x0, q.x);
							y0 = Math.min(y0, q.y);
							x1 = Math.max(x1, q.x + q.w);
							y1 = Math.max(y1, q.y + q.h);
						}
						const size = Math.min(16, Math.max(3, 0.06 * Math.sqrt(Math.max(0, (x1 - x0) * (y1 - y0)))));
						drawHighlight(h, alpha * (1 - e), size * e);
					}
				}
				if (pageSel) {
					for (const sel of this.selRects) {
						if (sel.page !== p) continue;
						const c = dark ? selectionColorDark : mark(selectionColor, false);
						for (const q of sel.rects) gl.drawRect(sx + q.x * S, sy + q.y * S, q.w * S, q.h * S, c, markBlend);
					}
				}
			};
			drawTiles();
			drawMarks(dark);
			// Dark mode recolours vector content and scans: photos are drawn again,
			// clipped to their boxes, without the tone mapping. They keep their
			// original (usually light) colours, so marks there use the light style.
			// Scan paper is not in `images` (the worker classifies it), so a
			// scanned page darkens like any other and its marks use the dark style.
			// 2D tiles are baked with photos untoned, so only photo boxes actually
			// overlapped by a highlight or selection need this pass.
			const hasMarks = !!pageHighlights || pageSel;
			const allBaked = this.gl.kind === "canvas2d" && ready.every((t) => t.baked === true);
			const images = dark && !(allBaked && !hasMarks) ? this.images.get(p) : undefined;
			if (images) {
				const outlinePad = (2 * px) / S;
				let markPad = 0;
				if (pageHighlights) {
					for (const h of pageHighlights) {
						const stroke = h.style === "outline" ? outlinePad : 0;
						if (this.pulses.get(h.id)?.kind === "ripple") {
							markPad = Math.max(markPad, 16 + stroke);
						} else if (stroke > 0) {
							markPad = Math.max(markPad, stroke);
						}
					}
				}
				let clippedAny = false;
				for (let i = 0; i < images.length; i += 4) {
					const l = Math.max(0, images[i]!);
					const t = Math.max(0, images[i + 1]!);
					const rr = Math.min(r.w, images[i + 2]!);
					const b = Math.min(r.h, images[i + 3]!);
					if (rr <= l || b <= t || rr < vx0 || l > vx1 || b < vy0 || t > vy1) continue;
					const markOverlaps = hasMarks && this.marksOverlapBox(pageHighlights, p, l, t, rr, b, markPad);
					if (allBaked && !markOverlaps) continue;
					if (!clippedAny) {
						gl.setTone(null);
						clippedAny = true;
					}
					gl.clip({ x: sx + l * S, y: sy + t * S, w: (rr - l) * S, h: (b - t) * S });
					drawTiles(true, l, t, rr, b);
					if (markOverlaps) drawMarks(false);
				}
				if (clippedAny) {
					gl.clip(null);
					gl.setTone({ paper, ink });
				}
			}
		}
		const ends = this.handles ? this.handleEnds() : null;
		if (ends) {
			const d = dpr;
			const c: Color = [0.16, 0.45, 0.95, 1];
			// Like iOS: the start knob sits above the line, the end knob below.
			ends.forEach((e, i) => {
				const knob = i === 0 ? e.y - HANDLE_R : e.y + e.h + HANDLE_R;
				gl.drawRect((e.x - 1) * d, Math.min(e.y, knob) * d, 2 * d, (e.h + HANDLE_R) * d, c, "alpha");
				gl.drawCircle(e.x * d, knob * d, HANDLE_R * d, c);
			});
		}
		return { sharp, settled };
	}

	private marksOverlapBox(pageHighlights: Highlight[] | undefined, page: number, l: number, t: number, r: number, b: number, pad: number): boolean {
		if (pageHighlights) {
			for (const h of pageHighlights) {
				for (const q of h.rects) {
					if (q.x - pad < r && q.x + q.w + pad > l && q.y - pad < b && q.y + q.h + pad > t) return true;
				}
			}
		}
		for (const sel of this.selRects) {
			if (sel.page !== page) continue;
			for (const q of sel.rects) {
				if (q.x < r && q.x + q.w > l && q.y < b && q.y + q.h > t) return true;
			}
		}
		return false;
	}

	/**
	 * Benches only: tile jobs finished since the last call, and how much of the
	 * visible page area shows any bitmap (`drawn`) or a target-scale one (`sharp`).
	 */
	debugProbe() {
		const view = this.viewRect();
		let area = 0;
		let drawn = 0;
		for (const p of this.pagesIn(view)) {
			const r = this.layout[p]!;
			const a = Math.max(0, Math.min(view.x1, r.x + r.w) - Math.max(view.x0, r.x)) * Math.max(0, Math.min(view.y1, r.y + r.h) - Math.max(view.y0, r.y));
			area += a;
			if (this.hasPageBitmap(p)) drawn += a;
			else drawn += a * this.coverage([p]);
		}
		const log = this.tileLog;
		this.tileLog = [];
		return { drawn: area ? drawn / area : 1, sharp: this.coverage(this.pagesIn(view)), pending: this.pool.pending, textureMB: this.gl.textureBytes / 1048576, workerMB: this.pool.heapBytes / 1048576, log };
	}

	/** Device-pixel rects of the target-scale grid cells in view that have no tile yet. */
	private targetHoles(page: number, ready: Tile[], target: number, sx: number, sy: number, S: number, view = this.viewRect()) {
		const r = this.layout[page]!;
		const pw = Math.round(r.w * target);
		const ph = Math.round(r.h * target);
		const lx0 = Math.max(0, (view.x0 - r.x) * target);
		const ly0 = Math.max(0, (view.y0 - r.y) * target);
		const lx1 = Math.min(pw, (view.x1 - r.x) * target);
		const ly1 = Math.min(ph, (view.y1 - r.y) * target);
		const have = new Set<number>();
		for (const t of ready) if (t.scale === target) have.add((t.y / TILE) * 65536 + t.x / TILE);
		const k = S / target;
		const out: { x: number; y: number; w: number; h: number }[] = [];
		for (let ty = Math.floor(ly0 / TILE); ty * TILE < ly1; ty++) {
			for (let tx = Math.floor(lx0 / TILE); tx * TILE < lx1; tx++) {
				if (have.has(ty * 65536 + tx)) continue;
				const x = tx * TILE;
				const y = ty * TILE;
				out.push({ x: sx + x * k, y: sy + y * k, w: Math.min(TILE, pw - x) * k, h: Math.min(TILE, ph - y) * k });
			}
		}
		return out;
	}

	/** Index in `ready` (coarse to fine) of the first tile of the finest scale whose tiles cover the page's visible part. */
	private firstCovering(page: number, ready: Tile[], view = this.viewRect()) {
		const r = this.layout[page]!;
		const x0 = Math.max(0, view.x0 - r.x);
		const y0 = Math.max(0, view.y0 - r.y);
		const x1 = Math.min(r.w, view.x1 - r.x);
		const y1 = Math.min(r.h, view.y1 - r.y);
		const need = Math.max(0, x1 - x0) * Math.max(0, y1 - y0) * 0.999;
		let area = 0;
		for (let i = ready.length - 1; i >= 0; i--) {
			const t = ready[i]!;
			const s = t.scale;
			area += Math.max(0, Math.min(x1, (t.x + t.w) / s) - Math.max(x0, t.x / s)) * Math.max(0, Math.min(y1, (t.y + t.h) / s) - Math.max(y0, t.y / s));
			if (i === 0 || ready[i - 1]!.scale !== s) {
				if (area >= need) return i;
				area = 0;
			}
		}
		return 0;
	}

	private coveredByTarget(page: number, ready: Tile[], target: number, view = this.viewRect()) {
		const r = this.layout[page]!;
		const pw = Math.round(r.w * target);
		const ph = Math.round(r.h * target);
		const lx0 = Math.max(0, (view.x0 - r.x) * target);
		const ly0 = Math.max(0, (view.y0 - r.y) * target);
		const lx1 = Math.min(pw, (view.x1 - r.x) * target);
		const ly1 = Math.min(ph, (view.y1 - r.y) * target);
		if (lx1 <= lx0 || ly1 <= ly0) return true;
		// A base bitmap spans the whole page. Above it, only the required grid cells count:
		// a neighboring tile or two versions of an edited tile cannot fill a missing cell.
		if (target === this.baseScale(page)) return ready.some((t) => t.scale === target);
		const tx0 = Math.floor(lx0 / TILE);
		const ty0 = Math.floor(ly0 / TILE);
		const tx1 = Math.ceil(lx1 / TILE);
		const ty1 = Math.ceil(ly1 / TILE);
		const cols = tx1 - tx0;
		const rows = ty1 - ty0;
		const need = cols * rows;
		if (need <= 30) {
			let mask = 0;
			for (let i = 0; i < ready.length; i++) {
				const t = ready[i]!;
				if (t.scale !== target) continue;
				const tx = t.x / TILE - tx0;
				const ty = t.y / TILE - ty0;
				if (tx >= 0 && tx < cols && ty >= 0 && ty < rows) mask |= 1 << (ty * cols + tx);
			}
			return mask === (1 << need) - 1;
		}
		const have = new Set<number>();
		for (let i = 0; i < ready.length; i++) {
			const t = ready[i]!;
			if (t.scale === target) have.add((t.y / TILE) * 65536 + t.x / TILE);
		}
		for (let ty = ty0; ty < ty1; ty++) {
			const rowKey = ty * 65536;
			for (let tx = tx0; tx < tx1; tx++) {
				if (!have.has(rowKey + tx)) return false;
			}
		}
		return true;
	}

	private lastCam: Camera = { x: 0, y: 0, zoom: 0 };
	private idleTimer: ReturnType<typeof setTimeout> | null = null;
	private cacheTimer: ReturnType<typeof setTimeout> | null = null;

	/** Encodes queued cache bitmaps one at a time once the view has rested and the workers are idle. */
	private cacheWhenIdle() {
		if (this.cacheTimer || this.disposed) return;
		this.cacheTimer = setTimeout(() => {
			this.cacheTimer = null;
			const cache = this.cache;
			if (!cache?.queued || this.disposed) return;
			if (this.animating || this.pool.pending > 0 || performance.now() - this.lastFrame < CACHE_IDLE_MS) {
				this.cacheWhenIdle();
				return;
			}
			void cache.writeNext().then(() => {
				if (cache.queued) this.cacheWhenIdle();
			});
		}, CACHE_IDLE_MS);
	}

	/** Emits `moving: false` once the camera has rested; hosts re-show tooltips then. */
	private cameraIdle() {
		if (this.idleTimer) clearTimeout(this.idleTimer);
		if (this.disposed) return;
		this.idleTimer = setTimeout(() => {
			this.emit({ type: "camera", camera: { ...this.cam }, moving: false });
			if (this.selRange && !this.dragging) this.emitSelection(true);
			if (this.hovered) this.updateCursor(this.pointer.x, this.pointer.y);
		}, 140);
	}

	private reportView(visible: number[]) {
		const view = this.viewRect();
		const mid = (view.y0 + view.y1) / 2;
		const page = visible.length ? this.pageAtDocY(mid) : 0;
		const cam = this.cam;
		if (cam.x !== this.lastCam.x || cam.y !== this.lastCam.y || cam.zoom !== this.lastCam.zoom) {
			this.lastCam = { ...cam };
			this.emit({ type: "camera", camera: { ...cam }, moving: true });
			this.cameraIdle();
		}
		if (page === this.lastView.page && this.cam.zoom === this.lastView.zoom && this.fitMode === this.lastView.fit) return;
		this.lastView = { page, zoom: this.cam.zoom, fit: this.fitMode };
		if (this.cache) this.cache.focus = page;
		this.emit({ type: "view", zoom: this.cam.zoom, page, pageCount: this.pages.length, fitWidth: this.fitMode === "width", fit: this.fitMode || null });
	}

	private reportStats(now: number) {
		if (now - this.lastStats < 500) return;
		this.lastStats = now;
		const ft = this.frameTimes.sort((a, b) => a - b);
		const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
		const total = this.frameTimes.reduce((a, b) => a + b, 0);
		this.emit({
			type: "stats",
			stats: {
				fps: total > 0 ? (this.frameTimes.length * 1000) / total : 0,
				p95FrameMs: ft[Math.floor(ft.length * 0.95)] ?? 0,
				worstFrameMs: this.worstFrame,
				frames: this.windowFrames,
				framesOver33: this.over33,
				framesOver50: this.over50,
				framesOver100: this.over100,
				uploadPeakBytes: this.uploadPeak,
				avgCpuMs: avg(this.cpuTimes),
				tiles: this.tiles.size,
				textureMB: this.gl.textureBytes / 1048576,
				pendingJobs: this.pool.pending,
				avgTileMs: avg(this.tileMs),
				targetScale: this.targetScale,
				workers: this.pool.workers,
				workerMB: this.pool.heapBytes / 1048576,
				workerWasmMB: this.pool.wasmHeapBytes / 1048576,
				workerCacheMB: this.pool.cacheBytes / 1048576,
				compositor: this.gl.kind,
				rasterScale: Number.isFinite(this.minDrawnDpr) ? this.minDrawnDpr : this.dpr,
				adaptive: this.adaptive && this.motion.low,
			},
		});
		this.minDrawnDpr = Infinity;
		this.frameTimes = [];
		this.cpuTimes = [];
		this.tileMs = [];
		this.windowFrames = this.worstFrame = this.over33 = this.over50 = this.over100 = this.uploadPeak = 0;
	}
}
