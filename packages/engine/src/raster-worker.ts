/// <reference lib="webworker" />
// One PDFium WASM instance per worker. Each worker owns its own copy of the
// document, so workers never share memory and need no cross-origin isolation.

import { hideNoteIcons, noteIconIndices, type PdfAnnotation, readAnnotations } from "./annotations";
import { BlockCache } from "./blocks";
import { type EditError, Editor } from "./edit";
import type { EditOp, EditOptions, RegisterFontOptions } from "./edit-types";
import { detectFigures, type PageFigure, readFigureLines, readFigureObjects } from "./figures";
import { applyFormOp, type FormContext, readWidgets, saveDocument } from "./form-fill";
import type { FormOp, FormWidget } from "./forms";
import { init, type Pdfium } from "./pdfium/pdfium.js";
import { bakePixels } from "./bake";
import { type BitmapView, mayBeStencilMask, paperVerdict } from "./scan-paper";
import { boxFor, destTopFromHeight, pageTransform, readCharBoxes, type Xf } from "./char-boxes";
import type { DocSource, DocumentInfo, ErrorCode, FromRaster, Link, LoadFailureDetail, OutlineItem, SizeEntry, SizeHint, ToRaster } from "./protocol";
import { blockVerdict, bodyComplete, HEADER_SCAN_BYTES, headerOffset, looksCutOff, openErrorCode, PDFIUM_HEADER_WINDOW, RANGE_BLOCK, RANGE_GRANULE, RANGE_MAX_RUN, reopenWorthIt } from "./range";
import { pageCacheLimit } from "./raster-pool";
import { ONLINE_WAIT_MS, retryingSync, untilOnline } from "./retry";
import { capWasmMemory, isOutOfMemory, trapKind } from "./wasm-trap";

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
let port: MessagePort;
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

function loadPage(index: number): number {
	const hit = pages.get(index);
	if (hit) {
		pages.delete(index);
		pages.set(index, hit);
		return hit;
	}
	// Close oldest unpinned pages before loading a new one so PDFium can reuse freed WASM memory instead of growing the heap.
	trimPages(1);
	const wasmBefore = heap().length;
	const prev = op;
	op = "FPDF_LoadPage";
	const page = P.FPDF_LoadPage(doc, index);
	if (form) P.FORM_OnAfterLoadPage(page, form);
	op = prev;
	pages.set(index, page);
	const grown = heap().length - wasmBefore;
	trimPages(0, grown >= HEAVY_PAGE_GROWTH_BYTES ? 1 : undefined, index);
	return page;
}

/** Maximum edited pages kept pinned in memory for instant inverse undo; beyond this, older pages flush and evict cleanly. */
const MAX_EDITED_PINNED = 16;

function trimPages(reserve = 0, maxPages?: number, keepIndex?: number) {
	const editedPinned = Math.min(editor?.edited.size ?? 0, MAX_EDITED_PINNED);
	const limit = Math.max(0, (maxPages ?? pageCacheLimit(heap().length)) + editedPinned - reserve);
	for (const [oldIndex, oldPage] of pages) {
		if (pages.size <= limit) return;
		if (oldIndex === keepIndex || pinned.has(oldIndex)) continue;
		if (editor?.edited.has(oldIndex) && editor.edited.size <= MAX_EDITED_PINNED) continue;
		if (editor?.edited.has(oldIndex)) editor.evictPage(oldIndex);
		pages.delete(oldIndex);
		if (form) P.FORM_OnBeforeClosePage(oldPage, form);
		P.FPDF_ClosePage(oldPage);
	}
}

/** Runs `fn` with page `index` loaded and safe from eviction. */
function withPage<T>(index: number, fn: (page: number) => T): T {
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
		if (!trapped) trimPages();
	}
}

