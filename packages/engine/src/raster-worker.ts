/// <reference lib="webworker" />
// One PDFium WASM instance per worker. Each worker owns its own copy of the
// document, so workers never share memory and need no cross-origin isolation.

import { hideNoteIcons, noteIconIndices, type PdfAnnotation, readAnnotations } from "./annotations";
import { BlockCache } from "./blocks";
import { detectFigures, type PageFigure, readFigureLines, readFigureObjects } from "./figures";
import { applyFormOp, type FormContext, readWidgets, saveDocument } from "./form-fill";
import type { FormOp } from "./forms";
import { init, type Pdfium } from "./pdfium/pdfium.js";
import { ASSET_INTEGRITY, init as initModern, type ModernPdfium } from "./pdfium/pdfium-modern.js";
import { bakePixels } from "./bake";
import { type BitmapView, classifyScanImage, type ImageToneKind, mayBeStencilMask, SCAN_TILE_MIN_FRACTION, selectToneMappedImages } from "./scan-paper";
import { boxFor, destTopFromHeight, pageTransform, readCharBoxes, type Xf } from "./char-boxes";
import { estimateSizes, resolveInitialPage } from "./layout";
import type { DocSource, DocumentInfo, ErrorCode, FromRaster, Link, LoadFailureDetail, OutlineItem, PageSize, PdfiumAssets, SizeEntry, SizeHint, ToRaster } from "./protocol";
import { blockVerdict, bodyComplete, HEADER_SCAN_BYTES, headerOffset, hintedPageIndices, looksCutOff, openErrorCode, PDFIUM_HEADER_WINDOW, RANGE_BLOCK, RANGE_GRANULE, RANGE_MAX_RUN, reopenWorthIt } from "./range";
import { pageCacheLimit, rangeCacheLimit, URL_CACHE_MAX, WASM_CACHE_LOW_BYTES } from "./raster-pool";
import { backoffMs, isNetworkError, ONLINE_WAIT_MS, retryableStatus, retryingSync, untilOnline, wait } from "./retry";
import { WARMUP_PDF } from "./warmup-pdf";
import { ColdWasmModuleError, instantiateMaybeSplit } from "./wasm-split";
import { classifyOpenError, instantiateCappedWasm, isOutOfMemory, LOW_MEMORY_CAPS, type TrapKind, trapKind } from "./wasm-trap";
import { retryUrl } from "./worker-start";

const FPDF_ANNOT = 0x01;
const FPDF_REVERSE_BYTE_ORDER = 0x10; // RGBA instead of BGRA
const FPDF_PAGEOBJ_IMAGE = 3;
const FPDF_PAGEOBJ_FORM = 5;
const MAX_IMAGES = 256;
const MAX_FORM_DEPTH = 16;
const MAX_IMAGE_WALK_OBJECTS = 50_000;
const MAX_OUTLINE_ITEMS = 5000;
const utf16Decoder = new TextDecoder("utf-16le");
const utf8Decoder = new TextDecoder();

let P: Pdfium;
/** the PDFium step running now, named in a trap report */
let op = "";
// Re-read on every use: the WASM heap buffer is replaced when memory grows.
const heap = () => (P.pdfium as unknown as { HEAPU8: Uint8Array }).HEAPU8;
let doc = 0;
let pageCount = 0;
/** form fill environment (AcroForm documents only) */
let form = 0;
const FORMTYPE_NONE = 0;
let port: MessagePort | undefined;
let activeEpoch = 0;
let runEpoch = 0;
let parked = false;
let resetDepth = 0;
let reportedBloat = false;
let activeQueue: (ToRaster | EagerJob)[] = [];
let currentRun: Promise<void> = Promise.resolve();
let lifecycle: Promise<void> = Promise.resolve();
const pageSizes: { w: number; h: number }[] = [];
/**
 * Only the first worker reads sizes before `opened`, and with range loading
 * only the pages the view opens on: each size parses a page dictionary, which
 * can mean a request per page. The rest arrive through `sizes` jobs.
 */
let sizeHint: SizeHint | undefined;
/** a `sizes` job answers after this long with the pages read so far */
const SIZES_SLICE_MS = 25;
let sizeBuf = 0;
let destBuf = 0;
function sizeOf(index: number) {
	let size = pageSizes[index];
	if (!size) {
		if (!sizeBuf) sizeBuf = P.pdfium.wasmExports.malloc(8);
		if (!P.FPDF_GetPageSizeByIndexF(doc, index, sizeBuf)) return { w: 0, h: 0 };
		const wh = new Float32Array(heap().buffer, sizeBuf, 2);
		size = { w: wh[0]!, h: wh[1]! };
		pageSizes[index] = size;
	}
	return size;
}
const pages = new Map<number, number>(); // LRU: page index -> FPDF_PAGE
/** Pages in use by the current job: eviction skips them while the job holds the handle. */
const pinned = new Set<number>();
/** Single-page WASM heap jump that triggers immediate eviction of other unpinned pages. */
const HEAVY_PAGE_GROWTH_BYTES = 16 * 1024 * 1024;
/** Pages whose load or render caused heavy WASM growth: close before loading another page so a worker never stacks multiple giant bitmaps. */
const heavyPages = new Set<number>();

function evictHeavyPages(keepIndex?: number) {
	for (const idx of [...heavyPages]) {
		if (idx === keepIndex || pinned.has(idx)) continue;
		const oldPage = pages.get(idx);
		if (!oldPage) continue;
		pages.delete(idx);
		if (form) P.FORM_OnBeforeClosePage(oldPage, form);
		P.FPDF_ClosePage(oldPage);
	}
}

function noteRenderMemory(pageIndex: number, wasmBefore: number) {
	const wasm = heap().length;
	const grown = wasm - wasmBefore;
	if (grown >= HEAVY_PAGE_GROWTH_BYTES) {
		heavyPages.add(pageIndex);
		trimPages(0, 1, pageIndex);
	} else {
		trimPages(0, heavyPages.has(pageIndex) && pageCacheLimit(wasm) <= 2 ? 1 : undefined, pageIndex);
	}
}

function loadPage(index: number): number {
	const hit = pages.get(index);
	if (hit) {
		pages.delete(index);
		pages.set(index, hit);
		return hit;
	}
	// Under heap pressure (pageCacheLimit <= 2), close unpinned heavy pages before loading a new
	// page so PDFium reuses freed WASM memory instead of stacking decoded full-page scan bitmaps.
	if (pageCacheLimit(heap().length) <= 2) evictHeavyPages(index);
	// Close oldest unpinned pages before loading a new one so PDFium can reuse freed WASM memory instead of growing the heap.
	trimPages(1);
	const wasmBefore = heap().length;
	const prev = op;
	op = "FPDF_LoadPage";
	const page = P.FPDF_LoadPage(doc, index);
	if (form) P.FORM_OnAfterLoadPage(page, form);
	op = prev;
	pages.set(index, page);
	const wasm = heap().length;
	const grown = wasm - wasmBefore;
	if (grown >= HEAVY_PAGE_GROWTH_BYTES) heavyPages.add(index);
	trimPages(0, grown >= HEAVY_PAGE_GROWTH_BYTES || (heavyPages.has(index) && pageCacheLimit(wasm) <= 2) ? 1 : undefined, index);
	return page;
}

function trimPages(reserve = 0, maxPages?: number, keepIndex?: number) {
	const wasmBytes = heap().length;
	const limit = Math.max(0, (maxPages ?? pageCacheLimit(wasmBytes)) - reserve);
	for (const [oldIndex, oldPage] of pages) {
		if (pages.size <= limit) break;
		if (oldIndex === keepIndex || pinned.has(oldIndex)) continue;
		pages.delete(oldIndex);
		if (form) P.FORM_OnBeforeClosePage(oldPage, form);
		P.FPDF_ClosePage(oldPage);
	}
	if (source?.kind === "url" && cache) cache.setMax(rangeCacheLimit(wasmBytes, 1, urlCacheBaseMax));
}

/** Runs `fn` with page `index` loaded and safe from eviction. */
function withPage<T>(index: number, fn: (page: number) => T): T {
	const wasmBefore = heap().length;
	const page = loadPage(index);
	const held = pinned.has(index);
	pinned.add(index);
	let trapped = false;
	try {
		return fn(page);
	} catch (err) {
		trapped = !!trapKind(err);
		throw err;
	} finally {
		if (!held) pinned.delete(index);
		if (!trapped) noteRenderMemory(index, wasmBefore);
	}
}

function send(msg: FromRaster, transfer: Transferable[] = []) {
	if (!port || runEpoch !== activeEpoch) return;
	port.postMessage(msg, transfer);
}

const FPDF_RENDER_TOBECONTINUED = 1;
const FPDF_RENDER_DONE = 2;
/** a render yields this often (ms) so a cancel can reach it */
const SLICE_MS = 12;
let sliceEnd = 0;
/** IFSDK_PAUSE { int version; FPDF_BOOL (*NeedToPauseNow)(IFSDK_PAUSE*); void* user; } */
let pause = 0;
/** the tile job being rendered, and whether a cancel arrived for it */
let rendering = 0;
let cancelled = false;
const yielder = new MessageChannel();
let resumeRender: (() => void) | null = null;
yielder.port1.onmessage = () => resumeRender?.();
const yieldToEvents = () =>
	new Promise<void>((resolve) => {
		resumeRender = resolve;
		yielder.port2.postMessage(0);
	});

function pauseStruct() {
	if (!pause) {
		const fn = (P.pdfium as unknown as { addFunction: (f: (...a: number[]) => number, sig: string) => number }).addFunction(
			() => (performance.now() > sliceEnd ? 1 : 0),
			"ii",
		);
		pause = P.pdfium.wasmExports.malloc(12);
		const view = new Uint32Array(heap().buffer, pause, 3);
		view[0] = 1;
		view[1] = fn;
		view[2] = 0;
	}
	return pause;
}

/** per page index: notes whose icons the host draws (see `hideNoteIcons`) */
const noteIcons = new Map<number, number[]>();

/** A tile's pixels could not be allocated, in PDFium's heap or as the JS copy: PDFium itself is intact. */
class PixelMemoryError extends Error {}

/** Copies a `sw`×`sh` PDFium bitmap out of the heap as `w`×`h` RGBA, scaled up `r` times. */
function readPixels(ptr: number, stride: number, sw: number, sh: number, w: number, h: number, r: number): ArrayBuffer {
	const mem = heap();
	// WASM pointers are signed here: a heap past 2GB returns negative ones.
	ptr >>>= 0;
	if (!ptr || stride < sw * 4 || ptr + stride * sh > mem.length) throw new PixelMemoryError(`PDFium returned no pixels for a ${sw}x${sh} bitmap`);
	try {
		if (r === 1 && stride === w * 4) return mem.slice(ptr, ptr + w * h * 4).buffer;
		const out = new Uint8Array(w * h * 4);
		if (r === 1) {
			for (let row = 0; row < h; row++) out.set(mem.subarray(ptr + row * stride, ptr + row * stride + w * 4), row * w * 4);
			return out.buffer;
		}
		const src = new Uint32Array(mem.buffer, ptr, (stride * sh) / 4);
		const dst = new Uint32Array(out.buffer);
		for (let y = 0; y < h; y++) {
			const from = Math.min(sh - 1, Math.floor(y / r)) * (stride / 4);
			for (let x = 0; x < w; x++) dst[y * w + x] = src[from + Math.min(sw - 1, Math.floor(x / r))]!;
		}
		return out.buffer;
	} catch (err) {
		throw trapKind(err) === "oom" ? new PixelMemoryError(String((err as Error).message)) : err;
	}
}

