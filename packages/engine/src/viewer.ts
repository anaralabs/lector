// Main-thread shell: owns the <canvas>, spawns workers, forwards input and
// mirrors the little state the DOM needs (cursor, copied text).

import {
	type Command,
	type CoreEvent,
	type Camera,
	type CoreOptions,
	defaultOptions,
	epochNow,
	resolvePaintTimings,
	type InputMsg,
	type LoadTimings,
	type PointerKind,
	type PulseKind,
	type Request,
	type RevealAlign,
	type SearchHit,
	type SearchResults,
	ViewerCore,
} from "./core";
import type { PdfAnnotation } from "./annotations";
import type { PageFigure } from "./figures";
import type { SearchOptions } from "./search";
import { pageGpu, retryCompositor, SWITCH_WATCHDOG_MS, visibleTimer } from "./context-loss";
import { type CoreInput, type CoreReply, replayInput } from "./core-input";
import { EngineError } from "./errors";
import { FailedPages } from "./failed-pages";
import { FormLayer, modifiers, type FormHit } from "./form-layer";
import type { DocSource, DocumentInfo, OpenTiming, OutlineItem, PageSize, PdfiumAssets, SizeHint, ToRaster } from "./protocol";
import { budgetedWorkerCount, defaultTextureBudgetMB, PAGE_PDFIUM_BUDGET, rangeCacheLimit, rasterWorkerCount, WASM_CACHE_LOW_BYTES } from "./raster-pool";
import { abandonWhole, abandonWholeSearch, EAGER_RACE_MIN, HEAD_BYTES, headerOffset, PDFIUM_SYNTAX_CHUNK, planMissingRuns, rangesBeside, probeReadBytes, probeVerdict, RACE_FILE_MAX, raceResourcePlan, RANGE_GRANULE, RANGE_MAX_RUN, readLinearization, WHOLE_FILE_MAX } from "./range";
import { fetchRetrying, isNetworkError, retrying, retryableStatus } from "./retry";
import { buildSortedBounds, findStartxref, imageMaskSpans, mergeXref, nextBoundAfter, type PagePathResources, pagePathResources, parseXrefAsyncDetailed, type ParsedXref } from "./xref";
import type { CompositorKind } from "./gl";
import { getEngineSupport } from "./support";
import { documentKey } from "./tile-cache";
import type { Rect, TextPoint } from "./text";
import { TextLayer, type TextLayerLine } from "./text-layer";
import { resolvePdfiumAssets, type StandbyKey, StandbyWorkerPool, type WorkerKind } from "./worker-pool";
import { type CreateWorker, retryUrl, startWorker, type WorkerType } from "./worker-start";

export interface ViewerOptions extends Partial<CoreOptions> {
	/** URL of the package's `pdfium.wasm` (`@anaralabs/lector-engine/pdfium.wasm`) */
	wasmUrl: string;
	/** URL of `pdfium-modern.wasm` (EH + SIMD128 + libyuv + lazy CJK/font assets): used automatically when the browser supports it (`getEngineSupport().modernWasm`), falling back to `wasmUrl` otherwise (see `./vite-wasm`) */
	modernWasmUrl?: string;
	/** Base directory URL or per-asset URL map for lazy CJK CMaps and secondary Foxit fallback fonts used by `pdfium-modern.wasm` (see `pdfiumAssets` in `./vite-wasm`) */
	pdfiumAssets?: PdfiumAssets;
	/** URL of `pdfium.asm.js`, PDFium compiled to plain JS: used where WebAssembly is off, and as a last-resort fallback if a `lowMemory` worker exhausts every WASM cap with OOM (see `./vite-wasm`) */
	pdfiumJsUrl?: string;
	/** number of PDFium raster workers (default: half the cores, 2-4; 2 on touch devices or with 4GB or less; without a GPU 1, or 2 from 8 cores) */
	workers?: number;
	/** run the compositor in a worker with an OffscreenCanvas (default: when WebGL2 works on one) */
	offscreen?: boolean;
	onEvent?: (e: CoreEvent) => void;
	/**
	 * Creates the engine's workers. Override to wrap them (e.g. a blob loader
	 * that dynamic-imports `url`, which survives extensions that re-wrap module
	 * workers). `type` is "classic" in browsers without module workers: load
	 * `url` with `importScripts` there. A worker that fails to load is created
	 * again with a cache-busted `url`. The engine waits for each worker's `boot` message.
	 */
	createWorker?: CreateWorker;
	/**
	 * URLs of the bundled worker scripts (see `./vite`). Required with
	 * `createWorker` when assets live on another origin; otherwise the engine
	 * starts its workers with `new Worker(new URL(...))` for the bundler.
	 */
	workerUrls?: { raster: string; core: string };
	/** external link clicked; default opens it in a new tab */
	onLink?: (url: string) => void;
	/**
	 * URL sources: load with HTTP range requests, so the first page renders
	 * before the whole file has downloaded (default false). Needs a server that
	 * answers `Range` with 206 and no content encoding (and CORS exposing
	 * Content-Range for other origins); otherwise the engine falls back to a
	 * full download. The whole file still streams in the background after the
	 * first paint (see `autoFetch`).
	 */
	rangeLoading?: boolean;
	/** with `rangeLoading`: download the whole file after the first paint, then stop range requests (default true) */
	autoFetch?: boolean;
	/** known byte length of a URL source: with `rangeLoading` on large files (>32 MiB), fetches head and tail in parallel at t=0 without a probe round trip */
	fileSize?: number;
	/** fetch credentials mode for URL sources (default `"same-origin"`); set `"include"` for authenticated cross-origin URLs (e.g. browser extensions opening paywalled PDFs) */
	credentials?: RequestCredentials;
	/**
	 * Keep slow pages' base bitmaps in IndexedDB, so the document opens instantly
	 * next time (default false). `key` identifies the document (e.g. id plus
	 * version); without it, byte sources are keyed by a hash of their content and
	 * URL sources with range loading are not cached. Bitmaps of every document
	 * share `budgetMB` (default 64, 24 on touch devices), least recently used out
	 * first. Leave it off for documents that must not persist on the device.
	 */
	tileCache?: boolean | { key?: string; budgetMB?: number };
	/** password for an encrypted document (else an `error` event with code `password`; see `unlock`) */
	password?: string;
	/**
	 * Where a byte source came from (e.g. a download the host started early).
	 * Bytes that open as a cut-off file (a PDF header and no `%%EOF`) are
	 * downloaded from here once more instead of failing. URL sources need nothing.
	 */
	sourceUrl?: string;
	/**
	 * Hidden DOM text for the visible pages ±1 (default true): screen readers
	 * read it and the browser's find (Cmd/Ctrl+F) matches it. It is transparent
	 * and click-through; selection stays on the GPU.
	 */
	textLayer?: boolean;
	/**
	 * Cmd/Ctrl+F while the viewer has focus emits a `find` event instead of
	 * opening the browser's find bar (default false). Native find only sees the
	 * pages near the viewport, so hosts with their own search UI should use this.
	 */
	interceptFind?: boolean;
	/** abort viewer creation (cancels in-flight network fetches and tears down workers before `createViewer` settles) */
	signal?: AbortSignal;
}

export interface Viewer {
	readonly canvas: HTMLCanvasElement;
	readonly offscreen: boolean;
	/** what composites the pages: WebGL2, or Canvas 2D without a usable GPU */
	readonly compositor: CompositorKind;
	/**
	 * A div above the canvas (and the hidden text layer) for host overlays
	 * (popovers, page-anchored widgets). It is `pointer-events: none`: give
	 * interactive children `pointer-events: auto`. Keys typed into inputs or
	 * focusable elements here are left alone by the viewer.
	 */
	readonly overlayElement: HTMLDivElement;
	/**
	 * Resolves when the document has opened (like lector's `onDocumentLoad`):
	 * page sizes in points and metadata. Rejects if it cannot open; for a
	 * password-protected document it waits until `unlock` succeeds.
	 */
	readonly loaded: Promise<{ pages: PageSize[]; info: DocumentInfo }>;
	/** the resolved options: defaults, creation options and every `setOptions` since */
	readonly options: CoreOptions;
	zoomTo(zoom: number): void;
	fitWidth(): void;
	/** zoom so the page in view fits whole (sticky across resizes, like fit-width) */
	fitPage(): void;
	/**
	 * Resolves true once the camera lands, false if input or another jump
	 * interrupted it. Callable before `ready` or while hidden: it lands once
	 * the view has a size. `top`: page points below the page top; `offset`: css px
	 * kept between the viewport top and that point (default `pageGap`).
	 */
	goToPage(page: number, top?: number, options?: { animate?: boolean; offset?: number }): Promise<boolean>;
	/**
	 * The vertical scroll position as a scroll container would report it, in
	 * css px at the current zoom: for scroll persistence and custom scrollbars.
	 */
	scrollState(): { top: number; height: number; viewportHeight: number; fraction: number };
	/** scroll so the viewport top sits at `fraction` (0-1) of the scrollable range */
	scrollToFraction(fraction: number): void;
	/** the last camera (doc points at the viewport's top-left, zoom); pass it as `initialCamera` to restore exactly */
	readonly camera: Camera;
	/**
	 * Bring a page-space rect into view, e.g. a citation: its top lands at 30% of
	 * the viewport height (`align`), x only moves if it is cut off, and the zoom
	 * only drops if it is taller than 80% of the viewport. `animate` flies there
	 * (instant under prefers-reduced-motion); `ifNeeded` stays put when it is
	 * already fully visible. Resolves like `goToPage`.
	 */
	reveal(page: number, rect: Rect, options?: RevealOptions): Promise<boolean>;
	/** animate highlights by id: "ripple" (default, ~1s outward fade) or "flash" (whole-page blink) */
	pulse(ids: string | string[], options?: { kind?: PulseKind; duration?: number }): void;
	/** select chars [from, to) on a page (loads its text first if needed) */
	select(page: number, from: number, to: number): void;
	/** restore a selection across pages, e.g. a persisted `SelectionInfo.range`; null clears */
	setSelection(range: { start: TextPoint; end: TextPoint } | null): void;
	/** select the page in view ("page"), every page ("document"), or Cmd/Ctrl+A behaviour ("auto": page, then document) */
	selectAll(scope?: "page" | "document" | "auto"): void;
	/**
	 * Exact, case-insensitive search in document order (ligatures, quotes and
	 * whitespace folded; matches cross line and page breaks). `pages` limits it
	 * to those pages (0-based). Default limit 500. With `fuzzy`, fuzzy matches
	 * (`exact: false`, best `score` first) follow the exact ones, split within
	 * `limit` like `searchAsync`.
	 */
	search(
		query: string,
		limit?: number,
		options?: Pick<SearchOptions, "pages" | "matchDiacritics" | "ignoreHyphenation"> & { fuzzy?: { threshold?: number }; signal?: AbortSignal },
	): Promise<SearchHit[]>;
	/**
	 * Exact and fuzzy search, like lector's `searchAsync`: `{ exactMatches,
	 * fuzzyMatches, hasMoreResults }`. Pages are searched as their text is
	 * extracted; `onProgress` gets partial results along the way. Aborting the
	 * signal (or `cancelSearch`) rejects with an `AbortError`.
	 */
	searchAsync(query: string, options?: SearchOptions & { signal?: AbortSignal; onProgress?: (partial: SearchResults) => void }): Promise<SearchResults>;
	/** cancel every running search */
	cancelSearch(): void;
	/** a search is running */
	readonly isSearching: boolean;
	outline(): Promise<OutlineItem[]>;
	/**
	 * The markup annotations already in the file on a page (0-based): highlights,
	 * underlines, notes with their replies, ink, free text, shapes. Read once per
	 * page. Tiles paint all of them except notes (Text and Popup annotations),
	 * whose icons the host draws.
	 */
	annotations(page: number): Promise<PdfAnnotation[]>;
	/**
	 * Figures, charts, diagrams and tables on `page` (0-based): rect in page points
	 * (axis labels included, caption not), kind, and the caption and its label
	 * ("Figure 3") when one is found. Detected on a raster worker, once per page.
	 */
	pageFigures(page: number): Promise<PageFigure[]>;
	pageText(page: number): Promise<string>;
	/** page text plus `chars[i]`: the char index (for `rects`) of UTF-16 unit `i` */
	pageTextMap(page: number): Promise<{ text: string; chars: Int32Array }>;
	/** rects (page points, one per line) of chars [from, to) on a page */
	rects(page: number, from: number, to: number): Promise<Rect[]>;
	/** a rendered page at `width` device pixels, for thumbnails */
	thumbnail(page: number, width: number): Promise<ImageBitmap | null>;
	/** light-mode snapshot of the visible viewport (or smart hybrid of full page vs cropped/split viewport) */
	viewportSnapshot(maxWidth: number, options?: ViewportSnapshotOptions): Promise<ViewportSnapshot | null>;
	/** a copy of the document bytes, as loaded (form edits not included; see `saveDocument`) */
	getData(): Promise<Uint8Array>;
	/** the document bytes with the form fields as filled in (an open field edit is committed first) */
	saveDocument(): Promise<Uint8Array>;
	setHighlights(items: Extract<Command, { type: "highlights" }>["items"]): void;
	clearSelection(): void;
	setOptions(options: Partial<CoreOptions>): void;
	/**
	 * Retry opening an encrypted document after an `error` event with code
	 * `password`. Resolves true once it opens (a `ready` event follows), false
	 * for a wrong password (another `password` error is emitted too).
	 */
	unlock(password: string): Promise<boolean>;
	/** text of the current selection ("" when nothing is selected) */
	readonly selectedText: string;
	destroy(): void;
}

export interface ViewportSnapshotOptions {
	/** `"viewport"` (default) always captures the visible camera rect; `"smart"` uses full page unless straddling pages or zoomed in. */
	mode?: "viewport" | "smart";
}

export interface ViewportSnapshot {
	bitmap: ImageBitmap;
	mode: "viewport" | "page";
	/** 0-based page indices covered by the snapshot (primary page first, sorted by visible area descending). */
	pages: number[];
}

export interface RevealOptions {
	animate?: boolean;
	align?: RevealAlign;
	ifNeeded?: boolean;
	/** css px added to where the rect lands (positive moves it down), e.g. under a sticky header */
	offset?: number;
}

export function supportsRangeProtocol(url: string): boolean {
	try {
		const { protocol } = new URL(url);
		return protocol === "http:" || protocol === "https:";
	} catch {
		return false;
	}
}

// Sync XHR in raster workers cannot omit same-origin cookies, so same-origin "omit" falls back to whole fetch.
export function supportsRangeCredentials(
	url: string,
	credentials: RequestCredentials,
	origin = typeof location !== "undefined" ? location.origin : undefined,
): boolean {
	if (credentials !== "omit") return true;
	try {
		const targetOrigin = new URL(url).origin;
		return targetOrigin === "null" || targetOrigin !== origin;
	} catch {
		return false;
	}
}

/** Errors mirror pdf.js wording so hosts that pattern-match load failures keep working. */
async function fetchPdf(url: string, init: RequestInit = {}) {
	let res: Response;
	try {
		res = await fetch(url, { credentials: "same-origin", ...init });
	} catch (err) {
		throw new EngineError(`Failed to fetch PDF "${url}": ${String((err as Error)?.message ?? err)}`, "fetch", "document-load", url);
	}
	if (!res.ok) throw new EngineError(`Unexpected server response (${res.status}) while retrieving PDF "${url}".`, "fetch", "document-load", url, res.status);
	return res;
}

class ServerResponse extends Error {
	constructor(readonly status: number) {
		super(`HTTP ${status}`);
	}
}

export class SearchWholeAbandoned extends Error {
	constructor() {
		super("whole-file search wait abandoned");
	}
}

/** The whole file. A dropped connection (before or mid-body) or a retryable status fetches it again; errors read as `fetchPdf`'s. */
export async function downloadPdf(
	url: string,
	init: RequestInit = {},
	onResponse?: (res: Response) => void,
	onProgress?: (p: { elapsedMs: number; received: number; length: number }) => boolean,
	expectedLength?: number,
): Promise<Blob> {
	try {
		return await retrying(
			async () => {
				const res = await fetch(url, { credentials: "same-origin", ...init });
				onResponse?.(res);
				if (!res.ok) {
					void res.body?.cancel().catch(() => {});
					throw new ServerResponse(res.status);
				}
				const reader = onProgress ? res.body?.getReader() : undefined;
				if (!reader) return await res.blob();
				const identity = (res.headers.get("Content-Encoding") ?? "identity") === "identity";
				const headerLen = identity ? Number(res.headers.get("Content-Length") ?? "") : 0;
				const totalLen = Number.isFinite(headerLen) && headerLen > 0 ? headerLen : (expectedLength ?? 0);
				const chunks: Uint8Array<ArrayBuffer>[] = [];
				let received = 0;
				let firstAt = 0;
				try {
					for (;;) {
						const { done, value } = await reader.read();
						if (done) break;
						if (value && value.byteLength > 0) {
							chunks.push(value as Uint8Array<ArrayBuffer>);
							received += value.byteLength;
							firstAt ||= performance.now();
							if (totalLen > 0 && onProgress!({ elapsedMs: performance.now() - firstAt, received, length: totalLen })) {
								throw new SearchWholeAbandoned();
							}
						}
					}
				} catch (err) {
					void reader.cancel().catch(() => {});
					throw err;
				}
				return new Blob(chunks, { type: "application/pdf" });
			},
			(err) => !(err instanceof SearchWholeAbandoned) && (err instanceof ServerResponse ? retryableStatus(err.status) : isNetworkError(err)),
			{ signal: init.signal },
		);
	} catch (err) {
		if (err instanceof SearchWholeAbandoned) throw err;
		if (err instanceof ServerResponse) throw new EngineError(`Unexpected server response (${err.status}) while retrieving PDF "${url}".`, "fetch", "document-load", url, err.status);
		throw new EngineError(`Failed to fetch PDF "${url}": ${String((err as Error)?.message ?? err)}`, "fetch", "document-load", url);
	}
}

/** bytes read from the end of the file before the workers start: trailer, xref, and the object streams pdfTeX writes there */
const TAIL_BYTES = 256 * 1024;
/** how long the download runs before its rate decides on the far tail */
const RATE_SAMPLE_MS = 150;
/** also read, in parallel, while racing a mid-size file's whole download: pdfTeX's object streams often reach further back, and a round trip costs more than the bytes */
const RACE_TAIL_BYTES = 1024 * 1024;

/** Lightweight parsed xref metadata retained during Range mode so post-open jumps can coalesce page resources without retaining file bytes. */
export interface RangeXref {
	xref: ParsedXref;
	completeXref: boolean;
	startxref: number;
	boundaryOffsets: number[];
	/** Deduplicated sorted object/boundary offsets (populated when completeXref is true) for exact object-span reads. */
	sortedBounds?: number[];
	objStmNums: Set<number>;
	objStmOffsets: Set<number>;
	length: number;
	/** Insertion-ordered granule offsets already seeded in workers (bounded to worker BlockCache capacity). */
	known: Set<number>;
	/** Maximum tracked granules matching the active per-worker URL BlockCache cap. */
	knownMax?: number;
	/** Recently prefetched page indices. */
	pages: Set<number>;
	/** Small LRU of page-tree/resource dictionary granules (<= 2 MiB) so repeated jumps skip re-fetching tree nodes. */
	dictCache: Map<number, Uint8Array>;
}

/** `late`: seeds still arriving when the workers start */
type Opened =
	| { blob: Blob; mode: "download" | "whole" }
	| { length: number; seeds: [number, Uint8Array][]; stream?: FileStream; late?: Promise<[number, Uint8Array][]>; rangeXref?: RangeXref; lazyXrefTailStart?: number };

/** PDF requests the main thread made while opening, and when the first answered */
export interface NetCount {
	requests: number;
	firstByteAt: number;
	/** PDF bytes the main thread received */
	bytes: number;
}

async function rangeBytes(
	url: string,
	start: number,
	end: number,
	net: NetCount,
	signal?: AbortSignal,
	expectedLength?: number,
	credentials: RequestCredentials = "same-origin",
): Promise<Uint8Array | null> {
	try {
		net.requests++;
		// no-store: the HTTP cache lets one request per URL through at a time, which would serialise these
		const init: RequestInit = { credentials, cache: "no-store", headers: { Range: `bytes=${start}-${end - 1}` }, signal };
		// Fast-path probes with caller-supplied fileSize never retry (matching the standard probe) so CORS preflight rejections fall back at once.
		const res = expectedLength !== undefined ? await fetch(url, init) : await fetchRetrying(url, init);
		net.firstByteAt ||= epochNow();
		if (res.status !== 206 || (res.headers.get("Content-Encoding") ?? "identity") !== "identity") {
			void res.body?.cancel().catch(() => {});
			return null;
		}
		if (expectedLength !== undefined) {
			const m = /^bytes\s+(\d+)-(\d+)\/(\d+)\s*$/i.exec(res.headers.get("Content-Range") ?? "");
			if (!m || Number(m[1]) !== start || Number(m[2]) !== end - 1 || Number(m[3]) !== expectedLength) {
				void res.body?.cancel().catch(() => {});
				return null;
			}
		}
		const bytes = new Uint8Array(await res.arrayBuffer());
		net.bytes += bytes.length;
		return bytes.length === end - start ? bytes : null;
	} catch {
		return null;
	}
}

