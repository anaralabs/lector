// Agent-first & interactive PDF content editor on top of PDFium WASM.
// Works identically inside every browser raster worker and in Node (`src/node.ts`).
//
// Design guarantees:
// - Instance-scoped PDFium handle (zero module globals).
// - Atomic multi-op transactions with full rollback on error and `dryRun` preflight.
// - Explicit WASM memory (`try/finally`) and detached object handle cleanup.
// - Custom TrueType Unicode font registration (`FPDFText_LoadFont`) + automatic fallback.
// - Semantic ops (`replace-text`, `redact` by `match`, `add-annotation` by `match`,
//   `set-form-field` by `name`) so agents never depend on shifting raw object indices.

import type { PdfAnnotation } from "./annotations";
import { boxesOverlap, findLineMatches, groupPageLines, nextRightNeighborX, unionBox, wrapText } from "./edit-lines";
import type {
	EditableAnnotationSubtype,
	EditHistory,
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
} from "./edit-types";
import type { Box, FormOp, FormWidget } from "./forms";
import type { Pdfium } from "./pdfium/pdfium.js";
import type { PageSize } from "./protocol";

const FPDF_PAGEOBJ_TEXT = 1;
const FPDF_FONT_TRUETYPE = 2;
const FPDF_INCREMENTAL = 1;
const FPDF_NO_INCREMENTAL = 2;
const FONT_FIXED = 1;
const FONT_SERIF = 2;
const FONT_ITALIC = 64;
const FPDF_FILLMODE_ALTERNATE = 1;
const FPDF_ANNOT_TEXT = 1;
const FPDF_ANNOT_FREETEXT = 3;
const FPDF_ANNOT_HIGHLIGHT = 9;
const FPDF_ANNOT_UNDERLINE = 10;
const FPDF_ANNOT_STRIKEOUT = 12;
const FPDF_ANNOT_REDACT = 28;
const COLORTYPE_COLOR = 0;

const OBJ_TYPES: PageObject["type"][] = ["unknown", "text", "path", "image", "shading", "form"];

const STD_FONTS = new Set<StdFont>([
	"Helvetica",
	"Helvetica-Bold",
	"Helvetica-Oblique",
	"Helvetica-BoldOblique",
	"Times-Roman",
	"Times-Bold",
	"Times-Italic",
	"Times-BoldItalic",
	"Courier",
	"Courier-Bold",
	"Courier-Oblique",
	"Courier-BoldOblique",
]);

const ANNOT_SUBTYPE_CODE: Record<EditableAnnotationSubtype, number> = {
	note: FPDF_ANNOT_TEXT,
	freetext: FPDF_ANNOT_FREETEXT,
	highlight: FPDF_ANNOT_HIGHLIGHT,
	underline: FPDF_ANNOT_UNDERLINE,
	strikeout: FPDF_ANNOT_STRIKEOUT,
};

type Xy = [number, number];

export interface EditError extends Error {
	opIndex?: number;
}

export interface EditHost {
	P: Pdfium;
	doc(): number;
	pageCount(): number;
	pageSize(index: number): PageSize;
	/** loaded page handle, kept loaded while it has un-flushed edits */
	page(index: number): number;
	/** page points (top-left) -> PDF user space, and back */
	toUser(index: number, x: number, y: number): Xy;
	toPage(index: number, x: number, y: number): Xy;
	/** page `index` changed size, cropbox, or orientation: drop cached sizes and transforms */
	resized(index: number): void;
	/** page `index` was modified in-place: drop cached image boxes and note icon caches */
	invalidated?(index: number): void;
	/** page `index` is gone: close its handle and shift later pages down */
	removed(index: number): void;
	/** page order changed (insert/move): drop cached handles/sizes/transforms */
	restructured?(): void;
	/** close every page and reopen the original document (replay starts from here) */
	reopen(): void;
	/** replay one standalone interactive form op at its exact causal position during replay() */
	replayFormOp?(op: FormOp): void;
	/** read markup annotations for `inspectPage` */
	readAnnotations?(index: number): PdfAnnotation[];
	/** read AcroForm widgets for `inspectPage` and `set-form-field` */
	readWidgets?(index: number): FormWidget[];
	/** fill an AcroForm widget (text, combo/list, checkbox/radio) and return its rect */
	applyFormField?(index: number, widget: FormWidget, value: string): Box | null;
}

interface SubEntry {
	op: EditOp;
	/** exact inverse when cheap and lossless; otherwise undo replays the log */
	undo?: () => void;
	redo?: () => void;
	/** handles created/removed by this step that must be destroyed if orphaned on truncate/dispose */
	cleanup?: () => void;
	outcome: EditOutcome;
}

interface TransactionEntry {
	label?: string;
	ops: EditOp[];
	steps: SubEntry[];
	outcome: EditOutcome;
	/** standalone interactive form ops applied after this transaction (replayed in causal order) */
	postForms: FormOp[];
}

interface RegisteredFont {
	data: Uint8Array;
	fallback: boolean;
}

const utf16Decoder = new TextDecoder("utf-16le");
const utf8Decoder = new TextDecoder();

function isStdFont(name: string): name is StdFont {
	return STD_FONTS.has(name as StdFont);
}

/**
 * Merges a list of per-step outcomes into one transaction `EditOutcome`.
 */
function mergeOutcomes(steps: readonly EditOutcome[], label?: string): EditOutcome {
	if (steps.length === 1) {
		const single = steps[0]!;
		const regions: Record<number, Box | null> = {};
		for (const p of single.pages) regions[p] = single.region ?? null;
		return { ...single, ...(Object.keys(regions).length > 0 && { regions }), ...(label !== undefined && { label }) };
	}
	const pageSet = new Set<number>();
	const regions: Record<number, Box | null> = {};
	let structure = false;
	let resized = false;
	let overflow = 0;
	let matched = 0;
	let hasMatched = false;
	for (const s of steps) {
		if (s.structure) structure = true;
		if (s.resized) resized = true;
		if (s.overflow && s.overflow > overflow) overflow = s.overflow;
		if (s.matched !== undefined) {
			matched += s.matched;
			hasMatched = true;
		}
		for (const p of s.pages) {
			pageSet.add(p);
			if (s.resized || !s.region) {
				regions[p] = null;
			} else if (regions[p] === undefined) {
				regions[p] = s.region;
			} else if (regions[p] !== null) {
				regions[p] = unionBox(regions[p]!, s.region);
			}
		}
	}
	const pages = [...pageSet].sort((a, b) => a - b);
	const singleRegion = pages.length === 1 ? (regions[pages[0]!] ?? undefined) : undefined;
	return {
		pages,
		structure,
		...(resized && { resized: true }),
		...(overflow > 0 && { overflow }),
		...(hasMatched && { matched }),
		...(singleRegion && { region: singleRegion }),
		...(pages.length > 0 && { regions }),
		steps: [...steps],
		...(label !== undefined && { label }),
	};
}

export class Editor {
	private log: TransactionEntry[] = [];
	/** transactions [0, cursor) are applied */
	private cursor = 0;
	/** Standard-14 font handles loaded into the current doc */
	private stdFonts = new Map<StdFont, number>();
	/** custom TrueType font bytes registered by caller (survive reopen/replay) */
	private registeredFonts = new Map<string, RegisteredFont>();
	/** custom font handles loaded into the current doc */
	private customFonts = new Map<string, number>();
	/** pages with content-stream edits not yet written by FPDFPage_GenerateContent */
	private dirty = new Set<number>();
	/** pages whose handles must stay loaded until flushed or reopened */
	readonly edited = new Set<number>();
	/** monotonically increasing counter for deterministic `/NM` annotation ids */
	private annotSeq = 0;
	/** bumped on every page/doc mutation so mid-op throws always trigger full rollback */
	private mutationSeq = 0;
	/** in-flight steps during `apply()`, scanned by `evictPage()` to prevent stale handles */
	private activeSteps: SubEntry[] | null = null;
	/** standalone interactive form ops applied before any content edit transaction */
	private preForms: FormOp[] = [];
	private host: EditHost;

	constructor(host: EditHost) {
		this.host = host;
	}

	private get P(): Pdfium {
		return this.host.P;
	}

	private heap(): Uint8Array {
		return (this.P.pdfium as unknown as { HEAPU8: Uint8Array }).HEAPU8;
	}

	private malloc(n: number): number {
		return this.P.pdfium.wasmExports.malloc(n);
	}

	private free(ptr: number): void {
		if (ptr) this.P.pdfium.wasmExports.free(ptr);
	}

	private wide(text: string): number {
		const ptr = this.malloc((text.length + 1) * 2);
		const u16 = new Uint16Array(this.heap().buffer, ptr, text.length + 1);
		for (let i = 0; i < text.length; i++) u16[i] = text.charCodeAt(i);
		u16[text.length] = 0;
		return ptr;
	}

	private readBytes(fn: (buf: number, len: number) => number, utf16: boolean): string {
		const len = fn(0, 0);
		if (len <= 0) return "";
		const buf = this.malloc(len);
		try {
			fn(buf, len);
			const bytes = this.heap().slice(buf, buf + len);
			return (utf16 ? utf16Decoder : utf8Decoder).decode(bytes).replace(/\0+$/, "");
		} finally {
			this.free(buf);
		}
	}

	get canUndo(): boolean {
		return this.cursor > 0;
	}

	get canRedo(): boolean {
		return this.cursor < this.log.length;
	}

	get depth(): number {
		return this.cursor;
	}

	history(): EditHistory {
		return {
			cursor: this.cursor,
			canUndo: this.canUndo,
			canRedo: this.canRedo,
			entries: this.log.map((e) => ({
				...(e.label !== undefined && { label: e.label }),
				ops: e.ops,
				outcome: e.outcome,
			})),
		};
	}

	/** Registers a TrueType/OpenType font for Unicode editing (survives reopen/replay). */
	registerFont(name: string, data: Uint8Array, options: RegisterFontOptions = {}): void {
		if (!name.trim()) throw new Error("font name must be non-empty");
		if (!data.byteLength) throw new Error(`font "${name}" has empty data`);
		const copy = data.slice();
		// Validate immediately that PDFium accepts the font bytes.
		const handle = this.loadCustomFontHandle(copy);
		if (!handle) throw new Error(`PDFium could not load TrueType font "${name}"`);
		const prev = this.customFonts.get(name);
		if (prev) this.P.FPDFFont_Close(prev);
		this.registeredFonts.set(name, { data: copy, fallback: options.fallback !== false });
		this.customFonts.set(name, handle);
	}

