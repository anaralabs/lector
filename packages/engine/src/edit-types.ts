// Public types for agent-first and interactive PDF content editing.
// Coordinates are page points with a top-left origin (as displayed), matching
// PageText, PdfAnnotation, PageFigure, and FormWidget across the engine.

import type { PdfAnnotation } from "./annotations";
import type { Box, FormWidget } from "./forms";
import type { PageSize } from "./protocol";

/** Built-in PDF Standard-14 Latin faces (WinAnsi encoding, zero embedded font bytes). */
export type StdFont =
	| "Helvetica"
	| "Helvetica-Bold"
	| "Helvetica-Oblique"
	| "Helvetica-BoldOblique"
	| "Times-Roman"
	| "Times-Bold"
	| "Times-Italic"
	| "Times-BoldItalic"
	| "Courier"
	| "Courier-Bold"
	| "Courier-Oblique"
	| "Courier-BoldOblique";

/** Either a PDF Standard-14 face or the name of a custom TrueType font registered with `registerFont`. */
export type FontName = StdFont | (string & {});

/** 0-255 sRGB colour triple. */
export type EditRgb = [number, number, number];

/** How text replacement handles lines that exceed their original width or `maxWidth`. */
export type TextFitMode = "overflow" | "shrink" | "wrap";

export type EditableAnnotationSubtype = "highlight" | "underline" | "strikeout" | "note" | "freetext";

/** One top-level PDF content object on a page. */
export interface PageObject {
	index: number;
	type: "unknown" | "text" | "path" | "image" | "shading" | "form";
	/** l, t, r, b in page points (top-left origin) */
	box: Box;
	text?: string;
	font?: string;
	/** effective font size in page points (text matrix applied) */
	size?: number;
	embedded?: boolean;
	/** render mode 3: invisible OCR text layer over a scan */
	invisible?: boolean;
	/** PDF font descriptor flags (1 fixed pitch, 2 serif, 64 italic, 1<<18 force bold) */
	flags?: number;
	/** fill colour, 0-255 RGB */
	color?: EditRgb;
}

/**
 * A visual line of text reconstructed from one or more PDF text objects that share
 * a baseline (handles kerning splits, TeX/LaTeX fragments, and 1-char-per-object PDFs).
 */
export interface PageLine {
	/** 0-based reading-order line index on the page */
	index: number;
	/** joined visual text of the line */
	text: string;
	/** union bounding box [l, t, r, b] in page points (top-left origin) */
	box: Box;
	/** estimated visual baseline y in page points */
	baseline: number;
	/** constituent top-level PageObject indices in visual left-to-right order */
	objects: number[];
	/** dominant font name */
	font: string;
	/** effective font size in page points */
	size: number;
	/** PDF font descriptor flags */
	flags: number;
	embedded: boolean;
	invisible: boolean;
	color?: EditRgb;
}

/**
 * Structured semantic + spatial snapshot of a page for AI agents and editing UIs.
 * Returned in one round-trip so an agent can inspect lines, objects, annotations,
 * and AcroForm fields before planning a batch of edits.
 */
export interface PageSnapshot {
	page: number;
	size: PageSize;
	/** page rotation in degrees clockwise: 0, 90, 180, or 270 */
	rotation: 0 | 90 | 180 | 270;
	/** visual text lines in reading order */
	lines: PageLine[];
	/** top-level page objects */
	objects: PageObject[];
	/** visible markup annotations */
	annotations: PdfAnnotation[];
	/** interactive AcroForm widgets */
	widgets: FormWidget[];
}

/** Options for `edit()` and `editBatch()`. */
export interface EditOptions {
	/** optional human/agent label recorded on the undo stack */
	label?: string;
	/** validate, check font encoding and overflow, and return full outcomes without committing */
	dryRun?: boolean;
}

/** Options for registering a custom TrueType/OpenType font for Unicode text editing. */
export interface RegisterFontOptions {
	/** use this font automatically when neither the original font nor Standard-14 can encode a text edit (default true) */
	fallback?: boolean;
}