async function renderTile(msg: Extract<ToRaster, { t: "tile" }>) {
	const t0 = performance.now();
	const size = sizeOf(msg.page);
	const { w, h } = msg;
	const r = msg.reduce && msg.reduce > 1 ? msg.reduce : 1;
	const sw = Math.ceil(w / r);
	const sh = Math.ceil(h / r);
	const dx = -msg.x / r;
	const dy = -msg.y / r;
	const pw = Math.round((size.w * msg.scale) / r);
	const ph = Math.round((size.h * msg.scale) / r);
	const wasmBefore = heap().length;
	const page = loadPage(msg.page);
	const held = pinned.has(msg.page);
	pinned.add(msg.page);
	let bmp = P.FPDFBitmap_Create(sw, sh, 1);
	rendering = msg.id;
	cancelled = false;
	let notes = noteIcons.get(msg.page);
	if (!notes) noteIcons.set(msg.page, (notes = noteIconIndices(P, page)));
	let showNotes = notes.length ? hideNoteIcons(P, page, notes) : null;
	let trapped = false;
	let noted = false;
	const finishMemory = () => {
		if (noted) return;
		noted = true;
		noteRenderMemory(msg.page, wasmBefore);
	};
	try {
		if (!bmp) throw new PixelMemoryError(`PDFium could not allocate a ${sw}x${sh} bitmap`);
		P.FPDFBitmap_FillRect(bmp, 0, 0, sw, sh, 0xffffffff);
		sliceEnd = performance.now() + SLICE_MS;
		op = "FPDF_RenderPageBitmap";
		let status = P.FPDF_RenderPageBitmap_Start(bmp, page, dx, dy, pw, ph, 0, FPDF_ANNOT | FPDF_REVERSE_BYTE_ORDER, pauseStruct());
		while (status === FPDF_RENDER_TOBECONTINUED) {
			await yieldToEvents();
			if (cancelled || runEpoch !== activeEpoch) break;
			sliceEnd = performance.now() + SLICE_MS;
			status = P.FPDF_RenderPage_Continue(page, pause);
		}
		P.FPDF_RenderPage_Close(page);
		if (cancelled || runEpoch !== activeEpoch) {
			if (runEpoch === activeEpoch) {
				finishMemory();
				send({ t: "cancelled", id: msg.id, ...heapStats() });
			}
			return;
		}
		// Form fields: drawn by the form fill environment, which also generates
		// appearances for widgets that have none (NeedAppearances, filled values).
		op = "FPDF_FFLDraw";
		if (form) P.FPDF_FFLDraw(form, bmp, page, dx, dy, pw, ph, 0, FPDF_ANNOT | FPDF_REVERSE_BYTE_ORDER);
		op = "readPixels";
		const buf = readPixels(P.FPDFBitmap_GetBuffer(bmp), P.FPDFBitmap_GetStride(bmp), sw, sh, w, h, r);
		showNotes?.();
		showNotes = null;
		P.FPDFBitmap_Destroy(bmp);
		bmp = 0;
		if (msg.bake) {
			const boxes: number[] = [];
			if (msg.bake.tone) {
				op = "readImages";
				const images = pageImages(page, msg.page);
				for (let i = 0; i < images.length; i += 4) boxes.push(images[i]! * msg.scale - msg.x, images[i + 1]! * msg.scale - msg.y, images[i + 2]! * msg.scale - msg.x, images[i + 3]! * msg.scale - msg.y);
			}
			const px = new Uint8ClampedArray(buf);
			bakePixels(px, w, h, msg.bake.gamma, msg.bake.tone, boxes);
			// the browser may refuse bitmap memory: the pixels then travel as they are
			const bitmap = typeof createImageBitmap === "function" && typeof ImageData !== "undefined" ? await createImageBitmap(new ImageData(px, w, h)).catch(() => null) : null;
			if (runEpoch !== activeEpoch) {
				bitmap?.close();
				return;
			}
			finishMemory();
			if (bitmap) {
				send({ t: "tile", id: msg.id, bitmap, baked: true, ...(tileDegraded() && { degraded: true }), w, h, ms: performance.now() - t0, ...heapStats() }, [bitmap]);
				return;
			}
			send({ t: "tile", id: msg.id, buf, baked: true, ...(tileDegraded() && { degraded: true }), w, h, ms: performance.now() - t0, ...heapStats() }, [buf]);
			return;
		}
		finishMemory();
		send({ t: "tile", id: msg.id, buf, ...(tileDegraded() && { degraded: true }), w, h, ms: performance.now() - t0, ...heapStats() }, [buf]);
	} catch (err) {
		// the trapped instance is discarded whole: calling into it again could trap over the original error
		trapped = !!trapKind(err);
		throw err;
	} finally {
		rendering = 0;
		if (!held) pinned.delete(msg.page);
		if (!trapped) {
			showNotes?.();
			if (bmp) P.FPDFBitmap_Destroy(bmp);
			if (runEpoch === activeEpoch) finishMemory();
		}
	}
}

const transforms = new Map<number, Xf>();
const inverses = new Map<number, Xf>();

function transformFor(index: number, loadedPage?: number): Xf {
	const hit = transforms.get(index);
	if (hit) return hit;
	const { w, h } = sizeOf(index);
	const cachedPage = loadedPage ?? pages.get(index);
	const { xf, inverse } = pageTransform(P, heap, cachedPage ?? loadPage(index), w, h);
	transforms.set(index, xf);
	inverses.set(index, inverse);
	return xf;
}

/** page points (top-left origin, as displayed) -> PDF user space */
function inverseFor(index: number): Xf {
	transformFor(index);
	return inverses.get(index)!;
}

let formCtx: FormContext | null = null;
function formContext(): FormContext | null {
	if (!form) return null;
	formCtx ??= { P, doc, form, heap, withPage, toPage: (i, x, y) => transformFor(i)(x, y), toUser: (i, x, y) => inverseFor(i)(x, y) };
	return formCtx;
}

function readDest(dest: number, currentPage = -1, currentXf?: Xf): Link["dest"] {
	if (!dest) return undefined;
	const page = P.FPDFDest_GetDestPageIndex(doc, dest);
	if (page < 0) return undefined;
	// FPDF_BOOL hasX, hasY, hasZoom; FS_FLOAT x, y, zoom
	if (!destBuf) destBuf = P.pdfium.wasmExports.malloc(24);
	let top: number | undefined;
	const found = P.FPDFDest_GetLocationInPage(dest, destBuf, destBuf + 4, destBuf + 8, destBuf + 12, destBuf + 16, destBuf + 20);
	const ints = new Int32Array(heap().buffer, destBuf, 3);
	const floats = new Float32Array(heap().buffer, destBuf + 12, 3);
	const hasX = !!ints[0];
	const hasY = !!ints[1];
	const x = floats[0]!;
	const y = floats[1]!;
	if (found && hasY && page < pageCount) {
		const { h } = sizeOf(page);
		if (page === currentPage && currentXf) {
			const t = currentXf(hasX ? x : 0, y)[1];
			if (Number.isFinite(t) && (h <= 0 || t <= h)) top = Math.max(0, t);
		} else {
			// Avoid FPDF_LoadPage on distant destination pages (outline()/readLinks() would otherwise
			// fetch and parse /Contents for hundreds of pages over Range).
			top = destTopFromHeight(h, y);
		}
	}
	return { page, top };
}

function readString(fn: (buf: number, len: number) => number, utf16: boolean) {
	const len = fn(0, 0);
	if (len <= 0) return "";
	const buf = P.pdfium.wasmExports.malloc(len);
	fn(buf, len);
	const bytes = heap().slice(buf, buf + len);
	P.pdfium.wasmExports.free(buf);
	const text = utf16 ? utf16Decoder.decode(bytes) : utf8Decoder.decode(bytes);
	return text.replace(/\0+$/, "");
}

const PDFACTION_GOTO = 1;
const PDFACTION_URI = 3;

function readLinks(page: number, pageIndex: number, xf: Xf): Link[] {
	const links: Link[] = [];
	const mem = P.pdfium.wasmExports.malloc(4 + 4 + 16);
	const startPos = mem;
	const linkOut = mem + 4;
	const rect = mem + 8;
	new Int32Array(heap().buffer, startPos, 1)[0] = 0;
	while (P.FPDFLink_Enumerate(page, startPos, linkOut)) {
		const link = new Int32Array(heap().buffer, linkOut, 1)[0]!;
		if (!P.FPDFLink_GetAnnotRect(link, rect)) continue;
		const r = new Float32Array(heap().buffer, rect, 4); // left, top, right, bottom (PDF y-up)
		const box: Link["rect"] = boxFor(xf, r[0]!, r[1]!, r[2]!, r[3]!);
		const entry: Link = { rect: box };
		const dest = P.FPDFLink_GetDest(doc, link);
		if (dest) entry.dest = readDest(dest, pageIndex, xf);
		else {
			const action = P.FPDFLink_GetAction(link);
			const type = action ? P.FPDFAction_GetType(action) : 0;
			if (type === PDFACTION_URI) entry.url = readString((b, l) => P.FPDFAction_GetURIPath(doc, action, b, l), false);
			else if (type === PDFACTION_GOTO) entry.dest = readDest(P.FPDFAction_GetDest(doc, action), pageIndex, xf);
		}
		if (entry.url || entry.dest) links.push(entry);
	}
	P.pdfium.wasmExports.free(mem);
	return links;
}

function readOutline(parent: number, depth: number, budget = { left: MAX_OUTLINE_ITEMS }): OutlineItem[] {
	const items: OutlineItem[] = [];
	if (depth > 16 || budget.left <= 0) return items;
	for (let bm = P.FPDFBookmark_GetFirstChild(doc, parent); bm && budget.left > 0; bm = P.FPDFBookmark_GetNextSibling(doc, bm)) {
		budget.left--;
		const title = readString((b, l) => P.FPDFBookmark_GetTitle(bm, b, l), true);
		let dest = readDest(P.FPDFBookmark_GetDest(doc, bm));
		if (!dest) {
			const action = P.FPDFBookmark_GetAction(bm);
			if (action && P.FPDFAction_GetType(action) === PDFACTION_GOTO) dest = readDest(P.FPDFAction_GetDest(doc, action));
		}
		items.push({ title, dest, children: readOutline(bm, depth + 1, budget) });
	}
	return items;
}

function listAnnotations(msg: Extract<ToRaster, { t: "annots" }>) {
	let items: PdfAnnotation[] = [];
	try {
		items = withPage(msg.page, (page) => {
			op = "readAnnotations";
			return readAnnotations({ P, heap, toPage: transformFor(msg.page) }, msg.page, page);
		});
	} catch (err) {
		if (trapKind(err)) throw err;
		// A broken annotation must not surface as a viewer error: the page still renders.
		console.error(err);
	}
	send({ t: "annots", id: msg.id, page: msg.page, items });
}

function listFigures(msg: Extract<ToRaster, { t: "figures" }>) {
	let items: PageFigure[] = [];
	try {
		items = withPage(msg.page, (page) => {
			const ctx = { P, heap, toPage: transformFor(msg.page) };
			const { w, h } = sizeOf(msg.page);
			return detectFigures({ page: msg.page, w, h, ...readFigureObjects(ctx, page), lines: readFigureLines(ctx, page) });
		});
	} catch (err) {
		if (trapKind(err)) throw err;
		// Detection is a convenience: a page it cannot read simply has no figures.
		console.error(err);
	}
	send({ t: "figures", id: msg.id, page: msg.page, items });
}