	/** Records a standalone interactive form op at the current cursor so replay preserves causal order. */
	recordExternalForm(op: FormOp): void {
		if (this.cursor === 0) this.preForms.push(op);
		else this.log[this.cursor - 1]!.postForms.push(op);
	}

	/**
	 * Applies one op or an atomic batch of ops.
	 * On error, rolls back every earlier op (and any partial write from the failing op) so the document is never half-edited.
	 * With `options.dryRun`, validates and returns full outcomes without mutating the document.
	 */
	apply(input: EditOp | readonly EditOp[], options: EditOptions = {}): EditOutcome {
		const ops = Array.isArray(input) ? [...input] : [input];
		if (!ops.length) throw new Error("edit batch must contain at least one op");

		const executed: SubEntry[] = [];
		const savedAnnotSeq = this.annotSeq;
		const rollbackExecuted = (forceReplay: boolean) => {
			this.annotSeq = savedAnnotSeq;
			if (!forceReplay && executed.length === 0) return;
			const allReversible = !forceReplay && executed.length > 0 && executed.every((s) => !!s.undo);
			if (allReversible) {
				for (let i = executed.length - 1; i >= 0; i--) executed[i]!.undo!();
				for (let i = executed.length - 1; i >= 0; i--) executed[i]!.cleanup?.();
			} else {
				for (let i = executed.length - 1; i >= 0; i--) executed[i]!.cleanup?.();
				this.replay();
			}
		};

		this.activeSteps = executed;
		try {
			for (let i = 0; i < ops.length; i++) {
				const seqBefore = this.mutationSeq;
				try {
					executed.push(this.runOne(ops[i]!));
				} catch (err) {
					const partialMutation = this.mutationSeq !== seqBefore;
					rollbackExecuted(partialMutation);
					const error: EditError = err instanceof Error ? err : new Error(String(err));
					error.opIndex = i;
					throw error;
				}
			}
		} finally {
			this.activeSteps = null;
		}

		const outcome = mergeOutcomes(
			executed.map((e) => e.outcome),
			options.label,
		);

		if (options.dryRun) {
			rollbackExecuted(false);
			return { ...outcome, dryRun: true };
		}

		// Truncate redo tail and destroy any detached handles owned by discarded entries.
		for (let i = this.cursor; i < this.log.length; i++) {
			for (const step of this.log[i]!.steps) step.cleanup?.();
		}
		this.log.length = this.cursor;
		this.log.push({ ...(options.label !== undefined && { label: options.label }), ops, steps: executed, outcome, postForms: [] });
		this.cursor++;
		return outcome;
	}

	undo(): EditOutcome | null {
		if (!this.cursor) return null;
		const tx = this.log[--this.cursor]!;
		const allReversible = tx.steps.length > 0 && tx.steps.every((s) => !!s.undo);
		if (allReversible) {
			for (let i = tx.steps.length - 1; i >= 0; i--) tx.steps[i]!.undo!();
		} else {
			this.replay();
		}
		return { ...tx.outcome, undone: true };
	}

	redo(): EditOutcome | null {
		if (this.cursor >= this.log.length) return null;
		const tx = this.log[this.cursor]!;
		const allReversible = tx.steps.length > 0 && tx.steps.every((s) => !!s.redo);
		if (allReversible) {
			for (let i = 0; i < tx.steps.length; i++) tx.steps[i]!.redo!();
		} else {
			for (const step of tx.steps) step.cleanup?.();
			const replayed: SubEntry[] = [];
			this.activeSteps = replayed;
			try {
				for (const op of tx.ops) replayed.push(this.runOne(op));
			} finally {
				this.activeSteps = null;
			}
			tx.steps = replayed;
			tx.outcome = mergeOutcomes(
				replayed.map((s) => s.outcome),
				tx.label,
			);
		}
		this.cursor++;
		return tx.outcome;
	}

	/** Flushes dirty page edits into their PDF content streams so handles can be closed or saved. */
	flushDirty(pageIndex?: number): void {
		if (pageIndex !== undefined) {
			if (!this.dirty.has(pageIndex)) return;
			this.P.FPDFPage_GenerateContent(this.host.page(pageIndex));
			this.dirty.delete(pageIndex);
			return;
		}
		for (const index of this.dirty) this.P.FPDFPage_GenerateContent(this.host.page(index));
		this.dirty.clear();
	}

	/**
	 * Safely prepares an edited page to be closed under memory pressure:
	 * flushes content to the PDF stream and converts any exact-inverse undo closures
	 * referencing handles on that page (in `log` or in-flight `activeSteps`) into safe replay-undo.
	 */
	evictPage(pageIndex: number): void {
		this.flushDirty(pageIndex);
		this.edited.delete(pageIndex);
		const strip = (steps: readonly SubEntry[]) => {
			for (const step of steps) {
				if (step.outcome.pages.includes(pageIndex)) {
					step.cleanup?.();
					step.undo = undefined;
					step.redo = undefined;
					step.cleanup = undefined;
				}
			}
		};
		for (const tx of this.log) strip(tx.steps);
		if (this.activeSteps) strip(this.activeSteps);
	}

	/** Releases detached handles and font caches when tearing down the document. */
	dispose(): void {
		for (const tx of this.log) {
			for (const step of tx.steps) step.cleanup?.();
		}
		this.log = [];
		this.preForms = [];
		this.cursor = 0;
		this.closeFonts();
		this.dirty.clear();
		this.edited.clear();
	}

	private closeFonts(): void {
		for (const f of this.stdFonts.values()) this.P.FPDFFont_Close(f);
		for (const f of this.customFonts.values()) this.P.FPDFFont_Close(f);
		this.stdFonts.clear();
		this.customFonts.clear();
	}

	/** Reopens the original document and replays forms + committed transactions [0, cursor) in exact causal order. */
	private replay(): void {
		for (const tx of this.log) {
			for (const step of tx.steps) step.cleanup?.();
			tx.steps = [];
		}
		this.closeFonts();
		this.dirty.clear();
		this.edited.clear();
		this.annotSeq = 0;
		this.host.reopen();
		if (this.host.replayFormOp) {
			for (const fop of this.preForms) this.host.replayFormOp(fop);
		}
		for (let i = 0; i < this.cursor; i++) {
			const tx = this.log[i]!;
			const steps: SubEntry[] = [];
			this.activeSteps = steps;
			try {
				for (const op of tx.ops) steps.push(this.runOne(op));
			} finally {
				this.activeSteps = null;
			}
			tx.steps = steps;
			tx.outcome = mergeOutcomes(
				steps.map((s) => s.outcome),
				tx.label,
			);
			if (this.host.replayFormOp) {
				for (const fop of tx.postForms) this.host.replayFormOp(fop);
			}
		}
	}

	private touch(index: number): void {
		this.mutationSeq++;
		this.dirty.add(index);
		this.edited.add(index);
		this.host.invalidated?.(index);
	}

	private checkPage(index: number): void {
		const count = this.host.pageCount();
		if (!Number.isInteger(index) || index < 0 || index >= count) {
			throw new RangeError(count === 0 ? `page ${index} out of range (document has 0 pages)` : `page ${index} out of range (0..${count - 1})`);
		}
	}

	private runOne(op: EditOp): SubEntry {
		switch (op.kind) {
			case "set-text":
				return this.setText(op);
			case "replace-text":
				return this.replaceText(op);
			case "add-text":
				return this.addText(op);
			case "delete-object":
				return this.deleteObject(op);
			case "move-object":
				return this.moveObject(op);
			case "transform-object":
				return this.transformObject(op);
			case "add-rect":
				return this.addRect(op);
			case "add-image":
				return this.addImage(op);
			case "redact":
				return this.redact(op);
			case "add-annotation":
				return this.addAnnotation(op);
			case "delete-annotation":
				return this.deleteAnnotation(op);
			case "set-form-field":
				return this.setFormField(op);
			case "rotate-page":
				return this.rotatePage(op);
			case "delete-page":
				return this.deletePage(op);
			case "insert-page":
				return this.insertPage(op);
			case "move-pages":
				return this.movePages(op);
			case "crop-page":
				return this.cropPage(op);
			case "set-metadata":
				return this.setMetadata(op);
		}
	}

	// ------------------------------------------------------------ inspection

	objects(index: number): PageObject[] {
		this.checkPage(index);
		const page = this.host.page(index);
		const tp = this.P.FPDFText_LoadPage(page);
		const mem = this.malloc(24);
		const out: PageObject[] = [];
		try {
			const n = this.P.FPDFPage_CountObjects(page);
			for (let i = 0; i < n; i++) {
				const obj = this.P.FPDFPage_GetObject(page, i);
				const type = OBJ_TYPES[this.P.FPDFPageObj_GetType(obj)] ?? "unknown";
				const box = this.bounds(index, obj, mem);
				if (!box) continue;
				const entry: PageObject = { index: i, type, box };
				if (type === "text") {
					entry.text = tp ? this.readBytes((b, l) => this.P.FPDFTextObj_GetText(obj, tp, b, l), true) : "";
					this.P.FPDFTextObj_GetFontSize(obj, mem);
					const raw = new Float32Array(this.heap().buffer, mem, 1)[0]!;
					// TeX/Springer output sets `1 Tf` and scales glyphs through the text matrix.
					const m = this.P.FPDFPageObj_GetMatrix(obj, mem) ? new Float32Array(this.heap().buffer, mem, 4) : null;
					entry.size = m ? raw * Math.hypot(m[2]!, m[3]!) : raw;
					const font = this.P.FPDFTextObj_GetFont(obj);
					entry.font = this.readBytes((b, l) => this.P.FPDFFont_GetBaseFontName(font, b, l), false);
					entry.embedded = this.P.FPDFFont_GetIsEmbedded(font) === 1;
					entry.flags = this.P.FPDFFont_GetFlags(font);
					if (this.P.FPDFPageObj_GetFillColor(obj, mem, mem + 4, mem + 8, mem + 12)) {
						const c = new Uint32Array(this.heap().buffer, mem, 3);
						entry.color = [c[0]!, c[1]!, c[2]!];
					}
					entry.invisible = this.P.FPDFTextObj_GetTextRenderMode(obj) === 3;
				}
				out.push(entry);
			}
		} finally {
			this.free(mem);
			if (tp) this.P.FPDFText_ClosePage(tp);
		}
		return out;
	}

	/** Structured page snapshot designed for AI agents: lines, objects, annotations, widgets. */
	inspectPage(index: number): PageSnapshot {
		this.checkPage(index);
		const page = this.host.page(index);
		const objects = this.objects(index);
		const lines = groupPageLines(objects);
		const rot = (((this.P.FPDFPage_GetRotation(page) % 4) + 4) % 4) * 90;
		return {
			page: index,
			size: this.host.pageSize(index),
			rotation: rot as 0 | 90 | 180 | 270,
			lines,
			objects,
			annotations: this.host.readAnnotations?.(index) ?? [],
			widgets: this.host.readWidgets?.(index) ?? [],
		};
	}