/** Reads a body until `need(bytesSoFar)` bytes have arrived (or it ends), then stops the rest. */
async function readPrefix(res: Response, need: (bytes: Uint8Array) => number): Promise<Uint8Array | null> {
	const reader = res.body?.getReader();
	if (!reader) return null;
	const chunks: Uint8Array[] = [];
	let total = 0;
	let head: Uint8Array | null = null;
	const concat = () => {
		const out = new Uint8Array(total);
		let off = 0;
		for (const c of chunks) {
			out.set(c, off);
			off += c.byteLength;
		}
		return out;
	};
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (value && value.byteLength > 0) {
				chunks.push(value);
				total += value.byteLength;
			}
			if (done) break;
			// Linearization header lives in the first 2 KB: avoid O(N^2) concatenating every chunk just to check `need`.
			if (!head && total >= HEAD_BYTES) head = concat();
			const target = need(head ?? (chunks.length === 1 ? chunks[0]! : concat()));
			if (total >= target) break;
		}
	} catch {
		return null;
	} finally {
		void reader.cancel().catch(() => {});
	}
	return chunks.length === 1 ? chunks[0]! : concat();
}

/** the most of a racing download's prefix handed to the workers as seeds (past it they wait for the whole file) */
const STREAM_SEED_MAX = 4 * 1024 * 1024;
/** the racing download's prefix goes to the workers in pieces of at least this */
const STREAM_FORWARD_BYTES = 256 * 1024;

/** The probe's body, read to the end in the background: its prefix seeds range reads, and once complete it is the file. */
class FileStream {
	/** linear prefix buffer (capped at STREAM_SEED_MAX) for fast seeding; full body stays chunked for zero-copy Blob assembly */
	buf: Uint8Array<ArrayBuffer>;
	private chunks: Uint8Array<ArrayBuffer>[] = [];
	received = 0;
	/** stopped before the end: slower than range reads, failed, or no longer wanted */
	stopped = false;
	/** stopped specifically because search abandoned waiting on the whole-file stream */
	abandonedForSearch = false;
	/** bytes [0, seeded) were handed to the workers */
	seeded = 0;
	readonly whole: Promise<Blob | null>;
	onData?: () => void;
	/** called once when the rest looks slower to download than range reads would be to open */
	onSlow?: () => void;
	private firstAt = 0;
	private waiters: { pos: number; resolve: (ok: boolean) => void }[] = [];
	private reader: ReadableStreamDefaultReader<Uint8Array> | null;

	constructor(
		res: Response,
		readonly length: number,
		private rttMs: number,
		private net: NetCount,
	) {
		this.buf = new Uint8Array(Math.min(length, STREAM_SEED_MAX));
		this.reader = res.body?.getReader() ?? null;
		this.whole = this.pump();
	}

	private async pump(): Promise<Blob | null> {
		const reader = this.reader;
		if (!reader) return this.stop();
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (this.stopped) return null;
				if (done) break;
				if (this.received + value.length > this.length) return this.stop();
				if (this.received < this.buf.length) {
					const copy = Math.min(value.length, this.buf.length - this.received);
					this.buf.set(value.subarray(0, copy), this.received);
				}
				this.chunks.push(value as Uint8Array<ArrayBuffer>);
				this.received += value.length;
				this.net.bytes += value.length;
				this.firstAt ||= performance.now();
				this.settle();
				this.onData?.();
				if (this.stopped) return null;
				if (this.received >= this.length) continue;
				const progress = { elapsedMs: performance.now() - this.firstAt, received: this.received, length: this.length, rttMs: this.rttMs };
				if (this.onSlow && rangesBeside(progress)) {
					this.onSlow();
					this.onSlow = undefined;
				}
				if (abandonWhole(progress)) return this.stop();
			}
		} catch {
			return this.stop();
		}
		if (this.received !== this.length) return this.stop();
		const blob = new Blob(this.chunks, { type: "application/pdf" });
		this.chunks = [];
		this.buf = new Uint8Array(0);
		return blob;
	}

	stop(): null {
		if (!this.stopped) {
			this.stopped = true;
			void this.reader?.cancel().catch(() => {});
			this.chunks = [];
			const keep = Math.min(this.received, this.buf.length);
			if (this.buf.length > keep) this.buf = this.buf.slice(0, keep);
		}
		for (const w of this.waiters.splice(0)) w.resolve(this.received >= w.pos);
		this.onData = undefined;
		return null;
	}

	private settle() {
		this.waiters = this.waiters.filter((w) => {
			if (this.received < w.pos) return true;
			w.resolve(true);
			return false;
		});
	}

	/** true once bytes [0, pos) arrived, false if the stream stops first */
	until(pos: number): Promise<boolean> {
		if (this.received >= pos) return Promise.resolve(true);
		if (this.stopped) return Promise.resolve(false);
		return new Promise((resolve) => this.waiters.push({ pos, resolve }));
	}

	/** where the stream should be `ms` from now at its rate so far */
	reach(ms: number): number {
		if (this.stopped) return this.received;
		// headers only so far: the head is on its way
		if (!this.firstAt) return Math.min(this.length, HEAD_BYTES);
		return Math.min(this.length, this.received + (this.received / Math.max(1, performance.now() - this.firstAt)) * ms);
	}

	/** ms elapsed since the stream's first body bytes arrived (0 before any bytes arrive) */
	get elapsedMs(): number {
		return this.firstAt ? performance.now() - this.firstAt : 0;
	}
}

/** Granules the main thread fetched, handed to every worker as seeds. */
class SeedBlocks {
	blocks = new Map<number, Uint8Array>();
	/** a whole-file download still running: spans it reaches within `waitMs` come from it instead of a new request */
	stream: FileStream | null = null;
	waitMs = 0;
	/** granule -> the request bringing it */
	private pending = new Map<number, Promise<void>>();
	constructor(
		private url: string,
		readonly length: number,
		private net: NetCount,
		private signal?: AbortSignal,
		private expectedLength?: number,
		private credentials: RequestCredentials = "same-origin",
	) {}

	add(start: number, bytes: Uint8Array) {
		for (let s = Math.ceil(start / RANGE_GRANULE) * RANGE_GRANULE; s < start + bytes.length; s += RANGE_GRANULE) {
			const e = Math.min(this.length, s + RANGE_GRANULE);
			if (e <= start + bytes.length) this.blocks.set(s, bytes.subarray(s - start, e - start));
		}
	}

	private planRuns(spans: [number, number][]): { runs: [number, number][]; inFlight: Set<Promise<unknown>> } {
		const missing = new Set<number>();
		const inFlight = new Set<Promise<unknown>>();
		for (const [start, end] of spans) {
			for (let s = Math.floor(start / RANGE_GRANULE) * RANGE_GRANULE; s < Math.min(end, this.length); s += RANGE_GRANULE) {
				const pending = this.pending.get(s);
				if (pending) inFlight.add(pending);
				else if (!this.blocks.has(s)) missing.add(s);
			}
		}
		const sorted = [...missing].sort((a, b) => a - b);
		const runs = planMissingRuns(sorted, this.length, (g) => this.pending.has(g));
		return { runs, inFlight };
	}

	/** Granule-aligned byte count (including bridged <=32 KiB gaps) in `spans` not yet cached or in-flight. */
	missingBytes(spans: [number, number][]): number {
		let total = 0;
		for (const [s, e] of this.planRuns(spans).runs) total += e - s;
		return total;
	}

	/** Fetches the missing blocks covering each [start, end) in parallel, coalescing neighbours and tiny gaps (<= 32 KiB). */
	async ensure(spans: [number, number][]) {
		const { runs, inFlight } = this.planRuns(spans);
		await Promise.all([...inFlight, ...runs.map(([s, e]) => this.fetchRun(s, e))]);
	}

	private async fetchRun(s: number, e: number) {
		const request = (from: number, to: number) => {
			const p = rangeBytes(this.url, from, to, this.net, this.signal, this.expectedLength, this.credentials).then((b) => {
				if (b) this.add(from, b);
				for (let g = from; g < to; g += RANGE_GRANULE) this.pending.delete(g);
			});
			for (let g = from; g < to; g += RANGE_GRANULE) this.pending.set(g, p);
			return p;
		};
		const stream = this.stream;
		const reach = stream ? Math.min(e, STREAM_SEED_MAX, Math.ceil(stream.reach(this.waitMs) / RANGE_GRANULE) * RANGE_GRANULE) : 0;
		if (!stream || s >= reach) return void (await request(s, e));
		// Once the stream reaches the start of a contiguous span within one RTT, let it deliver
		// through a bounded multi-RTT window (`min(e, STREAM_SEED_MAX, reach(3*waitMs))`) instead
		// of splitting at 1 RTT into a competing Range request that downloads the same bytes twice.
		const streamWindow = Math.ceil(stream.reach(Math.max(this.waitMs * 3, 300)) / RANGE_GRANULE) * RANGE_GRANULE;
		const streamEnd = Math.min(e, STREAM_SEED_MAX, Math.max(reach, streamWindow));
		const rest = streamEnd < e ? request(streamEnd, e) : null;
		const head = (async () => {
			try {
				if (await stream.until(streamEnd)) this.add(s, stream.buf.slice(s, streamEnd));
				else {
					const got = Math.min(streamEnd, Math.max(s, Math.floor(Math.min(stream.received, stream.buf.length) / RANGE_GRANULE) * RANGE_GRANULE));
					if (got > s) this.add(s, stream.buf.slice(s, got));
					if (got < streamEnd) {
						const b = await rangeBytes(this.url, got, streamEnd, this.net, this.signal, this.expectedLength, this.credentials);
						if (b) this.add(got, b);
					}
				}
			} finally {
				for (let g = s; g < streamEnd; g += RANGE_GRANULE) this.pending.delete(g);
			}
		})();
		for (let g = s; g < streamEnd; g += RANGE_GRANULE) this.pending.set(g, head);
		await Promise.all([head, rest]);
	}

	get aborted(): boolean {
		return !!this.signal?.aborted;
	}

	hasSpan(start: number, end: number): boolean {
		if (start < 0 || start >= this.length) return false;
		end = Math.min(end, this.length);
		if (end <= start) return false;
		for (let s = Math.floor(start / RANGE_GRANULE) * RANGE_GRANULE; s < end; s += RANGE_GRANULE) {
			const b = this.blocks.get(s);
			if (!b || s + b.length < Math.min(end, s + RANGE_GRANULE)) return false;
		}
		return true;
	}

	bytes(start: number, end: number): Uint8Array | null {
		if (!this.hasSpan(start, end)) return null;
		end = Math.min(end, this.length);
		const out = new Uint8Array(end - start);
		for (let s = Math.floor(start / RANGE_GRANULE) * RANGE_GRANULE; s < end; s += RANGE_GRANULE) {
			const b = this.blocks.get(s)!;
			const from = Math.max(start, s);
			const to = Math.min(end, s + b.length);
			out.set(b.subarray(from - s, to - s), from - start);
		}
		return out;
	}

	seeds(): [number, Uint8Array][] {
		return coalesceGranuleRuns(this.blocks);
	}
}

/** bytes read at an object's offset: a page dictionary, or a page tree node with its /Kids */
const OBJECT_BYTES = 4 * 1024;
/** neighborhood read-ahead for small header/resource batches, matching prior 16 KiB granule density */
const HEADER_BYTES = 16 * 1024;
const NODE_BYTES = 64 * 1024;
const latin1Decoder = new TextDecoder("latin1");
/** maximum bytes read for a single PDF 1.5+ /ObjStm container when its exact span is known */
const MAX_OBJSTM_BYTES = 1024 * 1024;
/** a cross-reference table larger than this is left to the workers */
const MAX_XREF_BYTES = 4 * 1024 * 1024;
/** maximum combined /Prev and /XRefStm hops followed when assembling a RangeXref */
const MAX_XREF_HOPS = 16;
/** matches single-worker URL_CACHE_MAX (24 MiB / RANGE_GRANULE) */
const KNOWN_GRANULES_MAX = Math.floor((24 * 1024 * 1024) / RANGE_GRANULE);
/** small bounded cache of page-tree / resource dictionary granules (2 MiB / RANGE_GRANULE) */
const DICT_CACHE_MAX_GRANULES = Math.floor((2 * 1024 * 1024) / RANGE_GRANULE);

function boundedObjectEnd(store: SeedBlocks, offset: number, defaultSize: number, maxSize: number, sortedBounds: number[] | undefined, length: number, pad = true): number {
	const exact = sortedBounds?.length ? nextBoundAfter(sortedBounds, offset, length) : null;
	if (exact !== null) {
		// For unpadded scattered dicts (`pad = false`), honor exact bounds up to `maxSize` (e.g. 5-16 KiB page
		// dicts with inline annotations/resources) without inflating wide >maxSize gaps past `defaultSize` (4 KiB).
		if (!pad && exact - offset > maxSize) return Math.min(length, offset + defaultSize);
		const exactClamped = Math.min(length, Math.min(exact, offset + maxSize));
		// PDFium's syntax parser refills in fixed 512-byte chunks from `offset` (e.g. [offset, offset+512),
		// [offset+512, offset+1024), ...); cover the full chunk containing `exactClamped` (+1 byte for
		// exact multiples of 512 without trailing whitespace) so worker sync reads never miss across a 4 KiB edge.
		const chunkEnd = offset + Math.ceil((Math.max(1, exactClamped - offset) + 1) / PDFIUM_SYNTAX_CHUNK) * PDFIUM_SYNTAX_CHUNK;
		const minEnd = Math.min(length, Math.max(exactClamped, Math.min(chunkEnd, offset + Math.max(defaultSize, maxSize))));
		// If the complete read window already sits in cached granules, never spill past it into an uncached neighbor granule.
		if (store.hasSpan(offset, minEnd)) return minEnd;
		if (!pad) return minEnd;
		// Otherwise we must go to the network anyway: keep at least `defaultSize` for neighborhood read-ahead,
		// while expanding up to `exactClamped` when a larger /ObjStm exceeds `defaultSize`.
		return Math.min(length, Math.max(Math.min(length, offset + defaultSize), minEnd));
	}
	return Math.min(length, offset + defaultSize);
}

/** Extends stream spans by one 512-byte PDFium syntax-parser tail chunk so `endstream` reads never miss across a 4 KiB boundary. */
function padStreamSpans(spans: [number, number][], length: number): [number, number][] {
	return spans.map(([s, e]) => [s, Math.min(length, e + PDFIUM_SYNTAX_CHUNK)]);
}

/** Returns already-cached contiguous bytes starting at `offset` when they already hold a complete non-stream object (`endobj`). */
function cachedCompleteObject(store: SeedBlocks, offset: number, maxBytes: number): Uint8Array | null {
	if (offset < 0 || offset >= store.length) return null;
	const firstGranule = Math.floor(offset / RANGE_GRANULE) * RANGE_GRANULE;
	const limit = Math.min(store.length, offset + maxBytes);
	let cachedEnd = firstGranule;
	while (cachedEnd < limit) {
		const blk = store.blocks.get(cachedEnd);
		if (!blk) break;
		cachedEnd += blk.length;
	}
	if (cachedEnd <= offset) return null;
	const slice = store.bytes(offset, Math.min(cachedEnd, limit));
	if (!slice) return null;
	const text = latin1Decoder.decode(slice);
	const endObj = text.indexOf("endobj");
	if (endObj < 0) return null;
	const streamIdx = text.indexOf("stream");
	if (streamIdx >= 0 && streamIdx < endObj) {
		const endStream = text.indexOf("endstream", streamIdx + 6);
		if (endStream < 0 || endStream > endObj) return null;
	}
	return slice;
}

export function markKnownGranules(known: Set<number>, start: number, byteLength: number, length: number, pages?: Set<number>, knownMax = KNOWN_GRANULES_MAX): void {
	if (!Number.isFinite(start) || !Number.isFinite(byteLength) || !Number.isFinite(length) || start < 0 || byteLength <= 0 || length <= 0) return;
	const cap = Math.max(1, Math.floor(knownMax) || KNOWN_GRANULES_MAX);
	const end = Math.min(length, start + byteLength);
	for (let s = Math.ceil(start / RANGE_GRANULE) * RANGE_GRANULE; s < end; s += RANGE_GRANULE) {
		// Only mark complete granules (or the final EOF granule), matching BlockCache.store and SeedBlocks.add.
		if (Math.min(length, s + RANGE_GRANULE) > end) break;
		if (known.has(s)) {
			known.delete(s);
			known.add(s);
			continue;
		}
		known.add(s);
		if (known.size > cap) {
			const oldest = known.values().next().value;
			if (oldest !== undefined) known.delete(oldest);
			// Once the worker LRU begins evicting, earlier prefetched pages may no longer be fully resident.
			pages?.clear();
		}
	}
}

/** Splits `spans` to only granule-aligned ranges absent from `known`. */
export function filterMissingSpans(spans: [number, number][], known: Set<number>, length: number): [number, number][] {
	if (!Number.isFinite(length) || length <= 0) return [];
	const missing: number[] = [];
	const seen = new Set<number>();
	for (const [start, end] of spans) {
		if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
		const clampedStart = Math.max(0, start);
		const clampedEnd = Math.min(end, length);
		if (clampedEnd <= clampedStart) continue;
		for (let s = Math.floor(clampedStart / RANGE_GRANULE) * RANGE_GRANULE; s < clampedEnd; s += RANGE_GRANULE) {
			if (known.has(s) || seen.has(s)) continue;
			seen.add(s);
			missing.push(s);
		}
	}
	missing.sort((a, b) => a - b);
	const out: [number, number][] = [];
	for (const s of missing) {
		const e = Math.min(length, s + RANGE_GRANULE);
		const last = out[out.length - 1];
		if (last && last[1] === s) last[1] = e;
		else out.push([s, e]);
	}
	return out;
}

/** Coalesces contiguous newly-fetched granules (absent from `skip`) into contiguous [start, bytes] chunks for worker broadcast. */
export function coalesceGranuleRuns(blocks: Map<number, Uint8Array>, skip?: Set<number>, include?: Set<number>): [number, Uint8Array][] {
	const starts = [...blocks.keys()].filter((s) => (!include || include.has(s)) && !skip?.has(s)).sort((a, b) => a - b);
	if (!starts.length) return [];
	const runs: [number, Uint8Array][] = [];
	let i = 0;
	while (i < starts.length) {
		const runStart = starts[i]!;
		let runEnd = runStart + blocks.get(runStart)!.length;
		let j = i + 1;
		while (j < starts.length && starts[j] === runEnd) {
			runEnd += blocks.get(starts[j]!)!.length;
			j++;
		}
		if (j === i + 1) {
			// Always return a fresh detached copy so callers transferring run buffers
			// to workers can never detach granules retained in `blocks` or `dictCache`.
			runs.push([runStart, blocks.get(runStart)!.slice()]);
		} else {
			const merged = new Uint8Array(runEnd - runStart);
			let off = 0;
			for (let k = i; k < j; k++) {
				const chunk = blocks.get(starts[k]!)!;
				merged.set(chunk, off);
				off += chunk.length;
			}
			runs.push([runStart, merged]);
		}
		i = j;
	}
	return runs;
}

function detachGranule(bytes: Uint8Array): Uint8Array {
	return bytes.byteOffset === 0 && bytes.buffer.byteLength === bytes.byteLength ? bytes : bytes.slice();
}

function putDictGranule(dictCache: Map<number, Uint8Array>, start: number, bytes: Uint8Array) {
	if (dictCache.has(start)) {
		const existing = dictCache.get(start)!;
		dictCache.delete(start);
		dictCache.set(start, existing);
		return;
	}
	// Always store an independent copy so dictCache never aliases a store granule
	// whose backing ArrayBuffer may later be transferred to a worker.
	dictCache.set(start, bytes.slice());
	if (dictCache.size > DICT_CACHE_MAX_GRANULES) {
		const oldest = dictCache.keys().next().value;
		if (oldest !== undefined) dictCache.delete(oldest);
	}
}

function recordPathDictGranules(dictCache: Map<number, Uint8Array>, store: SeedBlocks, offsets: number[], objStmOffsets: Set<number>) {
	// Record in reverse order so the root /Pages node (offsets[0]) stays most recently used in the LRU dictCache.
	for (let i = offsets.length - 1; i >= 0; i--) {
		const off = offsets[i]!;
		const end = Math.min(store.length, off + (i === 0 || objStmOffsets.has(off) ? NODE_BYTES : OBJECT_BYTES));
		for (let s = Math.floor(off / RANGE_GRANULE) * RANGE_GRANULE; s < end; s += RANGE_GRANULE) {
			const b = store.blocks.get(s);
			if (b) putDictGranule(dictCache, s, b);
		}
	}
}