function extractText(msg: Extract<ToRaster, { t: "text" }>) {
	if (msg.ephemeral && !pages.has(msg.page)) {
		// Load directly without entering `pages` or pre-evicting warm cached pages.
		const prev = op;
		op = "FPDF_LoadPage";
		const page = P.FPDF_LoadPage(doc, msg.page);
		const wantMeta = msg.meta !== false;
		if (form && wantMeta) P.FORM_OnAfterLoadPage(page, form);
		op = prev;
		let trapped = false;
		try {
			extractPageText(msg, page);
		} catch (err) {
			trapped = !!trapKind(err);
			throw err;
		} finally {
			if (!trapped) {
				if (form && wantMeta) P.FORM_OnBeforeClosePage(page, form);
				P.FPDF_ClosePage(page);
				trimPages();
			}
		}
		return;
	}
	withPage(msg.page, (page) => extractPageText(msg, page));
}

function extractPageText(msg: Extract<ToRaster, { t: "text" }>, page: number) {
	const t0 = performance.now();
	op = "FPDFText_LoadPage";
	const xf = transformFor(msg.page, page);
	const { codes, boxes } = readCharBoxes(P, heap, page, xf, sizeOf(msg.page));
	const wantMeta = msg.meta !== false;
	const links = wantMeta ? readLinks(page, msg.page, xf) : [];
	// Only decode/classify page images when dark mode needs photo boxes; callers in light mode or offscreen search
	// pass `images: false` to avoid decoding scanned page bitmaps into the WASM heap.
	let images: Float32Array;
	let scans = 0;
	if (msg.images !== false) {
		const res = pageImagesInfo(page, msg.page, xf);
		images = res.images.slice();
		scans = res.scans;
	} else {
		images = new Float32Array(0);
	}
	const ctx = wantMeta ? formContext() : null;
	const widgets = ctx ? readWidgets(ctx, msg.page, page) : [];
	send(
		{
			t: "text",
			id: msg.id,
			page: msg.page,
			codes,
			boxes,
			links,
			images,
			scans,
			size: sizeOf(msg.page),
			widgets,
			...(wantMeta ? {} : { meta: false }),
			ms: performance.now() - t0,
			...heapStats(),
		},
		[codes.buffer, boxes.buffer, images.buffer],
	);
}

function extractImages(msg: Extract<ToRaster, { t: "images" }>) {
	withPage(msg.page, (page) => {
		const t0 = performance.now();
		op = "readImages";
		const xf = transformFor(msg.page, page);
		const res = pageImagesInfo(page, msg.page, xf);
		const images = res.images.slice();
		send({ t: "images", id: msg.id, page: msg.page, images, scans: res.scans, ms: performance.now() - t0, ...heapStats() }, [images.buffer]);
	});
}

function trimWorkerMemory() {
	for (const [idx, page] of [...pages]) {
		if (pinned.has(idx)) continue;
		pages.delete(idx);
		if (form) P.FORM_OnBeforeClosePage(page, form);
		P.FPDF_ClosePage(page);
	}
	if (source?.kind === "blob") cache?.clear();
	else cache?.trimTo(Math.min(6 * 1024 * 1024, rangeCacheLimit(heap().length, 1, urlCacheBaseMax)));
}

type Matrix = [number, number, number, number, number, number];

/** m then n, PDF [a b c d e f] convention */
function concat(m: Matrix, n: Matrix): Matrix {
	return [
		n[0] * m[0] + n[2] * m[1],
		n[1] * m[0] + n[3] * m[1],
		n[0] * m[2] + n[2] * m[3],
		n[1] * m[2] + n[3] * m[3],
		n[0] * m[4] + n[2] * m[5] + n[4],
		n[1] * m[4] + n[3] * m[5] + n[5],
	];
}

// Scan detection (ported from @anaralabs/lector's scan-invert policy). A scanned
// page is one big near-white or aged-paper image (or MRC paper + ink-mask stack);
// leaving it untoned would keep a bright page in dark mode. Images that paper the
// page, transparent dark-ink masks, and crisp white-paper diagrams are tone-mapped
// with vector content; photos keep their colours.
const FPDFBitmap_Gray = 1;
const FPDFBitmap_BGR = 2;
const FPDFBitmap_BGRx = 3;
const FPDFBitmap_BGRA = 4;

/** Maximum local un-transformed image area (pt²) for GetRenderedBitmap probing (guards oversized page-level image bounds). */
const RENDERED_PROBE_MAX_AREA = 2_000_000;
/** Minimum local un-transformed image area (pt²) for GetRenderedBitmap probing at depth 0 (skips tiny TeX/PK stencil glyphs). */
const RENDERED_PROBE_MIN_AREA = 64;
/** Minimum local un-transformed image area (pt²) for Form XObject (`depth > 0`) probing (guards 1x1 unit-square PDF image space). */
const FORM_PROBE_MIN_AREA = 150;
/** Cap on downsampled rendered-bitmap probes per page so stencil-glyph storms fall straight through to GetImageMetadata. */
const MAX_RENDERED_PROBES = 96;

function bitmapToView(bmp: number): BitmapView | null {
	const format = P.FPDFBitmap_GetFormat(bmp);
	const bpp = format === FPDFBitmap_Gray ? 1 : format === FPDFBitmap_BGR ? 3 : format === FPDFBitmap_BGRx || format === FPDFBitmap_BGRA ? 4 : 0;
	if (!bpp) return null;
	const offset = P.FPDFBitmap_GetBuffer(bmp) >>> 0;
	if (!offset) return null;
	const width = P.FPDFBitmap_GetWidth(bmp);
	const height = P.FPDFBitmap_GetHeight(bmp);
	const stride = P.FPDFBitmap_GetStride(bmp);
	return {
		data: heap(),
		offset,
		width,
		height,
		stride,
		bpp,
		alpha: format === FPDFBitmap_BGRA,
	};
}

/** Tone kind for one image as painted (masks applied); see `classifyScanImage`. */
function classifyImageObj(page: number, obj: number): ImageToneKind {
	const bmp = P.FPDFImageObj_GetRenderedBitmap(doc, page, obj) || P.FPDFImageObj_GetBitmap(obj);
	if (!bmp) return "photo";
	try {
		const view = bitmapToView(bmp);
		return view ? classifyScanImage(view) : "photo";
	} finally {
		P.FPDFBitmap_Destroy(bmp);
	}
}

interface ImageBox {
	obj: number;
	box: [number, number, number, number];
	/** Precomputed from the already-decoded rendered bitmap when available, avoiding a second decode. */
	kind?: ImageToneKind;
}

function scanImages(page: number, images: ImageBox[], pw: number, ph: number): Set<number> {
	return selectToneMappedImages(images, pw, ph, (i) => classifyImageObj(page, images[i]!.obj));
}

/**
 * Boxes of the page's raster images, so dark mode can leave photos in their
 * original colours. Stencil masks (1-bit, no colour space) paint with the fill
 * colour like vector shapes, so they are recoloured with the rest, and so are
 * scans (see `scanImages`). `scans` counts the images classified as scan paper.
 */
const imageBoxes = new Map<number, { images: Float32Array; scans: number }>();

/** Photo boxes + scan count (page points) for dark-mode baking and photo overlays; read once per page. */
function pageImagesInfo(page: number, index: number, xf?: Xf) {
	let cached = imageBoxes.get(index);
	if (!cached) {
		cached = readImages(page, index, xf ?? transformFor(index, page));
		imageBoxes.set(index, cached);
	}
	return cached;
}

/** Photo boxes (page points) for baking dark tiles; read once per page. */
function pageImages(page: number, index: number) {
	return pageImagesInfo(page, index).images;
}

function readImages(page: number, index: number, xf: Xf): { images: Float32Array; scans: number } {
	const found: ImageBox[] = [];
	const size = sizeOf(index);
	const mem = P.pdfium.wasmExports.malloc(28); // FS_MATRIX / 4 bounds / FPDF_IMAGEOBJ_METADATA
	const f32 = () => new Float32Array(heap().buffer, mem, 6);
	let visited = 0;
	let probed = 0;
	let walkTrapped = false;
	const walk = (count: number, get: (i: number) => number, m: Matrix, depth: number) => {
		for (let i = 0; i < count && found.length < MAX_IMAGES && visited < MAX_IMAGE_WALK_OBJECTS; i++) {
			visited++;
			const obj = get(i);
			const type = P.FPDFPageObj_GetType(obj);
			if (type === FPDF_PAGEOBJ_FORM) {
				if (depth >= MAX_FORM_DEPTH) continue;
				if (!P.FPDFPageObj_GetMatrix(obj, mem)) continue;
				const f = f32();
				const child = concat([f[0]!, f[1]!, f[2]!, f[3]!, f[4]!, f[5]!], m);
				walk(P.FPDFFormObj_CountObjects(obj), (j) => P.FPDFFormObj_GetObject(obj, j), child, depth + 1);
				continue;
			}
			if (type !== FPDF_PAGEOBJ_IMAGE) continue;
			if (!P.FPDFPageObj_GetBounds(obj, mem, mem + 4, mem + 8, mem + 12)) continue;
			const [l, b, r, t] = f32();
			const localArea = Math.abs(r! - l!) * Math.abs(t! - b!);
			// Bounds are in the parent form's space; map all four corners to the page.
			let x0 = Infinity;
			let y0 = Infinity;
			let x1 = -Infinity;
			let y1 = -Infinity;
			for (const [cx, cy] of [
				[l!, b!],
				[r!, b!],
				[l!, t!],
				[r!, t!],
			] as const) {
				const [px, py] = xf(m[0] * cx + m[2] * cy + m[4], m[1] * cx + m[3] * cy + m[5]);
				x0 = Math.min(x0, px);
				y0 = Math.min(y0, py);
				x1 = Math.max(x1, px);
				y1 = Math.max(y1, py);
			}
			if (x1 - x0 < 1 || y1 - y0 < 1) continue;
			let kind: ImageToneKind | undefined;
			let stencil = false;
			// Probe the downsampled rendered bitmap once when local image bounds are bounded and within probe budget
			// (avoids GetImageMetadata's full-res JPX decode while preventing bitmap storms on stencil-glyph pages).
			// Depth-0 scan-sized tiles bypass the small/form probe cap so icons earlier on the page never force full-res JPX decodes.
			const pageFrac =
				(Math.max(0, Math.min(size.w, x1) - Math.max(0, x0)) * Math.max(0, Math.min(size.h, y1) - Math.max(0, y0))) /
				Math.max(1, size.w * size.h);
			const isScanTile = depth === 0 && pageFrac >= SCAN_TILE_MIN_FRACTION;
			const minProbeArea = depth === 0 ? RENDERED_PROBE_MIN_AREA : FORM_PROBE_MIN_AREA;
			if ((isScanTile || probed < MAX_RENDERED_PROBES) && localArea >= minProbeArea && localArea <= RENDERED_PROBE_MAX_AREA) {
				if (!isScanTile) probed++;
				const bmp = P.FPDFImageObj_GetRenderedBitmap(doc, page, obj);
				let bmpTrapped = false;
				try {
					const view = bmp ? bitmapToView(bmp) : null;
					if (!view || mayBeStencilMask(view)) {
						if (P.FPDFImageObj_GetImageMetadata(obj, page, mem)) {
							const meta = new Int32Array(heap().buffer, mem, 7);
							if (meta[4] === 1 && meta[5] === 0) stencil = true;
						}
						// GetImageMetadata may grow WASM linear memory and detach the previous HEAPU8 buffer.
						if (view) view.data = heap();
					}
					if (!stencil && view) {
						kind = classifyScanImage(view);
					}
				} catch (err) {
					bmpTrapped = !!trapKind(err);
					throw err;
				} finally {
					if (!bmpTrapped && bmp) P.FPDFBitmap_Destroy(bmp);
				}
			} else if (P.FPDFImageObj_GetImageMetadata(obj, page, mem)) {
				const meta = new Int32Array(heap().buffer, mem, 7);
				if (meta[4] === 1 && meta[5] === 0) stencil = true;
			}
			if (stencil) continue;
			found.push({ obj, box: [x0, y0, x1, y1], ...(kind !== undefined && { kind }) });
		}
	};
	try {
		walk(P.FPDFPage_CountObjects(page), (i) => P.FPDFPage_GetObject(page, i), [1, 0, 0, 1, 0, 0], 0);
	} catch (err) {
		walkTrapped = !!trapKind(err);
		throw err;
	} finally {
		if (!walkTrapped) P.pdfium.wasmExports.free(mem);
	}
	const scans = scanImages(page, found, size.w, size.h);
	const out: number[] = [];
	found.forEach((im, i) => {
		if (!scans.has(i)) out.push(...im.box);
	});
	return { images: new Float32Array(out), scans: scans.size };
}