	private bounds(index: number, obj: number, mem: number): Box | null {
		if (!this.P.FPDFPageObj_GetBounds(obj, mem, mem + 4, mem + 8, mem + 12)) return null;
		const [l, b, r, t] = new Float32Array(this.heap().buffer, mem, 4);
		let x0 = Infinity;
		let y0 = Infinity;
		let x1 = -Infinity;
		let y1 = -Infinity;
		for (const [x, y] of [
			[l!, b!],
			[r!, b!],
			[l!, t!],
			[r!, t!],
		] as const) {
			const [px, py] = this.host.toPage(index, x, y);
			x0 = Math.min(x0, px);
			y0 = Math.min(y0, py);
			x1 = Math.max(x1, px);
			y1 = Math.max(y1, py);
		}
		return [x0, y0, x1, y1];
	}

	private normalizeRect(rect: Box, label: string): Box {
		if (!Array.isArray(rect) || rect.length !== 4 || !rect.every((v) => typeof v === "number" && Number.isFinite(v))) {
			throw new Error(`${label} requires 4 finite coordinates [l, t, r, b]`);
		}
		const l = Math.min(rect[0], rect[2]);
		const t = Math.min(rect[1], rect[3]);
		const r = Math.max(rect[0], rect[2]);
		const b = Math.max(rect[1], rect[3]);
		if (!(r > l && b > t)) throw new Error(`${label} must have positive width and height`);
		return [l, t, r, b];
	}

	private userRect(index: number, rect: Box): [number, number, number, number] {
		const [l, t, r, b] = rect;
		const corners = [
			this.host.toUser(index, l, t),
			this.host.toUser(index, r, t),
			this.host.toUser(index, l, b),
			this.host.toUser(index, r, b),
		];
		let minX = Infinity;
		let minY = Infinity;
		let maxX = -Infinity;
		let maxY = -Infinity;
		for (const [ux, uy] of corners) {
			minX = Math.min(minX, ux);
			minY = Math.min(minY, uy);
			maxX = Math.max(maxX, ux);
			maxY = Math.max(maxY, uy);
		}
		// [left, top, right, bottom] in PDF user space (y-up)
		return [minX, maxY, maxX, minY];
	}

	private object(index: number, obj: number): { page: number; handle: number } {
		this.checkPage(index);
		const page = this.host.page(index);
		const handle = this.P.FPDFPage_GetObject(page, obj);
		if (!handle) throw new Error(`no object ${obj} on page ${index}`);
		return { page, handle };
	}

	// ------------------------------------------------------------ fonts

	private stdFont(name: StdFont): number {
		let font = this.stdFonts.get(name);
		if (!font) {
			font = this.P.FPDFText_LoadStandardFont(this.host.doc(), name);
			if (!font) throw new Error(`no standard font ${name}`);
			this.stdFonts.set(name, font);
		}
		return font;
	}

	private loadCustomFontHandle(data: Uint8Array): number {
		const ptr = this.malloc(data.byteLength);
		try {
			this.heap().set(data, ptr);
			return this.P.FPDFText_LoadFont(this.host.doc(), ptr, data.byteLength, FPDF_FONT_TRUETYPE, true);
		} finally {
			this.free(ptr);
		}
	}

	private customFont(name: string): number {
		const cached = this.customFonts.get(name);
		if (cached) return cached;
		const reg = this.registeredFonts.get(name);
		if (!reg) throw new Error(`font "${name}" is not registered (call registerFont first)`);
		const handle = this.loadCustomFontHandle(reg.data);
		if (!handle) throw new Error(`PDFium could not load registered font "${name}"`);
		this.customFonts.set(name, handle);
		return handle;
	}

	private resolveNamedFont(name: FontName): number {
		if (this.registeredFonts.has(name)) return this.customFont(name);
		if (isStdFont(name)) return this.stdFont(name);
		throw new Error(`unknown font "${name}" (use a Standard-14 face or register a TTF with registerFont)`);
	}

	private fallbackCustomFonts(): { name: string; handle: number }[] {
		const out: { name: string; handle: number }[] = [];
		for (const [name, reg] of this.registeredFonts) {
			if (!reg.fallback) continue;
			out.push({ name, handle: this.customFont(name) });
		}
		return out;
	}

	/** Closest Standard-14 face to `font`, inferred from descriptor flags, weight, and base name. */
	private closestStd(font: number): StdFont {
		const flags = this.P.FPDFFont_GetFlags(font);
		const name = this.readBytes((b, l) => this.P.FPDFFont_GetBaseFontName(font, b, l), false).toLowerCase();
		const bold = this.P.FPDFFont_GetWeight(font) >= 600 || /bold|black|heavy|semibold|demi|cmbx|sfbx/.test(name);
		const italic = (flags & FONT_ITALIC) !== 0 || /italic|oblique|cmti|cmmi|sfti/.test(name);
		const mono = (flags & FONT_FIXED) !== 0 || /courier|mono|cmtt|sftt|consol/.test(name);
		const serif = !mono && ((flags & FONT_SERIF) !== 0 || /times|serif|roman|cmr|nimbusrom|garamond|georgia|minion/.test(name)) && !/sans|arial|helvetica/.test(name);
		if (mono) return bold ? (italic ? "Courier-BoldOblique" : "Courier-Bold") : italic ? "Courier-Oblique" : "Courier";
		if (serif) return bold ? (italic ? "Times-BoldItalic" : "Times-Bold") : italic ? "Times-Italic" : "Times-Roman";
		return bold ? (italic ? "Helvetica-BoldOblique" : "Helvetica-Bold") : italic ? "Helvetica-Oblique" : "Helvetica";
	}

	/**
	 * Verifies whether `font` can encode and draw every visible character of `text`:
	 * encodes on a temporary probe object, verifies round-trip text extraction AND
	 * non-empty glyph bounds (catches subset fonts that map a code point with no outline).
	 */
	private encodes(index: number, font: number, size: number, text: string): boolean {
		const probeText = text.replace(/[\r\n]+/g, " ");
		if (!probeText.trim()) return true;
		const page = this.host.page(index);
		const probe = this.P.FPDFPageObj_CreateTextObj(this.host.doc(), font, size);
		if (!probe) return false;
		const w = this.wide(probeText);
		let ok = false;
		try {
			ok = this.P.FPDFText_SetText(probe, w);
		} finally {
			this.free(w);
		}
		if (!ok) {
			this.P.FPDFPageObj_Destroy(probe);
			return false;
		}
		this.P.FPDFPage_InsertObject(page, probe);
		let tp = 0;
		let box = 0;
		try {
			tp = this.P.FPDFText_LoadPage(page);
			if (!tp) return false;
			const back = this.readBytes((b, l) => this.P.FPDFTextObj_GetText(probe, tp, b, l), true);
			let inked = true;
			box = this.malloc(32);
			const n = this.P.FPDFText_CountChars(tp);
			for (let i = 0; i < n && inked; i++) {
				if (this.P.FPDFText_GetTextObject(tp, i) !== probe) continue;
				const u = this.P.FPDFText_GetUnicode(tp, i);
				if (u <= 32 || this.P.FPDFText_IsGenerated(tp, i)) continue;
				if (!this.P.FPDFText_GetCharBox(tp, i, box, box + 8, box + 16, box + 24)) continue;
				const [l, r, b, t] = new Float64Array(this.heap().buffer, box, 4);
				if (r! - l! <= 0 || t! - b! <= 0) inked = false;
			}
			const norm = (s: string) => s.replace(/\s+/g, "");
			return inked && norm(back) === norm(probeText);
		} finally {
			this.free(box);
			if (tp) this.P.FPDFText_ClosePage(tp);
			this.P.FPDFPage_RemoveObject(page, probe);
			this.P.FPDFPageObj_Destroy(probe);
		}
	}

	/** Measures the advance width of `text` in `font` at `size` points via PDFium glyph metrics. */
	private measureTextWidth(index: number, font: number, size: number, text: string): number {
		if (!text) return 0;
		const probe = this.P.FPDFPageObj_CreateTextObj(this.host.doc(), font, size);
		if (!probe) return text.length * size * 0.55;
		const w = this.wide(text);
		const mem = this.malloc(16);
		try {
			if (!this.P.FPDFText_SetText(probe, w)) return text.length * size * 0.55;
			if (!this.P.FPDFPageObj_GetBounds(probe, mem, mem + 4, mem + 8, mem + 12)) return text.length * size * 0.55;
			const [l, , r] = new Float32Array(this.heap().buffer, mem, 4);
			const width = Math.max(0, r! - l!);
			// Trailing spaces contribute no inked width in GetBounds; add approximate space advance.
			const trailingSpaces = text.length - text.trimEnd().length;
			return width + trailingSpaces * size * 0.28;
		} finally {
			this.free(mem);
			this.free(w);
			this.P.FPDFPageObj_Destroy(probe);
		}
	}

	/** Picks an encoding-capable font for `add-text`, falling back to registered Unicode fonts. */
	private pickAddFont(pageIndex: number, requested: FontName, size: number, text: string): { font: number; name: FontName } {
		const primary = this.resolveNamedFont(requested);
		if (this.encodes(pageIndex, primary, size, text)) return { font: primary, name: requested };
		if (isStdFont(requested)) {
			for (const fb of this.fallbackCustomFonts()) {
				if (this.encodes(pageIndex, fb.handle, size, text)) return { font: fb.handle, name: fb.name };
			}
		}
		throw new Error(`${requested} cannot encode this text (register a Unicode TrueType font via registerFont)`);
	}

	/** Creates a single placed text object in page points (top-left origin, baseline y). */
	private createPlacedTextObj(index: number, font: number, size: number, text: string, x: number, baselineY: number, color: EditRgb): number {
		const obj = this.P.FPDFPageObj_CreateTextObj(this.host.doc(), font, size);
		if (!obj) throw new Error("could not create text object");
		const w = this.wide(text);
		try {
			if (!this.P.FPDFText_SetText(obj, w)) {
				this.P.FPDFPageObj_Destroy(obj);
				throw new Error("PDFium could not set text on new object");
			}
		} finally {
			this.free(w);
		}
		this.P.FPDFPageObj_SetFillColor(obj, color[0], color[1], color[2], 255);
		const [ux, uy] = this.host.toUser(index, x, baselineY);
		const [ax, ay] = this.host.toUser(index, x + 1, baselineY);
		const [bx, by] = this.host.toUser(index, x, baselineY - 1);
		this.P.FPDFPageObj_Transform(obj, ax - ux, ay - uy, bx - ux, by - uy, ux, uy);
		return obj;
	}