/**
 * Prefetches coalesced page-tree, /Contents, and nested /XObject spans for a
 * post-open jump to `page` using the retained `RangeXref`, skipping granules
 * already present in worker caches and broadcasting only granules needed for `page`.
 */
export async function prefetchPageFromXref(
	rangeXref: RangeXref,
	url: string,
	page: number,
	net: NetCount,
	signal: AbortSignal,
	credentials: RequestCredentials = "same-origin",
): Promise<{ runs: [number, Uint8Array][]; complete: boolean }> {
	if (signal.aborted || !Number.isInteger(page) || page < 0) return { runs: [], complete: false };
	const store = new SeedBlocks(url, rangeXref.length, net, signal, undefined, credentials);
	for (const [s, b] of rangeXref.dictCache) store.blocks.set(s, b);
	const touched = new Set<number>();
	const touchSpan = (start: number, end: number, cacheDict = false) => {
		const clampedEnd = Math.min(end, rangeXref.length);
		for (let s = Math.floor(Math.max(0, start) / RANGE_GRANULE) * RANGE_GRANULE; s < clampedEnd; s += RANGE_GRANULE) {
			const b = store.blocks.get(s);
			if (!b) continue;
			touched.add(s);
			if (cacheDict) putDictGranule(rangeXref.dictCache, s, b);
		}
	};
	const sortedBounds = rangeXref.sortedBounds;
	const read = async (num: number, offset: number) => {
		const isObjStm = rangeXref.objStmNums.has(num);
		if (!isObjStm && !sortedBounds) {
			const cached = cachedCompleteObject(store, offset, NODE_BYTES);
			if (cached) {
				touchSpan(offset, offset + cached.length, true);
				return cached;
			}
		}
		const end = boundedObjectEnd(store, offset, NODE_BYTES, isObjStm ? MAX_OBJSTM_BYTES : NODE_BYTES, sortedBounds, rangeXref.length);
		await store.ensure([[offset, end]]);
		touchSpan(offset, end, true);
		return store.bytes(offset, end);
	};
	const path = await pagePathResources(
		rangeXref.xref,
		page,
		{
			read: (num, offset) => read(num, offset),
			readMany: async (objects) => {
				const pad = objects.length <= 16;
				const spans: [number, number][] = objects.map(([id, o]) => {
					const isObjStm = rangeXref.objStmNums.has(id);
					return [o, boundedObjectEnd(store, o, isObjStm ? NODE_BYTES : pad ? HEADER_BYTES : OBJECT_BYTES, isObjStm ? MAX_OBJSTM_BYTES : HEADER_BYTES, sortedBounds, rangeXref.length, isObjStm || pad)];
				});
				await store.ensure(spans);
				for (const [s, e] of spans) touchSpan(s, e, true);
				return spans.map(([s, e]) => store.bytes(s, e));
			},
			readHeaders: async (objects) => {
				const spans: [number, number][] = objects.map(([, o]) => [o, boundedObjectEnd(store, o, HEADER_BYTES, HEADER_BYTES, sortedBounds, rangeXref.length)]);
				await store.ensure(spans);
				for (const [s, e] of spans) touchSpan(s, e, false);
				return spans.map(([s, e]) => store.bytes(s, e));
			},
		},
		{ fileLength: rangeXref.length, completeXref: rangeXref.completeXref, xrefOffset: rangeXref.startxref, boundaryOffsets: rangeXref.boundaryOffsets, ...(sortedBounds && { sortedBounds }) },
	);
	if (signal.aborted || !path) return { runs: [], complete: false };
	const pageSpans: [number, number][] = [];
	const unique = new Set(path.offsets);
	for (const o of unique) {
		const isObjStm = rangeXref.objStmOffsets.has(o);
		pageSpans.push([o, boundedObjectEnd(store, o, isObjStm ? NODE_BYTES : OBJECT_BYTES, isObjStm ? MAX_OBJSTM_BYTES : HEADER_BYTES, sortedBounds, rangeXref.length, isObjStm)]);
	}
	const missingDicts = filterMissingSpans(pageSpans, rangeXref.known, rangeXref.length);
	const missingRes = filterMissingSpans(padStreamSpans(path.spans, rangeXref.length), rangeXref.known, rangeXref.length);
	const toFetch = [...missingDicts, ...missingRes];
	if (toFetch.length) {
		await store.ensure(toFetch);
		for (const [s, e] of missingDicts) touchSpan(s, e, false);
		for (const [s, e] of missingRes) touchSpan(s, e, false);
		if (!signal.aborted) {
			const masks = filterMissingSpans(padStreamSpans(imageMasks(store, rangeXref, path, rangeXref.known, touched), rangeXref.length), rangeXref.known, rangeXref.length);
			if (masks.length && !signal.aborted) {
				await store.ensure(masks);
				for (const [s, e] of masks) touchSpan(s, e, false);
				toFetch.push(...masks);
			}
		}
	}
	// Re-record page-path granules in reverse order so the root /Pages and path ancestors stay MRU
	// in the 512-granule (2 MiB) dictCache instead of being evicted by preceding-subtree leaf pages.
	recordPathDictGranules(rangeXref.dictCache, store, path.offsets, rangeXref.objStmOffsets);
	if (signal.aborted) return { runs: [], complete: false };
	let complete = true;
	for (const [s, e] of toFetch) {
		for (let g = Math.floor(s / RANGE_GRANULE) * RANGE_GRANULE; g < e; g += RANGE_GRANULE) {
			if (!store.blocks.has(g)) {
				complete = false;
				break;
			}
		}
		if (!complete) break;
	}
	return { runs: coalesceGranuleRuns(store.blocks, rangeXref.known, touched), complete };
}

/**
 * Parses the document's xref table or PDF 1.5+ `/Type /XRef` stream (following
 * up to `MAX_XREF_HOPS` `/XRefStm` and `/Prev` links) into a `RangeXref`.
 * Uses adaptive window growth (`64 KiB -> 256 KiB -> 1 MiB -> 4 MiB`) when a
 * root linearized xref or `/Prev` table spans beyond the initial window.
 */
async function parseRangeXrefFromStore(store: SeedBlocks, tailStart: number): Promise<RangeXref | null> {
	const tail = store.bytes(tailStart, Number.MAX_SAFE_INTEGER);
	if (!tail) return null;
	const rawStartxref = findStartxref(tail);
	if (rawStartxref === null) return null;
	// PDFs with leading garbage bytes before `%PDF-` store startxref, /Prev, /XRefStm, and xref offsets
	// relative to `%PDF-`; shift them into raw file coordinates matching SeedBlocks / BlockCache.
	let headEnd = 0;
	const headLimit = Math.min(store.length, HEAD_BYTES);
	while (headEnd < headLimit) {
		const blk = store.blocks.get(headEnd);
		if (!blk) break;
		headEnd += blk.length;
	}
	const head = headEnd > 0 ? store.bytes(0, headEnd) : null;
	const rawHoff = head ? headerOffset(head) : -1;
	const hoff = rawHoff > 0 ? rawHoff : 0;
	const readXrefAt = async (at: number, isRoot: boolean, shift: number): Promise<ParsedXref | null> => {
		if (at < 0 || at >= store.length) return null;
		const from = Math.floor(at / RANGE_GRANULE) * RANGE_GRANULE;
		if (at >= tailStart) {
			const table = store.bytes(from, Number.MAX_SAFE_INTEGER);
			if (!table) return null;
			const parsed = await parseXrefAsyncDetailed(table, from, at, shift);
			return parsed.status === "ok" ? parsed.xref : null;
		}
		// Linearized first-page xrefs often live in the already-seeded head window: check contiguous cached bytes
		// starting at `from` first so linearized PDFs <= 4.25 MiB never fetch the entire body up to tailStart.
		let cachedEnd = from;
		const maxCachedEnd = Math.min(store.length, from + MAX_XREF_BYTES);
		while (cachedEnd < maxCachedEnd) {
			const blk = store.blocks.get(cachedEnd);
			if (!blk) break;
			cachedEnd += blk.length;
		}
		const cached = cachedEnd > at ? store.bytes(from, cachedEnd) : null;
		if (cached) {
			const parsed = await parseXrefAsyncDetailed(cached, from, at, shift);
			if (parsed.status === "ok") return parsed.xref;
			if (parsed.status === "invalid") return null;
		}
		// Tail-adjacent classic xrefs (not in head seeds) still read [at, tailStart] in one RTT when <= MAX_XREF_BYTES.
		if (!cached && isRoot && tailStart - at <= MAX_XREF_BYTES) {
			await store.ensure([[at, tailStart]]);
			const table = store.bytes(from, Number.MAX_SAFE_INTEGER);
			if (!table) return null;
			const parsed = await parseXrefAsyncDetailed(table, from, at, shift);
			return parsed.status === "ok" ? parsed.xref : null;
		}
		// Large /Prev tables or >64 KiB linearized head xrefs grow progressively only while `status === "truncated"`.
		let win = cached ? Math.min(MAX_XREF_BYTES, Math.max(NODE_BYTES, cachedEnd - at) * 4) : NODE_BYTES;
		for (;;) {
			const spanEnd = Math.min(store.length, at + win);
			await store.ensure([[at, spanEnd]]);
			const table = store.bytes(from, spanEnd);
			if (!table) return null;
			const parsed = await parseXrefAsyncDetailed(table, from, at, shift);
			if (parsed.status === "ok") return parsed.xref;
			if (parsed.status === "invalid" || win >= MAX_XREF_BYTES || spanEnd >= store.length) return null;
			win = Math.min(MAX_XREF_BYTES, win * 4);
		}
	};
	// Prefer header-relative offsets (+hoff, matching PDFium); if a prefixed PDF stores file-relative offsets
	// instead, fall back to shift=0 and carry the selected coordinate convention through the entire xref chain.
	let selectedShift = hoff;
	let startxref = rawStartxref + hoff;
	// Guard exact granule-boundary starts (`startxref % RANGE_GRANULE === 0`) against landing mid-token (e.g. `5 0 obj` inside `15 0 obj`).
	const prevCh = hoff > 0 && startxref > 0 ? store.bytes(startxref - 1, startxref)?.[0] : undefined;
	const shiftedOnBoundary = prevCh === undefined || prevCh <= 0x20 || prevCh === 0x2f || prevCh === 0x3c || prevCh === 0x3e || prevCh === 0x5b || prevCh === 0x5d || prevCh === 0x28 || prevCh === 0x29 || prevCh === 0x25;
	let xref = shiftedOnBoundary && startxref < tailStart + tail.length ? await readXrefAt(startxref, true, hoff) : null;
	if (!xref && hoff > 0 && rawStartxref < tailStart + tail.length) {
		selectedShift = 0;
		startxref = rawStartxref;
		xref = await readXrefAt(startxref, true, 0);
	}
	if (!xref) return null;
	// Follow hybrid /XRefStm (same-revision) and up to MAX_XREF_HOPS /Prev incremental xref hops if needed.
	// Merge each revision's /XRefStm into that revision (hybrid=true) before merging into newer
	// tables (hybrid=false) so an older /XRefStm cannot resurrect an object freed in a newer update.
	let hops = 0;
	let completeXref = true;
	const seen = new Set<number>([startxref]);
	// Keep extra object & xref offsets from superseded revisions (before mergeXref discards older/freed entries)
	// so inferred stream spans never bridge across dead bytes left behind by incremental saves, without duplicating
	// the primary revision's offsets that `buildSortedBounds` already iterates from `xref.offsets`.
	const boundaryOffsets: number[] = [startxref];
	const recordBoundaries = (rev: ParsedXref) => {
		for (const off of rev.offsets.values()) boundaryOffsets.push(off);
	};
	const attachHybrid = async (rev: ParsedXref): Promise<ParsedXref> => {
		if (rev.xrefStm === undefined || seen.has(rev.xrefStm)) return rev;
		if (hops >= MAX_XREF_HOPS) {
			completeXref = false;
			return rev;
		}
		seen.add(rev.xrefStm);
		boundaryOffsets.push(rev.xrefStm);
		hops++;
		const stm = await readXrefAt(rev.xrefStm, false, selectedShift);
		if (!stm) {
			completeXref = false;
			return rev;
		}
		recordBoundaries(stm);
		return mergeXref(rev, stm, true);
	};
	xref = await attachHybrid(xref);
	let prevAt = xref.prev;
	while (prevAt !== undefined && !seen.has(prevAt)) {
		if (hops >= MAX_XREF_HOPS) {
			completeXref = false;
			break;
		}
		seen.add(prevAt);
		boundaryOffsets.push(prevAt);
		hops++;
		let older = await readXrefAt(prevAt, false, selectedShift);
		if (!older) {
			completeXref = false;
			break;
		}
		recordBoundaries(older);
		older = await attachHybrid(older);
		xref = mergeXref(xref, older, false);
		prevAt = older.prev;
	}
	const objStmNums = new Set<number>();
	const objStmOffsets = new Set<number>();
	if (xref.compressed) {
		for (const [stmNum] of xref.compressed.values()) {
			objStmNums.add(stmNum);
			const off = xref.offsets.get(stmNum);
			if (off !== undefined) objStmOffsets.add(off);
		}
	}
	const sortedBounds = completeXref ? buildSortedBounds(xref, store.length, startxref, boundaryOffsets) : undefined;
	return {
		xref,
		completeXref,
		startxref,
		boundaryOffsets,
		...(sortedBounds && { sortedBounds }),
		objStmNums,
		objStmOffsets,
		length: store.length,
		known: new Set(),
		pages: new Set(),
		dictCache: new Map(),
	};
}

/**
 * Lazily parses a `RangeXref` on the first jump of a linearized PDF (which
 * skipped `prefetchPagePath` during initial page-0 open so first paint stays
 * instant), reusing the already-fetched head/tail seeds and returning any newly
 * fetched xref granules for worker broadcast.
 */
export async function loadRangeXref(
	url: string,
	length: number,
	tailStart: number,
	initialSeeds: [number, Uint8Array][],
	net: NetCount,
	signal: AbortSignal,
	credentials: RequestCredentials = "same-origin",
): Promise<{ rangeXref: RangeXref; runs: [number, Uint8Array][] } | null> {
	if (signal.aborted || length <= 0) return null;
	const store = new SeedBlocks(url, length, net, signal, undefined, credentials);
	// Keep an unbounded set of already-seeded granule offsets so coalesceGranuleRuns never re-broadcasts
	// initial head granules even if initialSeeds exceeds KNOWN_GRANULES_MAX.
	const had = new Set<number>();
	for (const [start, bytes] of initialSeeds) {
		store.add(start, bytes);
		const end = Math.min(length, start + bytes.byteLength);
		for (let s = Math.ceil(Math.max(0, start) / RANGE_GRANULE) * RANGE_GRANULE; s < end; s += RANGE_GRANULE) {
			if (Math.min(length, s + RANGE_GRANULE) > end) break;
			had.add(s);
		}
	}
	const rangeXref = await parseRangeXrefFromStore(store, tailStart);
	if (signal.aborted || !rangeXref) return null;
	for (const [start, bytes] of initialSeeds) markKnownGranules(rangeXref.known, start, bytes.byteLength, length, rangeXref.pages);
	return { rangeXref, runs: coalesceGranuleRuns(store.blocks, had) };
}

/**
 * PDFium reaches a page through the page tree, reading each kid before it
 * with its own synchronous request; in a flat tree, page 300 costs 300 round
 * trips. Read that path here instead: the xref table or PDF 1.5+ /Type /XRef
 * stream gives the offsets (and /ObjStm containers), fetched in parallel.
 */
async function prefetchPagePath(
	store: SeedBlocks,
	tailStart: number,
	target: number | ((count: number) => number),
	stream: FileStream | null = null,
	rttMs = 0,
): Promise<{ whole: Blob | null; rangeXref: RangeXref } | null> {
	const rangeXref = await parseRangeXrefFromStore(store, tailStart);
	if (!rangeXref) return null;
	const { xref, completeXref, startxref, boundaryOffsets, sortedBounds, objStmNums, objStmOffsets } = rangeXref;
	const read = async (num: number, offset: number) => {
		const isObjStm = objStmNums.has(num);
		if (!isObjStm && !sortedBounds) {
			const cached = cachedCompleteObject(store, offset, NODE_BYTES);
			if (cached) return cached;
		}
		const end = boundedObjectEnd(store, offset, NODE_BYTES, isObjStm ? MAX_OBJSTM_BYTES : NODE_BYTES, sortedBounds, store.length);
		await store.ensure([[offset, end]]);
		return store.bytes(offset, end);
	};
	const path = await pagePathResources(
		xref,
		target,
		{
			read: (num, offset) => read(num, offset),
			readMany: async (objects) => {
				const pad = objects.length <= 16;
				const spans: [number, number][] = objects.map(([id, o]) => {
					const isObjStm = objStmNums.has(id);
					return [o, boundedObjectEnd(store, o, isObjStm ? NODE_BYTES : pad ? HEADER_BYTES : OBJECT_BYTES, isObjStm ? MAX_OBJSTM_BYTES : HEADER_BYTES, sortedBounds, store.length, isObjStm || pad)];
				});
				await store.ensure(spans);
				return spans.map(([s, e]) => store.bytes(s, e));
			},
			readHeaders: async (objects) => {
				const spans: [number, number][] = objects.map(([, o]) => [o, boundedObjectEnd(store, o, HEADER_BYTES, HEADER_BYTES, sortedBounds, store.length)]);
				await store.ensure(spans);
				return spans.map(([s, e]) => store.bytes(s, e));
			},
		},
		{ fileLength: store.length, completeXref, xrefOffset: startxref, boundaryOffsets, ...(sortedBounds && { sortedBounds }) },
	);
	if (!path) return { whole: null, rangeXref };
	if (typeof target === "number" && Number.isInteger(target) && target >= 0) rangeXref.pages.add(target);
	const pageSpans: [number, number][] = [];
	const unique = new Set(path.offsets);
	for (const o of unique) {
		const isObjStm = objStmOffsets.has(o);
		pageSpans.push([o, boundedObjectEnd(store, o, isObjStm ? NODE_BYTES : OBJECT_BYTES, isObjStm ? MAX_OBJSTM_BYTES : HEADER_BYTES, sortedBounds, store.length, isObjStm)]);
	}
	const fetchSpans = path.spans.length ? [...pageSpans, ...padStreamSpans(path.spans, store.length)] : pageSpans;
	if (fetchSpans.length && stream && !stream.stopped) {
		const ready = Math.floor(Math.min(stream.received, STREAM_SEED_MAX) / RANGE_GRANULE) * RANGE_GRANULE;
		if (ready > 0) store.add(0, stream.buf.slice(0, ready));
		const plan = raceResourcePlan({
			rangeBytes: store.missingBytes(fetchSpans),
			received: stream.received,
			length: stream.length,
			elapsedMs: stream.elapsedMs,
			rttMs,
		});
		if (plan === "whole") {
			// Finishing the whole-file stream beats range-fetching heavy resources; return its Blob directly so openRanges settles as "whole" without a microtask race.
			const whole = await stream.whole;
			if (whole) return { whole, rangeXref };
		} else if (plan === "stop-stream") {
			// Stop the competing whole-file stream so heavy figure ranges get full link bandwidth.
			stream.stop();
			store.stream = null;
		}
	}
	await store.ensure(fetchSpans);
	if (!store.aborted) {
		const masks = padStreamSpans(imageMasks(store, rangeXref, path), store.length);
		if (masks.length && !store.aborted) await store.ensure(masks);
	}
	recordPathDictGranules(rangeXref.dictCache, store, path.offsets, objStmOffsets);
	return { whole: null, rangeXref };
}

function knownHasSpan(known: Set<number>, start: number, end: number, length: number): boolean {
	if (start < 0 || start >= length) return false;
	end = Math.min(end, length);
	if (end <= start) return false;
	for (let s = Math.floor(start / RANGE_GRANULE) * RANGE_GRANULE; s < end; s += RANGE_GRANULE) {
		if (!known.has(s)) return false;
	}
	return true;
}

/** Soft masks of the page's images whose dictionaries `store` holds: one more parallel round instead of PDFium's one synchronous request per mask while drawing. */
function imageMasks(store: SeedBlocks, rangeXref: RangeXref, path: PagePathResources, known?: Set<number>, touched?: Set<number>): [number, number][] {
	if (!rangeXref.sortedBounds || !path.xobjects?.length || !(path.bytesLeft && path.bytesLeft > 0)) return [];
	const has = known
		? (s: number, e: number) => knownHasSpan(known, s, e, store.length) || (touched !== undefined && knownHasSpan(touched, s, e, store.length))
		: (s: number, e: number) => store.hasSpan(s, e);
	return imageMaskSpans(
		rangeXref.xref,
		path.xobjects,
		rangeXref.sortedBounds,
		store.length,
		(s, e) => store.bytes(s, e),
		path.bytesLeft,
		undefined,
		has,
	);
}