const PDFIUM_ERRORS: LoadFailureDetail["pdfium"][] = ["success", "unknown", "file", "format", "password", "security", "page"];

const latin1 = (bytes: Uint8Array) => String.fromCharCode(...bytes);

/** Reads only the first and last KB, and keeps only their shape. */
function loadFailureDetail(err: number): LoadFailureDetail {
	const detail: LoadFailureDetail = { pdfium: PDFIUM_ERRORS[err] ?? "unknown", header: "empty", linearized: false, encrypted: false, truncated: false, sizeKB: Math.round(fileLen / 1024) };
	if (!fileLen || !cache) return detail;
	try {
		const n = Math.min(1024, fileLen);
		const head = new Uint8Array(n);
		const tail = new Uint8Array(n);
		if (!cache.read(0, n, head, 0) || !cache.read(fileLen - n, n, tail, 0)) return detail;
		const h = latin1(head);
		const t = latin1(tail);
		detail.header = h.includes("%PDF-") ? "pdf" : /^\s*</.test(h) ? "html" : "other";
		detail.linearized = h.includes("/Linearized");
		detail.encrypted = t.includes("/Encrypt");
		detail.truncated = !t.includes("%%EOF");
	} catch {}
	return detail;
}

function formEdit(m: Extract<ToRaster, { t: "form" }>) {
	const ctx = formContext();
	const res = ctx && m.op.page >= 0 && m.op.page < pageCount ? applyFormOp(ctx, m.op, m.report) : { changed: [], reset: false };
	formLog.push(m.op);
	if (m.report) send({ t: "form", seq: m.seq, ...res });
}

function save(id: number) {
	const ctx = formContext() ?? { P, doc, form: 0, heap, withPage, toPage: (_: number, x: number, y: number): [number, number] => [x, y], toUser: (_: number, x: number, y: number): [number, number] => [x, y] };
	const bytes = saveDocument(ctx);
	send({ t: "saved", id, buf: bytes.buffer as ArrayBuffer }, [bytes.buffer as ArrayBuffer]);
}

// ---------------------------------------------------------------- byte source
// PDFium pulls bytes through FPDF_LoadCustomDocument's synchronous GetBlock
// callback. Blocks come from a Blob shared by all workers (FileReaderSync) or
// from HTTP range requests (sync XHR, allowed in workers), through a small LRU
// cache. No worker holds a copy of the whole file, except where workers cannot
// read a Blob synchronously (no FileReaderSync, e.g. Safari Lockdown Mode).
const BLOB_BLOCK = 256 * 1024;
// Misses next to each other coalesce into one request, and sequential reads grow their read-ahead.
const URL_BLOCK = RANGE_BLOCK;

let source: DocSource | null = null;
let fileLen = 0;
let blockSize = BLOB_BLOCK;
let cache: BlockCache | null = null;
let fileAccess = 0;
let pendingPassword: string | undefined;
/** the password the document opened with, for reopening it after a trap */
let openedPassword: string | undefined;
/** form edits applied so far, replayed into a fresh PDFium */
const formLog: FormOp[] = [];
/** blocks other workers shared before this one had a cache */
const early: [number, Uint8Array][] = [];
let reader: FileReaderSync | null = null;
const SYNC_READ = typeof FileReaderSync === "function";
/** without FileReaderSync: the blob source, read whole before PDFium asks for blocks */
let blobCopy: { blob: Blob; bytes: Uint8Array | null; error?: string } | null = null;
/** the last block read that failed, cleared before each open */
let readFailure: string | null = null;
/** bytes in front of `%PDF-` that PDFium does not see (it looks for the header in the first KB only) */
let fileOffset = 0;
/** the whole file, shared before this worker opened: its length can differ from what the range reads assumed */
let wholeBlob: Blob | null = null;
/** blocks came from range reads: they may mix two versions of a file rewritten in place */
let rangeRead = false;
/** how long a lane whose bytes opened as a cut-off file waits for the first lane's fresh copy */
const REFETCH_WAIT_MS = 30_000;
let wholeWaiter: ((blob: Blob | null) => void) | null = null;

/** The whole file once another lane shares it (null after `ms`). */
function nextWhole(ms: number): Promise<Blob | null> {
	return new Promise((resolve) => {
		const timer = setTimeout(() => done(null), ms);
		const done = (blob: Blob | null) => {
			clearTimeout(timer);
			wholeWaiter = null;
			resolve(blob);
		};
		wholeWaiter = done;
	});
}

const heapStats = () => {
	const wasmBytes = heap().length;
	const cacheBytes = cache?.bytes ?? 0;
	if (!reportedBloat && wasmBytes > WASM_CACHE_LOW_BYTES) {
		reportedBloat = true;
		self.postMessage({ t: "bloated" });
	}
	return { heap: wasmBytes + cacheBytes, wasmBytes, cacheBytes, openPages: [...pages.keys()].reverse() };
};

function fetchBlock(start: number, end: number): Uint8Array {
	const src = source!;
	if (src.kind === "blob") {
		if (!SYNC_READ) {
			if (blobCopy?.blob !== src.blob || !blobCopy.bytes) throw new Error(`cannot read the file in this worker${blobCopy?.error ? `: ${blobCopy.error}` : ""}`);
			return blobCopy.bytes.slice(start, end);
		}
		reader ??= new FileReaderSync();
		return new Uint8Array(reader.readAsArrayBuffer(src.blob.slice(start, end)));
	}
	const xhr = retryingSync(() => rangeRequest(src, start, end));
	const buf = xhr.response as ArrayBuffer | null;
	const verdict = blockVerdict(xhr.status, buf?.byteLength ?? 0, start, end, fileLen);
	if (verdict === "ok") return new Uint8Array(buf!);
	if (verdict === "full" && buf) {
		// The server ignored the range and sent everything: read from that from now on.
		source = { kind: "blob", blob: new Blob([buf]) };
		if (!SYNC_READ) blobCopy = { blob: source.blob, bytes: new Uint8Array(buf) };
		blockSize = BLOB_BLOCK;
		early.length = 0;
		newCache();
		return new Uint8Array(buf, start, end - start).slice();
	}
	throw new Error(`range request ${start}-${end - 1} failed (HTTP ${xhr.status})`);
}

function rangeRequest(src: Extract<DocSource, { kind: "url" }>, start: number, end: number): XMLHttpRequest {
	const xhr = new XMLHttpRequest();
	xhr.open("GET", src.url, false);
	xhr.withCredentials = src.credentials === "include";
	xhr.responseType = "arraybuffer";
	xhr.setRequestHeader("Range", `bytes=${start}-${end - 1}`);
	try {
		xhr.send();
	} catch {}
	return xhr;
}

/** int GetBlock(void* param, unsigned long position, unsigned char* buf, unsigned long size) */
function getBlock(_param: number, position: number, buf: number, size: number): number {
	try {
		return cache!.read(fileOffset + (position >>> 0), size >>> 0, heap(), buf) ? 1 : 0;
	} catch (err) {
		readFailure = String((err as Error)?.message ?? err);
		console.error(`lector-engine: ${readFailure}`);
		return 0;
	}
}

function ensureFileAccess() {
	if (!fileAccess) {
		// FPDF_FILEACCESS { unsigned long m_FileLen; GetBlock* m_GetBlock; void* m_Param; }
		const fn = (P.pdfium as unknown as { addFunction: (f: (...a: number[]) => number, sig: string) => number }).addFunction(getBlock, "iiiii");
		fileAccess = P.pdfium.wasmExports.malloc(12);
		const view = new Uint32Array(heap().buffer, fileAccess, 3);
		view[1] = fn;
		view[2] = 0;
	}
	new Uint32Array(heap().buffer, fileAccess, 1)[0] = fileLen - fileOffset;
}

const share = (start: number, data: Uint8Array, owned = false) => {
	if (source?.kind !== "url") return;
	const buf = owned ? data : data.slice();
	self.postMessage({ t: "block", start, data: buf }, [buf.buffer]);
};

const BLOB_CACHE_MAX = 4 * 1024 * 1024;
let urlCacheBaseMax = URL_CACHE_MAX;

function newCache() {
	const isBlob = source?.kind === "blob";
	const max = isBlob ? BLOB_CACHE_MAX : rangeCacheLimit(P ? heap().length : 0, 1, urlCacheBaseMax);
	const granule = isBlob ? BLOB_BLOCK : RANGE_GRANULE;
	const maxRun = Math.max(1, RANGE_MAX_RUN / (isBlob ? BLOB_BLOCK : URL_BLOCK));
	cache = new BlockCache(fileLen, { size: () => blockSize, fetch: fetchBlock }, { max, onFetched: isBlob ? undefined : share, granule, maxRun });
}

/** Reads a blob source whole where GetBlock cannot read it synchronously; a failed read surfaces as the open's fetch error. */
async function readBlobWhole() {
	if (SYNC_READ || source?.kind !== "blob" || blobCopy?.blob === source.blob) return;
	const { blob } = source;
	try {
		blobCopy = { blob, bytes: new Uint8Array(await blob.arrayBuffer()) };
	} catch (err) {
		blobCopy = { blob, bytes: null, error: String((err as Error)?.message ?? err) };
	}
}

/** The whole file in one response: one version of it, whatever happens to the object meanwhile. A string says why it did not arrive. */
async function downloadWhole(src: { url: string; credentials?: RequestCredentials }): Promise<Blob | string> {
	try {
		const res = await fetch(src.url, { credentials: src.credentials ?? "same-origin", cache: "no-store" });
		if (res.status !== 200) return `HTTP ${res.status}`;
		const blob = await res.blob();
		return bodyComplete(blob.size, res.headers.get("Content-Length"), res.headers.get("Content-Encoding")) ? blob : "the download was cut off";
	} catch (err) {
		return String((err as Error)?.message ?? err);
	}
}

function initForm() {
	if (P.FPDF_GetFormType(doc) === FORMTYPE_NONE) return;
	const info = P.PDFiumExt_OpenFormFillInfo();
	form = P.PDFiumExt_InitFormFillEnvironment(doc, info);
	// No blue field tint: pages look as they print.
	if (form) P.FPDF_SetFormFieldHighlightAlpha(form, 0);
}

type OpenFailure = { code: ErrorCode | "trap"; message: string; detail?: LoadFailureDetail; trap?: TrapKind };
type OpenResult = { pageCount: number; sizes: SizeEntry[]; info: DocumentInfo; sizesMs: number };