	// ------------------------------------------------------------ text ops

	private setText(op: Extract<EditOp, { kind: "set-text" }>): SubEntry {
		const { page, handle } = this.object(op.page, op.obj);
		if (this.P.FPDFPageObj_GetType(handle) !== FPDF_PAGEOBJ_TEXT) throw new Error(`object ${op.obj} on page ${op.page} is not a text object`);

		const pageObjsBefore = this.objects(op.page);
		const origFont = this.P.FPDFTextObj_GetFont(handle);
		const mem = this.malloc(24);
		let rawSize = 12;
		let effectiveSize = 12;
		let before: Box;
		let origMatrix: Float32Array;
		let origColor: [number, number, number, number] = [0, 0, 0, 255];
		const renderMode = this.P.FPDFTextObj_GetTextRenderMode(handle);
		try {
			this.P.FPDFTextObj_GetFontSize(handle, mem);
			rawSize = new Float32Array(this.heap().buffer, mem, 1)[0]!;
			origMatrix = new Float32Array(6);
			if (this.P.FPDFPageObj_GetMatrix(handle, mem)) {
				origMatrix.set(new Float32Array(this.heap().buffer, mem, 6));
			} else {
				origMatrix.set([1, 0, 0, 1, 0, 0]);
			}
			const matScaleY = Math.hypot(origMatrix[2]!, origMatrix[3]!) || 1;
			effectiveSize = op.size ?? rawSize * matScaleY;
			before = this.bounds(op.page, handle, mem) ?? [0, 0, 0, 0];
			if (this.P.FPDFPageObj_GetFillColor(handle, mem, mem + 4, mem + 8, mem + 12)) {
				const c = new Uint32Array(this.heap().buffer, mem, 4);
				origColor = [c[0]!, c[1]!, c[2]!, c[3]!];
			}
		} finally {
			this.free(mem);
		}

		const absorbSet = new Set((op.absorb ?? []).filter((i) => i !== op.obj));
		const absorbedHandles: number[] = [];
		let lineBox: Box = [...before];
		const bmem = this.malloc(16);
		try {
			for (const idx of absorbSet) {
				const h = this.P.FPDFPage_GetObject(page, idx);
				if (!h) continue;
				absorbedHandles.push(h);
				const b = this.bounds(op.page, h, bmem);
				if (b) lineBox = unionBox(lineBox, b);
			}
		} finally {
			this.free(bmem);
		}

		const origWidth = Math.max(0, lineBox[2] - lineBox[0]);
		const targetColor: [number, number, number, number] = op.color ? [op.color[0], op.color[1], op.color[2], 255] : origColor;
		const matScaleY = Math.hypot(origMatrix[2]!, origMatrix[3]!) || 1;
		const useSize = op.size !== undefined ? op.size / matScaleY : rawSize;

		// Decide which font to use BEFORE mutating anything on the page.
		let chosenFontHandle = origFont;
		let chosenFontLabel: "same" | FontName = "same";
		let inPlace = false;

		if (op.font) {
			const f = this.resolveNamedFont(op.font);
			if (!this.encodes(op.page, f, effectiveSize, op.text)) {
				throw new Error(`font "${op.font}" cannot encode this text (register a Unicode TrueType font via registerFont)`);
			}
			chosenFontHandle = f;
			chosenFontLabel = op.font;
		} else if (op.size === undefined && op.fit !== "wrap" && this.encodes(op.page, origFont, rawSize, op.text)) {
			inPlace = true;
			chosenFontHandle = origFont;
			chosenFontLabel = "same";
		} else {
			// Original font lacks glyphs (or wrap/size override requested): try closest Standard-14, then registered Unicode fallback.
			const std = this.closestStd(origFont);
			const sub = this.stdFont(std);
			if (this.encodes(op.page, sub, effectiveSize, op.text)) {
				chosenFontHandle = sub;
				chosenFontLabel = std;
			} else {
				let found = false;
				for (const fb of this.fallbackCustomFonts()) {
					if (this.encodes(op.page, fb.handle, effectiveSize, op.text)) {
						chosenFontHandle = fb.handle;
						chosenFontLabel = fb.name;
						found = true;
						break;
					}
				}
				if (!found) {
					throw new Error(`neither the original font nor ${std} can encode this text (register a Unicode TrueType font via registerFont)`);
				}
			}
		}

		// Compute wrapped lines if `fit === "wrap"`.
		const wrapWidth = op.maxWidth ?? (origWidth > 0 ? origWidth : Infinity);
		const wrappedLines =
			op.fit === "wrap"
				? wrapText(op.text, wrapWidth, (s) => this.measureTextWidth(op.page, chosenFontHandle, effectiveSize, s))
				: [op.text];

		const firstLineText = wrappedLines[0] ?? "";
		const extraLines = wrappedLines.slice(1);
		let editedHandle = handle;
		let entry: SubEntry;
		const outcome: EditOutcome = { pages: [op.page], structure: false, font: chosenFontLabel };
		const extraHandles: number[] = [];

		if (inPlace && extraLines.length === 0) {
			const w = this.wide(firstLineText);
			let setOk = false;
			try {
				setOk = this.P.FPDFText_SetText(handle, w);
			} finally {
				this.free(w);
			}
			if (!setOk) throw new Error("PDFium could not update text object in place");
			if (op.color) this.P.FPDFPageObj_SetFillColor(handle, targetColor[0], targetColor[1], targetColor[2], targetColor[3]);
			this.touch(op.page);
			entry = { op, outcome };
		} else {
			const repl = this.P.FPDFPageObj_CreateTextObj(this.host.doc(), chosenFontHandle, useSize);
			if (!repl) throw new Error("could not create replacement text object");
			const w = this.wide(firstLineText);
			try {
				if (!this.P.FPDFText_SetText(repl, w)) {
					this.P.FPDFPageObj_Destroy(repl);
					throw new Error("PDFium could not set replacement text");
				}
			} finally {
				this.free(w);
			}
			const mptr = this.malloc(24);
			try {
				new Float32Array(this.heap().buffer, mptr, 6).set(origMatrix);
				this.P.FPDFPageObj_SetMatrix(repl, mptr);
			} finally {
				this.free(mptr);
			}
			this.P.FPDFPageObj_SetFillColor(repl, targetColor[0], targetColor[1], targetColor[2], targetColor[3]);
			this.P.FPDFTextObj_SetTextRenderMode(repl, renderMode);
			this.P.FPDFPage_RemoveObject(page, handle);
			this.P.FPDFPage_InsertObjectAtIndex(page, repl, op.obj);
			editedHandle = repl;
			this.touch(op.page);

			// Create additional wrapped lines below the first line.
			if (extraLines.length > 0) {
				const stepY = effectiveSize * (op.lineHeight ?? 1.25);
				const baseX = lineBox[0];
				const baseY = lineBox[3] - 0.18 * effectiveSize;
				for (let k = 0; k < extraLines.length; k++) {
					const ln = extraLines[k]!;
					if (!ln) continue;
					const extraObj = this.createPlacedTextObj(op.page, chosenFontHandle, effectiveSize, ln, baseX, baseY + (k + 1) * stepY, [
						targetColor[0],
						targetColor[1],
						targetColor[2],
					]);
					this.P.FPDFTextObj_SetTextRenderMode(extraObj, renderMode);
					this.P.FPDFPage_InsertObject(page, extraObj);
					extraHandles.push(extraObj);
				}
			}

			// Exact inverse when no absorbed objects or extra wrapped lines exist.
			if (absorbedHandles.length === 0 && extraHandles.length === 0 && op.fit !== "shrink") {
				let detached = handle;
				const swap = (out: number, inn: number) => () => {
					this.P.FPDFPage_RemoveObject(page, out);
					this.P.FPDFPage_InsertObjectAtIndex(page, inn, op.obj);
					detached = out;
					this.touch(op.page);
				};
				entry = {
					op,
					outcome,
					undo: swap(repl, handle),
					redo: swap(handle, repl),
					cleanup: () => {
						if (detached) {
							this.P.FPDFPageObj_Destroy(detached);
							detached = 0;
						}
					},
				};
			} else {
				// Replay undo will recreate the document; destroy removed handle right now to avoid leaking.
				this.P.FPDFPageObj_Destroy(handle);
				entry = { op, outcome };
			}
		}

		// Remove absorbed sibling objects from the visual line.
		for (const h of absorbedHandles) {
			this.P.FPDFPage_RemoveObject(page, h);
			this.P.FPDFPageObj_Destroy(h);
		}

		// Measure resulting bounds, apply `fit: "shrink"` if needed, and compute overflow diagnostics.
		const amem = this.malloc(24);
		let after: Box;
		try {
			after = this.bounds(op.page, editedHandle, amem) ?? lineBox;
			const shrinkLimit = op.maxWidth ?? origWidth;
			const afterW = after[2] - after[0];
			if (op.fit === "shrink" && shrinkLimit > 0 && afterW > shrinkLimit + 0.5) {
				const ratio = Math.max(0.25, shrinkLimit / afterW);
				// Scale in user space anchored at the object's origin (matrix e, f).
				if (this.P.FPDFPageObj_GetMatrix(editedHandle, amem)) {
					const m = new Float32Array(this.heap().buffer, amem, 6);
					const sx = ratio;
					const sy = ratio < 0.78 ? Math.max(0.65, ratio / 0.78) : 1;
					m[0] = m[0]! * sx;
					m[1] = m[1]! * sx;
					m[2] = m[2]! * sy;
					m[3] = m[3]! * sy;
					this.P.FPDFPageObj_SetMatrix(editedHandle, amem);
					this.touch(op.page);
					after = this.bounds(op.page, editedHandle, amem) ?? after;
				}
			}
			for (const eh of extraHandles) {
				const eb = this.bounds(op.page, eh, amem);
				if (eb) after = unionBox(after, eb);
			}
		} finally {
			this.free(amem);
		}

		const excluded = new Set<number>([op.obj, ...absorbSet]);
		const neighborX = nextRightNeighborX(pageObjsBefore, lineBox, excluded);
		const afterW = after[2] - after[0];
		let overflow = 0;
		if (op.maxWidth !== undefined) overflow = Math.max(0, afterW - op.maxWidth);
		else if (neighborX !== undefined && after[2] > neighborX) overflow = after[2] - neighborX;

		outcome.widthDelta = afterW - origWidth;
		outcome.overflow = overflow > 0.25 ? +overflow.toFixed(2) : 0;
		outcome.box = after;
		outcome.region = unionBox(lineBox, after);
		return entry;
	}

