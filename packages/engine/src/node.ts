/// <reference types="node" />
// Server-side text extraction and agent-first PDF editing with the viewer's own
// PDFium build and coordinate model: character ranges, visual lines, and EditOps
// computed here match the browser viewer identically.

import { readFile } from "node:fs/promises";
import { type PdfAnnotation, readAnnotations } from "./annotations";
import { pageTransform, readCharBoxes, type Xf } from "./char-boxes";
import { Editor } from "./edit";
import type {
	EditableAnnotationSubtype,
	EditHistory,
	EditHistoryEntry,
	EditOp,
	EditOptions,
	EditOutcome,
	EditRgb,
	FontName,
	PageLine,
	PageObject,
	PageSnapshot,
	RegisterFontOptions,
	StdFont,
	TextFitMode,
} from "./edit-types";
import { EngineError } from "./errors";
import { applyFormOp, type FormContext, readWidgets } from "./form-fill";
import type { FormWidget } from "./forms";
import { init, type Pdfium } from "./pdfium/pdfium.js";
import type { PageSize } from "./protocol";
import { openErrorCode } from "./range";
import { PageText, type Rect } from "./text";

export { EngineError } from "./errors";
export type { AnnotationKind, AnnotationReply, PdfAnnotation } from "./annotations";
export type { FormWidget } from "./forms";
export type { ErrorCode, PageSize } from "./protocol";
export { type Line, PageText, type Rect, type SelectionTextOptions } from "./text";
export type {
	EditableAnnotationSubtype,
	EditHistory,
	EditHistoryEntry,
	EditOp,
	EditOptions,
	EditOutcome,
	EditRgb,
	FontName,
	PageLine,
	PageObject,
	PageSnapshot,
	RegisterFontOptions,
	StdFont,
	TextFitMode,
};

export interface LoadPdfiumOptions {
	/** pdfium.wasm as bytes, a compiled module, or a file path; defaults to the copy next to this file */
	wasm?: Uint8Array | ArrayBuffer | WebAssembly.Module | string;
}

export interface OpenOptions {
	password?: string;
}

/** One page's text, exactly as the viewer's `pageTextMap(page)` sees it. */
export interface PdfPageText {
	/** 0-based page index */
	page: number;
	/** page points as displayed (rotation applied), top-left origin */
	size: PageSize;
	/** the viewer's page text (`pageTextMap().text`): offsets into it are citation ranges */
	text: string;
	/** PDFium char index of each UTF-16 unit of `text` (`pageTextMap().chars`) */
	chars: Int32Array;
	/** the viewer's text model for this page (lines, hit testing, selection rects) */
	model: PageText;
	/** Selection rects, as the viewer draws them, for `text` offsets [start, end). */
	rects(start: number, end: number): Rect[];
}

export interface PdfDocument {
	readonly pageCount: number;
	pageSize(page: number): PageSize;
	pageText(page: number): PdfPageText;
	/** Top-level content objects on `page` with page-point boxes (top-left origin). */
	pageObjects(page: number): PageObject[];
	/** Structured agent snapshot of `page`: reconstructed visual lines, objects, annotations, and form widgets. */
	inspectPage(page: number): PageSnapshot;
	/** Registers a custom TrueType/OpenType font for Unicode text editing. */
	registerFont(name: string, data: Uint8Array, options?: RegisterFontOptions): void;
	/** Applies a single edit op (pass `{ dryRun: true }` to preflight without mutating). */
	edit(op: EditOp, options?: EditOptions): EditOutcome;
	/** Applies an atomic batch of edit ops as one undoable transaction (rolls back on any error). */
	editBatch(ops: readonly EditOp[], options?: EditOptions): EditOutcome;
	/** Reverses the last committed edit transaction (`null` when nothing to undo). */
	undo(): EditOutcome | null;
	/** Re-applies the last undone edit transaction (`null` when nothing to redo). */
	redo(): EditOutcome | null;
	/** Serializable edit history for inspection, diffing, or client replay. */
	editHistory(): EditHistory;
	/** Serializes the current (edited) PDF document to bytes. */
	save(incremental?: boolean): Uint8Array;
	/** bytes held by the WASM heap (all documents of this instance) */
	heapBytes(): number;
	close(): void;
}