/** One open from the source as it is. A trap leaves this PDFium unusable: only a fresh instance may run after it. */
function attemptOpen(password: string | undefined): OpenResult | OpenFailure {
	ensureFileAccess();
	readFailure = null;
	pageSizes.length = 0;
	try {
		op = "FPDF_LoadCustomDocument";
		doc = P.FPDF_LoadCustomDocument(fileAccess, password ?? "");
		if (!doc) {
			const err = P.FPDF_GetLastError();
			const code = openErrorCode(err, readFailure !== null);
			const message =
				code === "password"
					? password
						? "Incorrect password: PDFium could not decrypt the document."
						: "The document is password-protected."
					: code === "fetch"
						? `Could not read the document: ${readFailure}`
						: `PDFium could not open the document (${code === "unknown" ? `error ${err}` : code})`;
			return { code, message, detail: loadFailureDetail(err) };
		}
		op = "open";
		initForm();
		pageCount = P.FPDF_GetPageCount(doc);
		// Sizes come from the page tree without parsing page content.
		const st0 = performance.now();
		const sizes: SizeEntry[] = [];
		for (const i of hintedPages()) {
			const { w, h } = sizeOf(i);
			sizes.push([i, w, h]);
		}
		const sizesMs = performance.now() - st0;
		return { pageCount, sizes, info: readInfo(password), sizesMs };
	} catch (err) {
		const kind = trapKind(err) ?? (isOutOfMemory(err) ? "oom" : null);
		if (!kind) throw err;
		self.postMessage({ t: "trapped" });
		doc = 0;
		form = 0;
		return { code: "trap", trap: kind, message: `lector-engine: PDFium ${kind} in ${op} while opening the document: ${String((err as Error)?.message ?? err)}` };
	}
}

/** An open that also looks past PDFium's 1KB header window for a `%PDF-` with something in front of it. */
function tryOpen(password: string | undefined): OpenResult | OpenFailure {
	const first = attemptOpen(password);
	if (!("code" in first) || first.code !== "parse" || fileOffset) return first;
	const head = new Uint8Array(Math.min(fileLen, HEADER_SCAN_BYTES));
	let at = -1;
	try {
		if (cache!.read(0, head.length, head, 0)) at = headerOffset(head);
	} catch {}
	if (at < PDFIUM_HEADER_WINDOW) return first;
	fileOffset = at;
	const shifted = attemptOpen(password);
	if (!("code" in shifted)) return shifted;
	fileOffset = 0;
	return shifted.code === "trap" ? shifted : first;
}

/** Gets ready to open once more: from the whole file (range reads failed, or the bytes stop short of the file), and with a fresh PDFium after a trap. False when there is nothing new to try. */
async function startOver(failure: OpenFailure): Promise<boolean> {
	const cutOff = looksCutOff(failure.detail);
	if (!reopenWorthIt(failure.code, rangeRead, cutOff)) return false;
	// The bytes that would settle it never arrived: not evidence of a broken file.
	const download = async (src: { url: string; credentials?: RequestCredentials }) => {
		const got = await downloadWhole(src);
		if (typeof got !== "string") return got;
		if (failure.code !== "trap") {
			failure.code = "fetch";
			failure.message = `Could not read the document: ${got}`;
		}
		return null;
	};
	let fresh = false;
	if (cutOff && !rangeRead && source?.kind === "blob" && source.url) {
		// the first lane downloads; the others open from the copy it shares
		const { url, credentials } = source;
		const shared = wholeBlob;
		const blob = shared ?? (sizeHint ? await download({ url, credentials }) : await nextWhole(REFETCH_WAIT_MS));
		// the same length again is the file as stored: reopening it would fail the same way
		if (blob && blob.size !== fileLen) {
			source = { kind: "blob", blob, url, credentials };
			fileLen = blob.size;
			newCache();
			fresh = true;
			if (!shared && sizeHint) self.postMessage({ t: "whole", blob });
		}
	} else if (rangeRead && source) {
		rangeRead = false;
		const shared = source.kind === "blob" ? source.blob : wholeBlob;
		const blob = shared ?? (source.kind === "url" ? await download(source) : null);
		if (blob) {
			source = { kind: "blob", blob };
			fileLen = blob.size;
			blockSize = BLOB_BLOCK;
			newCache();
			fresh = true;
			// the viewer and the other workers read this copy from now on
			if (!shared) self.postMessage({ t: "whole", blob });
		} else rangeRead = source.kind === "url"; // back online, the download is worth another try
	}
	if (fresh) await readBlobWhole();
	fileOffset = 0;
	if (failure.code === "trap") {
		fileAccess = 0;
		sizeBuf = 0;
		destBuf = 0;
		pause = 0;
		failedAssets.clear();
		try {
			P = await loadPdfium(wasmUrl, wasmModule, pdfiumJsUrl, undefined, undefined, modernWasm);
			initPdfiumInstance(P, modernWasm);
		} catch (err) {
			console.error(err);
			if (isOutOfMemory(err)) failure.trap = "oom";
			return false;
		}
		return true;
	}
	return fresh;
}

const EAGER_BASE_MAX = 1024;
type EagerJob = { t: "eager"; page: number; scale: number; w: number; h: number; bake?: { gamma: number; tone: number[] | null }; bakeTag: string };
let eagerConfig: Extract<ToRaster, { t: "init" }>["eagerTile"];
let enqueueEager: ((job: EagerJob) => void) | null = null;

async function renderEagerTile(job: EagerJob) {
	const t0 = performance.now();
	const size = sizeOf(job.page);
	const { w, h, scale } = job;
	const pw = Math.round(size.w * scale);
	const ph = Math.round(size.h * scale);
	const wasmBefore = heap().length;
	const page = loadPage(job.page);
	const held = pinned.has(job.page);
	pinned.add(job.page);
	let bmp = P.FPDFBitmap_Create(w, h, 1);
	let notes = noteIcons.get(job.page);
	if (!notes) noteIcons.set(job.page, (notes = noteIconIndices(P, page)));
	let showNotes = notes.length ? hideNoteIcons(P, page, notes) : null;
	let trapped = false;
	let noted = false;
	const finishMemory = () => {
		if (noted) return;
		noted = true;
		noteRenderMemory(job.page, wasmBefore);
	};
	try {
		if (!bmp) throw new PixelMemoryError(`PDFium could not allocate a ${w}x${h} bitmap`);
		P.FPDFBitmap_FillRect(bmp, 0, 0, w, h, 0xffffffff);
		sliceEnd = performance.now() + SLICE_MS;
		op = "FPDF_RenderPageBitmap";
		let status = P.FPDF_RenderPageBitmap_Start(bmp, page, 0, 0, pw, ph, 0, FPDF_ANNOT | FPDF_REVERSE_BYTE_ORDER, pauseStruct());
		while (status === FPDF_RENDER_TOBECONTINUED) {
			await yieldToEvents();
			if (cancelled || runEpoch !== activeEpoch) break;
			sliceEnd = performance.now() + SLICE_MS;
			status = P.FPDF_RenderPage_Continue(page, pause);
		}
		P.FPDF_RenderPage_Close(page);
		if (cancelled || runEpoch !== activeEpoch) return;
		if (status !== FPDF_RENDER_DONE) {
			finishMemory();
			send({ t: "eager-tile", page: job.page, scale, w, h, bakeTag: job.bakeTag, failed: true, ms: performance.now() - t0, ...heapStats() });
			return;
		}
		op = "FPDF_FFLDraw";
		if (form) P.FPDF_FFLDraw(form, bmp, page, 0, 0, pw, ph, 0, FPDF_ANNOT | FPDF_REVERSE_BYTE_ORDER);
		op = "readPixels";
		const buf = readPixels(P.FPDFBitmap_GetBuffer(bmp), P.FPDFBitmap_GetStride(bmp), w, h, w, h, 1);
		showNotes?.();
		showNotes = null;
		P.FPDFBitmap_Destroy(bmp);
		bmp = 0;
		if (job.bake) {
			const boxes: number[] = [];
			if (job.bake.tone) {
				op = "readImages";
				const images = pageImages(page, job.page);
				for (let i = 0; i < images.length; i += 4) boxes.push(images[i]! * scale, images[i + 1]! * scale, images[i + 2]! * scale, images[i + 3]! * scale);
			}
			const px = new Uint8ClampedArray(buf);
			bakePixels(px, w, h, job.bake.gamma, job.bake.tone, boxes);
			const bitmap = typeof createImageBitmap === "function" && typeof ImageData !== "undefined" ? await createImageBitmap(new ImageData(px, w, h)).catch(() => null) : null;
			if (runEpoch !== activeEpoch) {
				bitmap?.close();
				return;
			}
			finishMemory();
			if (bitmap) {
				send({ t: "eager-tile", page: job.page, scale, w, h, bitmap, baked: true, bakeTag: job.bakeTag, ...(tileDegraded() && { degraded: true }), ms: performance.now() - t0, ...heapStats() }, [bitmap]);
				return;
			}
			send({ t: "eager-tile", page: job.page, scale, w, h, buf, baked: true, bakeTag: job.bakeTag, ...(tileDegraded() && { degraded: true }), ms: performance.now() - t0, ...heapStats() }, [buf]);
			return;
		}
		finishMemory();
		send({ t: "eager-tile", page: job.page, scale, w, h, buf, bakeTag: job.bakeTag, ...(tileDegraded() && { degraded: true }), ms: performance.now() - t0, ...heapStats() }, [buf]);
	} catch (err) {
		trapped = !!trapKind(err);
		throw err;
	} finally {
		if (!held) pinned.delete(job.page);
		if (!trapped) {
			showNotes?.();
			if (bmp) P.FPDFBitmap_Destroy(bmp);
			if (runEpoch === activeEpoch) finishMemory();
		}
	}
}

async function loadDocument(password: string | undefined, waitedOnline = false) {
	const t0 = performance.now();
	let result = tryOpen(password);
	if ("code" in result && (await startOver(result))) result = tryOpen(password);
	if ("code" in result) {
		const { code, message, detail, trap } = result;
		if (code === "fetch" && !waitedOnline && navigator.onLine === false) {
			void untilOnline(ONLINE_WAIT_MS).then(() => {
				if (!doc) void loadDocument(password, true);
			});
			return;
		}
		send({ t: "error", message, code: code === "trap" ? "wasm-trap" : code, phase: "document-load", detail, ...(trap && { trap }) });
		return;
	}
	if (runEpoch !== activeEpoch) return;
	openedPassword = password;
	let eager: { page: number; scale: number; w: number; h: number; baked: boolean; bakeTag: string } | undefined;
	if (result.pageCount > 0 && eagerConfig && enqueueEager) {
		let ep: number;
		if (eagerConfig.view) {
			const known: ({ w: number; h: number } | null)[] = new Array(result.pageCount).fill(null);
			for (const [i, w, h] of result.sizes) if (i >= 0 && i < result.pageCount) known[i] = { w, h };
			ep = resolveInitialPage(estimateSizes(known).sizes, eagerConfig.view);
		} else {
			ep = Math.max(0, Math.min(result.pageCount - 1, Math.floor(eagerConfig.page) || 0));
		}
		const s = sizeOf(ep);
		if (!result.sizes.some(([i]) => i === ep) && s.w > 0 && s.h > 0) result.sizes.push([ep, s.w, s.h]);
		if (Number.isFinite(s.w) && Number.isFinite(s.h) && s.w > 0 && s.h > 0) {
			const scale = 2 ** Math.floor(Math.log2(EAGER_BASE_MAX / Math.max(s.w, s.h)));
			const w = Math.max(1, Math.round(s.w * scale));
			const h = Math.max(1, Math.round(s.h * scale));
			eager = { page: ep, scale, w, h, baked: !!eagerConfig.bake, bakeTag: eagerConfig.bakeTag ?? "" };
		}
	}
	const stats = heapStats();
	send({ t: "opened", pageCount: result.pageCount, sizes: result.sizes, info: result.info, ...(eager && { eager }), wasmMs, wasmShared, openMs: performance.now() - t0, sizesMs: result.sizesMs, ...stats });
	// The main thread starts the other workers now, so they parse from the blocks this one shared.
	self.postMessage({ t: "opened", wasmBytes: stats.wasmBytes, hasForm: !!form });
	if (eager && enqueueEager) enqueueEager({ t: "eager", page: eager.page, scale: eager.scale, w: eager.w, h: eager.h, bake: eagerConfig?.bake, bakeTag: eager.bakeTag });
}