	private replaceText(op: Extract<EditOp, { kind: "replace-text" }>): SubEntry {
		this.checkPage(op.page);
		if (!op.match) throw new Error("replace-text requires a non-empty match string");
		const objects = this.objects(op.page);
		const lines = groupPageLines(objects);
		const allMatches = findLineMatches(lines, op.match, { caseSensitive: op.caseSensitive, rect: op.rect });
		if (!allMatches.length) {
			throw new Error(`text "${op.match}" not found on page ${op.page}`);
		}

		// Group matches per line so multiple occurrences on one line apply together cleanly.
		const targetLines: PageLine[] = [];
		const seenLine = new Set<number>();
		if (op.occurrence === "all") {
			for (const m of allMatches) {
				if (!seenLine.has(m.line.index)) {
					seenLine.add(m.line.index);
					targetLines.push(m.line);
				}
			}
		} else {
			const idx = op.occurrence ?? 0;
			const picked = allMatches[idx];
			if (!picked) {
				throw new Error(`occurrence ${idx} of "${op.match}" out of range (found ${allMatches.length} on page ${op.page})`);
			}
			targetLines.push(picked.line);
		}

		const caseSensitive = op.caseSensitive !== false;
		const replaceInLine = (line: PageLine, singleMatch?: { start: number; end: number }): string => {
			if (singleMatch) {
				return line.text.slice(0, singleMatch.start) + op.replace + line.text.slice(singleMatch.end);
			}
			const hits = findLineMatches([line], op.match, { caseSensitive });
			let result = "";
			let pos = 0;
			for (const h of hits) {
				if (h.start < pos) continue;
				result += line.text.slice(pos, h.start) + op.replace;
				pos = h.end;
			}
			return result + line.text.slice(pos);
		};

		// Resolve all target object handles BEFORE any mutation so absorbing objects on one
		// line can never shift stale indices for another line (even with interleaved indices).
		const page = this.host.page(op.page);
		const plans = targetLines.map((line) => {
			const single = op.occurrence === "all" ? undefined : allMatches[op.occurrence ?? 0]!;
			const handles = line.objects.map((i) => this.P.FPDFPage_GetObject(page, i)).filter(Boolean);
			return {
				primaryHandle: handles[0]!,
				absorbHandles: handles.slice(1),
				nextText: replaceInLine(line, single),
			};
		});

		const findObjIndex = (handle: number): number => {
			const count = this.P.FPDFPage_CountObjects(page);
			for (let i = 0; i < count; i++) {
				if (this.P.FPDFPage_GetObject(page, i) === handle) return i;
			}
			return -1;
		};

		let region: Box | undefined;
		let maxOverflow = 0;
		let totalWidthDelta = 0;
		let usedFont: "same" | FontName | undefined;
		let lastBox: Box | undefined;
		const subSteps: SubEntry[] = [];

		try {
			for (const plan of plans) {
				const primaryIdx = findObjIndex(plan.primaryHandle);
				if (primaryIdx < 0) continue;
				const absorbIndices: number[] = [];
				for (const h of plan.absorbHandles) {
					const idx = findObjIndex(h);
					if (idx >= 0 && idx !== primaryIdx) absorbIndices.push(idx);
				}
				const step = this.setText({
					kind: "set-text",
					page: op.page,
					obj: primaryIdx,
					text: plan.nextText,
					absorb: absorbIndices,
					fit: op.fit,
					maxWidth: op.maxWidth,
					lineHeight: op.lineHeight,
					font: op.font,
					color: op.color,
				});
				subSteps.push(step);
				if (step.outcome.region) region = region ? unionBox(region, step.outcome.region) : step.outcome.region;
				if (step.outcome.overflow && step.outcome.overflow > maxOverflow) maxOverflow = step.outcome.overflow;
				if (step.outcome.widthDelta !== undefined) totalWidthDelta += step.outcome.widthDelta;
				if (step.outcome.font) usedFont = step.outcome.font;
				if (step.outcome.box) lastBox = step.outcome.box;
			}
		} catch (err) {
			for (const s of subSteps) s.cleanup?.();
			throw err;
		}

		const outcome: EditOutcome = {
			pages: [op.page],
			structure: false,
			matched: op.occurrence === "all" ? allMatches.length : 1,
			...(usedFont && { font: usedFont }),
			widthDelta: totalWidthDelta,
			overflow: maxOverflow,
			...(lastBox && { box: lastBox }),
			...(region && { region }),
		};

		if (subSteps.length === 1 && subSteps[0]!.undo && subSteps[0]!.redo) {
			return {
				op,
				outcome,
				undo: subSteps[0]!.undo,
				redo: subSteps[0]!.redo,
				cleanup: subSteps[0]!.cleanup,
			};
		}
		// Multi-line or non-reversible replacements undo via replay: destroy any detached handles now.
		for (const s of subSteps) s.cleanup?.();
		return { op, outcome };
	}

	private addText(op: Extract<EditOp, { kind: "add-text" }>): SubEntry {
		this.checkPage(op.page);
		const page = this.host.page(op.page);
		const requested = op.font ?? "Helvetica";
		const { font, name } = this.pickAddFont(op.page, requested, op.size, op.text);
		const color: EditRgb = op.color ?? [0, 0, 0];
		const wrapped =
			op.maxWidth !== undefined || op.text.includes("\n")
				? wrapText(op.text, op.maxWidth ?? Infinity, (s) => this.measureTextWidth(op.page, font, op.size, s))
				: [op.text];

		const lineStep = op.size * (op.lineHeight ?? 1.25);
		const created: number[] = [];
		const firstIndex = this.P.FPDFPage_CountObjects(page);
		let region: Box | undefined;
		const mem = this.malloc(16);
		try {
			for (let i = 0; i < wrapped.length; i++) {
				const text = wrapped[i]!;
				if (!text) continue;
				let x = op.x;
				if (op.maxWidth && (op.align === "center" || op.align === "right")) {
					const lw = this.measureTextWidth(op.page, font, op.size, text);
					const slack = Math.max(0, op.maxWidth - lw);
					x += op.align === "center" ? slack * 0.5 : slack;
				}
				const obj = this.createPlacedTextObj(op.page, font, op.size, text, x, op.y + i * lineStep, color);
				this.P.FPDFPage_InsertObject(page, obj);
				created.push(obj);
				const b = this.bounds(op.page, obj, mem);
				if (b) region = region ? unionBox(region, b) : b;
			}
		} catch (err) {
			for (const obj of created) {
				this.P.FPDFPage_RemoveObject(page, obj);
				this.P.FPDFPageObj_Destroy(obj);
			}
			throw err;
		} finally {
			this.free(mem);
		}
		this.touch(op.page);

		let detached = false;
		const outcome: EditOutcome = {
			pages: [op.page],
			structure: false,
			font: name,
			index: firstIndex,
			...(region && { box: region, region }),
		};
		return {
			op,
			outcome,
			undo: () => {
				for (let i = created.length - 1; i >= 0; i--) this.P.FPDFPage_RemoveObject(page, created[i]!);
				detached = true;
				this.touch(op.page);
			},
			redo: () => {
				for (let i = 0; i < created.length; i++) this.P.FPDFPage_InsertObjectAtIndex(page, created[i]!, firstIndex + i);
				detached = false;
				this.touch(op.page);
			},
			cleanup: () => {
				if (detached) {
					for (const obj of created) this.P.FPDFPageObj_Destroy(obj);
					created.length = 0;
					detached = false;
				}
			},
		};
	}

	// ------------------------------------------------------------ objects & shapes & images

	private deleteObject(op: Extract<EditOp, { kind: "delete-object" }>): SubEntry {
		const { page, handle } = this.object(op.page, op.obj);
		const mem = this.malloc(16);
		let region: Box | undefined;
		try {
			region = this.bounds(op.page, handle, mem) ?? undefined;
		} finally {
			this.free(mem);
		}
		this.P.FPDFPage_RemoveObject(page, handle);
		this.touch(op.page);
		let detached = true;
		return {
			op,
			outcome: { pages: [op.page], structure: false, ...(region && { region }) },
			undo: () => {
				this.P.FPDFPage_InsertObjectAtIndex(page, handle, op.obj);
				detached = false;
				this.touch(op.page);
			},
			redo: () => {
				this.P.FPDFPage_RemoveObject(page, handle);
				detached = true;
				this.touch(op.page);
			},
			cleanup: () => {
				if (detached) {
					this.P.FPDFPageObj_Destroy(handle);
					detached = false;
				}
			},
		};
	}

	private moveObject(op: Extract<EditOp, { kind: "move-object" }>): SubEntry {
		const { handle } = this.object(op.page, op.obj);
		const [ox, oy] = this.host.toUser(op.page, 0, 0);
		const [mx, my] = this.host.toUser(op.page, op.dx, op.dy);
		const tx = mx - ox;
		const ty = my - oy;
		const move = (s: number) => () => {
			this.P.FPDFPageObj_Transform(handle, 1, 0, 0, 1, s * tx, s * ty);
			this.touch(op.page);
		};
		const mem = this.malloc(16);
		let from: Box | null = null;
		let to: Box | null = null;
		try {
			from = this.bounds(op.page, handle, mem);
			move(1)();
			to = this.bounds(op.page, handle, mem);
		} finally {
			this.free(mem);
		}
		const region = from && to ? unionBox(from, to) : (to ?? from ?? undefined);
		return { op, outcome: { pages: [op.page], structure: false, ...(to && { box: to }), ...(region && { region }) }, undo: move(-1), redo: move(1) };
	}