/**
 * Serializable PDF edit operations.
 * High-level ops (`replace-text`, `redact` by `match`, `add-annotation` by `match`,
 * `set-form-field` by `name`) avoid fragile raw object indices so multi-op agent batches
 * stay reliable even when earlier ops add or remove objects.
 */
export type EditOp =
	/** Replace a text object's string (optionally absorbing split runs of the same visual line). */
	| {
			kind: "set-text";
			page: number;
			obj: number;
			text: string;
			/** sibling object indices on the same visual line to remove after merging into `obj` */
			absorb?: number[];
			fit?: TextFitMode;
			/** target width in points for `fit: "shrink" | "wrap"` (defaults to the original line width) */
			maxWidth?: number;
			/** line-spacing multiplier for `fit: "wrap"` (default 1.25) */
			lineHeight?: number;
			/** override font instead of preserving the original font */
			font?: FontName;
			/** override font size in points */
			size?: number;
			/** override fill colour (0-255 RGB) */
			color?: EditRgb;
	  }
	/**
	 * Semantic search-and-replace on a page's reconstructed visual lines.
	 * Automatically merges split text runs on the matched line and requires no raw object indices.
	 */
	| {
			kind: "replace-text";
			page: number;
			match: string;
			replace: string;
			/** 0-based match index on the page, or `"all"` (default 0) */
			occurrence?: number | "all";
			/** default true */
			caseSensitive?: boolean;
			/** restrict matches to lines overlapping this box [l, t, r, b] */
			rect?: Box;
			fit?: TextFitMode;
			maxWidth?: number;
			lineHeight?: number;
			font?: FontName;
			color?: EditRgb;
	  }
	/** Insert new single- or multi-line text at page points `(x, y)` (baseline of first line). */
	| {
			kind: "add-text";
			page: number;
			x: number;
			y: number;
			text: string;
			size: number;
			font?: FontName;
			color?: EditRgb;
			/** wrap words to fit within this width in points */
			maxWidth?: number;
			/** line-spacing multiplier when wrapping or splitting on `\n` (default 1.25) */
			lineHeight?: number;
			/** horizontal alignment within `maxWidth` (default `"left"`) */
			align?: "left" | "center" | "right";
	  }
	| { kind: "delete-object"; page: number; obj: number }
	| { kind: "move-object"; page: number; obj: number; dx: number; dy: number }
	/** Translate, scale (around object center), and/or recolor a top-level page object. */
	| {
			kind: "transform-object";
			page: number;
			obj: number;
			dx?: number;
			dy?: number;
			scaleX?: number;
			scaleY?: number;
			fillColor?: EditRgb;
			fillAlpha?: number;
			strokeColor?: EditRgb;
			strokeAlpha?: number;
			strokeWidth?: number;
	  }
	/** Draw a filled and/or stroked rectangle (callout box, highlight, border, whiteout mask). */
	| {
			kind: "add-rect";
			page: number;
			rect: Box;
			fill?: EditRgb;
			fillAlpha?: number;
			stroke?: EditRgb;
			strokeAlpha?: number;
			strokeWidth?: number;
	  }
	/** Embed a PNG or JPEG image into `rect` [l, t, r, b] in page points. */
	| {
			kind: "add-image";
			page: number;
			rect: Box;
			format: "png" | "jpeg";
			data: Uint8Array;
	  }
	/**
	 * True content redaction: strips text glyphs, paths, and image pixels under each target rect.
	 * Target by `rect`, `rects`, and/or `match` (resolved against PDFium character boxes on the page).
	 */
	| {
			kind: "redact";
			page: number;
			rect?: Box;
			rects?: Box[];
			/** find every occurrence of this text on the page and redact its exact glyph rects */
			match?: string;
			caseSensitive?: boolean;
			/** cover box colour (default black `[0, 0, 0]`; pass `null` for no cover box) */
			color?: EditRgb | null;
			/** optional centered label drawn on top of each redacted box (e.g. `"[REDACTED]"`) */
			overlayText?: string;
			overlayColor?: EditRgb;
	  }
	/** Create a persisted PDF markup annotation with a generated appearance stream. */
	| {
			kind: "add-annotation";
			page: number;
			subtype: EditableAnnotationSubtype;
			/** bounding rect for `note` / `freetext`, or fallback rect for markup */
			rect?: Box;
			/** quad rects for `highlight` / `underline` / `strikeout` */
			rects?: Box[];
			/** resolve quads automatically from text on the page */
			match?: string;
			/** 0-based match index when using `match` (default 0) */
			occurrence?: number;
			caseSensitive?: boolean;
			color?: EditRgb;
			/** 0-1 opacity (defaults to 0.4 for highlight, 1 otherwise) */
			opacity?: number;
			contents?: string;
			author?: string;
			subject?: string;
			/** font size for `freetext` annotations (default 12) */
			fontSize?: number;
			/** optional stable `/NM` identifier (auto-generated if omitted) */
			id?: string;
	  }
	/** Remove an annotation by its stable `/NM` `id` or 0-based annotation `index`. */
	| {
			kind: "delete-annotation";
			page: number;
			id?: string;
			index?: number;
	  }
	/** Fill an AcroForm field by field `name` or widget `index`, participating in undo/redo and batches. */
	| {
			kind: "set-form-field";
			page: number;
			name?: string;
			index?: number;
			value: string;
	  }
	/** Rotate a page by `quarter` × 90° clockwise. */
	| { kind: "rotate-page"; page: number; quarter: number }
	| { kind: "delete-page"; page: number }
	| { kind: "insert-page"; at: number; w: number; h: number }
	/** Reorder one or more 0-based page indices to `dest` (same semantics as `FPDF_MovePages`). */
	| { kind: "move-pages"; pages: number[]; dest: number }
	/** Set the visible CropBox of `page` to `rect` [l, t, r, b] in current page points. */
	| { kind: "crop-page"; page: number; rect: Box }
	/** Update PDF document Info metadata entries. */
	| {
			kind: "set-metadata";
			title?: string;
			author?: string;
			subject?: string;
			keywords?: string;
			creator?: string;
	  };