/** Drops every handle into the trapped instance, starts a fresh PDFium and reopens the document with its form edits. */
async function recover(): Promise<boolean> {
	doc = 0;
	form = 0;
	formCtx = null;
	pause = 0;
	fileAccess = 0;
	sizeBuf = 0;
	destBuf = 0;
	rendering = 0;
	cancelled = false;
	pages.clear();
	pinned.clear();
	heavyPages.clear();
	transforms.clear();
	inverses.clear();
	noteIcons.clear();
	imageBoxes.clear();
	failedAssets.clear();
	try {
		P = await loadPdfium(wasmUrl, wasmModule, pdfiumJsUrl, undefined, undefined, modernWasm);
		initPdfiumInstance(P, modernWasm);
		ensureFileAccess();
		doc = P.FPDF_LoadCustomDocument(fileAccess, openedPassword ?? "");
		if (!doc) return false;
		initForm();
		const ctx = formContext();
		if (ctx) for (const edit of formLog) applyFormOp(ctx, edit, false);
		return true;
	} catch (err) {
		console.error(err);
		return false;
	}
}

function hintedPages(): number[] {
	return hintedPageIndices(sizeHint, pageCount, rangeRead);
}

function readSizes(msg: Extract<ToRaster, { t: "sizes" }>) {
	const t0 = performance.now();
	const sizes: SizeEntry[] = [];
	for (const i of msg.pages) {
		if (i < 0 || i >= pageCount) continue;
		const { w, h } = sizeOf(i);
		sizes.push([i, w, h]);
		if (performance.now() - t0 > SIZES_SLICE_MS) break;
	}
	send({ t: "sizes", id: msg.id, sizes, ...heapStats() });
}

function readInfo(password: string | undefined): DocumentInfo {
	const meta = (tag: string) => readString((b, l) => P.FPDF_GetMetaText(doc, tag, b, l), true).trim() || undefined;
	const ver = P.pdfium.wasmExports.malloc(4);
	const pdfVersion = P.FPDF_GetFileVersion(doc, ver) ? new Int32Array(heap().buffer, ver, 1)[0] : undefined;
	P.pdfium.wasmExports.free(ver);
	return {
		pageCount,
		title: meta("Title"),
		author: meta("Author"),
		subject: meta("Subject"),
		keywords: meta("Keywords"),
		creator: meta("Creator"),
		producer: meta("Producer"),
		creationDate: meta("CreationDate"),
		modDate: meta("ModDate"),
		pdfVersion,
		encrypted: P.FPDF_GetSecurityHandlerRevision(doc) !== -1 || !!password,
		hasForm: !!form,
	};
}

/**
 * Compiles the wasm while it downloads (compileStreaming), falling back to
 * a buffered compile when the server sends another Content-Type.
 */
const WASM_FETCH_ATTEMPTS = 4;

class RetryableHttpError extends Error {}

function wasmFetchUrl(url: string, attempt: number): string {
	if (attempt === 0) return url;
	try {
		return retryUrl(new URL(url), attempt).href;
	} catch {
		return `${url}${url.includes("?") ? "&" : "?"}lector-retry=${attempt}-${Date.now().toString(36)}`;
	}
}

interface WasmFetchBudget {
	onlineWaitMs: number;
	attemptsLeft: number;
}

interface WasmFetchOptions {
	signal?: AbortSignal;
	budget?: WasmFetchBudget;
}

/**
 * Download and compile pdfium.wasm, retrying the whole attempt when the network
 * drops (headers or body: a TypeError) or the server returns a retryable status
 * (408/429/5xx). Shares one offline wait budget across tries, aborts promptly on
 * worker reset, and cache-busts retry URLs with `no-store`. A 4xx, compile error,
 * or running out of memory fails at once.
 */
async function instantiatePdfium(
	wasmUrl: string,
	imports: WebAssembly.Imports,
	compiled?: WebAssembly.Module,
	fetchOpts: WasmFetchOptions = {},
): Promise<WebAssembly.WebAssemblyInstantiatedSource> {
	const instantiate = async (module: WebAssembly.Module) => {
		const instance = await instantiateMaybeSplit(module, imports, loadColdModule, () => {
			failedAssets.add(COLD_MODULE);
			instanceHasAssetFailure = true;
		});
		return { module, instance };
	};
	if (compiled) {
		try {
			const source = await instantiate(compiled);
			sharedModuleUsed = true;
			return source;
		} catch (err) {
			// out of memory will not improve by compiling again (Firefox can throw a bare string, not RangeError)
			if (isOutOfMemory(err)) throw err;
		}
	}
	const budget = fetchOpts.budget ?? { onlineWaitMs: ONLINE_WAIT_MS, attemptsLeft: WASM_FETCH_ATTEMPTS };
	if (budget.attemptsLeft <= 0) throw new TypeError("Failed to fetch");
	if (fetchOpts.signal?.aborted) throw fetchOpts.signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
	const isRetryable = (err: unknown) => isNetworkError(err) || err instanceof RetryableHttpError;
	const isOnline = () => typeof navigator === "undefined" || navigator.onLine !== false;
	const connectivity = {
		online: isOnline,
		events: typeof (globalThis as Partial<EventTarget>).addEventListener === "function" ? (globalThis as unknown as EventTarget) : null,
	};
	for (let attempt = 0; ; attempt++) {
		// Always run the first fetch immediately regardless of navigator.onLine so an HTTP cache or service worker hit answers without an offline stall.
		if (attempt > 0 && budget.onlineWaitMs > 0 && !isOnline()) {
			const t0 = Date.now();
			const remaining = budget.onlineWaitMs;
			try {
				const back = await untilOnline(remaining, fetchOpts.signal, connectivity);
				budget.onlineWaitMs = back ? Math.max(0, remaining - (Date.now() - t0)) : 0;
			} catch (err) {
				budget.onlineWaitMs = isOnline() ? Math.max(0, remaining - (Date.now() - t0)) : 0;
				throw err;
			}
		}
		if (fetchOpts.signal?.aborted) throw fetchOpts.signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
		budget.attemptsLeft = Math.max(0, budget.attemptsLeft - 1);
		try {
			const res = await fetch(wasmFetchUrl(wasmUrl, attempt), {
				credentials: "same-origin",
				...(attempt > 0 && { cache: "no-store" as const }),
				...(fetchOpts.signal && { signal: fetchOpts.signal }),
			});
			if (!res.ok) throw retryableStatus(res.status) ? new RetryableHttpError(`HTTP ${res.status}`) : new Error(`HTTP ${res.status}`);
			if (memoryCap) {
				const { source, cap } = await instantiateCappedWasm(new Uint8Array(await res.arrayBuffer()), imports, memoryCap, async (bytes) =>
					instantiate(await WebAssembly.compile(bytes)),
				);
				memoryCap = cap;
				return source;
			}
			const streaming = typeof WebAssembly.compileStreaming === "function" && res.headers.get("Content-Type")?.split(";")[0].trim() === "application/wasm";
			const module = streaming ? await WebAssembly.compileStreaming(res) : await WebAssembly.compile(await res.arrayBuffer());
			return await instantiate(module);
		} catch (err) {
			if (fetchOpts.signal?.aborted || budget.attemptsLeft <= 0 || !isRetryable(err)) throw err;
		}
		// Back off exponentially when online (or once the offline wait budget is spent); when offline with budget remaining, enter untilOnline immediately.
		if (isOnline() || budget.onlineWaitMs <= 0) await wait(backoffMs(attempt + 1), fetchOpts.signal);
	}
}

let wasmUrl = "";
/** wasm pages PDFium's memory may grow to, below what the binary declares (`lowMemory` workers) */
let memoryCap = 0;
/** 1GB starting ceiling for `lowMemory` workers; `instantiateCappedWasm` steps down on OOM */
const LOW_MEMORY_PAGES = LOW_MEMORY_CAPS[0]!;
/** the compiled module, so a fresh instance after a trap needs no download */
let wasmModule: WebAssembly.Module | undefined;
let wasmMs: number | undefined;
let wasmShared = false;
let sharedModuleUsed = false;
/** aborts any in-flight pdfium.wasm download or offline wait immediately on worker reset */
let wasmFetchAbort: AbortController | null = null;

function newWasmFetchSignal(): AbortSignal {
	wasmFetchAbort?.abort();
	wasmFetchAbort = new AbortController();
	return wasmFetchAbort.signal;
}

/** set where WebAssembly is off (or after a lowMemory worker falls back on OOM): PDFium runs from this plain-JS build */
let pdfiumJsUrl: string | undefined;
/** true when `wasmUrl` points at `pdfium-modern.wasm` (EH + SIMD128 + lazy code, CJK and font assets) */
let modernWasm = false;
/** base URL or per-asset URL map for the cold module, CJK CMaps and secondary fallback fonts */
let pdfiumAssets: PdfiumAssets | undefined;
/** worker-local cache of fetched lazy asset bytes, keyed by resolved URL */
const assetBytesCache = new Map<string, Uint8Array<ArrayBuffer>>();
const coldModuleCache = new Map<string, WebAssembly.Module>();
const COLD_MODULE = "pdfium-modern-cold";
/** lazy asset keys that failed in this WASM instance (if non-empty, renders are marked `degraded` so persistent TileCache skips them and `reset` drops the instance instead of recycling poisoned native CMap/font state) */
const failedAssets = new Set<string>();
let instanceHasAssetFailure = false;
/** true when a `modernWasm` worker fell back to legacy `pdfium.asm.js` after OOM (marks tiles `degraded` so they are never written into `modern:` TileCache keys) */
let fellBackFromModern = false;

const tileDegraded = () => failedAssets.size > 0 || fellBackFromModern;

const CMAP_ASSET_NAMES: Record<number, string> = {
	1: "cmap-gb1",
	2: "cmap-cns1",
	3: "cmap-japan1",
	4: "cmap-korea1",
};

function defaultPdfiumAssets(url: string): string | undefined {
	try {
		return new URL("pdfium-assets/", url).href;
	} catch {
		return undefined;
	}
}

function resolveAssetUrl(key: string): string | null {
	if (!pdfiumAssets) return null;
	if (typeof pdfiumAssets === "string") {
		const base = pdfiumAssets.endsWith("/") ? pdfiumAssets : `${pdfiumAssets}/`;
		return `${base}${key}.bin`;
	}
	// Pre-split maps may specify only fonts and CMaps.
	if (key === COLD_MODULE && !pdfiumAssets[key]) {
		const base = defaultPdfiumAssets(wasmUrl);
		return base ? `${base}${key}.bin` : null;
	}
	return pdfiumAssets[key] ?? null;
}

let crc32Table: Uint32Array | null = null;