	private transformObject(op: Extract<EditOp, { kind: "transform-object" }>): SubEntry {
		const { page, handle } = this.object(op.page, op.obj);
		const sxPage = op.scaleX ?? 1;
		const syPage = op.scaleY ?? 1;
		if (!Number.isFinite(sxPage) || !Number.isFinite(syPage) || sxPage <= 0 || syPage <= 0) {
			throw new Error("transform-object scaleX and scaleY must be finite positive numbers");
		}
		if ((op.dx !== undefined && !Number.isFinite(op.dx)) || (op.dy !== undefined && !Number.isFinite(op.dy))) {
			throw new Error("transform-object dx and dy must be finite numbers");
		}
		const rot = ((this.P.FPDFPage_GetRotation(page) % 4) + 4) % 4;
		// On 90°/270° rotated pages, page-horizontal maps to user-vertical and vice versa.
		const sx = rot % 2 === 1 ? syPage : sxPage;
		const sy = rot % 2 === 1 ? sxPage : syPage;

		const mem = this.malloc(24);
		let from: Box | null = null;
		let to: Box | null = null;
		const prevMatrix = new Float32Array(6);
		let hasPrevMatrix = false;
		let prevFill: [number, number, number, number] | null = null;
		let prevStroke: [number, number, number, number] | null = null;
		let prevStrokeW: number | null = null;

		try {
			from = this.bounds(op.page, handle, mem);
			hasPrevMatrix = this.P.FPDFPageObj_GetMatrix(handle, mem);
			if (hasPrevMatrix) prevMatrix.set(new Float32Array(this.heap().buffer, mem, 6));
			if (this.P.FPDFPageObj_GetFillColor(handle, mem, mem + 4, mem + 8, mem + 12)) {
				const c = new Uint32Array(this.heap().buffer, mem, 4);
				prevFill = [c[0]!, c[1]!, c[2]!, c[3]!];
			}
			if (this.P.FPDFPageObj_GetStrokeColor(handle, mem, mem + 4, mem + 8, mem + 12)) {
				const c = new Uint32Array(this.heap().buffer, mem, 4);
				prevStroke = [c[0]!, c[1]!, c[2]!, c[3]!];
			}
			if (this.P.FPDFPageObj_GetStrokeWidth(handle, mem)) {
				prevStrokeW = new Float32Array(this.heap().buffer, mem, 1)[0]!;
			}

			// Apply scale around center in user space, then translate.
			if ((sx !== 1 || sy !== 1) && from) {
				const [cx, cy] = this.host.toUser(op.page, (from[0] + from[2]) * 0.5, (from[1] + from[3]) * 0.5);
				this.P.FPDFPageObj_Transform(handle, 1, 0, 0, 1, -cx, -cy);
				this.P.FPDFPageObj_Transform(handle, sx, 0, 0, sy, 0, 0);
				this.P.FPDFPageObj_Transform(handle, 1, 0, 0, 1, cx, cy);
			}
			if (op.dx || op.dy) {
				const [ox, oy] = this.host.toUser(op.page, 0, 0);
				const [mx, my] = this.host.toUser(op.page, op.dx ?? 0, op.dy ?? 0);
				this.P.FPDFPageObj_Transform(handle, 1, 0, 0, 1, mx - ox, my - oy);
			}
			if (op.fillColor) {
				const a = Math.round(Math.min(1, Math.max(0, op.fillAlpha ?? 1)) * 255);
				this.P.FPDFPageObj_SetFillColor(handle, op.fillColor[0], op.fillColor[1], op.fillColor[2], a);
			}
			if (op.strokeColor) {
				const a = Math.round(Math.min(1, Math.max(0, op.strokeAlpha ?? 1)) * 255);
				this.P.FPDFPageObj_SetStrokeColor(handle, op.strokeColor[0], op.strokeColor[1], op.strokeColor[2], a);
			}
			if (op.strokeWidth !== undefined) this.P.FPDFPageObj_SetStrokeWidth(handle, op.strokeWidth);

			this.touch(op.page);
			to = this.bounds(op.page, handle, mem);
		} finally {
			this.free(mem);
		}

		const nextMatrix = new Float32Array(6);
		let hasNextMatrix = false;
		const m2 = this.malloc(24);
		try {
			hasNextMatrix = this.P.FPDFPageObj_GetMatrix(handle, m2);
			if (hasNextMatrix) nextMatrix.set(new Float32Array(this.heap().buffer, m2, 6));
		} finally {
			this.free(m2);
		}

		const applyMatrix = (mat: Float32Array) => {
			const p = this.malloc(24);
			try {
				new Float32Array(this.heap().buffer, p, 6).set(mat);
				this.P.FPDFPageObj_SetMatrix(handle, p);
			} finally {
				this.free(p);
			}
		};

		const region = from && to ? unionBox(from, to) : (to ?? from ?? undefined);
		const outcome: EditOutcome = { pages: [op.page], structure: false, ...(to && { box: to }), ...(region && { region }) };
		if (!hasPrevMatrix || !hasNextMatrix) return { op, outcome };
		return {
			op,
			outcome,
			undo: () => {
				applyMatrix(prevMatrix);
				if (op.fillColor && prevFill) this.P.FPDFPageObj_SetFillColor(handle, prevFill[0], prevFill[1], prevFill[2], prevFill[3]);
				if (op.strokeColor && prevStroke) this.P.FPDFPageObj_SetStrokeColor(handle, prevStroke[0], prevStroke[1], prevStroke[2], prevStroke[3]);
				if (op.strokeWidth !== undefined && prevStrokeW !== null) this.P.FPDFPageObj_SetStrokeWidth(handle, prevStrokeW);
				this.touch(op.page);
			},
			redo: () => {
				applyMatrix(nextMatrix);
				if (op.fillColor) {
					const a = Math.round(Math.min(1, Math.max(0, op.fillAlpha ?? 1)) * 255);
					this.P.FPDFPageObj_SetFillColor(handle, op.fillColor[0], op.fillColor[1], op.fillColor[2], a);
				}
				if (op.strokeColor) {
					const a = Math.round(Math.min(1, Math.max(0, op.strokeAlpha ?? 1)) * 255);
					this.P.FPDFPageObj_SetStrokeColor(handle, op.strokeColor[0], op.strokeColor[1], op.strokeColor[2], a);
				}
				if (op.strokeWidth !== undefined) this.P.FPDFPageObj_SetStrokeWidth(handle, op.strokeWidth);
				this.touch(op.page);
			},
		};
	}

	private addRect(op: Extract<EditOp, { kind: "add-rect" }>): SubEntry {
		this.checkPage(op.page);
		const rect = this.normalizeRect(op.rect, "add-rect");
		const page = this.host.page(op.page);
		const [ul, ut, ur, ub] = this.userRect(op.page, rect);
		const obj = this.P.FPDFPageObj_CreateNewRect(ul, ub, ur - ul, ut - ub);
		if (!obj) throw new Error("could not create rect object");
		const hasFill = op.fill !== undefined || op.stroke === undefined;
		const fill = op.fill ?? [0, 0, 0];
		if (hasFill) {
			const fa = Math.round(Math.min(1, Math.max(0, op.fillAlpha ?? 1)) * 255);
			this.P.FPDFPageObj_SetFillColor(obj, fill[0], fill[1], fill[2], fa);
		}
		const hasStroke = op.stroke !== undefined;
		if (hasStroke) {
			const sa = Math.round(Math.min(1, Math.max(0, op.strokeAlpha ?? 1)) * 255);
			this.P.FPDFPageObj_SetStrokeColor(obj, op.stroke![0], op.stroke![1], op.stroke![2], sa);
			this.P.FPDFPageObj_SetStrokeWidth(obj, op.strokeWidth ?? 1);
		}
		this.P.FPDFPath_SetDrawMode(obj, hasFill ? FPDF_FILLMODE_ALTERNATE : 0, hasStroke);
		this.P.FPDFPage_InsertObject(page, obj);
		const index = this.P.FPDFPage_CountObjects(page) - 1;
		this.touch(op.page);
		let detached = false;
		const pad = (op.strokeWidth ?? 1) + 1;
		const region: Box = [rect[0] - pad, rect[1] - pad, rect[2] + pad, rect[3] + pad];
		return {
			op,
			outcome: { pages: [op.page], structure: false, index, box: rect, region },
			undo: () => {
				this.P.FPDFPage_RemoveObject(page, obj);
				detached = true;
				this.touch(op.page);
			},
			redo: () => {
				this.P.FPDFPage_InsertObjectAtIndex(page, obj, index);
				detached = false;
				this.touch(op.page);
			},
			cleanup: () => {
				if (detached) {
					this.P.FPDFPageObj_Destroy(obj);
					detached = false;
				}
			},
		};
	}

	private addImage(op: Extract<EditOp, { kind: "add-image" }>): SubEntry {
		this.checkPage(op.page);
		const rect = this.normalizeRect(op.rect, "add-image");
		if (!op.data.byteLength) throw new Error("add-image requires non-empty image bytes");
		const page = this.host.page(op.page);
		const obj = this.P.FPDFPageObj_NewImageObj(this.host.doc());
		if (!obj) throw new Error("could not create image object");
		const buf = this.malloc(op.data.byteLength);
		let ok = false;
		try {
			this.heap().set(op.data, buf);
			ok =
				op.format === "png"
					? this.P.EPDFImageObj_SetPng(0, 0, obj, buf, op.data.byteLength)
					: this.P.EPDFImageObj_SetJpeg(0, 0, obj, buf, op.data.byteLength);
		} finally {
			this.free(buf);
		}
		if (!ok) {
			this.P.FPDFPageObj_Destroy(obj);
			throw new Error(`PDFium could not decode ${op.format.toUpperCase()} image data`);
		}
		// Map the unit image square [0,1]x[0,1] (origin bottom-left) into the display rect [l,t,r,b].
		const [l, t, r, b] = rect;
		const [blx, bly] = this.host.toUser(op.page, l, b);
		const [brx, bry] = this.host.toUser(op.page, r, b);
		const [tlx, tly] = this.host.toUser(op.page, l, t);
		this.P.FPDFImageObj_SetMatrix(obj, brx - blx, bry - bly, tlx - blx, tly - bly, blx, bly);
		this.P.FPDFPage_InsertObject(page, obj);
		const index = this.P.FPDFPage_CountObjects(page) - 1;
		this.touch(op.page);
		let detached = false;
		return {
			op,
			outcome: { pages: [op.page], structure: false, index, box: rect, region: rect },
			undo: () => {
				this.P.FPDFPage_RemoveObject(page, obj);
				detached = true;
				this.touch(op.page);
			},
			redo: () => {
				this.P.FPDFPage_InsertObjectAtIndex(page, obj, index);
				detached = false;
				this.touch(op.page);
			},
			cleanup: () => {
				if (detached) {
					this.P.FPDFPageObj_Destroy(obj);
					detached = false;
				}
			},
		};
	}

	// ------------------------------------------------------------ text-match rects (for redact & annotations)