function send(msg: FromRaster, transfer: Transferable[] = []) {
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

/** The JS copy of a tile's pixels could not be allocated: PDFium itself is intact. */
class PixelMemoryError extends Error {}

/** Copies a `sw`×`sh` PDFium bitmap out of the heap as `w`×`h` RGBA, scaled up `r` times. */
function readPixels(ptr: number, stride: number, sw: number, sh: number, w: number, h: number, r: number): ArrayBuffer {
	const mem = heap();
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
	const page = loadPage(msg.page);
	const held = pinned.has(msg.page);
	pinned.add(msg.page);
	const bmp = P.FPDFBitmap_Create(sw, sh, 1);
	rendering = msg.id;
	cancelled = false;
	let notes = noteIcons.get(msg.page);
	if (!notes) noteIcons.set(msg.page, (notes = noteIconIndices(P, page)));
	const showNotes = notes.length ? hideNoteIcons(P, page, notes) : null;
	let trapped = false;
	try {
		P.FPDFBitmap_FillRect(bmp, 0, 0, sw, sh, 0xffffffff);
		sliceEnd = performance.now() + SLICE_MS;
		op = "FPDF_RenderPageBitmap";
		let status = P.FPDF_RenderPageBitmap_Start(bmp, page, dx, dy, pw, ph, 0, FPDF_ANNOT | FPDF_REVERSE_BYTE_ORDER, pauseStruct());
		while (status === FPDF_RENDER_TOBECONTINUED) {
			await yieldToEvents();
			if (cancelled) break;
			sliceEnd = performance.now() + SLICE_MS;
			status = P.FPDF_RenderPage_Continue(page, pause);
		}
		P.FPDF_RenderPage_Close(page);
		if (cancelled) {
			send({ t: "cancelled", id: msg.id, ...heapStats() });
			return;
		}
		// Form fields: drawn by the form fill environment, which also generates
		// appearances for widgets that have none (NeedAppearances, filled values).
		op = "FPDF_FFLDraw";
		if (form) P.FPDF_FFLDraw(form, bmp, page, dx, dy, pw, ph, 0, FPDF_ANNOT | FPDF_REVERSE_BYTE_ORDER);
		op = "readPixels";
		const buf = readPixels(P.FPDFBitmap_GetBuffer(bmp), P.FPDFBitmap_GetStride(bmp), sw, sh, w, h, r);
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
			if (bitmap) {
				send({ t: "tile", id: msg.id, bitmap, baked: true, w, h, ms: performance.now() - t0, ...heapStats() }, [bitmap]);
				return;
			}
			send({ t: "tile", id: msg.id, buf, baked: true, w, h, ms: performance.now() - t0, ...heapStats() }, [buf]);
			return;
		}
		send({ t: "tile", id: msg.id, buf, w, h, ms: performance.now() - t0, ...heapStats() }, [buf]);
	} catch (err) {
		// the trapped instance is discarded whole: calling into it again could trap over the original error
		trapped = !!trapKind(err);
		throw err;
	} finally {
		rendering = 0;
		if (!held) pinned.delete(msg.page);
		if (!trapped) {
			showNotes?.();
			P.FPDFBitmap_Destroy(bmp);
			trimPages();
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
		if (form) P.FORM_OnAfterLoadPage(page, form);
		op = prev;
		let trapped = false;
		try {
			extractPageText(msg, page);
		} catch (err) {
			trapped = !!trapKind(err);
			throw err;
		} finally {
			if (!trapped) {
				if (form) P.FORM_OnBeforeClosePage(page, form);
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
	const { codes, boxes } = readCharBoxes(P, heap, page, xf);
	const links = readLinks(page, msg.page, xf);
	// Only decode/classify page images when dark mode needs photo boxes; callers in light mode or offscreen search
	// pass `images: false` to avoid decoding scanned page bitmaps into the WASM heap.
	let images: Float32Array;
	let scans = 0;
	if (msg.images !== false) {
		const res = readImages(page, msg.page, xf);
		images = res.images;
		scans = res.scans;
		imageBoxes.set(msg.page, images.slice());
	} else {
		images = new Float32Array(0);
	}
	const ctx = formContext();
	const widgets = ctx ? readWidgets(ctx, msg.page, page) : [];
	send(
		{ t: "text", id: msg.id, page: msg.page, codes, boxes, links, images, scans, size: sizeOf(msg.page), widgets, ms: performance.now() - t0, ...heapStats() },
		[codes.buffer, boxes.buffer, images.buffer],
	);
}

function extractImages(msg: Extract<ToRaster, { t: "images" }>) {
	withPage(msg.page, (page) => {
		const t0 = performance.now();
		op = "readImages";
		const xf = transformFor(msg.page);
		const { images, scans } = readImages(page, msg.page, xf);
		imageBoxes.set(msg.page, images.slice());
		send({ t: "images", id: msg.id, page: msg.page, images, scans, ms: performance.now() - t0, ...heapStats() }, [images.buffer]);
	});
}

function trimWorkerMemory() {
	for (const [idx, page] of [...pages]) {
		if (pinned.has(idx)) continue;
		if (editor?.edited.has(idx)) editor.evictPage(idx);
		pages.delete(idx);
		if (form) P.FORM_OnBeforeClosePage(page, form);
		P.FPDF_ClosePage(page);
	}
	if (source?.kind === "blob") cache?.clear();
	else cache?.trimTo(6 * 1024 * 1024);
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
// page is one big near-white image; leaving it untoned would keep a bright
// white page in dark mode. Images that paper the page and look like ink on
// paper are tone-mapped with the vector content; photos keep their colours.
/** painted area relative to the page above which one image "papers the page" */
const SCAN_COVERAGE_MIN = 0.7;
/** strip/grid-encoded scans: smallest tile, and how densely the tiles fill their union box */
const SCAN_TILE_MIN_FRACTION = 0.005;
const SCAN_TILE_DENSITY_MIN = 0.85;
const SCAN_MAX_TILES = 64;
const FPDFBitmap_Gray = 1;
const FPDFBitmap_BGR = 2;
const FPDFBitmap_BGRx = 3;
const FPDFBitmap_BGRA = 4;

/** Maximum local un-transformed image area (pt²) for GetRenderedBitmap probing (guards oversized page-level image bounds). */
const RENDERED_PROBE_MAX_AREA = 2_000_000;

function bitmapToView(bmp: number): BitmapView | null {
	const format = P.FPDFBitmap_GetFormat(bmp);
	const bpp = format === FPDFBitmap_Gray ? 1 : format === FPDFBitmap_BGR ? 3 : format === FPDFBitmap_BGRx || format === FPDFBitmap_BGRA ? 4 : 0;
	if (!bpp) return null;
	const offset = P.FPDFBitmap_GetBuffer(bmp);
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

/** Paper verdict for one image as painted (masks applied); see `paperVerdict`. */
function classifyPaper(page: number, obj: number): { inked: boolean } | null {
	const bmp = P.FPDFImageObj_GetRenderedBitmap(doc, page, obj) || P.FPDFImageObj_GetBitmap(obj);
	if (!bmp) return null;
	try {
		const view = bitmapToView(bmp);
		return view ? paperVerdict(view) : null;
	} finally {
		P.FPDFBitmap_Destroy(bmp);
	}
}

interface ImageBox {
	obj: number;
	box: [number, number, number, number];
	/** Precomputed from the already-decoded rendered bitmap when available, avoiding a second decode. */
	verdict?: { inked: boolean } | null;
}

/**
 * Indices of `images` that are scan paper: either one image covering most of
 * the page, or tiles (strips, grids) that together paper it densely. Pages
 * only count as scans when some tile carries ink (a pure-white raster is an
 * MRC background layer or a blank page) and no tile is a photo.
 */
function scanImages(page: number, images: ImageBox[], pw: number, ph: number): Set<number> {
	const area = pw * ph;
	const out = new Set<number>();
	if (!images.length || area <= 0) return out;
	const frac = (b: ImageBox["box"]) => (Math.max(0, Math.min(pw, b[2]) - Math.max(0, b[0])) * Math.max(0, Math.min(ph, b[3]) - Math.max(0, b[1]))) / area;
	let group: number[] = [];
	const big = images.findIndex((im) => frac(im.box) >= SCAN_COVERAGE_MIN);
	if (big >= 0) group = [big];
	else {
		const tiles = images.map((im, i) => i).filter((i) => frac(images[i]!.box) >= SCAN_TILE_MIN_FRACTION);
		if (tiles.length < 2 || tiles.length > SCAN_MAX_TILES) return out;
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
		if (union < SCAN_COVERAGE_MIN || sum / union < SCAN_TILE_DENSITY_MIN) return out;
		group = tiles;
	}
	let inked = false;
	for (const i of group) {
		const im = images[i]!;
		const verdict = im.verdict !== undefined ? im.verdict : classifyPaper(page, im.obj);
		if (!verdict) return out;
		inked ||= verdict.inked;
	}
	if (inked) for (const i of group) out.add(i);
	return out;
}

/**
 * Boxes of the page's raster images, so dark mode can leave photos in their
 * original colours. Stencil masks (1-bit, no colour space) paint with the fill
 * colour like vector shapes, so they are recoloured with the rest, and so are
 * scans (see `scanImages`). `scans` counts the images classified as scan paper.
 */
const imageBoxes = new Map<number, Float32Array>();

/** Photo boxes (page points) for baking dark tiles; read once per page. */
function pageImages(page: number, index: number) {
	let boxes = imageBoxes.get(index);
	if (!boxes) {
		boxes = readImages(page, index, transformFor(index)).images;
		imageBoxes.set(index, boxes);
	}
	return boxes;
}

function readImages(page: number, index: number, xf: Xf): { images: Float32Array; scans: number } {
	const found: ImageBox[] = [];
	const size = sizeOf(index);
	const pageArea = size.w * size.h;
	const mem = P.pdfium.wasmExports.malloc(28); // FS_MATRIX / 4 bounds / FPDF_IMAGEOBJ_METADATA
	const f32 = () => new Float32Array(heap().buffer, mem, 6);
	let visited = 0;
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
			const cov =
				pageArea > 0
					? (Math.max(0, Math.min(size.w, x1) - Math.max(0, x0)) * Math.max(0, Math.min(size.h, y1) - Math.max(0, y0))) / pageArea
					: 0;
			let verdict: { inked: boolean } | null | undefined;
			let stencil = false;
			// Probe the downsampled rendered bitmap first for direct page-level non-tiny images whose local matrix
			// is bounded (GetRenderedBitmap ignores parent Form XObject scale and avoids GetImageMetadata's full-res JPX decode).
			if (depth === 0 && cov >= SCAN_TILE_MIN_FRACTION && localArea <= RENDERED_PROBE_MAX_AREA) {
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
					if (!stencil && view && cov >= SCAN_COVERAGE_MIN) {
						verdict = paperVerdict(view);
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
			found.push({ obj, box: [x0, y0, x1, y1], ...(verdict !== undefined && { verdict }) });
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

function applyWidgetValue(ctx: FormContext, page: number, widget: FormWidget, value: string): void {
	if (widget.kind === "text") {
		applyFormOp(ctx, { k: "text", page, index: widget.index, value }, false);
		return;
	}
	if (widget.kind === "combo" || widget.kind === "list") {
		const opts = widget.options ?? [];
		let optIdx = opts.indexOf(value);
		if (optIdx < 0 && /^\d+$/.test(value)) {
			const n = Number(value);
			if (n >= 0 && n < opts.length) optIdx = n;
		}
		if (optIdx < 0) throw new Error(`option "${value}" not found in field "${widget.name}"`);
		applyFormOp(ctx, { k: "choose", page, index: widget.index, option: optIdx }, false);
		return;
	}
	if (widget.kind === "checkbox" || widget.kind === "radio") {
		const wantChecked = value !== "" && value !== "Off" && value !== "false" && value !== "0";
		const isChecked = widget.value !== "" && widget.value !== "Off";
		if (wantChecked !== isChecked) {
			const cx = (widget.rect[0] + widget.rect[2]) * 0.5;
			const cy = (widget.rect[1] + widget.rect[3]) * 0.5;
			applyFormOp(ctx, { k: "click", page, x: cx, y: cy, mods: 0 }, false);
		}
		return;
	}
	throw new Error(`form field "${widget.name}" has unsupported kind "${widget.kind}"`);
}

function formEdit(m: Extract<ToRaster, { t: "form" }>) {
	const ctx = formContext();
	const res = ctx && m.op.page >= 0 && m.op.page < pageCount ? applyFormOp(ctx, m.op, m.report) : { changed: [], reset: false };
	formLog.push(m.op);
	editor?.recordExternalForm(m.op);
	workerMutations.push({ t: "form", op: m.op });
	if (m.report) send({ t: "form", seq: m.seq, ...res });
}

function save(id: number) {
	if (editor) {
		const edited = editor.save(false);
		send({ t: "saved", id, buf: edited.buffer as ArrayBuffer }, [edited.buffer as ArrayBuffer]);
		return;
	}
	const ctx = formContext() ?? { P, doc, form: 0, heap, withPage, toPage: (_: number, x: number, y: number): [number, number] => [x, y], toUser: (_: number, x: number, y: number): [number, number] => [x, y] };
	const bytes = saveDocument(ctx);
	send({ t: "saved", id, buf: bytes.buffer as ArrayBuffer }, [bytes.buffer as ArrayBuffer]);
}

// ---------------------------------------------------------------- content editing
type WorkerMutation =
	| { t: "form"; op: FormOp }
	| { t: "register-font"; name: string; data: Uint8Array; options?: RegisterFontOptions }
	| { t: "edit"; ops: EditOp[]; options?: EditOptions }
	| { t: "undo" }
	| { t: "redo" };

let editor: Editor | null = null;
const workerMutations: WorkerMutation[] = [];

function closePageHandle(page: number) {
	if (form) P.FORM_OnBeforeClosePage(page, form);
	P.FPDF_ClosePage(page);
}

function makeEditor(): Editor {
	if (!editor) {
		editor = new Editor({
			P,
			doc: () => doc,
			pageCount: () => (pageCount = P.FPDF_GetPageCount(doc)),
			pageSize: (i) => sizeOf(i),
			page: (i) => loadPage(i),
			toPage: (i, x, y) => transformFor(i)(x, y),
			toUser: (i, x, y) => inverseFor(i)(x, y),
			resized: (i) => {
				delete pageSizes[i];
				transforms.delete(i);
				inverses.delete(i);
				imageBoxes.delete(i);
				noteIcons.delete(i);
			},
			invalidated: (i) => {
				imageBoxes.delete(i);
				noteIcons.delete(i);
			},
			removed: (i) => {
				const next = new Map<number, number>();
				for (const [k, v] of pages) {
					if (k === i) closePageHandle(v);
					else next.set(k > i ? k - 1 : k, v);
				}
				pages.clear();
				for (const [k, v] of next) pages.set(k, v);
				pageSizes.splice(i, 1);
				transforms.clear();
				inverses.clear();
				imageBoxes.clear();
				noteIcons.clear();
			},
			restructured: () => {
				for (const p of pages.values()) closePageHandle(p);
				pages.clear();
				pageSizes.length = 0;
				transforms.clear();
				inverses.clear();
				imageBoxes.clear();
				noteIcons.clear();
			},
			reopen: () => {
				for (const page of pages.values()) closePageHandle(page);
				pages.clear();
				transforms.clear();
				inverses.clear();
				imageBoxes.clear();
				noteIcons.clear();
				pageSizes.length = 0;
				if (form) P.PDFiumExt_ExitFormFillEnvironment(form);
				form = 0;
				formCtx = null;
				P.FPDF_CloseDocument(doc);
				ensureFileAccess();
				readFailure = null;
				doc = P.FPDF_LoadCustomDocument(fileAccess, openedPassword ?? "");
				if (!doc) throw new Error("could not reopen the document to replay edits");
				initForm();
				pageCount = P.FPDF_GetPageCount(doc);
			},
			replayFormOp: (op) => {
				const ctx = formContext();
				if (ctx && op.page >= 0 && op.page < pageCount) applyFormOp(ctx, op, false);
			},
			readAnnotations: (i) => readAnnotations({ P, heap, toPage: transformFor(i) }, i, loadPage(i)),
			readWidgets: (i) => {
				const ctx = formContext();
				return ctx ? readWidgets(ctx, i, loadPage(i)) : [];
			},
			applyFormField: (i, widget, value) => {
				const ctx = formContext();
				if (!ctx) return null;
				applyWidgetValue(ctx, i, widget, value);
				return widget.rect;
			},
		});
		// Seed any interactive form ops applied before the Editor was first instantiated (once only).
		for (const fop of formLog) editor.recordExternalForm(fop);
	}
	return editor;
}

function registerFont(m: Extract<ToRaster, { t: "register-font" }>) {
	let error: string | undefined;
	try {
		makeEditor().registerFont(m.name, m.data, m.options);
		workerMutations.push({ t: "register-font", name: m.name, data: m.data.slice(), ...(m.options && { options: m.options }) });
	} catch (err) {
		if (trapKind(err)) throw err;
		error = String((err as Error)?.message ?? err);
	}
	if (m.report) send({ t: "font-registered", id: m.id, ...(error && { error }), ...heapStats() });
}

function runEdit(m: Extract<ToRaster, { t: "edit" | "undo" | "redo" }>) {
	const t0 = performance.now();
	const ed = makeEditor();
	let outcome = null;
	let error: string | undefined;
	let opIndex: number | undefined;
	try {
		outcome = m.t === "edit" ? ed.apply(m.ops, m.options) : m.t === "undo" ? ed.undo() : ed.redo();
		if (m.t === "edit" && !m.options?.dryRun) {
			workerMutations.push({ t: "edit", ops: m.ops, ...(m.options && { options: m.options }) });
		} else if ((m.t === "undo" || m.t === "redo") && outcome) {
			workerMutations.push({ t: m.t });
		}
	} catch (err) {
		if (trapKind(err)) throw err;
		error = String((err as Error)?.message ?? err);
		opIndex = (err as EditError)?.opIndex;
	}
	pageCount = P.FPDF_GetPageCount(doc);
	const sizes: SizeEntry[] = [];
	if (outcome && !outcome.dryRun && (outcome.structure || outcome.resized)) {
		for (let i = 0; i < pageCount; i++) {
			const { w, h } = sizeOf(i);
			sizes.push([i, w, h]);
		}
	}
	const touchedMeta = m.t === "edit" && !m.options?.dryRun && !error && m.ops.some((o) => o.kind === "set-metadata");
	const info = touchedMeta ? readInfo(openedPassword) : undefined;
	if (m.report) {
		send({
			t: "edited",
			id: m.id,
			outcome,
			...(error && { error }),
			...(opIndex !== undefined && { opIndex }),
			pageCount,
			sizes,
			...(info && { info }),
			ms: performance.now() - t0,
			...heapStats(),
		});
	}
}

// ---------------------------------------------------------------- byte source
// PDFium pulls bytes through FPDF_LoadCustomDocument's synchronous GetBlock
// callback. Blocks come from a Blob shared by all workers (FileReaderSync) or
// from HTTP range requests (sync XHR, allowed in workers), through a small LRU
// cache. No worker holds a copy of the whole file.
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
	return { heap: wasmBytes + cacheBytes, wasmBytes, cacheBytes };
};

function fetchBlock(start: number, end: number): Uint8Array {
	const src = source!;
	if (src.kind === "blob") {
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
		blockSize = BLOB_BLOCK;
		cache?.setMax(BLOB_CACHE_MAX);
		cache?.clear();
		return new Uint8Array(buf, start, end - start).slice();
	}
	throw new Error(`range request ${start}-${end - 1} failed (HTTP ${xhr.status})`);
}

function rangeRequest(src: Extract<DocSource, { kind: "url" }>, start: number, end: number): XMLHttpRequest {
	const xhr = new XMLHttpRequest();
	xhr.open("GET", src.url, false);
	xhr.withCredentials = src.credentials;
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

const share = (start: number, data: Uint8Array) => {
	if (source?.kind !== "url") return;
	const copy = data.slice();
	self.postMessage({ t: "block", start, data: copy }, [copy.buffer]);
};

const BLOB_CACHE_MAX = 4 * 1024 * 1024;
const URL_CACHE_MAX = 24 * 1024 * 1024;

function newCache() {
	const max = source?.kind === "blob" ? BLOB_CACHE_MAX : URL_CACHE_MAX;
	cache = new BlockCache(fileLen, { size: () => blockSize, fetch: fetchBlock }, { max, onFetched: share, granule: RANGE_GRANULE, maxRun: Math.max(1, RANGE_MAX_RUN / URL_BLOCK) });
}

/** The whole file in one response: one version of it, whatever happens to the object meanwhile. */
async function downloadWhole(src: { url: string }): Promise<Blob | null> {
	try {
		const res = await fetch(src.url, { credentials: "same-origin", cache: "no-store" });
		if (res.status !== 200) return null;
		const blob = await res.blob();
		return bodyComplete(blob.size, res.headers.get("Content-Length"), res.headers.get("Content-Encoding")) ? blob : null;
	} catch {
		return null;
	}
}

function initForm() {
	if (P.FPDF_GetFormType(doc) === FORMTYPE_NONE) return;
	const info = P.PDFiumExt_OpenFormFillInfo();
	form = P.PDFiumExt_InitFormFillEnvironment(doc, info);
	// No blue field tint: pages look as they print.
	if (form) P.FPDF_SetFormFieldHighlightAlpha(form, 0);
}

type OpenFailure = { code: ErrorCode | "trap"; message: string; detail?: LoadFailureDetail };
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
		const kind = trapKind(err);
		if (!kind) throw err;
		doc = 0;
		form = 0;
		return { code: "trap", message: `lector-engine: PDFium ${kind} in ${op} while opening the document: ${String((err as Error)?.message ?? err)}` };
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
	let fresh = false;
	if (cutOff && !rangeRead && source?.kind === "blob" && source.url) {
		// the first lane downloads; the others open from the copy it shares
		const { url } = source;
		const shared = wholeBlob;
		const blob = shared ?? (sizeHint ? await downloadWhole({ url }) : await nextWhole(REFETCH_WAIT_MS));
		// the same length again is the file as stored: reopening it would fail the same way
		if (blob && blob.size !== fileLen) {
			source = { kind: "blob", blob, url };
			fileLen = blob.size;
			newCache();
			fresh = true;
			if (!shared && sizeHint) self.postMessage({ t: "whole", blob });
		}
	} else if (rangeRead && source) {
		rangeRead = false;
		const shared = source.kind === "blob" ? source.blob : wholeBlob;
		const blob = shared ?? (source.kind === "url" ? await downloadWhole(source) : null);
		if (blob) {
			source = { kind: "blob", blob };
			fileLen = blob.size;
			blockSize = BLOB_BLOCK;
			newCache();
			fresh = true;
			// the viewer and the other workers read this copy from now on
			if (!shared) self.postMessage({ t: "whole", blob });
		}
	}
	fileOffset = 0;
	if (failure.code === "trap") {
		fileAccess = 0;
		sizeBuf = 0;
		destBuf = 0;
		pause = 0;
		try {
			P = await loadPdfium(wasmUrl, wasmModule);
			P.PDFiumExt_Init();
		} catch (err) {
			console.error(err);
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
	const page = loadPage(job.page);
	const held = pinned.has(job.page);
	pinned.add(job.page);
	const bmp = P.FPDFBitmap_Create(w, h, 1);
	let notes = noteIcons.get(job.page);
	if (!notes) noteIcons.set(job.page, (notes = noteIconIndices(P, page)));
	const showNotes = notes.length ? hideNoteIcons(P, page, notes) : null;
	let trapped = false;
	try {
		P.FPDFBitmap_FillRect(bmp, 0, 0, w, h, 0xffffffff);
		sliceEnd = performance.now() + SLICE_MS;
		op = "FPDF_RenderPageBitmap";
		let status = P.FPDF_RenderPageBitmap_Start(bmp, page, 0, 0, pw, ph, 0, FPDF_ANNOT | FPDF_REVERSE_BYTE_ORDER, pauseStruct());
		while (status === FPDF_RENDER_TOBECONTINUED) {
			await yieldToEvents();
			sliceEnd = performance.now() + SLICE_MS;
			status = P.FPDF_RenderPage_Continue(page, pause);
		}
		P.FPDF_RenderPage_Close(page);
		if (status !== FPDF_RENDER_DONE) {
			send({ t: "eager-tile", page: job.page, scale, w, h, bakeTag: job.bakeTag, failed: true, ms: performance.now() - t0, ...heapStats() });
			return;
		}
		op = "FPDF_FFLDraw";
		if (form) P.FPDF_FFLDraw(form, bmp, page, 0, 0, pw, ph, 0, FPDF_ANNOT | FPDF_REVERSE_BYTE_ORDER);
		op = "readPixels";
		const buf = readPixels(P.FPDFBitmap_GetBuffer(bmp), P.FPDFBitmap_GetStride(bmp), w, h, w, h, 1);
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
			if (bitmap) {
				send({ t: "eager-tile", page: job.page, scale, w, h, bitmap, baked: true, bakeTag: job.bakeTag, ms: performance.now() - t0, ...heapStats() }, [bitmap]);
				return;
			}
			send({ t: "eager-tile", page: job.page, scale, w, h, buf, baked: true, bakeTag: job.bakeTag, ms: performance.now() - t0, ...heapStats() }, [buf]);
			return;
		}
		send({ t: "eager-tile", page: job.page, scale, w, h, buf, bakeTag: job.bakeTag, ms: performance.now() - t0, ...heapStats() }, [buf]);
	} catch (err) {
		trapped = !!trapKind(err);
		throw err;
	} finally {
		if (!held) pinned.delete(job.page);
		if (!trapped) {
			showNotes?.();
			P.FPDFBitmap_Destroy(bmp);
			trimPages();
		}
	}
}

async function loadDocument(password: string | undefined, waitedOnline = false) {
	const t0 = performance.now();
	let result = tryOpen(password);
	if ("code" in result && (await startOver(result))) result = tryOpen(password);
	if ("code" in result) {
		const { code, message, detail } = result;
		if (code === "fetch" && !waitedOnline && navigator.onLine === false) {
			void untilOnline(ONLINE_WAIT_MS).then(() => {
				if (!doc) void loadDocument(password, true);
			});
			return;
		}
		send({ t: "error", message, code: code === "trap" ? "wasm-trap" : code, phase: "document-load", detail });
		return;
	}
	openedPassword = password;
	let eager: { page: number; scale: number; w: number; h: number; baked: boolean; bakeTag: string } | undefined;
	if (result.pageCount > 0 && eagerConfig && enqueueEager) {
		const ep = Math.max(0, Math.min(result.pageCount - 1, Math.floor(eagerConfig.page) || 0));
		const s = sizeOf(ep);
		if (Number.isFinite(s.w) && Number.isFinite(s.h) && s.w > 0 && s.h > 0) {
			const scale = 2 ** Math.floor(Math.log2(EAGER_BASE_MAX / Math.max(s.w, s.h)));
			const w = Math.max(1, Math.round(s.w * scale));
			const h = Math.max(1, Math.round(s.h * scale));
			eager = { page: ep, scale, w, h, baked: !!eagerConfig.bake, bakeTag: eagerConfig.bakeTag ?? "" };
		}
	}
	send({ t: "opened", pageCount: result.pageCount, sizes: result.sizes, info: result.info, ...(eager && { eager }), wasmMs, wasmShared, openMs: performance.now() - t0, sizesMs: result.sizesMs, ...heapStats() });
	// The main thread starts the other workers now, so they parse from the blocks this one shared.
	self.postMessage({ t: "opened" });
	if (eager && enqueueEager) enqueueEager({ t: "eager", page: eager.page, scale: eager.scale, w: eager.w, h: eager.h, bake: eagerConfig?.bake, bakeTag: eager.bakeTag });
}

/** Drops every handle into the trapped instance, starts a fresh PDFium and reopens the document with its edits. */
async function recover(): Promise<boolean> {
	doc = 0;
	form = 0;
	formCtx = null;
	editor = null;
	formLog.length = 0;
	pause = 0;
	fileAccess = 0;
	sizeBuf = 0;
	destBuf = 0;
	rendering = 0;
	cancelled = false;
	pages.clear();
	pinned.clear();
	transforms.clear();
	inverses.clear();
	imageBoxes.clear();
	noteIcons.clear();
	pageSizes.length = 0;
	try {
		P = await loadPdfium(wasmUrl, wasmModule);
		P.PDFiumExt_Init();
		ensureFileAccess();
		doc = P.FPDF_LoadCustomDocument(fileAccess, openedPassword ?? "");
		if (!doc) return false;
		initForm();
		pageCount = P.FPDF_GetPageCount(doc);
		for (const m of workerMutations) {
			if (m.t === "form") {
				const ctx = formContext();
				if (ctx && m.op.page >= 0 && m.op.page < pageCount) applyFormOp(ctx, m.op, false);
				formLog.push(m.op);
				(editor as Editor | null)?.recordExternalForm(m.op);
			} else if (m.t === "register-font") {
				makeEditor().registerFont(m.name, m.data, m.options);
			} else if (m.t === "edit") {
				makeEditor().apply(m.ops, m.options);
				pageCount = P.FPDF_GetPageCount(doc);
			} else if (m.t === "undo") {
				makeEditor().undo();
				pageCount = P.FPDF_GetPageCount(doc);
			} else if (m.t === "redo") {
				makeEditor().redo();
				pageCount = P.FPDF_GetPageCount(doc);
			}
		}
		return true;
	} catch (err) {
		console.error(err);
		return false;
	}
}

function hintedPages(): number[] {
	const hint = sizeHint;
	if (!hint) return [];
	if (hint.all || (hint.maxAll !== undefined && pageCount <= hint.maxAll)) return Array.from({ length: pageCount }, (_, i) => i);
	const want = new Set<number>();
	if (pageCount > 0) want.add(0);
	const around = (p: number) => {
		for (let i = p - 1; i <= p + 2; i++) if (i >= 0 && i < pageCount) want.add(i);
	};
	for (const p of hint.pages) around(Math.min(pageCount - 1, Math.max(0, Math.floor(p))));
	// Pages of one size are the common case: the fraction maps to a page linearly.
	if (hint.fraction !== undefined && Number.isFinite(hint.fraction)) around(Math.floor(Math.max(0, Math.min(1, hint.fraction)) * pageCount));
	return [...want].sort((a, b) => a - b);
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
 * Compiles the wasm while it downloads (instantiateStreaming), falling back to
 * a buffered compile when the server sends another Content-Type.
 */
const WASM_FETCH_RETRY_MS = [500, 1500];

class RetryableHttpError extends Error {}

/**
 * Download and compile pdfium.wasm, retrying the whole attempt when the network
 * drops (headers or body: a TypeError) or the server 5xxs. A 4xx, a compile
 * error or running out of memory fails at once.
 */
async function instantiatePdfium(wasmUrl: string, imports: WebAssembly.Imports, compiled?: WebAssembly.Module): Promise<WebAssembly.WebAssemblyInstantiatedSource> {
	if (compiled) {
		try {
			const instance = await WebAssembly.instantiate(compiled, imports);
			sharedModuleUsed = true;
			return { instance, module: compiled };
		} catch (err) {
			// out of memory will not improve by compiling again
			if (err instanceof RangeError) throw err;
		}
	}
	for (let attempt = 0; ; attempt++) {
		const wait = WASM_FETCH_RETRY_MS[attempt];
		try {
			const res = await fetch(wasmUrl, { credentials: "same-origin" });
			if (!res.ok) throw res.status >= 500 ? new RetryableHttpError(`HTTP ${res.status}`) : new Error(`HTTP ${res.status}`);
			if (memoryCap) return await WebAssembly.instantiate(capWasmMemory(new Uint8Array(await res.arrayBuffer()), memoryCap), imports);
			const streaming = typeof WebAssembly.instantiateStreaming === "function" && res.headers.get("Content-Type")?.split(";")[0].trim() === "application/wasm";
			return streaming ? await WebAssembly.instantiateStreaming(res, imports) : await WebAssembly.instantiate(await res.arrayBuffer(), imports);
		} catch (err) {
			const retryable = err instanceof TypeError || err instanceof RetryableHttpError;
			if (!retryable || wait === undefined) throw err;
			await new Promise((r) => setTimeout(r, wait));
		}
	}
}

let wasmUrl = "";
/** wasm pages PDFium's memory may grow to, below what the binary declares (`lowMemory` workers) */
let memoryCap = 0;
/** 1GB: a smaller address-space reservation where the browser could not reserve the default */
const LOW_MEMORY_PAGES = 16384;
/** the compiled module, so a fresh instance after a trap needs no download */
let wasmModule: WebAssembly.Module | undefined;
let wasmMs: number | undefined;
let wasmShared = false;
let sharedModuleUsed = false;

/** set where WebAssembly is off: PDFium runs from this plain-JS build */
let pdfiumJsUrl: string | undefined;
/** PDFium pre-instantiated during standby warmup before any document arrived */
let warmed: { wasmUrl: string; pdfiumJsUrl: string | undefined; ready: Promise<Pdfium> } | null = null;

/** The JS build's exports stand in for a wasm instance; the glue only reads `exports`. */
async function instantiatePdfiumJs(url: string, imports: WebAssembly.Imports): Promise<WebAssembly.Instance> {
	// the glue builds its abort errors from WebAssembly.RuntimeError
	(globalThis as { WebAssembly?: unknown }).WebAssembly ??= { RuntimeError: class RuntimeError extends Error {} };
	const { asmFunc } = (await import(/* @vite-ignore */ url)) as { asmFunc: (imports: WebAssembly.Imports) => WebAssembly.Exports };
	return { exports: asmFunc(imports) } as WebAssembly.Instance;
}

function loadPdfium(wasmUrl: string, compiled?: WebAssembly.Module, jsUrl: string | undefined = pdfiumJsUrl): Promise<Pdfium> {
	return new Promise<Pdfium>((resolve, reject) => {
		init({
			instantiateWasm(imports: WebAssembly.Imports, receive: (instance: WebAssembly.Instance, module: WebAssembly.Module) => void) {
				(async () => {
					if (jsUrl) {
						receive(await instantiatePdfiumJs(jsUrl, imports), undefined as unknown as WebAssembly.Module);
						return;
					}
					const { instance, module } = await instantiatePdfium(wasmUrl, imports, compiled);
					wasmModule = module;
					receive(instance, module);
				})().catch(reject);
				return {};
			},
		}).then(resolve, reject);
	});
}

async function open(msg: Extract<ToRaster, { t: "init" }>) {
	port = msg.port;
	eagerConfig = msg.eagerTile;
	// Jobs run one at a time; a tile render awaits between slices, so later messages queue behind it (a cancel does not).
	const queue: (ToRaster | EagerJob)[] = [];
	let running = false;
	const run = async () => {
		if (running) return;
		running = true;
		for (let m = queue.shift(); m; m = queue.shift()) {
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
				else if (m.t === "register-font") registerFont(m);
				else if (m.t === "edit" || m.t === "undo" || m.t === "redo") runEdit(m);
				else if (m.t === "edit-history") send({ t: "edit-history", id: m.id, history: makeEditor().history() });
				else if (m.t === "objects") send({ t: "objects", id: m.id, page: m.page, objects: makeEditor().objects(m.page), ...heapStats() });
				else if (m.t === "inspect") send({ t: "inspect", id: m.id, snapshot: makeEditor().inspectPage(m.page), ...heapStats() });
			} catch (err) {
				const kind = trapKind(err);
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
				// A failed edit or inspection request is not a failed render job.
				if (m.t === "form" || m.t === "save" || m.t === "register-font" || m.t === "edit" || m.t === "undo" || m.t === "redo" || m.t === "objects" || m.t === "inspect" || m.t === "edit-history") {
					console.error(err);
					const msgText = String((err as Error)?.message ?? err);
					if (m.t === "form" && m.report) send({ t: "form", seq: m.seq, changed: [], reset: false });
					else if (m.t === "save") send({ t: "saved", id: m.id, error: msgText });
					else if (m.t === "register-font" && m.report) send({ t: "font-registered", id: m.id, error: msgText, ...heapStats() });
					else if ((m.t === "edit" || m.t === "undo" || m.t === "redo") && m.report)
						send({ t: "edited", id: m.id, outcome: null, error: msgText, pageCount, sizes: [], ms: 0, ...heapStats() });
					else if ((m.t === "objects" || m.t === "inspect" || m.t === "edit-history") && (!kind || recovered))
						send({ t: "error", id: m.id, message: msgText, code: kind ? "wasm-trap" : "unknown", phase: "request", ...(kind && { recovered }) });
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
	enqueueEager = (job) => {
		queue.unshift(job);
		void run();
	};
	port.onmessage = (ev: MessageEvent<ToRaster | null>) => {
		const m = ev.data;
		if (!m || typeof m !== "object") return;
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
		// Before pdfium is ready the password waits for the first open.
		if (m.t === "unlock" && !P) {
			pendingPassword = m.password;
			return;
		}
		queue.push(m);
		void run();
	};
	wasmUrl = msg.wasmUrl;
	pdfiumJsUrl = msg.pdfiumJsUrl;
	try {
		const t0 = performance.now();
		if (msg.lowMemory) memoryCap = LOW_MEMORY_PAGES;
		const prewarmed = warmed && !memoryCap && warmed.wasmUrl === msg.wasmUrl && warmed.pdfiumJsUrl === msg.pdfiumJsUrl ? warmed : null;
		warmed = null;
		if (prewarmed) {
			try {
				P = await prewarmed.ready;
			} catch {
				P = await loadPdfium(msg.wasmUrl, msg.module, msg.pdfiumJsUrl);
				P.PDFiumExt_Init();
			}
		} else {
			P = await loadPdfium(msg.wasmUrl, memoryCap ? undefined : msg.module, msg.pdfiumJsUrl);
			P.PDFiumExt_Init();
		}
		wasmMs = performance.now() - t0;
		wasmShared = sharedModuleUsed;
	} catch (err) {
		send({ t: "error", message: `lector-engine: pdfium.wasm failed to load from ${msg.wasmUrl}: ${String((err as Error)?.message ?? err)}`, code: "wasm", phase: "engine-load", ...(isOutOfMemory(err) && { trap: "oom" as const }) });
		return;
	}
	source = msg.source;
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
	if (source.kind === "url") for (const [start, data] of [...(source.seeds ?? []), ...early.splice(0)]) cache!.seed(start, data);
	await loadDocument(pendingPassword ?? msg.password);
}

// Hosts may load this module through a wrapper (dynamic import from a blob
// loader), so announce readiness instead of assuming the first message lands.
self.postMessage({ t: "boot" });

self.onmessage = (ev: MessageEvent<ToRaster | null>) => {
	const m = ev.data;
	// extensions that wrap Worker post their own messages (null, strings) to every worker
	if (!m || typeof m !== "object") return;
	if (m.t === "source") {
		// A fresh copy of a file whose bytes opened cut off: open from it.
		if (source?.kind === "blob") {
			if (!doc && m.blob.size !== fileLen) {
				wholeBlob = m.blob;
				wholeWaiter?.(m.blob);
			}
			return;
		}
		// The full file arrived: no more network round-trips. Shrink block cache to the local-blob cap.
		if (source?.kind !== "url") return;
		if (m.blob.size === fileLen) {
			source = { kind: "blob", blob: m.blob };
			blockSize = BLOB_BLOCK;
			cache?.setMax(BLOB_CACHE_MAX);
		} else if (!doc) wholeBlob = m.blob;
		return;
	}
	if (m.t === "block") {
		if (!cache) early.push([m.start, m.data]);
		else if (source?.kind === "url") cache.seed(m.start, m.data);
		return;
	}
	if (m.t === "warmup") {
		if (port || warmed) return;
		const url = m.wasmUrl;
		const jsUrl = m.pdfiumJsUrl;
		wasmUrl = url;
		pdfiumJsUrl = jsUrl;
		const ready = loadPdfium(url, m.module, jsUrl).then((instance) => {
			instance.PDFiumExt_Init();
			return instance;
		});
		ready.catch(() => {});
		warmed = { wasmUrl: url, pdfiumJsUrl: jsUrl, ready };
		return;
	}
	if (m.t !== "init") return;
	open(m).catch((err) => {
		const message = String((err as Error)?.stack ?? err);
		if (port) send({ t: "error", message, code: trapKind(err) ? "wasm-trap" : "unknown", phase: "document-load" });
		else console.error(message);
	});
};