function crc32Bytes(bytes: Uint8Array): number {
	if (!crc32Table) {
		crc32Table = new Uint32Array(256);
		for (let n = 0; n < 256; n++) {
			let c = n;
			for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
			crc32Table[n] = c >>> 0;
		}
	}
	let c = 0xffffffff;
	for (let i = 0; i < bytes.length; i++) c = crc32Table[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
	return (c ^ 0xffffffff) >>> 0;
}

function isValidLazyAsset(key: string, bytes: Uint8Array): boolean {
	const expected = ASSET_INTEGRITY[key];
	if (!expected) return false;
	return bytes.byteLength === expected[0] && crc32Bytes(bytes) === expected[1];
}

function fetchLazyAssetSync(key: string): Uint8Array<ArrayBuffer> | null {
	const url = resolveAssetUrl(key);
	if (!url) return null;
	const cacheKey = `${key}\0${url}`;
	const cached = assetBytesCache.get(cacheKey);
	if (cached) return cached;
	const xhr = retryingSync(() => {
		const req = new XMLHttpRequest();
		req.open("GET", url, false);
		req.responseType = "arraybuffer";
		try {
			req.send();
		} catch {}
		return req;
	});
	const buf = xhr.status >= 200 && xhr.status < 300 ? (xhr.response as ArrayBuffer | null) : null;
	if (!buf || buf.byteLength === 0) return null;
	const bytes = new Uint8Array(buf);
	// Verify exact byte length + CRC32 before caching or registering in WASM so truncated,
	// bit-flipped, zero-header, misrouted, or SPA-HTML 200-OK payloads never poison the worker or TileCache.
	if (!isValidLazyAsset(key, bytes)) return null;
	assetBytesCache.set(cacheKey, bytes);
	return bytes;
}

function loadColdModule(): WebAssembly.Module {
	const url = resolveAssetUrl(COLD_MODULE);
	if (!url) throw new Error("Missing PDFium cold module URL");
	const cached = coldModuleCache.get(url);
	if (cached) return cached;
	const bytes = fetchLazyAssetSync(COLD_MODULE);
	if (!bytes) throw new Error("Missing or corrupt PDFium cold module");
	assetBytesCache.delete(`${COLD_MODULE}\0${url}`);
	const module = new WebAssembly.Module(bytes);
	coldModuleCache.set(url, module);
	return module;
}

function isModernPdfium(instance: Pdfium): instance is ModernPdfium {
	return typeof (instance as Partial<ModernPdfium>).AnaraExt_SetAssetLoader === "function";
}

function initPdfiumInstance(instance: Pdfium, modern: boolean): void {
	instanceHasAssetFailure = false;
	if (modern && isModernPdfium(instance)) {
		const em = instance.pdfium as unknown as {
			HEAPU8: Uint8Array;
			addFunction: (f: (...a: number[]) => number, sig: string) => number;
			wasmExports: { malloc: (n: number) => number; free: (p: number) => void };
		};
		const loaderPtr = em.addFunction((kind: number, id: number) => {
			const key = kind === 1 ? `font-${id}` : kind === 2 ? CMAP_ASSET_NAMES[id] : undefined;
			if (!key || failedAssets.has(key)) return 0;
			const recordFailure = () => {
				failedAssets.add(key);
				instanceHasAssetFailure = true;
			};
			try {
				const bytes = fetchLazyAssetSync(key);
				if (!bytes) {
					recordFailure();
					return 0;
				}
				const ptr = em.wasmExports.malloc(bytes.byteLength);
				if (!ptr) {
					recordFailure();
					return 0;
				}
				try {
					em.HEAPU8.set(bytes, ptr);
					if (kind === 1) {
						instance.AnaraExt_RegisterFont(id, ptr, bytes.byteLength);
						return 1;
					}
					const ok = instance.AnaraExt_RegisterCMapPack(id, ptr, bytes.byteLength);
					if (!ok) {
						const url = resolveAssetUrl(key);
						if (url) assetBytesCache.delete(`${key}\0${url}`);
						recordFailure();
					}
					return ok;
				} finally {
					em.wasmExports.free(ptr);
				}
			} catch (error) {
				if (error instanceof ColdWasmModuleError || isOutOfMemory(error)) throw error;
				recordFailure();
				return 0;
			}
		}, "iii");
		instance.AnaraExt_SetAssetLoader(loaderPtr);
	}
	instance.PDFiumExt_Init();
}

interface WarmedPdfium {
	wasmUrl: string;
	pdfiumJsUrl: string | undefined;
	modernWasm: boolean;
	ready: Promise<Pdfium>;
	budget: WasmFetchBudget;
}
/** PDFium pre-instantiated during standby warmup before any document arrived */
let warmed: WarmedPdfium | null = null;

/** Exercise the first open and render while idle. Only the reusable worker
 * callbacks survive; the page and document never enter the viewer caches. */
function primeRenderer() {
	fileLen = WARMUP_PDF.length;
	cache = new BlockCache(fileLen, { size: () => fileLen, fetch: () => WARMUP_PDF });
	ensureFileAccess();
	const warmDoc = P.FPDF_LoadCustomDocument(fileAccess, "");
	if (!warmDoc) return;
	const page = P.FPDF_LoadPage(warmDoc, 0);
	const bitmap = page && P.FPDFBitmap_Create(64, 64, 1);
	if (bitmap) {
		P.FPDFBitmap_FillRect(bitmap, 0, 0, 64, 64, 0xffffffff);
		sliceEnd = Number.POSITIVE_INFINITY;
		P.FPDF_RenderPageBitmap_Start(bitmap, page, 0, 0, 64, 64, 0, FPDF_ANNOT | FPDF_REVERSE_BYTE_ORDER, pauseStruct());
		P.FPDF_RenderPage_Close(page);
		P.FPDFBitmap_Destroy(bitmap);
	}
	if (page) P.FPDF_ClosePage(page);
	P.FPDF_CloseDocument(warmDoc);
}

/** The JS build's exports stand in for a wasm instance; the glue only reads `exports`. */
async function instantiatePdfiumJs(url: string, imports: WebAssembly.Imports): Promise<WebAssembly.Instance> {
	// the glue builds its abort errors from WebAssembly.RuntimeError
	(globalThis as { WebAssembly?: unknown }).WebAssembly ??= { RuntimeError: class RuntimeError extends Error {} };
	const { asmFunc } = (await import(/* @vite-ignore */ url)) as { asmFunc: (imports: WebAssembly.Imports) => WebAssembly.Exports };
	return { exports: asmFunc(imports) } as WebAssembly.Instance;
}

function loadPdfium(
	wasmUrl: string,
	compiled?: WebAssembly.Module,
	jsUrl: string | undefined = pdfiumJsUrl,
	fetchOpts?: WasmFetchOptions,
	fallbackJsUrl?: string,
	useModern = modernWasm,
): Promise<Pdfium> {
	const initFn = !jsUrl && useModern ? initModern : init;
	const attempt = (loader: typeof init | typeof initModern, fallbackUrl?: string) =>
		new Promise<Pdfium>((resolve, reject) => {
			loader({
				instantiateWasm(imports: WebAssembly.Imports, receive: (instance: WebAssembly.Instance, module: WebAssembly.Module) => void) {
					(async () => {
						if (jsUrl) {
							receive(await instantiatePdfiumJs(jsUrl, imports), undefined as unknown as WebAssembly.Module);
							return;
						}
						try {
							const { instance, module } = await instantiatePdfium(wasmUrl, imports, compiled, fetchOpts);
							wasmModule = module;
							receive(instance, module);
						} catch (err) {
							if (memoryCap && fallbackUrl && !fetchOpts?.signal?.aborted && isOutOfMemory(err)) {
								pdfiumJsUrl = fallbackUrl;
								modernWasm = false;
								wasmModule = undefined;
								receive(await instantiatePdfiumJs(fallbackUrl, imports), undefined as unknown as WebAssembly.Module);
								return;
							}
							throw err;
						}
					})().catch(reject);
					return {};
				},
			}).then(resolve, reject);
		});
	// `pdfium.asm.js` is built from legacy pdfium.wasm (Emscripten 3), so an OOM fallback from
	// modern wasm must re-run with legacy `init` rather than feeding asm.js exports to `initModern`.
	if (!jsUrl && useModern && memoryCap && fallbackJsUrl) {
		return attempt(initModern, undefined).catch((err) => {
			if (!fetchOpts?.signal?.aborted && isOutOfMemory(err)) {
				pdfiumJsUrl = fallbackJsUrl;
				modernWasm = false;
				fellBackFromModern = true;
				wasmModule = undefined;
				return loadPdfium(wasmUrl, undefined, fallbackJsUrl, fetchOpts, undefined, false);
			}
			throw err;
		});
	}
	return attempt(initFn, fallbackJsUrl);
}

async function open(msg: Extract<ToRaster, { t: "init" }>, epoch: number) {
	if (epoch !== activeEpoch) {
		msg.port.close();
		return;
	}
	runEpoch = epoch;
	port = msg.port;
	eagerConfig = msg.eagerTile;
	// Jobs run one at a time; a tile render awaits between slices, so later messages queue behind it (a cancel does not).
	const queue: (ToRaster | EagerJob)[] = [];
	activeQueue = queue;
	let running = false;
	let opening = true;
	const runLoop = async () => {
		for (let m = queue.shift(); m && epoch === activeEpoch; m = queue.shift()) {
			op = m.t;
			try {
				if (m.t === "eager") await renderEagerTile(m);
				else if (m.t === "tile") await renderTile(m);
				else if (m.t === "text") extractText(m);
				else if (m.t === "images") extractImages(m);
				else if (m.t === "outline") send({ t: "outline", id: m.id, items: readOutline(0, 0) });
				else if (m.t === "annots") listAnnotations(m);
				else if (m.t === "figures") listFigures(m);
				else if (m.t === "sizes") readSizes(m);
				else if (m.t === "trim") trimWorkerMemory();
				else if (m.t === "unlock" && P && !doc && fileAccess) await loadDocument(m.password);
				else if (m.t === "form") formEdit(m);
				else if (m.t === "save") save(m.id);
			} catch (err) {
				const kind = trapKind(err);
				if (kind) self.postMessage({ t: "trapped" });
				if (epoch !== activeEpoch) break;
				const recovered = kind ? await recover() : true;
				if (m.t === "eager") {
					if (!kind || recovered) {
						send({ t: "eager-tile", page: m.page, scale: m.scale, w: m.w, h: m.h, bakeTag: m.bakeTag, failed: true, ms: 0, ...heapStats() });
						continue;
					}
				}
				if (m.t === "trim") {
					console.error(err);
					if (!kind || recovered) continue;
				}
				// A failed edit is not a failed job: the pool would blame whatever job this worker is running.
				if (m.t === "form" || m.t === "save") {
					console.error(err);
					if (m.t === "form" && m.report) send({ t: "form", seq: m.seq, changed: [], reset: false });
					else if (m.t === "save") send({ t: "saved", id: m.id, error: String((err as Error)?.message ?? err) });
					if (recovered) continue;
				}
				const id = m.t !== "save" && "id" in m ? m.id : undefined;
				const phase = m.t === "text" ? "text" : "render";
				const page = "page" in m && m.page >= 0 ? m.page : undefined;
				if (!kind) {
					send({ t: "error", message: String((err as Error)?.stack ?? err), code: "unknown", phase, id, page, ...(err instanceof PixelMemoryError && { trap: "oom" as const }) });
					continue;
				}
				const where = page === undefined ? "" : ` on page ${page + 1}`;
				const message = `lector-engine: PDFium ${kind}${where} in ${op}${recovered ? "" : " (could not restart it)"}: ${String((err as Error)?.message ?? err)}`;
				send({ t: "error", message, code: "wasm-trap", phase, id, page, op, recovered, trap: kind });
			}
		}
		running = false;
	};
	const run = () => {
		if (running) return;
		running = true;
		self.postMessage({ t: "busy", on: true });
		currentRun = runLoop().finally(() => {
			running = false;
			if (epoch === activeEpoch) self.postMessage({ t: "busy", on: false });
		});
	};
	enqueueEager = (job) => {
		if (epoch !== activeEpoch) return;
		queue.unshift(job);
		void run();
	};
	port.onmessage = (ev: MessageEvent<ToRaster | null>) => {
		const m = ev.data;
		if (!m || typeof m !== "object" || epoch !== activeEpoch) return;
		if (m.t === "cancel") {
			if (m.id === rendering) cancelled = true;
			else {
				const idx = queue.findIndex((q) => q.t === "tile" && q.id === m.id);
				if (idx >= 0) {
					queue.splice(idx, 1);
					send({ t: "cancelled", id: m.id, ...heapStats() });
				}
			}
			return;
		}
		// Before the first open attempt starts (WASM load or async blob read), the password waits for loadDocument.
		if (m.t === "unlock" && (!P || opening)) {
			pendingPassword = m.password;
			return;
		}
		queue.push(m);
		void run();
	};
	wasmUrl = msg.wasmUrl;
	pdfiumJsUrl = msg.pdfiumJsUrl;
	modernWasm = !!msg.modernWasm && !msg.pdfiumJsUrl;
	fellBackFromModern = false;
	pdfiumAssets = modernWasm ? (msg.pdfiumAssets ?? defaultPdfiumAssets(msg.wasmUrl)) : undefined;
	failedAssets.clear();
	try {
		const t0 = performance.now();
		if (msg.lowMemory) memoryCap = LOW_MEMORY_PAGES;
		const prewarmed =
			warmed && !memoryCap && warmed.wasmUrl === msg.wasmUrl && warmed.pdfiumJsUrl === msg.pdfiumJsUrl && warmed.modernWasm === modernWasm ? warmed : null;
		warmed = null;
		if (prewarmed) {
			try {
				P = await prewarmed.ready;
			} catch (err) {
				if (epoch !== activeEpoch) return;
				const compiled = memoryCap ? undefined : msg.module;
				const online = typeof navigator === "undefined" || navigator.onLine !== false;
				if (!compiled && prewarmed.budget.attemptsLeft <= 0 && !online) throw err;
				const budget: WasmFetchBudget =
					prewarmed.budget.attemptsLeft > 0
						? prewarmed.budget
						: { onlineWaitMs: 0, attemptsLeft: online ? 1 : 0 };
				pause = fileAccess = sizeBuf = destBuf = 0;
				reportedBloat = false;
				P = await loadPdfium(
					msg.wasmUrl,
					compiled,
					msg.pdfiumJsUrl,
					{
						signal: newWasmFetchSignal(),
						budget,
					},
					undefined,
					modernWasm,
				);
				initPdfiumInstance(P, modernWasm);
			}
		} else {
			pause = fileAccess = sizeBuf = destBuf = 0;
			reportedBloat = false;
			P = await loadPdfium(
				msg.wasmUrl,
				memoryCap ? undefined : msg.module,
				msg.pdfiumJsUrl,
				{ signal: newWasmFetchSignal() },
				memoryCap ? msg.pdfiumFallbackJsUrl : undefined,
				modernWasm,
			);
			initPdfiumInstance(P, modernWasm);
		}
		if (epoch !== activeEpoch) return;
		wasmMs = performance.now() - t0;
		wasmShared = sharedModuleUsed;
	} catch (err) {
		send({ t: "error", message: `lector-engine: pdfium.wasm failed to load from ${msg.wasmUrl}: ${String((err as Error)?.message ?? err)}`, code: "wasm", phase: "engine-load", ...(isOutOfMemory(err) && { trap: "oom" as const }) });
		return;
	}
	source = msg.source;
	urlCacheBaseMax = msg.cacheMaxBytes ?? URL_CACHE_MAX;
	if (source.kind === "url" && wholeBlob && wholeBlob.size === source.length) {
		source = { kind: "blob", blob: wholeBlob };
	}
	sizeHint = msg.sizes;
	if (source.kind === "blob") {
		fileLen = source.blob.size;
		blockSize = BLOB_BLOCK;
	} else {
		fileLen = source.length;
		blockSize = URL_BLOCK;
	}
	// Blocks this worker downloads go to the other workers (through the main thread), so each byte crosses the network once.
	newCache();
	rangeRead = source.kind === "url";
	const earlyBlocks = early.splice(0);
	if (source.kind === "url") {
		// Seed mid-file resources first and head/tail/xref granules last so LRU eviction never drops opening metadata when seeds exceed urlCacheBaseMax.
		const allSeeds = [...(source.seeds ?? []), ...earlyBlocks];
		const hot: [number, Uint8Array][] = [];
		for (const entry of allSeeds) {
			const [start, data] = entry;
			if (start < 256 * 1024 || start + data.length >= fileLen - 1024 * 1024) hot.push(entry);
			else cache!.seed(start, data);
		}
		for (const [start, data] of hot) cache!.seed(start, data);
	}
	await readBlobWhole();
	if (epoch !== activeEpoch) return;
	opening = false;
	await loadDocument(pendingPassword ?? msg.password);
}

// Hosts may load this module through a wrapper (dynamic import from a blob
// loader), so announce readiness instead of assuming the first message lands.
self.postMessage({ t: "boot" });

self.onmessage = (ev: MessageEvent<ToRaster | null>) => {
	const m = ev.data;
	// extensions that wrap Worker post their own messages (null, strings) to every worker
	if (!m || typeof m !== "object") return;
	if (m.t === "reset") {
		activeEpoch++;
		parked = true;
		resetDepth++;
		cancelled = true;
		wasmFetchAbort?.abort();
		wasmFetchAbort = null;
		activeQueue.length = 0;
		// Clear pre-open buffers synchronously; while resetDepth > 0, post-init `source`/`block`
		// messages buffer into `wholeBlob`/`early` instead of hitting the old document's `source`/`cache`.
		early.length = 0;
		wholeBlob = null;
		if (port) {
			port.onmessage = null;
			port.close();
			port = undefined;
		}
		wholeWaiter?.(null);
		wholeWaiter = null;
		const token = m.token;
		lifecycle = lifecycle.then(async () => {
			try {
				await currentRun?.catch(() => {});
				if (P) {
					for (const [, p] of [...pages]) {
						if (form) P.FORM_OnBeforeClosePage(p, form);
						P.FPDF_ClosePage(p);
					}
					if (doc) P.FPDF_CloseDocument(doc);
				}
			} catch {
				// A WASM trap during close leaves PDFium corrupted; drop the instance so the next
				// `open()` creates a fresh module instead of rejecting `lifecycle` and hanging.
				P = undefined as unknown as Pdfium;
				warmed = null;
			}
			pages.clear();
			pinned.clear();
			heavyPages.clear();
			doc = pageCount = form = fileLen = fileOffset = rendering = 0;
			op = "";
			blockSize = BLOB_BLOCK;
			urlCacheBaseMax = URL_CACHE_MAX;
			pageSizes.length = formLog.length = 0;
			cache?.clear();
			formCtx = cache = source = readFailure = enqueueEager = blobCopy = null;
			transforms.clear();
			inverses.clear();
			noteIcons.clear();
			imageBoxes.clear();
			const hadAssetFailure = instanceHasAssetFailure;
			failedAssets.clear();
			instanceHasAssetFailure = false;
			fellBackFromModern = false;
			rangeRead = cancelled = false;
			pendingPassword = openedPassword = sizeHint = eagerConfig = undefined;
			if (hadAssetFailure) {
				// Native CPDF_FontGlobals caches failed CMap attempts (`attempted=true` + empty CPDF_CMap);
				// drop the poisoned WASM instance so the next document starts clean and retries the fetch.
				P = undefined as unknown as Pdfium;
				warmed = null;
			} else if (P && !memoryCap) {
				warmed = { wasmUrl, pdfiumJsUrl, modernWasm, ready: Promise.resolve(P), budget: { onlineWaitMs: ONLINE_WAIT_MS, attemptsLeft: WASM_FETCH_ATTEMPTS } };
			}
			resetDepth--;
			self.postMessage({ t: "reset-done", token });
		});
		return;
	}
	if (m.t === "init") {
		parked = false;
		const epoch = ++activeEpoch;
		lifecycle = lifecycle.then(() =>
			open(m, epoch).catch((err) => {
				const message = String((err as Error)?.stack ?? err);
				const { code, trap } = classifyOpenError(err);
				if (port && epoch === activeEpoch) send({ t: "error", message, code, phase: "document-load", ...(trap && { trap }) });
				else console.error(message);
			}),
		);
		return;
	}
	if (parked) return;
	if (m.t === "source") {
		if (resetDepth > 0 || !source) {
			wholeBlob = m.blob;
			early.length = 0;
			return;
		}
		// A fresh copy of a file whose bytes opened cut off: open from it.
		if (source?.kind === "blob") {
			if (!doc && m.blob.size !== fileLen) {
				wholeBlob = m.blob;
				wholeWaiter?.(m.blob);
			}
			return;
		}
		// The full file arrived: no more network round-trips. Switch cache to local-blob granules and cap (range reads go on where a Blob cannot be read synchronously).
		if (source?.kind !== "url") return;
		if (m.blob.size === fileLen && SYNC_READ) {
			source = { kind: "blob", blob: m.blob };
			blockSize = BLOB_BLOCK;
			early.length = 0;
			if (cache) newCache();
		} else if (!doc) wholeBlob = m.blob;
		return;
	}
	if (m.t === "block") {
		if (resetDepth > 0 || !cache) {
			if (!wholeBlob && (resetDepth > 0 || source?.kind !== "blob")) early.push([m.start, m.data]);
		} else if (source?.kind === "url") cache.seed(m.start, m.data);
		return;
	}
	if (m.t === "warmup") {
		if (port || warmed) return;
		const url = m.wasmUrl;
		const jsUrl = m.pdfiumJsUrl;
		const useModern = !!m.modernWasm && !jsUrl;
		wasmUrl = url;
		pdfiumJsUrl = jsUrl;
		modernWasm = useModern;
		pdfiumAssets = useModern ? (m.pdfiumAssets ?? defaultPdfiumAssets(url)) : undefined;
		const budget: WasmFetchBudget = { onlineWaitMs: ONLINE_WAIT_MS, attemptsLeft: WASM_FETCH_ATTEMPTS };
		const epoch = activeEpoch;
		const ready = loadPdfium(url, m.module, jsUrl, { signal: newWasmFetchSignal(), budget }, undefined, useModern).then((instance) => {
			initPdfiumInstance(instance, useModern);
			// A claim may have arrived while compiling, even before open attaches its port.
			if (!jsUrl && !port && epoch === activeEpoch && warmed?.ready === ready) {
				P = instance;
				try {
					primeRenderer();
				} catch {
					// Never reuse a possibly trapped instance. A later open can load normally.
					warmed = null;
					P = undefined as unknown as Pdfium;
					pause = fileAccess = 0;
					failedAssets.clear();
					instanceHasAssetFailure = false;
				} finally {
					fileLen = 0;
					cache = readFailure = null;
				}
			}
			return instance;
		});
		ready.catch(() => {});
		warmed = { wasmUrl: url, pdfiumJsUrl: jsUrl, modernWasm: useModern, ready, budget };
		return;
	}
};