/** Pre-started tail range request fired at t=0 alongside the probe when `fileSize` is known in (EAGER_RACE_MIN, RACE_FILE_MAX]. */
interface SpeculativeTail {
	start: number;
	end: number;
	promise: Promise<Uint8Array | null>;
	abort: () => void;
}

// Small files come back whole from the probe (one request beats a round trip per block); larger ones open from range reads.
export async function openUrl(
	url: string,
	range: boolean,
	firstPage: boolean,
	target: number | ((count: number) => number),
	signal: AbortSignal,
	net: NetCount,
	fileSize?: number,
	credentials: RequestCredentials = "same-origin",
	origin?: string,
): Promise<Opened> {
	const answered = (res: Response) => {
		net.requests++;
		net.firstByteAt ||= epochNow();
		return res;
	};
	const download = async (): Promise<Opened> => ({ blob: await downloadPdf(url, { credentials, signal }, answered), mode: "download" });
	if (!range || !supportsRangeProtocol(url) || !supportsRangeCredentials(url, credentials, origin)) return download();
	// Known large file (>32 MiB): start head + tail in parallel at t=0, eliminating one probe RTT.
	if (fileSize !== undefined && Number.isSafeInteger(fileSize) && fileSize > RACE_FILE_MAX) {
		const store = new SeedBlocks(url, fileSize, net, signal, fileSize, credentials);
		const tailStart = Math.floor(Math.max(0, fileSize - TAIL_BYTES) / RANGE_GRANULE) * RANGE_GRANULE;
		const headSpan: [number, number] = [0, Math.min(HEAD_BYTES, fileSize)];
		await store.ensure([headSpan, [tailStart, fileSize]]);
		const first = store.bytes(0, headSpan[1]);
		const tail = store.bytes(tailStart, fileSize);
		if (first && tail) {
			let rangeXref: RangeXref | undefined;
			let lazyXrefTailStart: number | undefined;
			const lin = readLinearization(first, fileSize);
			if (lin && firstPage) {
				const linEnd = probeReadBytes(lin, true, fileSize);
				const linSpans: [number, number][] = [[0, linEnd]];
				const sx = findStartxref(tail);
				if (sx !== null && sx < tailStart && tailStart - sx <= MAX_XREF_BYTES && sx >= linEnd) linSpans.push([sx, tailStart]);
				await store.ensure(linSpans);
				lazyXrefTailStart = tailStart;
			} else {
				const prefetched = await prefetchPagePath(store, tailStart, target).catch(() => null);
				rangeXref = prefetched?.rangeXref;
			}
			if (signal.aborted) throw new EngineError("lector-engine: viewer creation aborted", "destroyed", "document-load");
			const seeds = store.seeds();
			if (rangeXref) for (const [start, bytes] of seeds) markKnownGranules(rangeXref.known, start, bytes.length, fileSize, rangeXref.pages);
			return { length: fileSize, seeds, ...(rangeXref && { rangeXref }), ...(lazyXrefTailStart !== undefined && { lazyXrefTailStart }) };
		}
		if (signal.aborted) throw new EngineError("lector-engine: viewer creation aborted", "destroyed", "document-load");
	}
	const askedAt = epochNow();
	// A server that refuses the ranged request (e.g. a CORS preflight for `Range`) still serves the plain one, so the probe is not retried.
	const probePromise = fetchPdf(url, { credentials, headers: { Range: `bytes=0-${RACE_FILE_MAX - 1}` }, signal }).then(answered, () => null);
	// Known mid-size file (2-32 MiB): fire the tail range read right after the probe at t=0
	// so `race()` starts xref parsing immediately when probe headers land instead of waiting a second RTT.
	let specTail: SpeculativeTail | undefined;
	let cleanupSpecTail: (() => void) | undefined;
	if (fileSize !== undefined && Number.isSafeInteger(fileSize) && fileSize > EAGER_RACE_MIN && fileSize <= RACE_FILE_MAX) {
		const specAc = new AbortController();
		const onAbort = () => specAc.abort();
		if (signal.aborted) specAc.abort();
		else signal.addEventListener("abort", onAbort, { once: true });
		cleanupSpecTail = () => signal.removeEventListener("abort", onAbort);
		const specStart = Math.floor(Math.max(0, fileSize - TAIL_BYTES) / RANGE_GRANULE) * RANGE_GRANULE;
		const specPromise = rangeBytes(url, specStart, fileSize, net, specAc.signal, fileSize, credentials);
		void specPromise.finally(cleanupSpecTail);
		specTail = {
			start: specStart,
			end: fileSize,
			promise: specPromise,
			abort: () => {
				cleanupSpecTail?.();
				specAc.abort();
			},
		};
	}
	const res = await probePromise;
	if (!res) {
		specTail?.abort();
		return download();
	}
	const rttMs = epochNow() - askedAt;
	const header = (name: string) => res.headers.get(name);
	const verdict = probeVerdict({ status: res.status, contentRange: header("Content-Range"), contentEncoding: header("Content-Encoding"), contentLength: header("Content-Length") }, RACE_FILE_MAX);
	if (verdict.kind === "full-body") {
		specTail?.abort();
		return { blob: await res.blob().catch(() => downloadPdf(url, { credentials, signal }, answered)), mode: "download" };
	}
	let length = verdict.kind === "range" || verdict.kind === "whole" ? verdict.length : 0;
	if (verdict.kind === "need-length") {
		specTail?.abort();
		specTail = undefined;
		net.requests++;
		const head = await fetchRetrying(url, { method: "HEAD", credentials, signal }).catch(() => null);
		length = Number(head?.ok ? head.headers.get("Content-Length") : 0) || 0;
	}
	if (!length || verdict.kind === "download") {
		specTail?.abort();
		void res.body?.cancel().catch(() => {});
		return download();
	}
	if (specTail && length !== specTail.end) {
		specTail.abort();
		specTail = undefined;
	}
	if (length > RACE_FILE_MAX) {
		specTail?.abort();
		return openRanges(url, length, res, firstPage, target, signal, net, 0, false, credentials);
	}
	return race(url, res, length, rttMs, firstPage, target, signal, net, credentials, specTail);
}

/**
 * The probe keeps downloading the whole file while range reads (seeded from
 * its prefix) open the document; the first to be ready wins. Mid-size files
 * start range reads at once; small ones only once the download looks slow.
 */
async function race(
	url: string,
	res: Response,
	length: number,
	rttMs: number,
	firstPage: boolean,
	target: number | ((count: number) => number),
	signal: AbortSignal,
	net: NetCount,
	credentials: RequestCredentials = "same-origin",
	specTail?: SpeculativeTail,
): Promise<Opened> {
	const stream = new FileStream(res, length, rttMs, net);
	const ranging = new AbortController();
	const onSignalAbort = () => {
		stream.stop();
		ranging.abort();
		specTail?.abort();
	};
	signal.addEventListener("abort", onSignalAbort, { once: true });
	const eager = length > EAGER_RACE_MIN;
	const farTail = length > WHOLE_FILE_MAX;
	let viaRanges: Promise<Opened> | null = null;
	const ranges = () => (viaRanges ??= openRanges(url, length, stream, firstPage, target, ranging.signal, net, rttMs, farTail, credentials, specTail));
	const slow = eager
		? Promise.resolve()
		: new Promise<void>((resolve) => {
				stream.onSlow = resolve;
				if (firstPage && length > 1024 * 1024) {
					void stream.until(2048).then((ok) => {
						if (!ok || !stream.onSlow) return;
						const lin = readLinearization(stream.buf.subarray(0, Math.min(stream.received, 2048)), length);
						if (lin && lin.firstPageEnd <= length * 0.5) {
							stream.onSlow = undefined;
							resolve();
						}
					});
				}
			});
	const viaWhole = stream.whole.then((blob): Opened | Promise<Opened> => (blob ? { blob, mode: "whole" } : ranges()));
	let opened: Opened;
	try {
		opened = await Promise.race([slow.then(ranges).catch(() => viaWhole), viaWhole]);
	} catch (err) {
		signal.removeEventListener("abort", onSignalAbort);
		ranging.abort();
		specTail?.abort();
		throw err;
	}
	if ("blob" in opened) {
		signal.removeEventListener("abort", onSignalAbort);
		ranging.abort();
		specTail?.abort();
	}
	if (!("seeds" in opened) && opened.mode !== "whole") stream.stop();
	return opened;
}

/** whether the download's rate, once measurable, brings `bytes` within a round trip: on a slow link the far tail would only compete */
async function farTailWorthIt(stream: FileStream, rttMs: number, bytes: number): Promise<boolean> {
	if (!(await stream.until(1))) return false;
	await new Promise((resolve) => setTimeout(resolve, RATE_SAMPLE_MS));
	return stream.reach(rttMs) - stream.received >= bytes;
}

/** Head and tail blocks (and the page path) for the workers to start from; `head` is the file's first bytes or the probe still streaming them. */
async function openRanges(
	url: string,
	length: number,
	head: Uint8Array | Response | FileStream,
	firstPage: boolean,
	target: number | ((count: number) => number),
	signal: AbortSignal,
	net: NetCount,
	rttMs = 0,
	farTail = false,
	credentials: RequestCredentials = "same-origin",
	specTail?: SpeculativeTail,
): Promise<Opened> {
	const store = new SeedBlocks(url, length, net, signal, undefined, credentials);
	if (head instanceof FileStream) {
		store.stream = head;
		store.waitMs = rttMs;
	}
	const tailStart = Math.floor(Math.max(0, length - TAIL_BYTES) / RANGE_GRANULE) * RANGE_GRANULE;
	const tail =
		specTail && specTail.start === tailStart && specTail.end === length
			? specTail.promise.then((bytes) => {
					if (bytes) store.add(tailStart, bytes);
					else if (!signal.aborted) return store.ensure([[tailStart, length]]);
				})
			: store.ensure([[tailStart, length]]);
	const farStart = Math.floor(Math.max(0, length - RACE_TAIL_BYTES) / RANGE_GRANULE) * RANGE_GRANULE;
	const far = farTail && head instanceof FileStream && farStart < tailStart ? farTailWorthIt(head, rttMs, tailStart - farStart).then((yes) => (yes ? store.ensure([[farStart, tailStart]]) : undefined)) : null;
	const headBytes =
		head instanceof Response ? await readPrefix(head, (bytes) => probeReadBytes(bytes.length >= HEAD_BYTES ? readLinearization(bytes, length) : null, firstPage, length)) : head instanceof Uint8Array ? head : null;
	if (headBytes) store.add(0, headBytes);
	await Promise.all([tail, store.ensure([[0, Math.min(HEAD_BYTES, length)]])]);
	const first = store.bytes(0, Math.min(HEAD_BYTES, length));
	if (!first) return { blob: await downloadPdf(url, { credentials, signal }), mode: "download" };
	let rangeXref: RangeXref | undefined;
	let lazyXrefTailStart: number | undefined;
	const lin = readLinearization(first, length);
	if (lin && firstPage) {
		const linEnd = probeReadBytes(lin, true, length);
		const linSpans: [number, number][] = [[0, linEnd]];
		const tailBytes = store.bytes(tailStart, length);
		const sx = tailBytes ? findStartxref(tailBytes) : null;
		if (sx !== null && sx < tailStart && tailStart - sx <= MAX_XREF_BYTES && sx >= linEnd) linSpans.push([sx, tailStart]);
		await store.ensure(linSpans);
		lazyXrefTailStart = tailStart;
	} else {
		const prefetched = await prefetchPagePath(store, tailStart, target, head instanceof FileStream ? head : null, rttMs).catch(() => null);
		if (prefetched?.whole) return { blob: prefetched.whole, mode: "whole" };
		rangeXref = prefetched?.rangeXref;
	}
	if (!(head instanceof FileStream)) {
		const seeds = store.seeds();
		if (rangeXref) for (const [start, bytes] of seeds) markKnownGranules(rangeXref.known, start, bytes.length, length, rangeXref.pages);
		return { length, seeds, ...(rangeXref && { rangeXref }), ...(lazyXrefTailStart !== undefined && { lazyXrefTailStart }) };
	}
	head.seeded = Math.floor(Math.min(head.received, STREAM_SEED_MAX) / RANGE_GRANULE) * RANGE_GRANULE;
	store.add(0, head.buf.slice(0, head.seeded));
	const seeds = store.seeds();
	if (rangeXref) for (const [start, bytes] of seeds) markKnownGranules(rangeXref.known, start, bytes.length, length, rangeXref.pages);
	const sent = new Set<number>();
	for (const [start, bytes] of seeds) {
		const end = Math.min(length, start + bytes.length);
		for (let g = Math.ceil(start / RANGE_GRANULE) * RANGE_GRANULE; g < end; g += RANGE_GRANULE) {
			if (Math.min(length, g + RANGE_GRANULE) > end) break;
			sent.add(g);
		}
	}
	const late = far ? far.then(() => coalesceGranuleRuns(store.blocks, sent)) : undefined;
	return { length, seeds, stream: head, late, ...(rangeXref && { rangeXref }), ...(lazyXrefTailStart !== undefined && { lazyXrefTailStart }) };
}

function isPending(source: ViewerSource): source is PromiseLike<string | ArrayBuffer | Uint8Array> {
	return typeof source === "object" && source !== null && typeof (source as PromiseLike<unknown>).then === "function";
}

/** the other raster workers wait at most this long for the first one to open the document */
const STAGGER_MAX_MS = 3000;
/** after lane 0 opens, wait up to this long for first paint before spawning secondary workers */
const SECONDARY_SPAWN_FALLBACK_MS = 150;
/** monotonic token paired with `{ t: "reset", token }` / `{ t: "reset-done", token }` barriers on recycled workers */
let nextResetToken = 1;

/** presses closer than this (ms, css px) count as a double/triple click */
const MULTI_CLICK_MS = 500;
const MULTI_CLICK_PX = 6;

/** a touch on a form field fills it in when it stays within this (css px, ms) */
const FORM_TAP_SLOP = 10;
const FORM_TAP_MS = 600;

const NAV_KEYS = new Set(["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight", "PageDown", "PageUp", "Home", "End", " ", "Escape"]);

const compiled = new Map<string, Promise<WebAssembly.Module | undefined>>();
/** the modules `compiled` has resolved to, readable without waiting for a microtask */
const compiledModules = new Map<string, WebAssembly.Module>();
/** raster workers of every open viewer in this page */
let livePdfiumWorkers = 0;
/** offscreen WebGL2 compositor workers of every open viewer in this page */
let liveWebglCores = 0;
/** cap standby WebGL2 pre-warming when the page already holds many live GPU contexts */
const MAX_WARM_GL_CORES = 6;
const standbyPool = new StandbyWorkerPool();

export interface WarmupWorkersOptions {
	/** URL of `pdfium.wasm` (also precompiles it via `preloadPdfium` when WebAssembly is available) */
	wasmUrl: string;
	/** URL of `pdfium-modern.wasm` (used automatically when `getEngineSupport().modernWasm` is true) */
	modernWasmUrl?: string;
	/** Base directory URL or per-asset URL map for lazy CJK CMaps and secondary fallback fonts used by `pdfium-modern.wasm` */
	pdfiumAssets?: PdfiumAssets;
	/** URL of `pdfium.asm.js`, used where WebAssembly is off (and by `createViewer` as a `lowMemory` OOM fallback) */
	pdfiumJsUrl?: string;
	/** URLs of the bundled worker scripts, matching the options passed to `createViewer` */
	workerUrls?: { raster: string; core: string };
	/** worker factory, matching the exact function passed to `createViewer` */
	createWorker?: CreateWorker;
	/** whether to also warm a standby compositor worker (default: when OffscreenCanvas compositing is supported) */
	offscreen?: boolean;
	/** compositor mode (default: `"auto"`), used to check whether OffscreenCanvas compositing will be used */
	compositor?: CoreOptions["compositor"];
	/** evict unclaimed standby workers after this many ms (default: 300_000) */
	idleMs?: number;
}

function createEngineWorker(
	kind: WorkerKind,
	name: string,
	workerType: WorkerType,
	workerUrl: string | undefined,
	createWorker: CreateWorker | undefined,
	attempt = 0,
): Worker {
	if (!workerUrl) {
		// Literal `new Worker(new URL(...))` so bundlers emit the worker chunks.
		return workerType === "module"
			? kind === "raster"
				? new Worker(new URL("./raster-worker.ts", import.meta.url), { type: "module", name })
				: new Worker(new URL("./core-worker.ts", import.meta.url), { type: "module", name })
			: kind === "raster"
				? new Worker(new URL("./raster-worker.ts", import.meta.url), { name })
				: new Worker(new URL("./core-worker.ts", import.meta.url), { name });
	}
	const href = retryUrl(new URL(workerUrl, location.href), attempt);
	return createWorker ? createWorker(href, name, { type: workerType }) : new Worker(href, { type: workerType, name });
}

function pdfiumAssetsKey(assets: PdfiumAssets | undefined): string | undefined {
	if (!assets) return undefined;
	if (typeof assets === "string") return assets;
	return JSON.stringify(Object.keys(assets).sort().map((k) => [k, assets[k]]));
}

function standbyKey(
	kind: WorkerKind,
	workerType: WorkerType,
	workerUrl: string | undefined,
	createWorker: CreateWorker | undefined,
	wasmUrl?: string,
	pdfiumJsUrl?: string,
	modernWasm?: boolean,
	pdfiumAssets?: PdfiumAssets,
): StandbyKey {
	const url = workerUrl ? new URL(workerUrl, location.href).href : null;
	return {
		kind,
		url,
		workerType,
		createWorker: url ? createWorker : undefined,
		...(kind === "raster" && { wasmUrl, pdfiumJsUrl, ...(modernWasm && { modernWasm }), ...(pdfiumAssets && { pdfiumAssetsKey: pdfiumAssetsKey(pdfiumAssets) }) }),
	};
}

function warmRasterWorker(
	worker: Worker,
	wasmUrl: string,
	pdfiumJsUrl: string | undefined,
	modernWasm: boolean,
	pdfiumAssets: PdfiumAssets | undefined,
	isActive: () => boolean,
): void {
	const pdfium = pdfiumJsUrl ? Promise.resolve(undefined) : compilePdfium(wasmUrl);
	void pdfium.then((module) => {
		if (!isActive()) return;
		const msg: ToRaster = {
			t: "warmup",
			wasmUrl,
			...(pdfiumJsUrl && { pdfiumJsUrl }),
			...(modernWasm && { modernWasm: true }),
			...(pdfiumAssets && { pdfiumAssets }),
		};
		try {
			worker.postMessage(module ? { ...msg, module } : msg);
		} catch {
			try {
				worker.postMessage(msg);
			} catch {
				// worker already terminated
			}
		}
	});
}

function warmCoreWorker(worker: Worker, compositor: CompositorKind, isActive: () => boolean): void {
	if (compositor !== "webgl2" || liveWebglCores >= MAX_WARM_GL_CORES || typeof document === "undefined") return;
	if (!isActive()) return;
	try {
		const canvas = document.createElement("canvas");
		canvas.width = 1;
		canvas.height = 1;
		if (typeof canvas.transferControlToOffscreen !== "function") return;
		const offscreen = canvas.transferControlToOffscreen();
		worker.postMessage({ t: "warmup-gl", canvas: offscreen }, [offscreen]);
		standbyPool.attachCanvas("core", worker, canvas);
	} catch {
		// Best-effort GPU warmup: standby worker still stays warm even if OffscreenCanvas transfer fails.
	}
}

function compilePdfium(wasmUrl: string): Promise<WebAssembly.Module | undefined> {
	if (typeof WebAssembly !== "object" || typeof location === "undefined") return Promise.resolve(undefined);
	const url = new URL(wasmUrl, location.href).href;
	let module = compiled.get(url);
	if (!module) {
		const fetchIt = () => fetch(url, { credentials: "same-origin" }).then((res) => {
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			return res;
		});
		module = (typeof WebAssembly.compileStreaming === "function"
			? fetchIt().then((res) =>
					(res.headers.get("Content-Type") ?? "").split(";")[0]!.trim() === "application/wasm" ? WebAssembly.compileStreaming(res) : res.arrayBuffer().then((b) => WebAssembly.compile(b)),
				)
			: fetchIt().then((res) => res.arrayBuffer()).then((b) => WebAssembly.compile(b))
		).then((m) => {
			compiledModules.set(url, m);
			return m;
		}).catch(() => {
			// Workers fall back to loading it themselves; a later viewer may retry.
			compiled.delete(url);
			return undefined;
		});
		compiled.set(url, module);
	}
	return module;
}

/**
 * Compiles pdfium.wasm once per page and URL; every raster worker of every
 * viewer instantiates that module instead of downloading and compiling its own.
 * Call it early (e.g. on hover) to take the compile off the open path.
 * Pass optional worker options to also pre-spawn a clean standby worker pair.
 */