	/**
	 * Resolves exact page-point bounding boxes for occurrences of `query` on `pageIndex`
	 * using PDFium's text page (`FPDFText_GetCharBox` / `FPDFText_GetRect`), grouped per match.
	 */
	private findMatchRects(pageIndex: number, query: string, caseSensitive = true): Box[][] {
		if (!query) return [];
		const page = this.host.page(pageIndex);
		const tp = this.P.FPDFText_LoadPage(page);
		if (!tp) return [];
		const boxBuf = this.malloc(32);
		try {
			const count = this.P.FPDFText_CountChars(tp);
			if (count <= 0) return [];
			// Build folded text and UTF-16-aligned char index map together so non-BMP codepoints
			// (e.g. math italic 𝑥 U+1D465) and length-changing lowercase folds (İ -> i\u0307) align 1:1.
			const chars: number[] = [];
			let hay = "";
			for (let i = 0; i < count; i++) {
				const u = this.P.FPDFText_GetUnicode(tp, i);
				if (u <= 0) continue;
				const s = String.fromCodePoint(u);
				const piece = caseSensitive ? s : s.toLowerCase();
				for (let k = 0; k < piece.length; k++) chars.push(i);
				hay += piece;
			}
			const needle = caseSensitive ? query : query.toLowerCase();
			const matches: Box[][] = [];
			let pos = 0;
			while (pos <= hay.length - needle.length) {
				const at = hay.indexOf(needle, pos);
				if (at < 0) break;
				const startChar = chars[at]!;
				const endChar = chars[at + needle.length - 1]!;
				const lineBoxes: Box[] = [];
				let currentLine: Box | null = null;
				for (let ci = startChar; ci <= endChar; ci++) {
					if (!this.P.FPDFText_GetCharBox(tp, ci, boxBuf, boxBuf + 8, boxBuf + 16, boxBuf + 24)) continue;
					const [l, r, b, t] = new Float64Array(this.heap().buffer, boxBuf, 4);
					if (r! - l! <= 0 || t! - b! <= 0) continue;
					const [x0, y0] = this.host.toPage(pageIndex, l!, t!);
					const [x1, y1] = this.host.toPage(pageIndex, r!, b!);
					const cb: Box = [Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.max(y0, y1)];
					if (!currentLine) {
						currentLine = cb;
					} else {
						const ch = cb[3] - cb[1];
						const lh = currentLine[3] - currentLine[1];
						const overlap = Math.min(cb[3], currentLine[3]) - Math.max(cb[1], currentLine[1]);
						if (overlap > 0.35 * Math.min(ch, lh)) {
							currentLine = unionBox(currentLine, cb);
						} else {
							lineBoxes.push(currentLine);
							currentLine = cb;
						}
					}
				}
				if (currentLine) lineBoxes.push(currentLine);
				if (lineBoxes.length) matches.push(lineBoxes);
				pos = at + Math.max(1, needle.length);
			}
			return matches;
		} finally {
			this.free(boxBuf);
			this.P.FPDFText_ClosePage(tp);
		}
	}

	// ------------------------------------------------------------ redaction

	/** True content redaction: removes text glyphs, paths, and image pixels under target rects. */
	private redact(op: Extract<EditOp, { kind: "redact" }>): SubEntry {
		this.checkPage(op.page);
		const targets: Box[] = [];
		if (op.rect) targets.push(this.normalizeRect(op.rect, "redact rect"));
		if (op.rects) for (const r of op.rects) targets.push(this.normalizeRect(r, "redact rect"));
		let matched: number | undefined;
		if (op.match) {
			const found = this.findMatchRects(op.page, op.match, op.caseSensitive !== false);
			if (!found.length) throw new Error(`redact target "${op.match}" not found on page ${op.page}`);
			matched = found.length;
			for (const group of found) {
				for (const b of group) targets.push([b[0] - 1, b[1] - 1, b[2] + 1, b[3] + 1]);
			}
		}
		if (!targets.length) throw new Error("redact requires rect, rects, or match");

		// Pre-validate overlayText font BEFORE mutating the page so unencodable overlayText never leaves partial redactions.
		const overlayFont = op.overlayText ? this.pickAddFont(op.page, "Helvetica-Bold", 8, op.overlayText).font : 0;

		const page = this.host.page(op.page);
		const userBoxes: [number, number, number, number][] = [];
		const mem = this.malloc(16);
		try {
			for (const r of targets) {
				const ub = this.userRect(op.page, r);
				userBoxes.push(ub);
				const annot = this.P.FPDFPage_CreateAnnot(page, FPDF_ANNOT_REDACT);
				if (!annot) throw new Error("could not create redact annotation");
				try {
					new Float32Array(this.heap().buffer, mem, 4).set(ub);
					this.P.FPDFAnnot_SetRect(annot, mem);
				} finally {
					this.P.FPDFPage_CloseAnnot(annot);
				}
			}
		} finally {
			this.free(mem);
		}

		this.mutationSeq++;
		if (!this.P.EPDFPage_ApplyRedactions(page)) throw new Error("PDFium redaction failed");

		const fillColor = op.color === undefined ? ([0, 0, 0] as EditRgb) : op.color;
		let region = targets[0]!;
		for (let i = 0; i < targets.length; i++) {
			const tr = targets[i]!;
			const [f0, f1, f2, f3] = userBoxes[i]!;
			region = unionBox(region, tr);
			if (fillColor !== null) {
				const box = this.P.FPDFPageObj_CreateNewRect(f0, f3, f2 - f0, f1 - f3);
				this.P.FPDFPageObj_SetFillColor(box, fillColor[0], fillColor[1], fillColor[2], 255);
				this.P.FPDFPath_SetDrawMode(box, FPDF_FILLMODE_ALTERNATE, false);
				this.P.FPDFPage_InsertObject(page, box);
			}
			if (op.overlayText && overlayFont) {
				const w = Math.max(4, tr[2] - tr[0]);
				const h = Math.max(4, tr[3] - tr[1]);
				let fontSize = Math.min(12, Math.max(4, h * 0.65));
				let tw = this.measureTextWidth(op.page, overlayFont, fontSize, op.overlayText);
				const maxTextW = Math.max(2, w - 2);
				if (tw > maxTextW) {
					fontSize = Math.max(3, fontSize * (maxTextW / tw));
					tw = this.measureTextWidth(op.page, overlayFont, fontSize, op.overlayText);
				}
				const tx = tr[0] + Math.max(1, (w - tw) * 0.5);
				const ty = tr[1] + h * 0.5 + fontSize * 0.35;
				const overlayObj = this.createPlacedTextObj(op.page, overlayFont, fontSize, op.overlayText, tx, ty, op.overlayColor ?? [255, 255, 255]);
				this.P.FPDFPage_InsertObject(page, overlayObj);
			}
		}

		this.touch(op.page);
		return {
			op,
			outcome: {
				pages: [op.page],
				structure: false,
				...(matched !== undefined && { matched }),
				region,
			},
		};
	}

	// ------------------------------------------------------------ annotations

	private addAnnotation(op: Extract<EditOp, { kind: "add-annotation" }>): SubEntry {
		this.checkPage(op.page);
		const isMarkup = op.subtype === "highlight" || op.subtype === "underline" || op.subtype === "strikeout";
		let quads: Box[] = [];
		let matched: number | undefined;
		if (op.match) {
			const found = this.findMatchRects(op.page, op.match, op.caseSensitive !== false);
			if (!found.length) throw new Error(`annotation match "${op.match}" not found on page ${op.page}`);
			const occ = op.occurrence ?? 0;
			const picked = found[occ];
			if (!picked) throw new Error(`occurrence ${occ} of "${op.match}" out of range (found ${found.length})`);
			quads = picked;
			matched = 1;
		} else if (op.rects?.length) {
			quads = op.rects.map((r) => this.normalizeRect(r, "add-annotation rect"));
		} else if (op.rect) {
			quads = [this.normalizeRect(op.rect, "add-annotation rect")];
		}
		if (!quads.length) throw new Error("add-annotation requires rect, rects, or match");

		let union = quads[0]!;
		for (let i = 1; i < quads.length; i++) union = unionBox(union, quads[i]!);
		const page = this.host.page(op.page);
		const annot = this.P.FPDFPage_CreateAnnot(page, ANNOT_SUBTYPE_CODE[op.subtype]);
		if (!annot) throw new Error(`could not create ${op.subtype} annotation`);
		this.mutationSeq++;

		const nm = op.id ?? `lector-annot-${++this.annotSeq}`;
		const mem = this.malloc(32);
		let annotIndex = -1;
		try {
			const [ul, ut, ur, ub] = this.userRect(op.page, union);
			new Float32Array(this.heap().buffer, mem, 4).set([ul, ut, ur, ub]);
			this.P.FPDFAnnot_SetRect(annot, mem);

			if (isMarkup) {
				for (const q of quads) {
					// Map the 4 display corners (TL, TR, BL, BR) directly so underlines/strikeouts stay
					// aligned with text baselines on 90°/180°/270° rotated pages.
					const tl = this.host.toUser(op.page, q[0], q[1]);
					const tr = this.host.toUser(op.page, q[2], q[1]);
					const bl = this.host.toUser(op.page, q[0], q[3]);
					const br = this.host.toUser(op.page, q[2], q[3]);
					new Float32Array(this.heap().buffer, mem, 8).set([tl[0], tl[1], tr[0], tr[1], bl[0], bl[1], br[0], br[1]]);
					this.P.FPDFAnnot_AppendAttachmentPoints(annot, mem);
				}
			}

			const color: EditRgb =
				op.color ?? (op.subtype === "highlight" ? [255, 230, 0] : op.subtype === "underline" ? [37, 99, 235] : op.subtype === "strikeout" ? [220, 38, 38] : [250, 204, 21]);
			const opacity = op.opacity ?? (op.subtype === "highlight" ? 0.4 : 1);
			const alphaByte = Math.round(Math.min(1, Math.max(0, opacity)) * 255);

			this.P.FPDFAnnot_SetColor(annot, COLORTYPE_COLOR, color[0], color[1], color[2], alphaByte);

			if (op.subtype === "freetext") {
				this.P.EPDFAnnot_SetDefaultAppearance(annot, 0, op.fontSize ?? 12, color[0], color[1], color[2]);
			}

			const setStr = (key: string, val?: string) => {
				if (val === undefined) return;
				const w = this.wide(val);
				try {
					this.P.FPDFAnnot_SetStringValue(annot, key, w);
				} finally {
					this.free(w);
				}
			};
			setStr("NM", nm);
			setStr("Contents", op.contents);
			setStr("T", op.author);
			setStr("Subj", op.subject);
			this.P.EPDFAnnot_GenerateAppearance(annot);
			annotIndex = this.P.FPDFPage_GetAnnotIndex(page, annot);
		} finally {
			this.free(mem);
			this.P.FPDFPage_CloseAnnot(annot);
		}

		this.touch(op.page);
		const pad = 2;
		const region: Box = [union[0] - pad, union[1] - pad, union[2] + pad, union[3] + pad];
		return {
			op,
			outcome: {
				pages: [op.page],
				structure: false,
				index: annotIndex,
				annotationId: nm,
				...(matched !== undefined && { matched }),
				box: union,
				region,
			},
		};
	}