export interface PdfiumText {
	open(bytes: Uint8Array, options?: OpenOptions): PdfDocument;
}

const FORMTYPE_NONE = 0;

type Emscripten = { HEAPU8: Uint8Array; addFunction: (f: (...a: number[]) => number, sig: string) => number };

async function wasmSource(wasm: LoadPdfiumOptions["wasm"]): Promise<Uint8Array | ArrayBuffer | WebAssembly.Module> {
	if (wasm === undefined) return readFile(new URL("./pdfium.wasm", import.meta.url));
	if (typeof wasm === "string") return readFile(wasm);
	return wasm;
}

/** Starts one PDFium WASM instance. Documents opened on it share its heap and run one call at a time. */
export async function loadPdfium(options: LoadPdfiumOptions = {}): Promise<PdfiumText> {
	const source = await wasmSource(options.wasm);
	const P: Pdfium = await init({
		instantiateWasm(imports: WebAssembly.Imports, receive: (instance: WebAssembly.Instance, module: WebAssembly.Module) => void) {
			const ready: Promise<WebAssembly.WebAssemblyInstantiatedSource> =
				source instanceof WebAssembly.Module
					? WebAssembly.instantiate(source, imports).then((instance) => ({ instance, module: source }))
					: WebAssembly.instantiate(source as BufferSource, imports);
			ready.then(({ instance, module }) => receive(instance, module));
			return {};
		},
	});
	P.PDFiumExt_Init();
	const em = P.pdfium as unknown as Emscripten;
	const heap = () => em.HEAPU8;
	const { malloc, free } = P.pdfium.wasmExports;
	const files = new Map<number, Uint8Array>();
	let nextFile = 1;
	// int GetBlock(void* param, unsigned long position, unsigned char* buf, unsigned long size)
	const getBlock = em.addFunction((param: number, position: number, buf: number, size: number) => {
		const bytes = files.get(param);
		const start = position >>> 0;
		const end = start + (size >>> 0);
		if (!bytes || end > bytes.length) return 0;
		heap().set(bytes.subarray(start, end), buf);
		return 1;
	}, "iiiii");

	return {
		open(bytes, { password } = {}) {
			const id = nextFile++;
			files.set(id, bytes);
			// FPDF_FILEACCESS { unsigned long m_FileLen; GetBlock* m_GetBlock; void* m_Param; }
			const access = malloc(12);
			new Uint32Array(heap().buffer, access, 3).set([bytes.length, getBlock, id]);
			let doc = P.FPDF_LoadCustomDocument(access, password ?? "");
			if (!doc) {
				const code = openErrorCode(P.FPDF_GetLastError(), false);
				files.delete(id);
				free(access);
				throw new EngineError(`PDFium could not open the document (${code})`, code, "document-load");
			}
			let form = 0;
			const initForm = () => {
				if (P.FPDF_GetFormType(doc) === FORMTYPE_NONE) return;
				const info = P.PDFiumExt_OpenFormFillInfo();
				form = P.PDFiumExt_InitFormFillEnvironment(doc, info);
				if (form) P.FPDF_SetFormFieldHighlightAlpha(form, 0);
			};
			initForm();

			let pageCount = P.FPDF_GetPageCount(doc);
			const sizes: PageSize[] = [];
			const openPages = new Map<number, number>();
			const xfs = new Map<number, { xf: Xf; inverse: Xf }>();
			let closed = false;
			let editor: Editor | null = null;

			const assertOpen = () => {
				if (closed) throw new Error("lector-engine: document is closed");
			};

			const closePageHandle = (handle: number) => {
				if (form) P.FORM_OnBeforeClosePage(handle, form);
				P.FPDF_ClosePage(handle);
			};

			const pageSize = (page: number): PageSize => {
				assertOpen();
				let size = sizes[page];
				if (!size) {
					const mem = malloc(8);
					try {
						P.FPDF_GetPageSizeByIndexF(doc, page, mem);
						const wh = new Float32Array(heap().buffer, mem, 2);
						size = { w: wh[0]!, h: wh[1]! };
					} finally {
						free(mem);
					}
					sizes[page] = size;
				}
				return size;
			};

			const MAX_NODE_UNEDITED_PAGES = 8;
			const loadPage = (page: number): number => {
				const hit = openPages.get(page);
				if (hit) {
					// Refresh LRU position.
					openPages.delete(page);
					openPages.set(page, hit);
					return hit;
				}
				// Evict oldest unedited pages so iterating inspectPage() across large PDFs stays bounded in memory.
				const limit = MAX_NODE_UNEDITED_PAGES + (editor?.edited.size ?? 0);
				for (const [oldIdx, oldHandle] of openPages) {
					if (openPages.size < limit) break;
					if (editor?.edited.has(oldIdx)) continue;
					openPages.delete(oldIdx);
					closePageHandle(oldHandle);
				}
				const handle = P.FPDF_LoadPage(doc, page);
				if (!handle) throw new EngineError(`PDFium could not load page ${page}`, "parse", "text");
				if (form) P.FORM_OnAfterLoadPage(handle, form);
				openPages.set(page, handle);
				return handle;
			};

			const transformFor = (page: number) => {
				let hit = xfs.get(page);
				if (!hit) {
					const size = pageSize(page);
					hit = pageTransform(P, heap, loadPage(page), size.w, size.h);
					xfs.set(page, hit);
				}
				return hit;
			};

			const formCtx = (): FormContext | null => {
				if (!form) return null;
				return {
					P,
					doc,
					form,
					heap,
					withPage: (i, fn) => fn(loadPage(i)),
					toPage: (i, x, y) => transformFor(i).xf(x, y),
					toUser: (i, x, y) => transformFor(i).inverse(x, y),
				};
			};

			const getEditor = (): Editor => {
				assertOpen();
				editor ??= new Editor({
					P,
					doc: () => doc,
					pageCount: () => (pageCount = P.FPDF_GetPageCount(doc)),
					pageSize,
					page: loadPage,
					toPage: (i, x, y) => transformFor(i).xf(x, y),
					toUser: (i, x, y) => transformFor(i).inverse(x, y),
					resized: (i) => {
						delete sizes[i];
						xfs.delete(i);
					},
					removed: (i) => {
						const next = new Map<number, number>();
						for (const [k, v] of openPages) {
							if (k === i) closePageHandle(v);
							else next.set(k > i ? k - 1 : k, v);
						}
						openPages.clear();
						for (const [k, v] of next) openPages.set(k, v);
						sizes.splice(i, 1);
						xfs.clear();
					},
					restructured: () => {
						for (const h of openPages.values()) closePageHandle(h);
						openPages.clear();
						sizes.length = 0;
						xfs.clear();
					},
					reopen: () => {
						for (const h of openPages.values()) closePageHandle(h);
						openPages.clear();
						sizes.length = 0;
						xfs.clear();
						if (form) P.PDFiumExt_ExitFormFillEnvironment(form);
						form = 0;
						P.FPDF_CloseDocument(doc);
						doc = P.FPDF_LoadCustomDocument(access, password ?? "");
						if (!doc) throw new Error("lector-engine: could not reopen document to replay edits");
						initForm();
						pageCount = P.FPDF_GetPageCount(doc);
					},
					readAnnotations: (i) => readAnnotations({ P, heap, toPage: transformFor(i).xf }, i, loadPage(i)),
					readWidgets: (i) => {
						const ctx = formCtx();
						return ctx ? readWidgets(ctx, i, loadPage(i)) : [];
					},
					applyFormField: (i, widget, value) => {
						const ctx = formCtx();
						if (!ctx) return null;
						if (widget.kind === "text") {
							applyFormOp(ctx, { k: "text", page: i, index: widget.index, value }, false);
						} else if (widget.kind === "combo" || widget.kind === "list") {
							const opts = widget.options ?? [];
							let optIdx = opts.indexOf(value);
							if (optIdx < 0 && /^\d+$/.test(value)) {
								const n = Number(value);
								if (n >= 0 && n < opts.length) optIdx = n;
							}
							if (optIdx < 0) throw new Error(`option "${value}" not found in field "${widget.name}"`);
							applyFormOp(ctx, { k: "choose", page: i, index: widget.index, option: optIdx }, false);
						} else if (widget.kind === "checkbox" || widget.kind === "radio") {
							const wantChecked = value !== "" && value !== "Off" && value !== "false" && value !== "0";
							const isChecked = widget.value !== "" && widget.value !== "Off";
							if (wantChecked !== isChecked) {
								const cx = (widget.rect[0] + widget.rect[2]) * 0.5;
								const cy = (widget.rect[1] + widget.rect[3]) * 0.5;
								applyFormOp(ctx, { k: "click", page: i, x: cx, y: cy, mods: 0 }, false);
							}
						} else {
							throw new Error(`form field "${widget.name}" has unsupported kind "${widget.kind}"`);
						}
						return widget.rect;
					},
				});
				return editor;
			};

			const syncCount = () => {
				pageCount = P.FPDF_GetPageCount(doc);
			};

			return {
				get pageCount() {
					return pageCount;
				},
				pageSize,
				heapBytes: () => heap().length,
				pageText(page) {
					assertOpen();
					if (!(page >= 0 && page < pageCount)) throw new RangeError(`page ${page} out of range (0..${pageCount - 1})`);
					const size = pageSize(page);
					const cached = openPages.get(page);
					const handle = cached ?? P.FPDF_LoadPage(doc, page);
					if (!handle) throw new EngineError(`PDFium could not load page ${page}`, "parse", "text");
					let codes: Uint32Array;
					let boxes: Float32Array;
					try {
						({ codes, boxes } = readCharBoxes(P, heap, handle, pageTransform(P, heap, handle, size.w, size.h).xf, size));
					} finally {
						if (!cached) P.FPDF_ClosePage(handle);
					}
					const model = new PageText(codes, boxes, size.h);
					const { text, chars } = model.textWithMap();
					return {
						page,
						size,
						text,
						chars,
						model,
						rects(start, end) {
							if (end <= start) return [];
							const from = chars[start] ?? 0;
							return model.rects(from, (chars[end - 1] ?? from) + 1);
						},
					};
				},
				pageObjects: (page) => getEditor().objects(page),
				inspectPage: (page) => getEditor().inspectPage(page),
				registerFont: (name, data, opts) => getEditor().registerFont(name, data, opts),
				edit: (op, opts) => {
					const out = getEditor().apply(op, opts);
					syncCount();
					return out;
				},
				editBatch: (ops, opts) => {
					const out = getEditor().apply(ops, opts);
					syncCount();
					return out;
				},
				undo: () => {
					const out = getEditor().undo();
					syncCount();
					return out;
				},
				redo: () => {
					const out = getEditor().redo();
					syncCount();
					return out;
				},
				editHistory: () => getEditor().history(),
				save: (incremental = false) => getEditor().save(incremental),
				close() {
					if (closed) return;
					closed = true;
					editor?.dispose();
					editor = null;
					for (const h of openPages.values()) closePageHandle(h);
					openPages.clear();
					xfs.clear();
					if (form) P.PDFiumExt_ExitFormFillEnvironment(form);
					form = 0;
					P.FPDF_CloseDocument(doc);
					files.delete(id);
					free(access);
				},
			};
		},
	};
}