export function preloadPdfium(wasmUrl: string, options?: Omit<WarmupWorkersOptions, "wasmUrl">): Promise<WebAssembly.Module | undefined> {
	const support = getEngineSupport();
	const effectiveUrl = support.pdfium === "wasm" && support.modernWasm && options?.modernWasmUrl ? options.modernWasmUrl : wasmUrl;
	const module = compilePdfium(effectiveUrl);
	if (options) warmupWorkers({ wasmUrl, ...options });
	return module;
}

/**
 * Pre-spawns at most one clean, never-used standby raster worker (with PDFium
 * pre-instantiated) and one standby compositor worker so the next `createViewer`
 * claims them without waiting for worker boot. Unclaimed workers are terminated
 * automatically after `idleMs` (default 5 min).
 */
export function warmupWorkers(options: WarmupWorkersOptions): void {
	if (typeof Worker === "undefined" || typeof location === "undefined") return;
	const support = getEngineSupport();
	if (!support.supported) return;
	const workerType: WorkerType = support.moduleWorkers ? "module" : "classic";
	const modernWasm = support.pdfium === "wasm" && support.modernWasm && !!options.modernWasmUrl;
	const wasmUrl = new URL(modernWasm ? options.modernWasmUrl! : options.wasmUrl, location.href).href;
	const pdfiumAssets = modernWasm ? resolvePdfiumAssets(options.pdfiumAssets, wasmUrl) : undefined;
	const pdfiumJsUrl = support.pdfium === "js" && options.pdfiumJsUrl ? new URL(options.pdfiumJsUrl, location.href).href : undefined;
	const compositor = !options.compositor || options.compositor === "auto" ? support.compositor : options.compositor;
	const wantOffscreen = (options.offscreen ?? true) && support.offscreenBy[compositor];
	if (support.pdfium === "wasm") void compilePdfium(wasmUrl);
	if ((support.pdfium === "wasm" || pdfiumJsUrl) && livePdfiumWorkers < PAGE_PDFIUM_BUDGET) {
		const key = standbyKey("raster", workerType, options.workerUrls?.raster, options.createWorker, wasmUrl, pdfiumJsUrl, modernWasm, pdfiumAssets);
		standbyPool.warm(
			key,
			() => createEngineWorker("raster", "lector-raster-0", workerType, options.workerUrls?.raster, options.createWorker),
			{
				idleMs: options.idleMs,
				onBooted: (worker, isActive) => warmRasterWorker(worker, wasmUrl, pdfiumJsUrl, modernWasm, pdfiumAssets, isActive),
			},
		);
	}
	if (wantOffscreen) {
		const key = standbyKey("core", workerType, options.workerUrls?.core, options.createWorker);
		standbyPool.warm(
			key,
			() => createEngineWorker("core", "lector-compositor", workerType, options.workerUrls?.core, options.createWorker),
			{
				idleMs: options.idleMs,
				onBooted: (worker, isActive) => warmCoreWorker(worker, compositor, isActive),
			},
		);
	}
}

/** Terminates any unclaimed standby workers created by `warmupWorkers` and cancels pending replenishments. */
export function disposeWarmWorkers(): void {
	standbyPool.dispose();
}

/** A URL, the file's bytes, or a promise of either (e.g. a download the host started before the viewer). */
export type ViewerSource = string | ArrayBuffer | Uint8Array | PromiseLike<string | ArrayBuffer | Uint8Array>;