	private deleteAnnotation(op: Extract<EditOp, { kind: "delete-annotation" }>): SubEntry {
		this.checkPage(op.page);
		const page = this.host.page(op.page);
		let ok = false;
		if (op.id !== undefined) {
			const n = this.P.FPDFPage_GetAnnotCount(page);
			for (let i = n - 1; i >= 0; i--) {
				const annot = this.P.FPDFPage_GetAnnot(page, i);
				if (!annot) continue;
				let nm = "";
				try {
					nm = this.readBytes((b, l) => this.P.FPDFAnnot_GetStringValue(annot, "NM", b, l), true);
				} finally {
					this.P.FPDFPage_CloseAnnot(annot);
				}
				if (nm === op.id) {
					ok = this.P.FPDFPage_RemoveAnnot(page, i);
					break;
				}
			}
		} else if (op.index !== undefined) {
			ok = this.P.FPDFPage_RemoveAnnot(page, op.index);
		} else {
			throw new Error("delete-annotation requires id or index");
		}
		if (!ok) throw new Error(`annotation ${op.id ?? op.index} not found on page ${op.page}`);
		this.touch(op.page);
		return { op, outcome: { pages: [op.page], structure: false } };
	}

	// ------------------------------------------------------------ form fields

	private setFormField(op: Extract<EditOp, { kind: "set-form-field" }>): SubEntry {
		this.checkPage(op.page);
		if (!this.host.readWidgets || !this.host.applyFormField) {
			throw new Error("form filling is not available in this host");
		}
		const widgets = this.host.readWidgets(op.page);
		const target =
			op.index !== undefined
				? widgets.find((w) => w.index === op.index)
				: op.name !== undefined
					? widgets.find((w) => w.name === op.name)
					: undefined;
		if (!target) throw new Error(`form field ${op.name ?? op.index} not found on page ${op.page}`);
		if (target.readOnly) throw new Error(`form field "${target.name}" is read-only`);
		if (target.kind !== "text" && target.kind !== "combo" && target.kind !== "list" && target.kind !== "checkbox" && target.kind !== "radio") {
			throw new Error(`form field "${target.name}" has unsupported kind "${target.kind}"`);
		}
		const prevValue = target.value;
		const rect = this.host.applyFormField(op.page, target, op.value) ?? target.rect;
		this.mutationSeq++;
		this.edited.add(op.page);
		this.host.invalidated?.(op.page);
		return {
			op,
			outcome: { pages: [op.page], structure: false, box: rect, region: rect },
			undo: () => {
				const cur = this.host.readWidgets?.(op.page).find((w) => w.index === target.index) ?? target;
				this.host.applyFormField!(op.page, cur, prevValue);
				this.host.invalidated?.(op.page);
			},
			redo: () => {
				const cur = this.host.readWidgets?.(op.page).find((w) => w.index === target.index) ?? target;
				this.host.applyFormField!(op.page, cur, op.value);
				this.host.invalidated?.(op.page);
			},
		};
	}

	// ------------------------------------------------------------ pages & metadata

	private rotatePage(op: Extract<EditOp, { kind: "rotate-page" }>): SubEntry {
		this.checkPage(op.page);
		const page = this.host.page(op.page);
		const turn = (q: number) => () => {
			this.mutationSeq++;
			this.P.FPDFPage_SetRotation(page, (((this.P.FPDFPage_GetRotation(page) + q) % 4) + 4) % 4);
			this.host.resized(op.page);
			this.edited.add(op.page);
		};
		turn(op.quarter)();
		return { op, outcome: { pages: [op.page], structure: false, resized: true }, undo: turn(-op.quarter), redo: turn(op.quarter) };
	}

	private deletePage(op: Extract<EditOp, { kind: "delete-page" }>): SubEntry {
		this.checkPage(op.page);
		if (this.host.pageCount() <= 1) throw new Error("cannot delete the only page");
		this.flushDirty();
		this.mutationSeq++;
		this.host.removed(op.page);
		this.P.FPDFPage_Delete(this.host.doc(), op.page);
		this.shift(op.page, -1);
		return { op, outcome: { pages: [], structure: true } };
	}

	private insertPage(op: Extract<EditOp, { kind: "insert-page" }>): SubEntry {
		const count = this.host.pageCount();
		if (!Number.isInteger(op.at) || op.at < 0 || op.at > count) throw new RangeError(`insert index ${op.at} out of range (0..${count})`);
		if (!(op.w > 0 && op.h > 0 && Number.isFinite(op.w) && Number.isFinite(op.h))) throw new Error("inserted page dimensions must be positive");
		this.flushDirty();
		const page = this.P.FPDFPage_New(this.host.doc(), op.at, op.w, op.h);
		if (!page) throw new Error("could not insert a page");
		this.mutationSeq++;
		this.P.FPDF_ClosePage(page);
		this.shift(op.at, 1);
		this.host.restructured?.();
		return { op, outcome: { pages: [], structure: true } };
	}

	private movePages(op: Extract<EditOp, { kind: "move-pages" }>): SubEntry {
		const count = this.host.pageCount();
		if (!op.pages.length) throw new Error("move-pages requires at least one page index");
		const seen = new Set<number>();
		for (const p of op.pages) {
			if (!Number.isInteger(p) || p < 0 || p >= count) throw new RangeError(`page ${p} out of range (0..${count - 1})`);
			if (seen.has(p)) throw new Error(`duplicate page index ${p} in move-pages`);
			seen.add(p);
		}
		if (!Number.isInteger(op.dest) || op.dest < 0 || op.dest > count) throw new RangeError(`dest ${op.dest} out of range (0..${count})`);
		this.flushDirty();
		const ptr = this.malloc(op.pages.length * 4);
		let ok = false;
		try {
			new Int32Array(this.heap().buffer, ptr, op.pages.length).set(op.pages);
			ok = this.P.FPDF_MovePages(this.host.doc(), ptr, op.pages.length, op.dest);
		} finally {
			this.free(ptr);
		}
		if (!ok) throw new Error("PDFium could not move pages");
		this.mutationSeq++;
		this.edited.clear();
		this.host.restructured?.();
		return { op, outcome: { pages: [], structure: true } };
	}

	private cropPage(op: Extract<EditOp, { kind: "crop-page" }>): SubEntry {
		this.checkPage(op.page);
		const rect = this.normalizeRect(op.rect, "crop-page rect");
		const page = this.host.page(op.page);
		const mem = this.malloc(16);
		let prevCrop: [number, number, number, number] | null = null;
		try {
			if (this.P.FPDFPage_GetCropBox(page, mem, mem + 4, mem + 8, mem + 12)) {
				const f = new Float32Array(this.heap().buffer, mem, 4);
				prevCrop = [f[0]!, f[1]!, f[2]!, f[3]!];
			} else if (this.P.FPDFPage_GetMediaBox(page, mem, mem + 4, mem + 8, mem + 12)) {
				const f = new Float32Array(this.heap().buffer, mem, 4);
				prevCrop = [f[0]!, f[1]!, f[2]!, f[3]!];
			}
		} finally {
			this.free(mem);
		}
		const [ul, ut, ur, ub] = this.userRect(op.page, rect);
		const applyCrop = (box: [number, number, number, number]) => () => {
			this.mutationSeq++;
			this.P.FPDFPage_SetCropBox(page, box[0], box[1], box[2], box[3]);
			this.host.resized(op.page);
			this.edited.add(op.page);
		};
		const nextCrop: [number, number, number, number] = [ul, ub, ur, ut];
		applyCrop(nextCrop)();
		return {
			op,
			outcome: { pages: [op.page], structure: false, resized: true },
			...(prevCrop && { undo: applyCrop(prevCrop), redo: applyCrop(nextCrop) }),
		};
	}

	private setMetadata(op: Extract<EditOp, { kind: "set-metadata" }>): SubEntry {
		const entries: [string, string | undefined][] = [
			["Title", op.title],
			["Author", op.author],
			["Subject", op.subject],
			["Keywords", op.keywords],
			["Creator", op.creator],
		];
		const defined = entries.filter(([, v]) => v !== undefined) as [string, string][];
		if (!defined.length) throw new Error("set-metadata requires at least one field");
		const prev: [string, string][] = defined.map(([k]) => [k, this.readBytes((b, l) => this.P.FPDF_GetMetaText(this.host.doc(), k, b, l), true)]);
		const writeAll = (pairs: [string, string][]) => () => {
			this.mutationSeq++;
			for (const [k, v] of pairs) {
				const w = this.wide(v);
				try {
					this.P.EPDF_SetMetaText(this.host.doc(), k, w);
				} finally {
					this.free(w);
				}
			}
		};
		writeAll(defined)();
		return {
			op,
			outcome: { pages: [], structure: false },
			undo: writeAll(prev),
			redo: writeAll(defined),
		};
	}

	private shift(from: number, by: number): void {
		const moved = (set: Set<number>) => new Set([...set].filter((i) => by > 0 || i !== from).map((i) => (i >= from ? i + by : i)));
		const d = moved(this.dirty);
		const e = moved(this.edited);
		this.dirty.clear();
		this.edited.clear();
		for (const i of d) this.dirty.add(i);
		for (const i of e) this.edited.add(i);
	}

	// ------------------------------------------------------------ save

	/** Serializes the edited document as PDF bytes (`incremental: false` recommended; PDFium incremental appends a full copy). */
	save(incremental = false): Uint8Array {
		this.flushDirty();
		const chunks: Uint8Array[] = [];
		const em = this.P.pdfium as unknown as {
			addFunction: (f: (...a: number[]) => number, sig: string) => number;
			removeFunction: (f: number) => void;
		};
		const fn = em.addFunction((_self: number, data: number, size: number) => {
			const start = data >>> 0;
			const len = size >>> 0;
			chunks.push(this.heap().slice(start, start + len));
			return 1;
		}, "iiii");
		// FPDF_FILEWRITE { int version; int (*WriteBlock)(FPDF_FILEWRITE*, const void*, unsigned long); }
		let writer = 0;
		try {
			writer = this.malloc(8);
			const v = new Int32Array(this.heap().buffer, writer, 2);
			v[0] = 1;
			v[1] = fn;
			if (!this.P.FPDF_SaveAsCopy(this.host.doc(), writer, incremental ? FPDF_INCREMENTAL : FPDF_NO_INCREMENTAL)) {
				throw new Error("PDFium could not save the document");
			}
		} finally {
			if (writer) this.free(writer);
			em.removeFunction(fn);
		}
		let total = 0;
		for (const c of chunks) total += c.length;
		const out = new Uint8Array(total);
		let offset = 0;
		for (const c of chunks) {
			out.set(c, offset);
			offset += c.length;
		}
		return out;
	}
}