export interface EditOutcome {
	/** unique sorted pages whose content or annotations changed */
	pages: number[];
	/** pages were added, deleted, or reordered: page indices shifted */
	structure: boolean;
	/** one or more pages changed dimensions, rotation, or crop box */
	resized?: boolean;
	/** text edits: `"same"` when original font encoded all glyphs, else fallback or chosen font name */
	font?: "same" | FontName;
	/** set-text / replace-text: width delta in points compared to original line */
	widthDelta?: number;
	/** points extending past `maxWidth` or colliding with a neighboring text object on the same baseline (0 when clean) */
	overflow?: number;
	/** resulting object/line bounding box [l, t, r, b] when applicable */
	box?: Box;
	/** number of matched targets for `replace-text`, `redact` by `match`, or `add-annotation` by `match` */
	matched?: number;
	/** dirty area [l, t, r, b] in page points (absent: whole page) */
	region?: Box;
	/** per-page dirty area for multi-page transactions (`null` = whole page) */
	regions?: Record<number, Box | null>;
	/** index of a created object or annotation */
	index?: number;
	/** stable `/NM` ID of a created annotation */
	annotationId?: string;
	/** per-op outcomes for `editBatch()` */
	steps?: EditOutcome[];
	/** true when executed with `dryRun: true` (document was not mutated) */
	dryRun?: boolean;
	/** true when returned by `undo()` */
	undone?: boolean;
	/** optional transaction label */
	label?: string;
	/** worker execution time in ms */
	ms?: number;
}

export interface EditHistoryEntry {
	label?: string;
	ops: EditOp[];
	outcome: EditOutcome;
}

export interface EditHistory {
	cursor: number;
	canUndo: boolean;
	canRedo: boolean;
	entries: EditHistoryEntry[];
}