export async function createViewer(container: HTMLElement, source: ViewerSource, options: ViewerOptions): Promise<Viewer> {
	if (options.signal?.aborted) {
		throw new EngineError("lector-engine: viewer creation aborted", "destroyed", "document-load");
	}
	const startedAt = epochNow();
	const probe0 = performance.now();
	const support = getEngineSupport();
	const supportProbeMs = performance.now() - probe0;
	if (!support.supported) {
		throw new EngineError(
			`lector-engine is not supported in this browser (missing: ${support.missing.join(", ")}). Check isEngineSupported() and fall back to another viewer.`,
			"unsupported",
			"engine-load",
		);
	}
	const {
		wasmUrl: wasmUrlOption,
		modernWasmUrl: modernWasmUrlOption,
		pdfiumAssets: pdfiumAssetsOption,
		pdfiumJsUrl: pdfiumJsUrlOption,
		workers: workerCount,
		offscreen: wantOffscreen,
		onEvent,
		onLink,
		createWorker,
		workerUrls,
		password,
		sourceUrl: sourceUrlOption,
		rangeLoading = false,
		autoFetch = true,
		fileSize,
		credentials = "same-origin",
		textLayer: wantTextLayer = true,
		interceptFind = false,
		tileCache = false,
		compositor: wantCompositor = "auto",
		signal,
		...rest
	} = options;
	const compositor = wantCompositor === "auto" ? support.compositor : wantCompositor;
	let compositorNow: CompositorKind = compositor;
	const coreOptions = { ...rest, compositor, compositorFallback: wantCompositor === "auto", cpu2d: rest.cpu2d ?? (support.softwareGL || pageGpu.lost) };
	// Workers may run from blob: URLs (host loaders), where relative URLs don't resolve.
	const modernWasm = support.pdfium === "wasm" && support.modernWasm && !!modernWasmUrlOption;
	const wasmUrl = new URL(modernWasm ? modernWasmUrlOption! : wasmUrlOption, location.href).href;
	const pdfiumAssets = modernWasm ? resolvePdfiumAssets(pdfiumAssetsOption, wasmUrl) : undefined;
	if (support.pdfium === "js" && !pdfiumJsUrlOption) throw new EngineError("lector-engine: WebAssembly is off in this browser and no pdfiumJsUrl was given", "wasm", "engine-load");
	const resolvedPdfiumJsUrl = pdfiumJsUrlOption ? new URL(pdfiumJsUrlOption, location.href).href : undefined;
	const pdfiumJsUrl = support.pdfium === "js" ? resolvedPdfiumJsUrl : undefined;
	const pdfiumFallbackJsUrl = support.pdfium === "wasm" ? resolvedPdfiumJsUrl : undefined;
	// One Blob shared by every raster worker (posting a Blob does not copy it);
	// workers read blocks from it on demand. Range loading starts from the URL.
	// The workers start (and compile pdfium) while the file downloads.
	let blob: Blob | null = null;
	let docSource: DocSource | null = null;
	let fetchMs = 0;
	let blobWrapMs = 0;
	let fetchBytes = 0;
	let loadMode: LoadTimings["loadMode"] = "memory";
	let fileBytes = 0;
	const net: NetCount = { requests: 0, firstByteAt: 0, bytes: 0 };
	let stream: FileStream | null = null;
	let lateSeeds: Promise<[number, Uint8Array][]> | null = null;
	let rangeXref: RangeXref | null = null;
	let lazyXrefTailStart: number | null = null;
	const target = coreOptions.initialTarget;
	const targetPage = target && "page" in target ? target.page : (coreOptions.initialPage ?? 0);
	const targetFraction = target && "fraction" in target ? target.fraction : undefined;
	const sizeHint: SizeHint = { all: false, pages: [targetPage], fraction: targetFraction };
	let opening: Promise<void>;
	// Every download this viewer starts (probe, seeds, the background full file) stops with it.
	const network = new AbortController();
	let sourceUrl: string | undefined;
	let destroyed = false;
	/** downloaded once more by a worker whose blob opens as a cut-off file */
	const refetchUrl = () => sourceUrl ?? (sourceUrlOption ? new URL(sourceUrlOption, location.href).href : undefined);
	const blobSource = (b: Blob): DocSource => {
		const url = refetchUrl();
		return url ? { kind: "blob", blob: b, url, credentials } : { kind: "blob", blob: b };
	};
	const open = (resolved: string | ArrayBuffer | Uint8Array): Promise<void> => {
		if (destroyed) return Promise.resolve();
		if (typeof resolved !== "string") {
			const t0 = performance.now();
			blob = new Blob([(resolved instanceof Uint8Array ? resolved : new Uint8Array(resolved)) as Uint8Array<ArrayBuffer>], { type: "application/pdf" });
			blobWrapMs = performance.now() - t0;
			fileBytes = blob.size;
			docSource = blobSource(blob);
			return Promise.resolve();
		}
		const absolute = new URL(resolved, location.href).href;
		sourceUrl = absolute;
		const firstPage = targetFraction === undefined && !coreOptions.initialOffset && !coreOptions.initialCamera && !targetPage;
		const pathTarget = targetFraction !== undefined ? (count: number) => targetFraction * count : targetPage;
		return openUrl(absolute, rangeLoading, firstPage, pathTarget, network.signal, net, fileSize, credentials).then((opened) => {
			if ("blob" in opened) blob = opened.blob;
			else {
				stream = opened.stream ?? null;
				lateSeeds = opened.late ?? null;
				rangeXref = opened.rangeXref ?? null;
				lazyXrefTailStart = opened.lazyXrefTailStart ?? null;
			}
			loadMode = "blob" in opened ? opened.mode : stream ? "race" : "range";
			fetchBytes = blob?.size ?? (opened as { seeds: [number, Uint8Array][] }).seeds.reduce((sum, [, b]) => sum + b.length, 0);
			fileBytes = blob?.size ?? (opened as { length: number }).length;
			docSource = blob
				? blobSource(blob)
				: { kind: "url", url: absolute, length: (opened as { length: number }).length, credentials, seeds: (opened as { seeds: [number, Uint8Array][] }).seeds };
		});
	};
	const pending = isPending(source);
	if (typeof source === "string") sourceUrl = new URL(source, location.href).href;
	// Direct byte buffers are snapshotted synchronously into a Blob so caller mutation/transfer cannot corrupt them; pending sources and URLs settle asynchronously while workers boot.
	opening = (
		pending
			? Promise.resolve(source).then(open, (err: unknown) => {
					throw err instanceof EngineError ? err : new EngineError(`Failed to fetch PDF: ${String((err as Error)?.message ?? err)}`, "fetch", "document-load");
				})
			: open(source)
	).then(() => {
		if (pending || typeof source === "string") fetchMs = epochNow() - startedAt;
		if (pending && !fetchBytes) fetchBytes = blob?.size ?? 0;
	});
	opening.catch(() => {});
	/**
	 * Runs a host callback. A throwing callback must not break the engine (the
	 * core emits from inside its frame loop and teardown paths), so the error is
	 * reported like an uncaught one instead of propagating.
	 */
	const host = (fn: () => void) => {
		try {
			fn();
		} catch (err) {
			if (typeof reportError === "function") reportError(err);
			else setTimeout(() => {
				throw err;
			});
		}
	};
	// Everything acquired from here on is released in reverse order by `destroy`,
	// or right away if construction fails part-way (the caller gets no viewer).
	const cleanups: (() => void)[] = [() => network.abort()];
	const release = () => {
		for (const fn of cleanups.splice(0).reverse()) {
			try {
				fn();
			} catch (err) {
				console.error(err);
			}
		}
	};
	let viewer: Viewer;
	let rejectAbort: ((err: EngineError) => void) | null = null;
	const aborted = signal
		? new Promise<never>((_, reject) => {
				rejectAbort = reject;
			})
		: null;
	aborted?.catch(() => {});
	const onCreateAbort = () => {
		destroyed = true;
		release();
		rejectAbort?.(new EngineError("lector-engine: viewer creation aborted", "destroyed", "document-load"));
	};
	signal?.addEventListener("abort", onCreateAbort, { once: true });
	try {
		viewer = build();
	} catch (err) {
		signal?.removeEventListener("abort", onCreateAbort);
		destroyed = true;
		release();
		throw err;
	}
	try {
		await (aborted ? Promise.race([opening, aborted]) : opening);
		if (signal?.aborted) throw new EngineError("lector-engine: viewer creation aborted", "destroyed", "document-load");
	} catch (err) {
		signal?.removeEventListener("abort", onCreateAbort);
		destroyed = true;
		release();
		throw err;
	}
	signal?.removeEventListener("abort", onCreateAbort);
	return viewer;

	function build(): Viewer {
		const workerType: WorkerType = support.moduleWorkers ? "module" : "classic";
		const rasterKey = standbyKey("raster", workerType, workerUrls?.raster, createWorker, wasmUrl, pdfiumJsUrl, modernWasm, pdfiumAssets);
		const coreKey = standbyKey("core", workerType, workerUrls?.core, createWorker);
		// Probed, not just feature-tested: Safari 16.4-16.x can transfer a canvas
		// but has no WebGL on OffscreenCanvas, so it composites on the main thread.
		let offscreenNow = (wantOffscreen ?? true) && support.offscreenBy[compositor];
		let opened = false;
		/** set once the viewer cannot answer requests any more (destroyed, or the document or engine failed to load) */
		let dead: EngineError | null = null;
		const preclaimedCore = offscreenNow ? standbyPool.claim(coreKey) : null;
		let preclaimedCoreAdopted = false;
		if (preclaimedCore) {
			cleanups.push(() => {
				if (preclaimedCoreAdopted) return;
				try {
					preclaimedCore.worker.postMessage({ t: "dispose" });
				} catch {}
				setTimeout(() => {
					try {
						preclaimedCore.worker.terminate();
					} catch {}
				}, 250);
			});
		}
		const canReuseCoreCanvas = offscreenNow && compositor === "webgl2" && !!preclaimedCore?.canvas;
		const spawn = (
			kind: WorkerKind,
			name: string,
			onmessage: (ev: MessageEvent) => void,
			onLoadFailed: (ev: ErrorEvent) => void,
			allowStandby = false,
			preclaimed?: { worker: Worker; booted: boolean; pendingResetToken: number } | null,
		) => {
			let adopted: { worker: Worker; booted: boolean } | undefined;
			let waitReset = 0;
			if (preclaimed) {
				adopted = { worker: preclaimed.worker, booted: preclaimed.booted };
				waitReset = preclaimed.pendingResetToken;
			} else if (allowStandby) {
				const key = kind === "raster" ? rasterKey : coreKey;
				const claimed = standbyPool.claim(key);
				if (claimed) {
					adopted = { worker: claimed.worker, booted: claimed.booted };
					waitReset = claimed.pendingResetToken;
				}
			}
			const gatedOnMessage = waitReset
				? (ev: MessageEvent) => {
						const d = ev.data as { t?: string; token?: number } | null;
						if (waitReset) {
							if (d?.t === "reset-done" && d.token === waitReset) waitReset = 0;
							return;
						}
						onmessage(ev);
					}
				: onmessage;
			return startWorker({
				create: (attempt) => createEngineWorker(kind, name, workerType, workerUrls?.[kind], createWorker, attempt),
				adopted,
				onmessage: gatedOnMessage,
				stopped: () => destroyed,
				onLoadFailed,
				onCrashed: (ev) => workerFailed(name, ev),
			});
		};
		/** A worker that is required, or threw outside a request, is terminal: requests to it would never answer. */
		const workerFailed = (name: string, ev: ErrorEvent) => {
			const message = `lector-engine: ${name} worker failed${ev.message ? `: ${ev.message}` : " to load"}`;
			const phase = opened ? "render" : "engine-load";
			// Tear down first (settling every promise), then tell the host.
			teardown(new EngineError(message, "worker", phase, sourceUrl));
			handleEvent({ type: "error", message, code: "worker", phase });
		};
		let jumpAbort: AbortController | null = null;
		let jumpCancel: (() => void) | null = null;
		const cancelJumpPrefetch = () => {
			if (!jumpAbort) return;
			jumpAbort.abort();
			jumpAbort = null;
			const cancel = jumpCancel;
			jumpCancel = null;
			cancel?.();
		};
		cleanups.push(() => {
			cancelJumpPrefetch();
			rangeXref?.dictCache.clear();
			rangeXref = null;
			lazyXrefTailStart = null;
		});
		let fullFetch: Promise<Blob> | null = null;
		let fullFetchUrgent = false;
		let fullFetchRequired = false;
		let wholeSearchReleased = true;
		let wholeSearchAbandoned = false;
		let deferredAutoFetch = false;
		const releaseWholeSearchWait = () => {
			if (wholeSearchReleased) return;
			wholeSearchReleased = true;
			if (!blob && !destroyed && !dead) command({ type: "remote", on: true, fetchingWhole: false });
		};
		const arrived = (b: Blob) => {
			if (blob) return blob;
			blob = b;
			fullFetchUrgent = false;
			fullFetchRequired = false;
			wholeSearchReleased = true;
			wholeSearchAbandoned = false;
			deferredAutoFetch = false;
			if (docSource?.kind === "url") docSource.seeds = undefined;
			stream?.stop();
			stream = null;
			rangeXref?.dictCache.clear();
			rangeXref = null;
			lazyXrefTailStart = null;
			// Abort any in-flight range jump prefetch without cancelling the jump itself so it proceeds immediately on the full Blob.
			jumpAbort?.abort();
			sharedSeeds.length = 0;
			sharedSeedBytes = 0;
			for (const w of rasterWorkers) w().postMessage({ t: "source", blob: b });
			command({ type: "remote", on: false });
			return b;
		};
		const fetchAll = (urgent = false, required = false): Promise<Blob> => {
			if (blob) return Promise.resolve(blob);
			if (urgent) fullFetchUrgent = true;
			if (required) fullFetchRequired = true;
			if (fullFetch) {
				if (!required) return fullFetch;
				return fullFetch.catch((err) => (err instanceof SearchWholeAbandoned ? fetchAll(false, true) : Promise.reject(err)));
			}
			// a racing download still running is the full fetch
			if (stream && !stream.stopped) {
				const s = stream;
				const prevOnData = s.onData;
				s.onData = () => {
					prevOnData?.();
					if (fullFetchUrgent && urgentSearches.size > 0 && abandonWholeSearch({ elapsedMs: s.elapsedMs, received: s.received, length: s.length })) {
						wholeSearchAbandoned = true;
						deferredAutoFetch = true;
						releaseWholeSearchWait();
						if (!fullFetchRequired) {
							s.abandonedForSearch = true;
							s.stop();
						}
					}
				};
				fullFetch = s.whole.then((b) => {
					fullFetch = null;
					if (b) return arrived(b);
					if (s.abandonedForSearch && !fullFetchRequired) {
						fullFetchUrgent = false;
						throw new SearchWholeAbandoned();
					}
					return fetchAll(fullFetchUrgent, fullFetchRequired);
				});
				return fullFetch;
			}
			const url = (docSource as { url: string }).url;
			// Low priority for passive background caching; normal priority when full-document search explicitly needs all pages.
			const init = fullFetchUrgent ? { credentials, signal: network.signal } : ({ credentials, priority: "low", signal: network.signal } as RequestInit);
			fullFetch = downloadPdf(
				url,
				init,
				undefined,
				(p) => {
					if (fullFetchUrgent && urgentSearches.size > 0 && abandonWholeSearch(p)) {
						wholeSearchAbandoned = true;
						deferredAutoFetch = true;
						releaseWholeSearchWait();
						return !fullFetchRequired;
					}
					return false;
				},
				fileBytes > 0 ? fileBytes : undefined,
			).then(arrived, (err) => {
				fullFetch = null;
				fullFetchUrgent = false;
				fullFetchRequired = false;
				releaseWholeSearchWait();
				throw err;
			});
			return fullFetch;
		};
		// Blocks shared while secondary workers are still staggered are kept (up to the per-worker cache cap) so late workers inherit them without re-downloading.
		const sharedSeeds: [number, Uint8Array][] = [];
		let sharedSeedBytes = 0;
		cleanups.push(() => {
			sharedSeeds.length = 0;
			sharedSeedBytes = 0;
		});
		const recordShared = (start: number, bytes: Uint8Array) => {
			if (n <= 1 || spawnedRest || blob || sharedSeedBytes + bytes.byteLength > urlCacheCap) return;
			sharedSeeds.push([start, bytes.slice()]);
			sharedSeedBytes += bytes.byteLength;
		};
		const broadcastBlock = (start: number, bytes: Uint8Array, owned: boolean, exclude?: EventTarget | null) => {
			const targets: Worker[] = [];
			for (const w of rasterWorkers) {
				const worker = w();
				if (worker !== exclude) targets.push(worker);
			}
			for (let i = 0; i < targets.length; i++) {
				const transferable = owned && i === targets.length - 1 && bytes.byteOffset === 0 && bytes.buffer.byteLength === bytes.byteLength;
				const data = transferable ? bytes : bytes.slice();
				targets[i]!.postMessage({ t: "block", start, data }, [data.buffer]);
			}
		};
		// The racing download's prefix keeps seeding the workers, and once complete it is their source.
		void opening.then(
			() => {
				if (rangeXref) {
					const cap = Math.max(1, Math.floor(urlCacheCap / RANGE_GRANULE));
					rangeXref.knownMax = cap;
					while (rangeXref.known.size > cap) {
						const oldest = rangeXref.known.values().next().value;
						if (oldest !== undefined) rangeXref.known.delete(oldest);
						rangeXref.pages.clear();
					}
				}
				const s = stream;
				if (s) {
					s.onData = () => {
						const upTo = Math.floor(Math.min(s.received, STREAM_SEED_MAX) / RANGE_GRANULE) * RANGE_GRANULE;
						if (upTo <= s.seeded || (upTo - s.seeded < STREAM_FORWARD_BYTES && upTo < STREAM_SEED_MAX)) return;
						const start = s.seeded;
						s.seeded = upTo;
						const chunk = s.buf.subarray(start, upTo);
						if (rangeXref) markKnownGranules(rangeXref.known, start, chunk.byteLength, rangeXref.length, rangeXref.pages, rangeXref.knownMax);
						recordShared(start, chunk);
						broadcastBlock(start, chunk, false);
					};
					void s.whole.then((b) => b && !destroyed && arrived(b));
				}
				void lateSeeds?.then((seeds) => {
					if (destroyed || blob) return;
					for (const [start, bytes] of seeds) {
						if (rangeXref) markKnownGranules(rangeXref.known, start, bytes.byteLength, rangeXref.length, rangeXref.pages, rangeXref.knownMax);
						recordShared(start, bytes);
						broadcastBlock(start, bytes, true);
					}
				});
			},
			() => {},
		);

		// The only layout read of the open, before any DOM write; the ResizeObserver's first callback corrects it if the styles below move the container.
		const initialRect = container.getBoundingClientRect();
		const hasViewportSize = initialRect.width > 0 && initialRect.height > 0;
		const canvas = canReuseCoreCanvas ? preclaimedCore!.canvas! : document.createElement("canvas");
		let display = canvas;
		// Sized in px here and from `resized` events, so the browser never stretches a
		// stale buffer while a resize is in flight (the "jelly" look). A reused canvas
		// still shows its last frame, so it stays hidden until the core drew the new size.
		canvas.style.cssText = `position:absolute;left:0;top:0;display:block;touch-action:none;${canReuseCoreCanvas ? "width:0;height:0;visibility:hidden;" : ""}`;
		if (hasViewportSize) {
			canvas.style.width = `${initialRect.width}px`;
			canvas.style.height = `${initialRect.height}px`;
		}
		const style = container.style;
		const saved = [style.position, style.overflow, style.touchAction, style.userSelect, style.getPropertyValue("-webkit-user-select"), style.getPropertyValue("-webkit-touch-callout")];
		const tabIndex = container.getAttribute("tabindex");
		cleanups.push(() => {
			[style.position, style.overflow, style.touchAction, style.userSelect] = saved as [string, string, string, string];
			style.setProperty("-webkit-user-select", saved[4]!);
			style.setProperty("-webkit-touch-callout", saved[5]!);
			if (tabIndex === null) container.removeAttribute("tabindex");
			else container.setAttribute("tabindex", tabIndex);
		});
		if (getComputedStyle(container).position === "static") container.style.position = "relative";
		container.style.overflow = "hidden";
		container.style.touchAction = "none";
		container.style.userSelect = "none";
		(container.style as CSSStyleDeclaration & { webkitUserSelect: string }).webkitUserSelect = "none";
		// iOS: no native callout/magnifier on long-press; the engine selects text itself.
		container.style.setProperty("-webkit-touch-callout", "none");
		if (container.tabIndex < 0) container.tabIndex = 0;
		canvas.setAttribute("aria-hidden", "true");
		container.appendChild(canvas);
		cleanups.push(() => {
			if (canvas.parentElement === container) canvas.remove();
		});
		container.dataset.compositor = compositorNow;
		cleanups.push(() => delete container.dataset.compositor);
		/** A new canvas under the first one, which stays on top, transparent, so input listeners and pointer capture keep working. */
		const freshCanvas = () => {
			const fresh = document.createElement("canvas");
			fresh.style.cssText = canvas.style.cssText;
			fresh.style.opacity = "";
			fresh.setAttribute("aria-hidden", "true");
			if (display !== canvas) display.remove();
			canvas.before(fresh);
			canvas.style.opacity = "0";
			display = fresh;
			cleanups.push(() => {
				if (fresh.parentElement === container) fresh.remove();
			});
			return fresh;
		};
		const overlay = document.createElement("div");
		overlay.className = "lector-overlay";
		overlay.style.cssText = "position:absolute;inset:0;overflow:hidden;pointer-events:none;z-index:2;";
		const failedPages = new FailedPages(container);
		cleanups.push(() => failedPages.destroy());

		// Raster workers, each with a port to the core. They share the document
		// source. Phones and tablets: each worker still holds PDFium's heap, and iOS
		// kills tabs that hold a few hundred MB, so use fewer of everything.
		const touchDevice = typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;
		// Camera flights jump instantly for people who asked for less motion.
		const motionQuery = coreOptions.reducedMotion === undefined && typeof matchMedia === "function" ? matchMedia("(prefers-reduced-motion: reduce)") : null;
		if (motionQuery) coreOptions.reducedMotion = motionQuery.matches;
		const memoryGB = (navigator as { deviceMemory?: number }).deviceMemory;
		coreOptions.textureBudgetMB ??= defaultTextureBudgetMB({ touch: touchDevice, memoryGB });
		const software = compositor === "canvas2d" && (support.softwareGL || !support.webgl2);
		const n = pdfiumJsUrl ? 1 : workerCount ?? budgetedWorkerCount(rasterWorkerCount({ cores: navigator.hardwareConcurrency, memoryGB, touch: touchDevice, software }), livePdfiumWorkers);
		const urlCacheCap = rangeCacheLimit(0, n);
		livePdfiumWorkers += n;
		cleanups.push(() => {
			livePdfiumWorkers -= n;
		});
		const rasterWorkers: (() => Worker)[] = [];
		/** the worker currently serving each pool lane */
		const laneWorkers: (() => Worker)[] = [];
		type WorkerHealth = { opened: boolean; hasForm: boolean; bloated: boolean; trapped: boolean; lowMemory: boolean; busy: boolean };
		const workerHealth = new WeakMap<Worker, WorkerHealth>();
		const markWorker = (w: Worker | null, patch: Partial<WorkerHealth>) => {
			if (!w) return;
			const cur = workerHealth.get(w) ?? { opened: false, hasForm: false, bloated: false, trapped: false, lowMemory: false, busy: false };
			workerHealth.set(w, { ...cur, ...patch });
		};
		const workerDetach = new WeakMap<Worker, () => void>();
		const corePorts: MessagePort[] = [];
		const lanePorts: MessagePort[] = [];
		cleanups.push(() => {
			let parked: Worker | null = null;
			if (!pdfiumJsUrl && (!dead || dead.code === "destroyed") && livePdfiumWorkers - n < PAGE_PDFIUM_BUDGET) {
				// Prefer an idle worker; for local Blob/memory sources a busy legacy worker can still be
				// cancelled cleanly via the reset barrier, whereas modern-WASM jobs can enter a blocking
				// synchronous lazy-asset XHR before processing reset (and range XHR workers block on network).
				let candidate: Worker | null = null;
				for (const getW of rasterWorkers) {
					const w = getW();
					const st = workerHealth.get(w);
					if (!st || !st.opened || st.hasForm || st.bloated || st.trapped || st.lowMemory) continue;
					if (!st.busy) {
						candidate = w;
						break;
					}
					if (blob && !modernWasm && !candidate) candidate = w;
				}
				if (candidate) {
					const token = nextResetToken++;
					workerDetach.get(candidate)?.();
					candidate.onmessage = null;
					if (standbyPool.park(rasterKey, candidate, { resetToken: token })) {
						try {
							candidate.postMessage({ t: "reset", token } satisfies ToRaster);
							parked = candidate;
						} catch {
							standbyPool.claim(rasterKey);
						}
					}
				}
			}
			for (const w of rasterWorkers) {
				const worker = w();
				if (worker !== parked) worker.terminate();
			}
			for (const port of [...corePorts, ...lanePorts]) port.close();
		});
		// Compile pdfium.wasm once per page and share the WebAssembly.Module across every raster worker (and subsequent opens).
		const pdfium = pdfiumJsUrl ? Promise.resolve(undefined) : preloadPdfium(wasmUrl);
		/** workers that start late (after the first opened) need the password that worked, not the initial one */
		let latestPassword = password;
		let resolveFirstOpenedRaw: () => void = () => {};
		let isFirstOpened = false;
		// Secondary workers stagger until the first has opened the document (avoiding N-way WASM instantiation contention on TTFP, and sharing range blocks).
		const firstOpened = new Promise<void>((resolve) => {
			resolveFirstOpenedRaw = resolve;
		});
		const resolveFirstOpened = () => {
			isFirstOpened = true;
			resolveFirstOpenedRaw();
		};
		cleanups.push(resolveFirstOpened);
		const waitFirstOpened = () => {
			if (isFirstOpened) return Promise.resolve();
			return new Promise<void>((resolve) => {
				const t = setTimeout(resolve, STAGGER_MAX_MS);
				void firstOpened.then(() => {
					clearTimeout(t);
					resolve();
				});
			});
		};
		let spawnedHelper = false;
		let spawnedRest = false;
		let primaryLane = 0;
		const retiredLanes = new Set<number>();
		let staggerWatchdog: ReturnType<typeof setTimeout> | null = null;
		const clearWatchdog = () => {
			if (staggerWatchdog) {
				clearTimeout(staggerWatchdog);
				staggerWatchdog = null;
			}
		};
		cleanups.push(clearWatchdog);
		// A block one worker downloaded goes to the others, so each byte crosses the network once.
		const relay = (ev: MessageEvent<ToRaster | { t: "opened"; wasmBytes?: number; hasForm?: boolean } | { t: "busy"; on: boolean } | { t: "bloated" } | { t: "trapped" } | { t: "whole"; blob: Blob }>) => {
			const sender = ev.target as Worker | null;
			if (ev.data?.t === "busy") {
				markWorker(sender, { busy: ev.data.on });
				return;
			}
			if (ev.data?.t === "bloated") {
				markWorker(sender, { bloated: true });
				return;
			}
			if (ev.data?.t === "trapped") {
				markWorker(sender, { trapped: true });
				return;
			}
			if (ev.data?.t === "opened") {
				markWorker(sender, { opened: true, ...(ev.data.hasForm && { hasForm: true }), ...((ev.data.wasmBytes ?? 0) > WASM_CACHE_LOW_BYTES && { bloated: true }) });
				resolveFirstOpened();
				if (!spawnedRest && n > 1 && !destroyed) {
					// Spawn 1 helper worker right at open so RasterPool's `eagerHelper` can paint a fast
					// 512px visible tile in parallel if lane 0's whole-page eager render is slow; defer any
					// remaining workers (lanes 2..n-1) until first paint so their boots don't contend on TTFP.
					if (!spawnedHelper) {
						spawnedHelper = true;
						spawnRaster(1);
						if (n <= 2) {
							spawnedRest = true;
							clearWatchdog();
							maybeClearSharedSeeds();
						}
					}
					if (!spawnedRest) {
						clearWatchdog();
						staggerWatchdog = setTimeout(() => {
							if (!destroyed) spawnRemaining();
						}, SECONDARY_SPAWN_FALLBACK_MS);
					}
				}
			}
			// range reads could not open the document; a worker opened it from the whole file instead
			if (ev.data?.t === "whole") {
				loadMode = "download";
				fileBytes = ev.data.blob.size;
				// a blob that opened cut off is replaced by the fresh copy
				if (blob && blob.size !== ev.data.blob.size) blob = null;
				arrived(ev.data.blob);
				return;
			}
			if (ev.data?.t !== "block") return;
			workerRequests++;
			workerBytes += ev.data.data.length;
			if (rangeXref) markKnownGranules(rangeXref.known, ev.data.start, ev.data.data.length, rangeXref.length, rangeXref.pages, rangeXref.knownMax);
			if (blob) return;
			recordShared(ev.data.start, ev.data.data);
			broadcastBlock(ev.data.start, ev.data.data, true, ev.target);
		};
		let workerRequests = 0;
		let workerBytes = 0;
		const buildAt = epochNow();
		// These stay 0 for what was ready before the open: a callback would measure the host's running task instead.
		let wasmWaitMs = 0;
		let workerBootMs = 0;
		let coreBootMs = 0;
		let glInitMs = 0;
		if (!pdfiumJsUrl && !compiledModules.has(wasmUrl)) {
			void pdfium.then(() => {
				wasmWaitMs = Math.max(0, epochNow() - buildAt);
			});
		}
		for (let i = 0; i < n; i++) {
			const channel = new MessageChannel();
			corePorts.push(channel.port2);
			lanePorts.push(channel.port1);
		}
		const hasTargetPage = !!(target && "page" in target);
		const effectiveOffset = hasTargetPage ? null : (coreOptions.initialOffset ?? null);
		const hasCameraOrOffset = effectiveOffset != null || !!coreOptions.initialCamera;
		const hasViewPosition = targetFraction !== undefined || hasCameraOrOffset;
		const initialOpts: CoreOptions = { ...defaultOptions, ...coreOptions };
		const initialBakeTag =
			compositor !== "canvas2d"
				? ""
				: initialOpts.dark
					? `@${initialOpts.gamma}|${initialOpts.paper.join()}|${initialOpts.ink.join()}`
					: `@${initialOpts.gamma}`;
		let initialLanesInited = 0;
		let initialLanesLost = 0;
		let lanesTaken = 0;
		let lostWorkers = 0;
		const maybeClearSharedSeeds = () => {
			if (initialLanesInited + initialLanesLost >= n) {
				sharedSeeds.length = 0;
				sharedSeedBytes = 0;
			}
		};
		/** Sends a booted worker its init for lane `i`; `restart`: it replaces a worker whose PDFium could not restart, or could not reserve memory (`lowMemory`) */
		const initLane = (worker: Worker, i: number, port: MessagePort, restart = false, lowMemory = false, lastLane = false) => {
			if (lowMemory) markWorker(worker, { lowMemory: true });
			const post = (module: WebAssembly.Module | undefined) => {
				if (destroyed) return;
				// A full file that arrived before this worker (e.g. after a retry or respawn) replaces range requests.
				const first = !opened && (restart || i === primaryLane);
				const sizes: SizeHint | undefined = !first ? undefined : blob ? { all: true } : sizeHint;
				const wantEagerForLane = hasViewPosition ? !!blob && hasViewportSize : blob ? true : !tileCache;
				const eagerTile =
					first && !restart && wantEagerForLane
						? {
								page: targetPage,
								...(hasViewPosition && {
									view: {
										vw: initialRect.width,
										vh: initialRect.height,
										pageGap: initialOpts.pageGap,
										initialZoom: initialOpts.initialZoom,
										minZoom: initialOpts.minZoom,
										maxZoom: initialOpts.maxZoom,
										initialPage: targetPage,
										initialOffset: effectiveOffset,
										initialCamera: initialOpts.initialCamera,
										...(targetFraction !== undefined && { fraction: targetFraction }),
										...(hasTargetPage && { hasTargetPage: true }),
									},
								}),
								bakeTag: initialBakeTag,
								...(compositor === "canvas2d" && { bake: { gamma: initialOpts.gamma, tone: initialOpts.dark ? [...initialOpts.paper, ...initialOpts.ink] : null } }),
							}
						: undefined;
				// the racing download finished first: the document opens from it
				if (first && blob && loadMode === "race") loadMode = "whole";
				const sourceForLane: DocSource = blob
					? blobSource(blob)
					: docSource!.kind === "url" && sharedSeeds.length > 0
						? { ...docSource!, seeds: [...(docSource!.seeds ?? []), ...sharedSeeds] }
						: docSource!;
				const init: ToRaster = {
					t: "init",
					source: sourceForLane,
					port,
					wasmUrl,
					...(pdfiumJsUrl && { pdfiumJsUrl }),
					...(modernWasm && { modernWasm: true }),
					...(pdfiumAssets && { pdfiumAssets }),
					...(lowMemory && lastLane && pdfiumFallbackJsUrl && { pdfiumFallbackJsUrl }),
					password: latestPassword,
					sizes,
					cacheMaxBytes: urlCacheCap,
					...(lowMemory && { lowMemory }),
					...(eagerTile && { eagerTile }),
				};
				try {
					worker.postMessage(module && !lowMemory ? { ...init, module } : init, [port]);
				} catch {
					// a browser that cannot clone compiled modules to workers
					worker.postMessage(init, [port]);
				}
				if (!restart) {
					initialLanesInited++;
					maybeClearSharedSeeds();
				}
			};
			// Nothing to wait for: post in this task, since a promise callback runs only after the host's (e.g. a whole React commit).
			const compiledModule = pdfiumJsUrl ? undefined : compiledModules.get(wasmUrl);
			if (blob && i <= primaryLane && (pdfiumJsUrl || compiledModule)) {
				post(compiledModule);
				return;
			}
			Promise.all([pdfium, opening.then(() => (i > primaryLane ? waitFirstOpened() : undefined))]).then(([module]) => post(module), () => {});
		};
		const workerLost = (name: string, ev: ErrorEvent, initial = false) => {
			spawnRemaining();
			if (initial) initialLanesLost++;
			if (++lostWorkers === n) workerFailed(name, ev);
			maybeClearSharedSeeds();
		};
		const spawnRaster = (k: number) => {
			const { current, booted, alreadyBooted, detach } = spawn("raster", `lector-raster-${k}`, relay, (ev) => workerLost(`lector-raster-${k}`, ev, true), k === 0);
			rasterWorkers.push(current);
			const takeLane = (worker: Worker) => {
				if (destroyed) return;
				workerDetach.set(worker, detach);
				const i = lanesTaken++;
				if (i === 0 && !alreadyBooted) workerBootMs = Math.max(0, epochNow() - buildAt);
				laneWorkers[i] = current;
				initLane(worker, i, lanePorts[i]!);
			};
			if (alreadyBooted) takeLane(current());
			else void booted.then(takeLane);
		};
		const spawnRemaining = () => {
			if (spawnedRest || destroyed) return;
			spawnedRest = true;
			clearWatchdog();
			const start = spawnedHelper ? 2 : 1;
			spawnedHelper = true;
			for (let k = start; k < n; k++) spawnRaster(k);
			maybeClearSharedSeeds();
		};
		// Start lane 0 immediately; defer secondary workers until first paint (or SECONDARY_SPAWN_FALLBACK_MS after
		// open, 300ms if lane 0 fails to boot, and at most STAGGER_MAX_MS if lane 0 stalled) so N-1 extra worker
		// boots + WASM instantiations never compete with lane 0's first-tile raster.
		if (n > 0) spawnRaster(0);
		if (n > 1) {
			staggerWatchdog = setTimeout(() => {
				if (destroyed || spawnedRest) return;
				if (lanesTaken === 0) spawnRemaining();
				else staggerWatchdog = setTimeout(() => {
					if (!destroyed) spawnRemaining();
				}, STAGGER_MAX_MS);
			}, 300);
		}
		/** A fresh worker for lane `i`; returns the port the core's end of that lane switches to. */
		const restartRaster = (i: number, lowMemory: boolean, lastLane = false) => {
			const channel = new MessageChannel();
			const { current, booted, detach } = spawn("raster", `lector-raster-${i}`, relay, (ev) => {
				try {
					channel.port1.postMessage({ t: "error", message: ev.message || "raster worker failed to start", code: "wasm", phase: "engine-load" });
				} catch {}
				workerLost(`lector-raster-${i}`, ev);
			});
			const prev = laneWorkers[i];
			const idx = prev ? rasterWorkers.indexOf(prev) : -1;
			if (idx >= 0) rasterWorkers[idx] = current;
			else rasterWorkers.push(current);
			laneWorkers[i] = current;
			void booted.then((worker) => {
				if (destroyed) return;
				workerDetach.set(worker, detach);
				initLane(worker, i, channel.port1, true, lowMemory, lastLane);
			});
			return channel.port2;
		};

		let selectedText = "";
		let readyAt = 0;
		let openTiming: OpenTiming | undefined;
		let loadTimings: LoadTimings | null = null;
		let resolveLoaded: (v: { pages: PageSize[]; info: DocumentInfo }) => void = () => {};
		let rejectLoaded: (err: EngineError) => void = () => {};
		const loaded = new Promise<{ pages: PageSize[]; info: DocumentInfo }>((resolve, reject) => {
			resolveLoaded = resolve;
			rejectLoaded = reject;
		});
		// Hosts that only listen to events must not see an unhandled rejection.
		loaded.catch(() => {});
		let resolved: CoreOptions = { ...defaultOptions, ...coreOptions };
		let camera: Camera = { x: 0, y: 0, zoom: 1 };
		let layout: Rect[] = [];
		let viewH = 0;
		let textLayer: TextLayer | null = null;
		let forms: FormLayer | null = null;
		/** the cursor the core asked for (a widget under the mouse overrides it) */
		let coreCursor = "default";
		let overWidget = false;
		const unlocks: ((ok: boolean) => void)[] = [];
		/** requests waiting for a `response` event */
		const pending = new Map<number, { resolve: (result: unknown) => void; reject: (err: Error) => void }>();
		/** Rejects every waiting request, `loaded` and unlock with `err`; later requests reject right away. */
		const fail = (err: EngineError) => {
			dead ??= err;
			cancelJumpPrefetch();
			if (!opened) rejectLoaded(err);
			for (const resolve of unlocks.splice(0)) resolve(false);
			for (const resolve of flights.values()) resolve(false);
			flights.clear();
			for (const [id, p] of [...pending]) {
				pending.delete(id);
				p.reject(err);
			}
		};
		/** Settles everything with `err` and releases every resource (destroy, or a dead worker). */
		const teardown = (err: EngineError) => {
			if (destroyed) return;
			destroyed = true;
			fail(err);
			release();
			core = null;
			postToCore = () => {};
		};
		const progressFns = new Map<number, (r: SearchResults) => void>();
		const flights = new Map<number, (landed: boolean) => void>();
		let handedOverCanvas = false;
		const handOverCanvas = () => {
			if (destroyed) return;
			handedOverCanvas = true;
			try {
				const fresh = freshCanvas();
				if (offscreenNow) {
					const off = fresh.transferControlToOffscreen();
					postToCore({ t: "canvas", canvas: off }, [off]);
				} else core?.swapCanvas(fresh);
			} catch (err) {
				const reason = String((err as Error)?.message ?? err);
				if (offscreenNow) postToCore({ t: "canvas-failed", reason });
				else core?.canvasFailed(reason);
			}
		};
		// hosts give up on a lost context after a few visible seconds: hand over a canvas ourselves before then
		const switchWatchdog = visibleTimer(SWITCH_WATCHDOG_MS, handOverCanvas);
		cleanups.push(() => switchWatchdog.stop());
		let autoFetchTimer: ReturnType<typeof setTimeout> | null = null;
		const triggerAutoFetch = (urgent = false) => {
			if (autoFetchTimer) {
				clearTimeout(autoFetchTimer);
				autoFetchTimer = null;
			}
			if (autoFetch && !blob && !destroyed && !dead && docSource?.kind === "url") {
				if (!urgent) {
					// Never respawn a competing full-file background download while a search is actively using Range reads.
					if (searches.size > 0) {
						deferredAutoFetch = true;
						return;
					}
					void fetchAll(false).catch(() => {});
					return;
				}
				// Only <= RACE_FILE_MAX PDFs pause Range search behind a normal-priority full download;
				// larger PDFs stay on uncontested Range reads and defer passive autoFetch until search settles.
				if (!(fileBytes > 0 && fileBytes <= RACE_FILE_MAX)) {
					deferredAutoFetch = true;
					return;
				}
				// If a previous check already proved this link/file is too slow for a whole-file search wait,
				// do not re-pause or restart doomed downloads on every search query.
				if (wholeSearchAbandoned) {
					deferredAutoFetch = true;
					return;
				}
				const s = stream && !stream.stopped ? stream : null;
				if (s && abandonWholeSearch({ elapsedMs: s.elapsedMs, received: s.received, length: s.length })) {
					wholeSearchAbandoned = true;
					deferredAutoFetch = true;
					releaseWholeSearchWait();
					if (!fullFetchRequired) {
						s.abandonedForSearch = true;
						s.stop();
					}
					return;
				}
				wholeSearchReleased = false;
				command({ type: "remote", on: true, fetchingWhole: true });
				void fetchAll(true).catch(() => {});
			}
		};
		cleanups.push(() => {
			if (autoFetchTimer) {
				clearTimeout(autoFetchTimer);
				autoFetchTimer = null;
			}
		});
		const handleEvent = (e: CoreEvent) => {
			if (e.type === "need-canvas") {
				handOverCanvas();
				return;
			}
			pageGpu.note(e);
			if (e.type === "error" && e.code === "gpu" && e.phase === "render") switchWatchdog.start();
			else if (e.type === "compositor" || e.type === "restored") switchWatchdog.stop();
			if (e.type === "raster-worker") {
				if (destroyed) return;
				const old = laneWorkers[e.index];
				old?.().terminate();
				if (e.action === "retire") {
					if (old) {
						const idx = rasterWorkers.indexOf(old);
						if (idx >= 0) rasterWorkers.splice(idx, 1);
					}
					retiredLanes.add(e.index);
					if (!opened && e.index === primaryLane) {
						while (retiredLanes.has(primaryLane)) primaryLane++;
					}
					// workers waiting to parse from the first one's blocks stop waiting
					resolveFirstOpened();
					spawnRemaining();
					return;
				}
				const port = restartRaster(e.index, e.lowMemory, !!e.lastLane);
				if (core) core.replaceRaster(e.index, port);
				else postToCore({ t: "raster-port", index: e.index, port }, [port]);
				return;
			}
			if (e.type === "compositor") {
				compositorNow = e.kind;
				container.dataset.compositor = e.kind;
			}
			if (e.type === "resized") {
				canvas.style.width = `${e.w}px`;
				canvas.style.height = `${e.h}px`;
				display.style.width = `${e.w}px`;
				display.style.height = `${e.h}px`;
				canvas.style.visibility = display.style.visibility = "";
				textLayer?.setViewport(e.w, e.h);
				viewH = e.h;
			} else if (e.type === "camera") {
				camera = e.camera;
				failedPages.setCamera(e.camera);
				textLayer?.setCamera(e.camera, e.moving, e.moving && compositorNow === "canvas2d");
				forms?.update();
			}
			else if (e.type === "cursor") {
				coreCursor = e.cursor;
				if (!overWidget) container.style.cursor = e.cursor;
			}
			else if (e.type === "form-widgets") forms?.setWidgets(e.page, e.widgets);
			else if (e.type === "form-change") forms?.changed(e.name, e.value);
			else if (e.type === "form-painted") forms?.painted(e.page);
			else if (e.type === "selection") {
				if (e.final) selectedText = e.selection?.text ?? "";
			} else if (e.type === "link") {
				if (onLink) host(() => onLink(e.url));
				else if (/^(https?|mailto):/i.test(e.url)) window.open(e.url, "_blank", "noopener,noreferrer");
			} else if (e.type === "flight") {
				flights.get(e.id)?.(e.landed);
				flights.delete(e.id);
			} else if (e.type === "painted") {
				// First paint landed: spawn remaining raster workers immediately so sharp tiles parallelize.
				spawnRemaining();
				// Range loading: wait for page 1 to sharpen (or 1.5s max) before starting the background full download so it does not compete with sharp tiles.
				if (autoFetch && !blob && !autoFetchTimer) autoFetchTimer = setTimeout(() => triggerAutoFetch(), 1500);
				else if (!autoFetch && !loadTimings) stream?.stop();
				if (!loadTimings && readyAt) {
					const { readyMs, firstTileMs, firstPaintMs } = resolvePaintTimings(startedAt, readyAt, epochNow(), e.timing);
					loadTimings = {
						fetchMs,
						fetchBytes,
						wasmWaitMs,
						workerBootMs,
						...openTiming,
						readyMs,
						firstTileMs,
						firstPaintMs,
						tileCacheHits: e.timing?.cacheHits ?? 0,
						rangeLoading: docSource?.kind === "url",
						loadMode,
						fileKB: Math.round(fileBytes / 1024),
						requestsBeforePaint: net.requests + workerRequests,
						kbBeforePaint: Math.round((loadMode === "range" ? fetchBytes + workerBytes : loadMode === "race" ? net.bytes + workerBytes : loadMode === "memory" ? 0 : fileBytes) / 1024),
						ttfbMs: net.firstByteAt ? Math.max(0, net.firstByteAt - startedAt) : 0,
						supportProbeMs,
						blobWrapMs,
						coreBootMs,
						glInitMs,
						...(e.timing?.firstTileRasterMs !== undefined && { firstTileRasterMs: e.timing.firstTileRasterMs }),
					};
					if (onEvent) {
						const load: CoreEvent = { type: "load", timings: loadTimings };
						queueMicrotask(() => host(() => onEvent(load)));
					}
					// Replenish at most one standby pair in the background after first paint (only if this config is still active in the pool).
					// A host that never warmed gets one too, except where another PDFium heap is too much: phones, and PDFium as JS.
					const unasked = !touchDevice && !pdfiumJsUrl;
					const replenishRaster = standbyPool.shouldReplenish(rasterKey, unasked);
					if (replenishRaster) {
						standbyPool.scheduleReplenish(
							rasterKey,
							() => createEngineWorker("raster", "lector-raster-0", workerType, workerUrls?.raster, createWorker),
							{
								idleMs: replenishRaster.idleMs,
								canWarm: () => livePdfiumWorkers < PAGE_PDFIUM_BUDGET && standbyPool.shouldReplenish(rasterKey, unasked) !== null,
								onBooted: (worker, isActive) => warmRasterWorker(worker, wasmUrl, pdfiumJsUrl, modernWasm, pdfiumAssets, isActive),
							},
						);
					}
					const replenishCore = offscreenNow ? standbyPool.shouldReplenish(coreKey, unasked) : null;
					if (replenishCore) {
						standbyPool.scheduleReplenish(
							coreKey,
							() => createEngineWorker("core", "lector-compositor", workerType, workerUrls?.core, createWorker),
							{
								idleMs: replenishCore.idleMs,
								canWarm: () => standbyPool.shouldReplenish(coreKey, unasked) !== null,
								onBooted: (worker, isActive) => warmCoreWorker(worker, compositor, isActive),
							},
						);
					}
				}
			} else if (e.type === "sharp" && e.cause === "load") {
				triggerAutoFetch();
			} else if (e.type === "ready") {
				readyAt ||= epochNow();
				openTiming = e.timing;
				opened = true;
				layout = e.layout;
				failedPages.setLayout(e.layout);
				resolveLoaded({ pages: e.pages, info: e.info });
				textLayer?.setLayout(e.layout);
				for (const resolve of unlocks.splice(0)) resolve(true);
			} else if (e.type === "page-failed" && e.phase === "render") {
				failedPages.add(e.page);
				failedPages.setCamera(camera);
			} else if (e.type === "layout") {
				layout = e.layout;
				failedPages.setLayout(e.layout);
				textLayer?.setLayout(e.layout);
				forms?.update();
			} else if (e.type === "error" && e.code === "password" && e.phase === "document-load") {
				for (const resolve of unlocks.splice(0)) resolve(false);
			} else if (e.type === "error" && (e.phase === "document-load" || e.phase === "engine-load") && !opened) {
				// Fatal: nothing will answer requests (a worker that did not load, a document that cannot open).
				fail(new EngineError(e.message, e.code, e.phase, sourceUrl));
			} else if (e.type === "search-progress") {
				const fn = progressFns.get(e.id);
				if (fn) host(() => fn(e.results));
			}
			else if (e.type === "response") {
				const p = pending.get(e.id);
				pending.delete(e.id);
				p?.resolve(e.result);
				return;
			}
			if (onEvent) host(() => onEvent(e));
		};

		let postToCore: (msg: CoreInput, transfer?: Transferable[]) => void = () => {};
		let core: ViewerCore | null = null;
		const debug = !!(globalThis as { __lectorEngineDebug?: boolean }).__lectorEngineDebug;
		const mainThreadCore = (target: HTMLCanvasElement, ports: MessagePort[], options: Partial<CoreOptions>, soft: boolean) => {
			const t0 = performance.now();
			const c = new ViewerCore(target, ports, handleEvent, (cb) => requestAnimationFrame(cb), options, soft);
			glInitMs = performance.now() - t0;
			core = c;
			const g = globalThis as { __core?: ViewerCore };
			cleanups.push(() => {
				c.dispose();
				if (g.__core === c) delete g.__core;
			});
			// Debugging and benches only: set globalThis.__lectorEngineDebug before createViewer.
			if (debug) g.__core = c;
		};
		/** Starts the core on a fresh main-thread canvas after its compositor failed to start; returns why nothing can draw, or null. */
		const retryOnMainThread = (ports: MessagePort[], reason: string): string | null => {
			const retry = retryCompositor(compositor, coreOptions.compositorFallback);
			if (!retry) return reason;
			try {
				mainThreadCore(freshCanvas(), ports, { ...coreOptions, compositor: retry, compositorFallback: true, cpu2d: true }, true);
			} catch (err) {
				return `${reason}; on the main thread: ${String((err as Error)?.message ?? err)}`;
			}
			offscreenNow = false;
			if (compositorNow !== retry) handleEvent({ type: "compositor", kind: retry, reason: "unavailable" });
			return null;
		};
		/** Starts the core on the main thread when the offscreen one cannot run; returns why nothing can draw, or null. */
		const startOnMainThread = (ports: MessagePort[]): string | null => {
			try {
				mainThreadCore(freshCanvas(), ports, coreOptions, software);
				offscreenNow = false;
				return null;
			} catch (err) {
				return retryOnMainThread(ports, String((err as Error)?.message ?? err));
			}
		};
		if (offscreenNow) {
			if (compositor === "webgl2") {
				liveWebglCores++;
				cleanups.push(() => {
					liveWebglCores = Math.max(0, liveWebglCores - 1);
				});
			}
			const offscreen = canReuseCoreCanvas ? null : canvas.transferControlToOffscreen();
			let worker: Worker | null = null;
			let coreStarted = false;
			let coreErrored = false;
			let reusedCanvasRetried = false;
			/** messages the worker's core has not confirmed starting with, replayed into a main-thread core if it could not */
			let unconfirmed: CoreInput[] | null = [];
			const coreFailed = (ports: MessagePort[], reason: string) => {
				coreErrored = true;
				worker?.terminate();
				const sent = unconfirmed ?? [];
				unconfirmed = null;
				postToCore = () => {};
				const failure = retryOnMainThread(ports, reason);
				if (failure !== null) {
					handleEvent({ type: "error", message: `lector-engine: no compositor: ${failure}`, code: "gpu", phase: "engine-load" });
					return;
				}
				for (const msg of sent) replayInput(core!, msg);
			};
			// Input posted before boot queues here until the compositor exists.
			const pendingInput: CoreInput[] = [];
			postToCore = (msg) => pendingInput.push(msg);
			const spawned = spawn(
				"core",
				"lector-compositor",
				(ev: MessageEvent<CoreEvent | CoreReply>) => {
					const data = ev.data;
					if ("type" in data) handleEvent(data);
					else if (data.t === "core-started") {
						coreStarted = true;
						unconfirmed = null;
						glInitMs = data.glInitMs;
					} else if (data.t === "core-need-canvas" && !destroyed) {
						// Parked WebGL2 context died in the brief window around claim: supply a fresh OffscreenCanvas on the same worker once.
						if (reusedCanvasRetried || !worker) {
							coreFailed(data.ports, "parked WebGL2 context unavailable");
							return;
						}
						reusedCanvasRetried = true;
						let freshOff: OffscreenCanvas;
						try {
							freshOff = freshCanvas().transferControlToOffscreen();
						} catch (err) {
							coreFailed(data.ports, String((err as Error)?.message ?? err));
							return;
						}
						const sent = unconfirmed ? [...unconfirmed] : [];
						worker.postMessage({ t: "init", canvas: freshOff, ports: data.ports, options: coreOptions, debug, software }, [freshOff, ...data.ports]);
						for (const msg of sent) worker.postMessage(msg);
					} else if (data.t === "core-failed" && !destroyed) coreFailed(data.ports, data.reason);
				},
				(ev) => {
					coreErrored = true;
					// The compositor script never loaded: composite on the main thread instead, on a canvas that was not transferred.
					postToCore = () => {};
					if (startOnMainThread(corePorts) !== null) {
						workerFailed("lector-compositor", ev);
						return;
					}
					for (const msg of pendingInput.splice(0)) replayInput(core!, msg);
				},
				true,
				preclaimedCore,
			);
			preclaimedCoreAdopted = true;
			cleanups.push(() => {
				if (!offscreenNow) return;
				const w = spawned.current();
				if (worker === w && coreStarted && !coreErrored && (!dead || dead.code === "destroyed")) {
					const token = nextResetToken++;
					spawned.detach();
					w.onmessage = null;
					const canKeepGl = compositorNow === "webgl2" && !handedOverCanvas && liveWebglCores - 1 < MAX_WARM_GL_CORES;
					const parkCanvas = display;
					if (canKeepGl) {
						if (parkCanvas.parentElement === container) parkCanvas.remove();
						parkCanvas.style.cssText = "position:absolute;left:0;top:0;display:block;touch-action:none;width:0;height:0;";
					}
					if (standbyPool.park(coreKey, w, { resetToken: token, ...(canKeepGl && { canvas: parkCanvas }) })) {
						try {
							w.postMessage({ t: "reset", token, ...(canKeepGl && { keepCompositor: true }) });
							return;
						} catch {
							standbyPool.claim(coreKey);
						}
					}
				}
				// The worker disposes its core (GPU resources, ports, timers) and closes itself.
				w.postMessage({ t: "dispose" });
				setTimeout(() => w.terminate(), 1000);
			});
			const toWorker = (msg: CoreInput, transfer: Transferable[] = []) => {
				unconfirmed?.push(msg);
				worker?.postMessage(msg, transfer);
			};
			const startCore = (w: Worker) => {
				if (destroyed) return;
				if (!spawned.alreadyBooted) coreBootMs = Math.max(0, epochNow() - buildAt);
				worker = w;
				if (canReuseCoreCanvas) {
					w.postMessage({ t: "init", reuseCompositor: true, ports: corePorts, options: coreOptions, debug, software }, [...corePorts]);
				} else {
					w.postMessage({ t: "init", canvas: offscreen!, ports: corePorts, options: coreOptions, debug, software }, [offscreen!, ...corePorts]);
				}
				for (const msg of pendingInput.splice(0)) toWorker(msg);
				postToCore = toWorker;
			};
			if (spawned.alreadyBooted) startCore(spawned.current());
			else void spawned.booted.then(startCore);
		} else {
			try {
				mainThreadCore(canvas, corePorts, coreOptions, software);
			} catch (err) {
				const failure = retryOnMainThread(corePorts, String((err as Error)?.message ?? err));
				if (failure !== null) throw new EngineError(`lector-engine: no compositor: ${failure}`, "gpu", "engine-load");
			}
		}

		const syncHidden = () => {
			const hidden = document.visibilityState === "hidden";
			if (core) core.setHidden(hidden);
			else postToCore({ t: "hidden", hidden });
		};
		syncHidden();
		const initialResize: InputMsg = { type: "resize", w: initialRect.width, h: initialRect.height, dpr: window.devicePixelRatio || 1 };
		// Right behind `init`. A main-thread core answers synchronously, so it gets this once the text layer below exists.
		if (offscreenNow) postToCore({ t: "input", msg: initialResize });
		document.addEventListener("visibilitychange", syncHidden);
		cleanups.push(() => document.removeEventListener("visibilitychange", syncHidden));

		// Coalesce high-rate wheel & pointermove events into one message per rAF for offscreen workers.
		let pendingWheel: Extract<InputMsg, { type: "wheel" }> | null = null;
		let pendingMove: Extract<InputMsg, { type: "pointer" }> | null = null;
		let inputRaf = 0;
		const flushInput = () => {
			if (inputRaf) {
				cancelAnimationFrame(inputRaf);
				inputRaf = 0;
			}
			if (pendingWheel) {
				const w = pendingWheel;
				pendingWheel = null;
				if (core) core.handle(w);
				else postToCore({ t: "input", msg: w });
			}
			if (pendingMove) {
				const m = pendingMove;
				pendingMove = null;
				if (core) core.handle(m);
				else postToCore({ t: "input", msg: m });
			}
		};
		cleanups.push(() => {
			if (inputRaf) cancelAnimationFrame(inputRaf);
			inputRaf = 0;
			pendingWheel = null;
			pendingMove = null;
		});
		const scheduleInputFlush = () => {
			if (!inputRaf) {
				inputRaf = requestAnimationFrame(() => {
					inputRaf = 0;
					flushInput();
				});
			}
		};
		const send = (msg: InputMsg) => {
			if (msg.type === "wheel" || msg.type === "gesture" || (msg.type === "pointer" && msg.phase === "down") || msg.type === "key") cancelJumpPrefetch();
			if (msg.type === "wheel" && !core && !msg.ctrl) {
				const sameDir =
					pendingWheel &&
					pendingWheel.mode === msg.mode &&
					(pendingWheel.dx === 0 || msg.dx === 0 || Math.sign(pendingWheel.dx) === Math.sign(msg.dx)) &&
					(pendingWheel.dy === 0 || msg.dy === 0 || Math.sign(pendingWheel.dy) === Math.sign(msg.dy));
				if (sameDir && pendingWheel) {
					pendingWheel.dx += msg.dx;
					pendingWheel.dy += msg.dy;
					pendingWheel.x = msg.x;
					pendingWheel.y = msg.y;
				} else {
					flushInput();
					pendingWheel = { ...msg };
				}
				scheduleInputFlush();
				return;
			}
			if (msg.type === "pointer" && msg.phase === "move" && !core && msg.kind !== "touch") {
				if (pendingMove && pendingMove.id === msg.id && pendingMove.buttons === msg.buttons) {
					pendingMove.x = msg.x;
					pendingMove.y = msg.y;
				} else {
					flushInput();
					pendingMove = { ...msg };
				}
				scheduleInputFlush();
				return;
			}
			flushInput();
			if (core) core.handle(msg);
			else postToCore({ t: "input", msg });
		};
		const command = (cmd: Command) => {
			if (cmd.type === "zoom" || cmd.type === "fit-width" || cmd.type === "fit-page" || cmd.type === "scroll-to" || cmd.type === "scroll-by") cancelJumpPrefetch();
			flushInput();
			if (core) core.command(cmd);
			else postToCore({ t: "command", cmd });
		};
		if (tileCache) {
			const { key, budgetMB = touchDevice ? 24 : 64 } = tileCache === true ? {} : tileCache;
			// a downloaded URL's blob exists only once `opening` resolves
			void opening
				.then(() => key ?? (blob ? documentKey(blob) : null))
				.then((k) => {
					if (k && !destroyed) command({ type: "tile-cache", key: modernWasm ? `modern:${k}` : k, budgetMB });
				}, () => {});
		}
		let nextFlight = 1;
		const flight = (make: (id: number) => Command) =>
			new Promise<boolean>((resolve) => {
				if (destroyed || dead) {
					resolve(false);
					return;
				}
				const id = nextFlight++;
				// Registered first: an instant jump answers synchronously on the main thread.
				flights.set(id, resolve);
				command(make(id));
			});
		const flightWithPrefetch = (page: number, make: (id: number) => Command): Promise<boolean> => {
			cancelJumpPrefetch();
			if (destroyed || dead) return Promise.resolve(false);
			const xr = rangeXref;
			const lazyTail = !xr ? lazyXrefTailStart : null;
			if (blob || docSource?.kind !== "url" || (!xr && lazyTail === null) || !Number.isInteger(page) || page < 0 || (layout.length > 0 && page >= layout.length) || xr?.pages.has(page)) {
				return flight(make);
			}
			// Interrupt any active or queued flight inside core immediately so a superseded jump never lands while this one prefetches.
			if (flights.size > 0) command({ type: "cancel-flight" });
			const url = docSource.url;
			const docLength = docSource.length;
			return new Promise<boolean>((resolve) => {
				const ac = new AbortController();
				let cancelled = false;
				const onNetworkAbort = () => ac.abort();
				network.signal.addEventListener("abort", onNetworkAbort, { once: true });
				jumpAbort = ac;
				jumpCancel = () => {
					cancelled = true;
					network.signal.removeEventListener("abort", onNetworkAbort);
					resolve(false);
				};
				const broadcastRuns = (target: RangeXref, runs: [number, Uint8Array][]) => {
					for (const [start, bytes] of runs) {
						markKnownGranules(target.known, start, bytes.byteLength, target.length, target.pages, target.knownMax);
						recordShared(start, bytes);
						broadcastBlock(start, bytes, true);
					}
				};
				void (async () => {
					let activeXref = xr;
					if (!activeXref && lazyTail !== null) {
						const initialSeeds = docSource?.kind === "url" ? [...(docSource.seeds ?? []), ...sharedSeeds] : [];
						const loaded = await loadRangeXref(url, docLength, lazyTail, initialSeeds, { requests: 0, firstByteAt: 0, bytes: 0 }, ac.signal, credentials);
						if (cancelled || destroyed || dead || blob || ac.signal.aborted) return;
						if (!loaded) {
							lazyXrefTailStart = null;
							maybeClearSharedSeeds();
							return;
						}
						loaded.rangeXref.knownMax = Math.max(1, Math.floor(urlCacheCap / RANGE_GRANULE));
						while (loaded.rangeXref.known.size > loaded.rangeXref.knownMax) {
							const oldest = loaded.rangeXref.known.values().next().value;
							if (oldest === undefined) break;
							loaded.rangeXref.known.delete(oldest);
						}
						rangeXref = loaded.rangeXref;
						lazyXrefTailStart = null;
						maybeClearSharedSeeds();
						activeXref = loaded.rangeXref;
						broadcastRuns(activeXref, loaded.runs);
					}
					if (!activeXref) return;
					const { runs, complete } = await prefetchPageFromXref(activeXref, url, page, { requests: 0, firstByteAt: 0, bytes: 0 }, ac.signal, credentials);
					if (cancelled || destroyed || dead || blob || !rangeXref) return;
					broadcastRuns(activeXref, runs);
					if (complete) activeXref.pages.add(page);
				})()
					.catch(() => {})
					.finally(() => {
						network.signal.removeEventListener("abort", onNetworkAbort);
						if (jumpAbort === ac) {
							jumpAbort = null;
							jumpCancel = null;
						}
						if (cancelled) return;
						if (destroyed || dead) {
							resolve(false);
							return;
						}
						void flight(make).then(resolve);
					});
			});
		};
		let nextRequest = 1;
		const request = <T>(req: Request, started?: (id: number) => void) =>
			new Promise<T>((resolve, reject) => {
				if (dead) {
					reject(dead);
					return;
				}
				const id = nextRequest++;
				pending.set(id, {
					resolve: (result) => {
						const error = (result as { error?: string } | null)?.error;
						if (error) reject(new Error(error));
						else resolve(result as T);
					},
					reject,
				});
				started?.(id);
				command({ type: "request", id, request: req });
			});
		// Running searches: id -> abort (rejects the caller's promise with an AbortError).
		const searches = new Map<number, () => void>();
		const urgentSearches = new Set<number>();
		const aborted = () => new DOMException("Search aborted", "AbortError");
		const runSearch = <T>(req: Request, signal: AbortSignal | undefined, onProgress?: (r: SearchResults) => void) => {
			if (signal?.aborted) return Promise.reject(aborted());
			const isMultiPage = !dead && opened && layout.length > 1 && "query" in req && req.query.trim().length > 0 && (!("pages" in req) || !req.pages || req.pages.length > 1);
			let id = 0;
			const abort = () => {
				const p = pending.get(id);
				if (!p) return;
				pending.delete(id);
				command({ type: "cancel", id });
				p.reject(aborted());
			};
			signal?.addEventListener("abort", abort, { once: true });
			// Settled by its answer, an abort (signal, cancelSearch, destroy) or a fatal
			// error; the cleanup runs before the caller resumes, so `isSearching` is false then.
			return request<T>(req, (i) => {
				id = i;
				searches.set(id, abort);
				if (isMultiPage) {
					urgentSearches.add(id);
					// Multi-page non-empty search on a live opened range-loaded doc: start the full download
					// immediately at normal priority instead of waiting on the 1.5s post-paint timer.
					triggerAutoFetch(true);
				}
				if (onProgress) progressFns.set(id, onProgress);
			}).finally(() => {
				searches.delete(id);
				const wasUrgent = urgentSearches.delete(id);
				progressFns.delete(id);
				signal?.removeEventListener("abort", abort);
				if (wasUrgent && urgentSearches.size === 0) {
					fullFetchUrgent = false;
					releaseWholeSearchWait();
				}
				if (searches.size === 0 && deferredAutoFetch) {
					deferredAutoFetch = false;
					triggerAutoFetch(false);
				}
			});
		};

		if (wantTextLayer) {
			const layer = new TextLayer(container, (page) => request<TextLayerLine[]>({ type: "text-layer", page }));
			textLayer = layer;
			cleanups.push(() => layer.destroy());
		}
		opening.then(() => {
			if (!blob && !destroyed) command({ type: "remote", on: true });
		}, () => {});
		container.appendChild(overlay);
		cleanups.push(() => overlay.remove());
		const formLayer = new FormLayer(container, {
			send: (op) => command({ type: "form", op }),
			layout: () => layout,
			camera: () => camera,
			options: () => resolved,
		});
		forms = formLayer;
		cleanups.push(() => formLayer.destroy());

		// ------------------------------------------------------------ input
		let rect = initialRect;
		const local = (e: { clientX: number; clientY: number }) => ({ x: e.clientX - rect.left, y: e.clientY - rect.top });
		const ac = new AbortController();
		cleanups.push(() => ac.abort());
		const on = <K extends keyof HTMLElementEventMap>(
			target: HTMLElement | Document | Window,
			type: K | string,
			fn: (e: any) => void,
			opts: AddEventListenerOptions = {},
		) => target.addEventListener(type, fn, { ...opts, signal: ac.signal });

		const resize = () => {
			rect = container.getBoundingClientRect();
			send({ type: "resize", w: rect.width, h: rect.height, dpr: window.devicePixelRatio || 1 });
		};
		const ro = new ResizeObserver(resize);
		cleanups.push(() => ro.disconnect());
		ro.observe(container);
		if (!offscreenNow) send(initialResize);
		// Rect moves when an ancestor scrolls; DPR changes when the window moves screens.
		on(window, "scroll", () => (rect = container.getBoundingClientRect()), { capture: true, passive: true });
		let dprQuery: MediaQueryList | null = null;
		const watchDpr = () => {
			dprQuery = matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
			dprQuery.addEventListener(
				"change",
				() => {
					resize();
					watchDpr();
				},
				{ once: true, signal: ac.signal },
			);
		};
		watchDpr();
		motionQuery?.addEventListener("change", () => command({ type: "options", options: { reducedMotion: motionQuery.matches } }), { signal: ac.signal });

		on(
			container,
			"wheel",
			(e: WheelEvent) => {
				e.preventDefault();
				const p = local(e);
				send({ type: "wheel", x: p.x, y: p.y, dx: e.deltaX, dy: e.deltaY, ctrl: e.ctrlKey, mode: e.deltaMode });
			},
			{ passive: false },
		);

		// Safari (macOS) delivers trackpad pinch as gesture events, not ctrl+wheel.
		let touchCount = 0;
		const gesture = (phase: "start" | "change" | "end") => (e: Event & { scale: number; clientX: number; clientY: number }) => {
			e.preventDefault();
			if (touchCount > 0) return; // iOS: pinch is handled from pointer events
			const p = local(e);
			send({ type: "gesture", phase, x: p.x, y: p.y, scale: e.scale });
		};
		on(container, "gesturestart", gesture("start"));
		on(container, "gesturechange", gesture("change"));
		on(container, "gestureend", gesture("end"));

		// Pointer events report detail 0 on down/up (per spec; some engines count),
		// so repeated presses are counted here: same pointer type, close in time and place.
		let press = { t: -Infinity, x: 0, y: 0, kind: "", clicks: 1 };
		/** a press that started on a form field: a tap or click there fills it in instead of selecting */
		let formPress: { id: number; x: number; y: number; t: number; hit: FormHit } | null = null;
		/** Routes form-field input; true when the event is consumed (the core never sees it). */
		const formPointer = (phase: "down" | "move" | "up" | "cancel", e: PointerEvent, kind: PointerKind) => {
			const p = local(e);
			if (phase === "down") {
				formPress = null;
				const hit = e.button === 0 && e.isPrimary ? formLayer.hit(p.x, p.y) : null;
				if (!hit) return false;
				formPress = { id: e.pointerId, x: e.clientX, y: e.clientY, t: e.timeStamp, hit };
				if (kind === "touch") return false;
				canvas.setPointerCapture(e.pointerId);
				return true;
			}
			const own = formPress?.id === e.pointerId ? formPress : null;
			if (phase === "move") {
				if (own && Math.hypot(e.clientX - own.x, e.clientY - own.y) > (kind === "touch" ? FORM_TAP_SLOP : MULTI_CLICK_PX)) formPress = null;
				if (kind === "touch") return false;
				if (own) return true;
				if (e.buttons) return false;
				const hover = formLayer.hit(p.x, p.y);
				if (hover) {
					if (!overWidget) send({ type: "leave" });
					overWidget = true;
					container.style.cursor = formLayer.cursor(hover);
					return true;
				}
				if (overWidget) {
					overWidget = false;
					container.style.cursor = coreCursor;
				}
				return false;
			}
			if (!own) return false;
			formPress = null;
			if (phase === "cancel") return kind !== "touch";
			if (kind === "touch") {
				if (touchCount > 0 || e.timeStamp - own.t > FORM_TAP_MS) return false;
				// The core saw the touch start: end it without its tap behaviour (links, clearing a selection).
				send({ type: "pointer", phase: "cancel", id: e.pointerId, x: p.x, y: p.y, buttons: 0, kind, clicks: 1, shift: false, primary: e.isPrimary });
			}
			formLayer.activate(own.hit, modifiers(e));
			return true;
		};
		const pointer = (phase: "down" | "move" | "up" | "cancel") => (e: PointerEvent) => {
			const kind = (e.pointerType || "mouse") as PointerKind;
			if (kind === "touch") {
				if (phase === "down") touchCount = e.isPrimary ? 1 : touchCount + 1;
				if (phase === "up" || phase === "cancel") touchCount = Math.max(0, touchCount - 1);
			}
			if (formLayer.active && formPointer(phase, e, kind)) return;
			if (phase === "down") {
				container.focus({ preventScroll: true });
				if (e.button === 0) {
					canvas.setPointerCapture(e.pointerId);
					const again = kind === press.kind && e.timeStamp - press.t < MULTI_CLICK_MS && Math.hypot(e.clientX - press.x, e.clientY - press.y) < MULTI_CLICK_PX;
					press = { t: e.timeStamp, x: e.clientX, y: e.clientY, kind, clicks: e.detail > 0 ? e.detail : again ? press.clicks + 1 : 1 };
				}
			}
			const p = local(e);
			send({ type: "pointer", phase, id: e.pointerId, x: p.x, y: p.y, buttons: e.buttons, kind, clicks: press.clicks, shift: e.shiftKey, primary: e.isPrimary });
		};
		on(canvas, "pointerdown", pointer("down"));
		on(canvas, "pointermove", pointer("move"));
		on(canvas, "pointerup", pointer("up"));
		on(canvas, "pointercancel", pointer("cancel"));
		on(canvas, "pointerleave", () => {
			if (overWidget) container.style.cursor = coreCursor;
			overWidget = false;
			send({ type: "leave" });
		});
		// A press on a field keeps focus where it is (an open field editor), instead of moving it to the container.
		on(canvas, "mousedown", (e: MouseEvent) => formPress && e.preventDefault());
		on(canvas, "touchstart", (e: TouchEvent) => e.preventDefault(), { passive: false });
		// Android fires contextmenu on long-press; the engine handles that as selection.
		on(canvas, "contextmenu", (e: Event) => touchCount > 0 && e.preventDefault());

		// The browser's find scrolls the (overflow: hidden) container to bring a
		// match in the hidden text layer into view: turn that into a camera pan.
		on(
			container,
			"scroll",
			() => {
				const dx = container.scrollLeft;
				const dy = container.scrollTop;
				if (!dx && !dy) return;
				container.scrollLeft = 0;
				container.scrollTop = 0;
				command({ type: "scroll-by", dx, dy });
			},
			{ passive: true },
		);

		if (interceptFind) {
			on(
				window,
				"keydown",
				(e: KeyboardEvent) => {
					if (!(e.metaKey || e.ctrlKey) || e.altKey || e.key.toLowerCase() !== "f") return;
					if (!container.contains(document.activeElement)) return;
					e.preventDefault();
					if (onEvent) host(() => onEvent({ type: "find" }));
				},
				{ capture: true },
			);
		}

		// Typing in a host input (in the overlay or elsewhere inside the container) is not viewer input.
		const editable = (t: EventTarget | null) => {
			const el = t instanceof Element ? t : null;
			if (!el || el === container) return false;
			if (el.closest("input, textarea, select, [contenteditable]:not([contenteditable='false'])")) return true;
			return overlay.contains(el);
		};
		on(container, "keydown", (e: KeyboardEvent) => {
			if (editable(e.target)) return;
			const mod = e.metaKey || e.ctrlKey;
			const zoomKey = mod && ["=", "+", "-", "0"].includes(e.key);
			const selectAll = mod && !e.altKey && e.key.toLowerCase() === "a";
			if (!zoomKey && !selectAll && !NAV_KEYS.has(e.key)) return;
			e.preventDefault();
			send({ type: "key", key: e.key, mod, shift: e.shiftKey });
		});

		let copyEnabled = coreOptions.copyOptions !== false;
		on(document, "copy", (e: ClipboardEvent) => {
			if (!copyEnabled || !selectedText || !container.contains(document.activeElement) || editable(document.activeElement)) return;
			e.clipboardData?.setData("text/plain", selectedText);
			e.preventDefault();
		});

		return {
			canvas,
			get offscreen() {
				return offscreenNow;
			},
			get compositor() {
				return compositorNow;
			},
			zoomTo: (zoom) => command({ type: "zoom", zoom }),
			overlayElement: overlay,
			loaded,
			get options() {
				return { ...resolved };
			},
			get camera() {
				return { ...camera };
			},
			fitWidth: () => command({ type: "fit-width" }),
			fitPage: () => command({ type: "fit-page" }),
			goToPage: (page, top, o) => flightWithPrefetch(page, (id) => ({ type: "goto", page, top, animate: o?.animate, offset: o?.offset, flight: id })),
			reveal: (page, rect, o) =>
				flightWithPrefetch(page, (id) => ({ type: "reveal", page, rect, animate: o?.animate, align: o?.align, ifNeeded: o?.ifNeeded, offset: o?.offset, flight: id })),
			scrollState: () => {
				const last = layout[layout.length - 1];
				const docH = last ? last.y + last.h + resolved.pageGap : 0;
				const z = camera.zoom;
				const height = docH * z;
				const top = Math.max(0, Math.min(height - viewH, camera.y * z));
				const range = height - viewH;
				return { top, height, viewportHeight: viewH, fraction: range > 0 ? top / range : 0 };
			},
			scrollToFraction: (fraction) => command({ type: "scroll-to", fraction }),
			pulse: (ids, o) => command({ type: "pulse", ids: Array.isArray(ids) ? ids : [ids], kind: o?.kind, duration: o?.duration }),
			select: (page, from, to) => command({ type: "select", page, from, to }),
			setSelection: (range) => command({ type: "set-selection", range }),
			selectAll: (scope) => command({ type: "select-all", scope }),
			search: (query, limit, o) =>
				runSearch<SearchHit[]>(
					{ type: "search", query, limit, pages: o?.pages, matchDiacritics: o?.matchDiacritics, ignoreHyphenation: o?.ignoreHyphenation, fuzzy: o?.fuzzy },
					o?.signal,
				),
			searchAsync: (query, o = {}) => {
				const { signal, onProgress, ...opts } = o;
				return runSearch<SearchResults>({ type: "search-results", query, progress: !!onProgress, ...opts }, signal, onProgress);
			},
			cancelSearch: () => {
				for (const abort of [...searches.values()]) abort();
			},
			get isSearching() {
				return searches.size > 0;
			},
			outline: () => request<OutlineItem[]>({ type: "outline" }),
			annotations: async (page) => {
				await loaded;
				return request<PdfAnnotation[]>({ type: "annotations", page });
			},
			pageFigures: async (page) => {
				await loaded;
				return request<PageFigure[]>({ type: "figures", page });
			},
			pageText: (page) => request<string>({ type: "page-text", page }),
			pageTextMap: (page) => request<{ text: string; chars: Int32Array }>({ type: "page-text-map", page }),
			rects: (page, from, to) => request<Rect[]>({ type: "rects", page, from, to }),
			getData: async () => new Uint8Array(await (await fetchAll(false, true)).arrayBuffer()),
			saveDocument: () => {
				formLayer.commit();
				return request<Uint8Array>({ type: "save-document" });
			},
			thumbnail: async (page, width) => {
				const res = await request<{ buf: ArrayBuffer; w: number; h: number } | null>({ type: "thumbnail", page, width });
				if (!res) return null;
				return createImageBitmap(new ImageData(new Uint8ClampedArray(res.buf), res.w, res.h));
			},
			viewportSnapshot: async (maxWidth, options) => {
				const res = await request<{ buf: ArrayBuffer; w: number; h: number; mode: "viewport" | "page"; pages: number[] } | null>({
					type: "viewport-snapshot",
					maxWidth,
					mode: options?.mode,
				});
				if (!res) return null;
				const bitmap = await createImageBitmap(new ImageData(new Uint8ClampedArray(res.buf), res.w, res.h));
				return { bitmap, mode: res.mode, pages: res.pages };
			},
			setHighlights: (items) => command({ type: "highlights", items }),
			clearSelection: () => command({ type: "clear-selection" }),
			setOptions: (o) => {
				if ("copyOptions" in o) copyEnabled = o.copyOptions !== false;
				resolved = { ...resolved, ...o };
				command({ type: "options", options: o });
			},
			unlock: (password) =>
				opened || dead
					? Promise.resolve(opened)
					: new Promise<boolean>((resolve) => {
							unlocks.push(resolve);
							latestPassword = password;
							command({ type: "unlock", password });
						}),
			get selectedText() {
				return selectedText;
			},
			destroy() {
				if (destroyed) return;
				// Searches end as cancelled; everything else as destroyed.
				for (const abort of [...searches.values()]) abort();
				teardown(new EngineError("lector-engine: the viewer was destroyed", "destroyed", "request"));
			},
		};
	}
}
