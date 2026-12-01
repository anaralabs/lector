// Just enough PDF syntax to find where the page tree's objects live, so the
// main thread can fetch, in parallel, the dictionaries PDFium will read one by
// one (one synchronous request each) before it can open a page in the middle.
// Supports both classic xref tables and PDF 1.5+ compressed /Type /XRef streams
// (including FlateDecode + PNG predictors, /Prev chains, and /ObjStm containers).
// No runtime imports: tests load this file in Node.

const latin1 = (bytes: Uint8Array) => new TextDecoder("latin1").decode(bytes);

/** `startxref` offset from the file's last bytes. */
export function findStartxref(tail: Uint8Array): number | null {
	const text = latin1(tail.subarray(Math.max(0, tail.length - 2048)));
	const m = /startxref\s+(\d+)\s+%%EOF\s*$/.exec(text) ?? /startxref\s+(\d+)/.exec(text);
	return m ? Number(m[1]) : null;
}

export interface ParsedXref {
	/** uncompressed object number -> byte offset */
	offsets: Map<number, number>;
	/** compressed object number -> [objStmNum, indexInObjStm] */
	compressed?: Map<number, [number, number]>;
	/** object numbers explicitly freed in this xref section (must not be resurrected by /Prev) */
	free?: Set<number>;
	trailer: string;
	/** previous xref offset (/Prev) or hybrid xref stream (/XRefStm), if present */
	prev?: number;
	xrefStm?: number;
}

const isPdfDelim = (ch: number) =>
	ch <= 0x20 || ch === 0x2f || ch === 0x3c || ch === 0x3e || ch === 0x5b || ch === 0x5d || ch === 0x28 || ch === 0x29 || ch === 0x25;

/** Skips PDF whitespace and `%...` line comments starting at `pos`. */
function skipWsAndComments(text: string, pos: number): number {
	while (pos < text.length) {
		const ch = text.charCodeAt(pos);
		if (ch <= 0x20) {
			pos++;
		} else if (ch === 0x25) {
			while (pos < text.length && text.charCodeAt(pos) !== 0x0a && text.charCodeAt(pos) !== 0x0d) pos++;
		} else {
			break;
		}
	}
	return pos;
}

export type ParseXrefResult =
	| { status: "ok"; xref: ParsedXref }
	| { status: "truncated" }
	| { status: "invalid" };

/**
 * Detailed classic xref parser distinguishing `truncated` (ran off the end of
 * `bytes` mid-table/trailer, so a larger Range window can complete it) from
 * `invalid` (syntax/format mismatch that retrying with more bytes cannot fix).
 */
export function parseXrefDetailed(bytes: Uint8Array, base: number, at: number): ParseXrefResult {
	if (at < base || at >= base + bytes.length) return { status: "invalid" };
	const text = latin1(bytes.subarray(at - base));
	let pos = skipWsAndComments(text, 0);
	if (pos >= text.length) return { status: "truncated" };
	if (!text.startsWith("xref", pos)) {
		return "xref".startsWith(text.slice(pos)) ? { status: "truncated" } : { status: "invalid" };
	}
	if (pos + 4 < text.length && !isPdfDelim(text.charCodeAt(pos + 4))) return { status: "invalid" };
	const offsets = new Map<number, number>();
	const free = new Set<number>();
	pos += 4;
	const section = /(\d+)\s+(\d+)\s*/y;
	const entry = /(\d{10}) (\d{5}) ([nf])\s{0,2}/y;
	for (;;) {
		pos = skipWsAndComments(text, pos);
		if (pos >= text.length) return { status: "truncated" };
		section.lastIndex = pos;
		const s = section.exec(text);
		if (!s) {
			if (/^\d+\s*$/.test(text.slice(pos))) return { status: "truncated" };
			break;
		}
		pos = section.lastIndex;
		const first = Number(s[1]);
		const count = Number(s[2]);
		for (let i = 0; i < count; i++) {
			if (pos + 18 > text.length) return { status: "truncated" };
			entry.lastIndex = pos;
			const e = entry.exec(text);
			if (!e) return { status: "invalid" };
			pos = entry.lastIndex;
			const num = first + i;
			if (offsets.has(num) || free.has(num)) continue;
			if (e[3] === "n") offsets.set(num, Number(e[1]));
			else free.add(num);
		}
	}
	pos = skipWsAndComments(text, pos);
	if (pos >= text.length) return { status: "truncated" };
	if (!text.startsWith("trailer", pos)) {
		return "trailer".startsWith(text.slice(pos)) ? { status: "truncated" } : { status: "invalid" };
	}
	if (pos + 7 < text.length && !isPdfDelim(text.charCodeAt(pos + 7))) return { status: "invalid" };
	pos = skipWsAndComments(text, pos + 7);
	if (pos + 2 > text.length) return { status: "truncated" };
	if (text.charCodeAt(pos) !== 0x3c || text.charCodeAt(pos + 1) !== 0x3c) return { status: "invalid" };
	const dictRes = extractDict(text, pos);
	if (!dictRes) return { status: "truncated" };
	const afterTrailer = skipWsAndComments(text, dictRes.end);
	if (afterTrailer >= text.length) return { status: "truncated" };
	if (!text.startsWith("startxref", afterTrailer)) {
		return "startxref".startsWith(text.slice(afterTrailer)) ? { status: "truncated" } : { status: "invalid" };
	}
	if (afterTrailer + 9 < text.length && !isPdfDelim(text.charCodeAt(afterTrailer + 9))) return { status: "invalid" };
	const trailer = dictRes.dict;
	const strippedTrailer = stripStrings(trailer);
	const prev = numOf(strippedTrailer, "Prev");
	const xrefStm = numOf(strippedTrailer, "XRefStm");
	return {
		status: "ok",
		xref: { offsets, ...(free.size > 0 && { free }), trailer, ...(prev !== null && { prev }), ...(xrefStm !== null && { xrefStm }) },
	};
}

/**
 * Object number -> byte offset from a classic xref table at `at` in `bytes`
 * (which start at file offset `base`), plus its trailer. Null for an xref
 * stream or a table that is not all inside `bytes`.
 */
export function parseXref(bytes: Uint8Array, base: number, at: number): ParsedXref | null {
	const res = parseXrefDetailed(bytes, base, at);
	return res.status === "ok" ? res.xref : null;
}

/** Replaces literal `(...)`, hex `<...>` string contents, and `%...` comments with spaces so key regexes cannot match inside them. */
function stripStrings(dict: string): string {
	let out = "";
	let last = 0;
	for (let i = 0; i < dict.length; i++) {
		const ch = dict.charCodeAt(i);
		if (ch === 0x25) {
			out += dict.slice(last, i) + " ";
			while (i < dict.length && dict.charCodeAt(i) !== 0x0a && dict.charCodeAt(i) !== 0x0d) i++;
			last = i;
			i--;
		} else if (ch === 0x28) {
			out += dict.slice(last, i) + " ";
			let pDepth = 1;
			i++;
			for (; i < dict.length && pDepth > 0; i++) {
				const c = dict.charCodeAt(i);
				if (c === 0x5c) i++;
				else if (c === 0x28) pDepth++;
				else if (c === 0x29) pDepth--;
			}
			last = i;
			i--;
		} else if (ch === 0x3c) {
			if (i + 1 < dict.length && dict.charCodeAt(i + 1) === 0x3c) {
				i++;
			} else {
				const close = dict.indexOf(">", i + 1);
				if (close < 0) break;
				out += dict.slice(last, i) + " ";
				last = close + 1;
				i = close;
			}
		}
	}
	return last === 0 ? dict : out + dict.slice(last);
}

const INDIRECT_DECODE_KEY = /\/(?:DecodeParms|Predictor|Columns|Colors|BitsPerComponent)\s*(?:\[\s*)?\d+\s+\d+\s+R\b/;

function numOf(dict: string, key: string): number | null {
	const m = new RegExp(`/${key}\\s+(\\d+)(?!\\s+\\d+\\s+R\\b)\\b`).exec(dict);
	return m ? Number(m[1]) : null;
}

const SINGLE_FLATE = /\/Filter\s*(?:\/FlateDecode\b|\[\s*\/FlateDecode\s*\])/;

function trimStreamEnd(bytes: Uint8Array, start: number, end: number): number {
	// Strip the single EOL (\r\n, \n, or \r) that PDF places before `endstream`.
	if (end > start && bytes[end - 1] === 0x0a) {
		end--;
		if (end > start && bytes[end - 1] === 0x0d) end--;
	} else if (end > start && bytes[end - 1] === 0x0d) {
		end--;
	}
	return end;
}

function numArrayOf(dict: string, key: string): number[] | null {
	const m = new RegExp(`/${key}\\s*\\[([^\\]]*)\\]`).exec(dict);
	if (!m) return null;
	return [...m[1]!.matchAll(/\d+/g)].map((x) => Number(x[0]));
}

/** Extracts the balanced `<< ... >>` dictionary starting at or after `from`, skipping literal/hex strings and comments. */
function extractDict(text: string, from = 0): { dict: string; end: number } | null {
	let start = -1;
	for (let i = from; i < text.length; i++) {
		const ch = text.charCodeAt(i);
		if (ch === 0x25) {
			while (i < text.length && text.charCodeAt(i) !== 0x0a && text.charCodeAt(i) !== 0x0d) i++;
			continue;
		}
		if (ch === 0x3c && i + 1 < text.length && text.charCodeAt(i + 1) === 0x3c) {
			start = i;
			break;
		}
	}
	if (start < 0) return null;
	let depth = 0;
	for (let i = start; i < text.length; i++) {
		const ch = text.charCodeAt(i);
		if (ch === 0x25) {
			while (i < text.length && text.charCodeAt(i) !== 0x0a && text.charCodeAt(i) !== 0x0d) i++;
			continue;
		}
		if (ch === 0x28) {
			// Literal string (...) with nested parens and backslash escapes.
			let pDepth = 1;
			i++;
			for (; i < text.length && pDepth > 0; i++) {
				const c = text.charCodeAt(i);
				if (c === 0x5c) i++;
				else if (c === 0x28) pDepth++;
				else if (c === 0x29) pDepth--;
			}
			i--;
			continue;
		}
		if (ch === 0x3c) {
			if (i + 1 < text.length && text.charCodeAt(i + 1) === 0x3c) {
				depth++;
				i++;
			} else {
				// Hex string <...> — skip until matching '>' so `<ab>>>` does not close the dict early.
				const close = text.indexOf(">", i + 1);
				if (close < 0) return null;
				i = close;
			}
		} else if (ch === 0x3e && i + 1 < text.length && text.charCodeAt(i + 1) === 0x3e) {
			depth--;
			i++;
			if (depth === 0) return { dict: text.slice(start, i + 1), end: i + 1 };
		}
	}
	return null;
}

async function inflateZlib(data: Uint8Array): Promise<Uint8Array | null> {
	if (typeof DecompressionStream === "undefined") return null;
	try {
		const ds = new DecompressionStream("deflate");
		const writer = ds.writable.getWriter();
		const copy = new Uint8Array(data.byteLength);
		copy.set(data);
		void writer
			.write(copy)
			.then(() => writer.close())
			.catch(() => {});
		const reader = ds.readable.getReader();
		const chunks: Uint8Array[] = [];
		let total = 0;
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			chunks.push(value);
			total += value.byteLength;
			if (total > 16 * 1024 * 1024) {
				void reader.cancel().catch(() => {});
				return null;
			}
		}
		const out = new Uint8Array(total);
		let off = 0;
		for (const c of chunks) {
			out.set(c, off);
			off += c.byteLength;
		}
		return out;
	} catch {
		return null;
	}
}

function unfilterPng(raw: Uint8Array, columns: number): Uint8Array | null {
	const stride = columns + 1;
	if (columns <= 0 || raw.length < stride || raw.length % stride !== 0) return null;
	const rows = raw.length / stride;
	const out = new Uint8Array(rows * columns);
	for (let r = 0; r < rows; r++) {
		const filter = raw[r * stride]!;
		const src = r * stride + 1;
		const dst = r * columns;
		const prev = dst - columns;
		if (filter === 0) {
			out.set(raw.subarray(src, src + columns), dst);
		} else if (filter === 1) {
			for (let c = 0; c < columns; c++) out[dst + c] = (raw[src + c]! + (c > 0 ? out[dst + c - 1]! : 0)) & 0xff;
		} else if (filter === 2) {
			for (let c = 0; c < columns; c++) out[dst + c] = (raw[src + c]! + (r > 0 ? out[prev + c]! : 0)) & 0xff;
		} else if (filter === 3) {
			for (let c = 0; c < columns; c++) {
				const a = c > 0 ? out[dst + c - 1]! : 0;
				const b = r > 0 ? out[prev + c]! : 0;
				out[dst + c] = (raw[src + c]! + ((a + b) >> 1)) & 0xff;
			}
		} else if (filter === 4) {
			for (let c = 0; c < columns; c++) {
				const a = c > 0 ? out[dst + c - 1]! : 0;
				const b = r > 0 ? out[prev + c]! : 0;
				const u = r > 0 && c > 0 ? out[prev + c - 1]! : 0;
				const p = a + b - u;
				const pa = Math.abs(p - a);
				const pb = Math.abs(p - b);
				const pc = Math.abs(p - u);
				const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : u;
				out[dst + c] = (raw[src + c]! + pr) & 0xff;
			}
		} else {
			return null;
		}
	}
	return out;
}

function readBigEndian(bytes: Uint8Array, pos: number, width: number): number {
	let v = 0;
	for (let i = 0; i < width; i++) v = v * 256 + bytes[pos + i]!;
	return v;
}

/**
 * Detailed async xref parser (classic table or PDF 1.5+ `/Type /XRef` stream)
 * that returns `{ status: "truncated" }` only when reading past the end of
 * `bytes` prevented completing an otherwise supported xref.
 */
export async function parseXrefAsyncDetailed(bytes: Uint8Array, base: number, at: number): Promise<ParseXrefResult> {
	if (at < base || at >= base + bytes.length) return { status: "invalid" };
	const classic = parseXrefDetailed(bytes, base, at);
	if (classic.status !== "invalid") return classic;
	const local = at - base;
	const headSlice = bytes.subarray(local, Math.min(bytes.length, local + 4096));
	const headAtEof = local + headSlice.length >= bytes.length;
	const headText = latin1(headSlice);
	const objStart = skipWsAndComments(headText, 0);
	if (objStart >= headText.length) return headAtEof ? { status: "truncated" } : { status: "invalid" };
	const objHead = /^\d+\s+\d+\s+obj\b/.exec(headText.slice(objStart));
	if (!objHead) {
		return headAtEof && /^\d+(?:\s+(?:\d+(?:\s+(?:o|ob)?)?)?)?$/.test(headText.slice(objStart))
			? { status: "truncated" }
			: { status: "invalid" };
	}
	const dictStart = skipWsAndComments(headText, objStart + objHead[0].length);
	if (dictStart >= headText.length || (dictStart + 1 === headText.length && headText.charCodeAt(dictStart) === 0x3c)) {
		return headAtEof ? { status: "truncated" } : { status: "invalid" };
	}
	if (headText.charCodeAt(dictStart) !== 0x3c || headText.charCodeAt(dictStart + 1) !== 0x3c) {
		return { status: "invalid" };
	}
	const dictRes = extractDict(headText, dictStart);
	if (!dictRes) return headAtEof ? { status: "truncated" } : { status: "invalid" };
	const { dict, end: dictEnd } = dictRes;
	const clean = stripStrings(dict);
	if (!/\/Type\s*\/XRef\b/.test(clean)) return { status: "invalid" };
	const w = numArrayOf(clean, "W");
	const size = numOf(clean, "Size");
	if (!w || w.length !== 3 || size === null) return { status: "invalid" };
	const [w0, w1, w2] = w as [number, number, number];
	const entryWidth = w0 + w1 + w2;
	if (entryWidth <= 0 || entryWidth > 24) return { status: "invalid" };
	// Reject unsupported filters/predictors/indirect decode keys before checking stream truncation
	// so callers never grow Range windows for an unsupported xref stream.
	if (INDIRECT_DECODE_KEY.test(clean)) return { status: "invalid" };
	const isFlate = SINGLE_FLATE.test(clean);
	if (!isFlate && /\/Filter\b/.test(clean)) return { status: "invalid" };
	const predictor = numOf(clean, "Predictor") ?? 1;
	if (predictor >= 10 && predictor <= 15) {
		if ((numOf(clean, "Colors") ?? 1) !== 1 || (numOf(clean, "BitsPerComponent") ?? 8) !== 8) return { status: "invalid" };
	} else if (predictor !== 1) {
		return { status: "invalid" };
	}
	const hasIndex = /\/Index\b/.test(clean);
	const parsedIndex = numArrayOf(clean, "Index");
	if (hasIndex && !parsedIndex) return { status: "invalid" };
	const index = parsedIndex ?? [0, size];
	if (index.length < 2 || index.length % 2 !== 0) return { status: "invalid" };
	const streamKwPos = skipWsAndComments(headText, dictEnd);
	const streamKw = /^stream(\r\n|\n|\r)/.exec(headText.slice(streamKwPos));
	if (!streamKw) {
		return headAtEof && (streamKwPos >= headText.length || "stream".startsWith(headText.slice(streamKwPos)) || /^stream\r?$/.test(headText.slice(streamKwPos)))
			? { status: "truncated" }
			: { status: "invalid" };
	}
	const streamStart = local + streamKwPos + streamKw[0].length;
	const declaredLen = numOf(clean, "Length");
	let streamEnd: number;
	if (declaredLen !== null) {
		streamEnd = streamStart + declaredLen;
		if (streamEnd > bytes.length) return { status: "truncated" };
	} else {
		const tailText = latin1(bytes.subarray(streamStart));
		const endIdx = tailText.indexOf("endstream");
		if (endIdx < 0) return { status: "truncated" };
		streamEnd = trimStreamEnd(bytes, streamStart, streamStart + endIdx);
	}
	let raw = bytes.subarray(streamStart, streamEnd);
	if (isFlate) {
		const inflated = await inflateZlib(raw);
		if (!inflated) return { status: "invalid" };
		raw = inflated;
	}
	if (predictor >= 10 && predictor <= 15) {
		const cols = numOf(clean, "Columns") ?? 1;
		const unfiltered = unfilterPng(raw, cols);
		if (!unfiltered) return { status: "invalid" };
		raw = unfiltered;
	}
	const offsets = new Map<number, number>();
	const compressed = new Map<number, [number, number]>();
	const free = new Set<number>();
	let pos = 0;
	for (let s = 0; s < index.length; s += 2) {
		const first = index[s]!;
		const count = index[s + 1]!;
		for (let i = 0; i < count; i++) {
			if (pos + entryWidth > raw.length) return { status: "invalid" };
			const type = w0 === 0 ? 1 : readBigEndian(raw, pos, w0);
			const f1 = w1 > 0 ? readBigEndian(raw, pos + w0, w1) : 0;
			const f2 = w2 > 0 ? readBigEndian(raw, pos + w0 + w1, w2) : 0;
			pos += entryWidth;
			const num = first + i;
			if (offsets.has(num) || compressed.has(num) || free.has(num)) continue;
			if (type === 1) offsets.set(num, f1);
			else if (type === 2) compressed.set(num, [f1, f2]);
			else free.add(num); // type 0 (free) or unknown type (>2, treated as null object per PDF 1.7 §7.5.8.3)
		}
	}
	const prev = numOf(clean, "Prev");
	return { status: "ok", xref: { offsets, compressed, ...(free.size > 0 && { free }), trailer: dict, ...(prev !== null && { prev }) } };
}

/**
 * Parses either a classic xref table or a PDF 1.5+ `/Type /XRef` stream at `at`
 * within `bytes` (starting at file offset `base`).
 */
export async function parseXrefAsync(bytes: Uint8Array, base: number, at: number): Promise<ParsedXref | null> {
	const res = await parseXrefAsyncDetailed(bytes, base, at);
	return res.status === "ok" ? res.xref : null;
}

/**
 * Merges `older` into `base` without overwriting newer live entries.
 * For `/Prev` chains (`hybrid = false`), objects freed in `base` are never resurrected.
 * For same-revision hybrid `/XRefStm` merges (`hybrid = true`, PDF 1.7 §7.5.8.4), live entries
 * in `/XRefStm` override hidden `f` placeholders in the companion classic xref table.
 */
export function mergeXref(base: ParsedXref, older: ParsedXref, hybrid = false): ParsedXref {
	const live = (k: number) => base.offsets.has(k) || !!base.compressed?.has(k);
	const taken = (k: number) => live(k) || (!hybrid && !!base.free?.has(k));
	for (const [k, v] of older.offsets) {
		if (taken(k)) continue;
		base.free?.delete(k);
		base.offsets.set(k, v);
	}
	if (older.compressed?.size) {
		base.compressed ??= new Map();
		for (const [k, v] of older.compressed) {
			if (taken(k)) continue;
			base.free?.delete(k);
			base.compressed.set(k, v);
		}
	}
	if (older.free?.size) {
		base.free ??= new Set();
		for (const k of older.free) if (!live(k)) base.free.add(k);
	}
	return base;
}

/** Decompresses a PDF 1.5+ `/Type /ObjStm` object stream into `objNum -> objectText`. */
export async function parseObjStm(bytes: Uint8Array, objNum: number): Promise<Map<number, string> | null> {
	const headText = latin1(bytes.subarray(0, Math.min(bytes.length, 4096)));
	const head = new RegExp(`^\\s*${objNum}\\s+\\d+\\s+obj\\b`).exec(headText);
	if (!head) return null;
	const dictRes = extractDict(headText, head[0].length);
	if (!dictRes) return null;
	const { dict, end: dictEnd } = dictRes;
	const clean = stripStrings(dict);
	if (!/\/Type\s*\/ObjStm\b/.test(clean)) return null;
	const n = numOf(clean, "N");
	const first = numOf(clean, "First");
	if (n === null || first === null || n <= 0) return null;
	const streamKw = /^\s*stream(\r\n|\n|\r)/.exec(headText.slice(dictEnd));
	if (!streamKw) return null;
	const streamStart = dictEnd + streamKw[0].length;
	const declaredLen = numOf(clean, "Length");
	let streamEnd: number;
	if (declaredLen !== null) {
		streamEnd = streamStart + declaredLen;
		if (streamEnd > bytes.length) return null;
	} else {
		const endIdx = latin1(bytes.subarray(streamStart)).indexOf("endstream");
		if (endIdx < 0) return null;
		streamEnd = trimStreamEnd(bytes, streamStart, streamStart + endIdx);
	}
	if (INDIRECT_DECODE_KEY.test(clean)) return null;
	if ((numOf(clean, "Predictor") ?? 1) !== 1) return null;
	let raw = bytes.subarray(streamStart, streamEnd);
	if (SINGLE_FLATE.test(clean)) {
		const inflated = await inflateZlib(raw);
		if (!inflated) return null;
		raw = inflated;
	} else if (/\/Filter\b/.test(clean)) {
		return null;
	}
	if (first > raw.length) return null;
	const headerNums = [...latin1(raw.subarray(0, first)).matchAll(/\d+/g)].map((m) => Number(m[0]));
	if (headerNums.length < n * 2) return null;
	const body = latin1(raw.subarray(first));
	const out = new Map<number, string>();
	for (let i = 0; i < n; i++) {
		const id = headerNums[i * 2]!;
		const off = headerNums[i * 2 + 1]!;
		const nextOff = i + 1 < n ? headerNums[(i + 1) * 2 + 1]! : body.length;
		out.set(id, body.slice(off, nextOff));
	}
	return out;
}

/** `/Key n g R` in a dictionary's text. */
export function refOf(dict: string, key: string): number | null {
	const m = new RegExp(`/${key}\\s+(\\d+)\\s+\\d+\\s+R`).exec(dict);
	return m ? Number(m[1]) : null;
}

/** Object numbers in `/Kids [ ... ]`. */
export function kidsOf(dict: string): number[] | null {
	const m = /\/Kids\s*\[([^\]]*)\]/.exec(dict);
	if (!m) return null;
	return [...m[1]!.matchAll(/(\d+)\s+\d+\s+R/g)].map((k) => Number(k[1]));
}

export function countOf(dict: string): number | null {
	const m = /\/Count\s+(\d+)/.exec(dict);
	return m ? Number(m[1]) : null;
}

/** The text of object `num` read from bytes starting at its offset (up to `endobj`, or all of it). */
export function objectText(bytes: Uint8Array, num: number): string | null {
	const text = latin1(bytes);
	const head = new RegExp(`^\\s*${num}\\s+\\d+\\s+obj`).exec(text);
	if (!head) return null;
	const end = text.indexOf("endobj", head[0].length);
	return text.slice(head[0].length, end < 0 ? undefined : end);
}

export interface PageTreeReader {
	/** bytes of object `num` from its offset (enough to hold its dictionary) */
	read(num: number, offset: number): Promise<Uint8Array | null>;
	/** many objects at once (fetched in parallel) */
	readMany(objects: [number, number][]): Promise<(Uint8Array | null)[]>;
	/** optional wider header fetch (e.g. 16 KiB) for Form XObjects with large inline /Resources dicts */
	readHeaders?(objects: [number, number][]): Promise<(Uint8Array | null)[]>;
}

export interface PageResourceOptions {
	/** total file length in bytes (bounds the last object's inferred span) */
	fileLength: number;
	/** true only when every /Prev and /XRefStm chain was merged (safe to infer stream spans from adjacent xref offsets) */
	completeXref?: boolean;
	/** startxref byte offset, tightening upper bounds for objects written before the xref table */
	xrefOffset?: number;
	/** additional byte boundaries (e.g. raw superseded/freed offsets and /Prev xref offsets across incremental saves) */
	boundaryOffsets?: Iterable<number>;
	/** maximum total coalesced resource bytes to prefetch (default 12 MiB) */
	maxBytes?: number;
	/** maximum inferred byte span for a single resource object (default 8 MiB) */
	maxSingleBytes?: number;
	/** coalesce nearby spans separated by at most this gap (default 64 KiB) */
	coalesceGap?: number;
}

export interface PagePathResources {
	/** page-tree object offsets along the path to `target` (plus the next two pages) */
	offsets: number[];
	/** coalesced `[start, end]` byte spans for the target page's `/Contents` and `/XObject` streams */
	spans: [number, number][];
}

const DEFAULT_MAX_RESOURCE_BYTES = 12 * 1024 * 1024;
const DEFAULT_MAX_SINGLE_RESOURCE_BYTES = 8 * 1024 * 1024;
const DEFAULT_COALESCE_GAP = 64 * 1024;
const MAX_XOBJECT_REFS = 256;
const MAX_CONTENT_REFS = 32;
const MAX_FORM_PROBES_TOP = 16;
const MAX_FORM_PROBES_NESTED = 8;

interface DictKeyValue {
	ref?: number;
	inline?: string;
	arrayRefs?: number[];
}

/** Reads a top-level `/Key` value (indirect ref, inline `<< ... >>`, or ref array `[ ... ]`) from a PDF dictionary. */
function extractTopLevelKey(text: string, key: string): DictKeyValue | null {
	const outer = extractDict(text);
	if (!outer) return null;
	const dict = outer.dict;
	const needle = `/${key}`;
	let dictDepth = 0;
	let arrDepth = 0;
	for (let i = 0; i < dict.length; i++) {
		const ch = dict.charCodeAt(i);
		if (ch === 0x25) {
			// PDF comment: skip to CR or LF.
			while (i < dict.length && dict.charCodeAt(i) !== 0x0a && dict.charCodeAt(i) !== 0x0d) i++;
			continue;
		}
		if (ch === 0x28) {
			let pDepth = 1;
			i++;
			for (; i < dict.length && pDepth > 0; i++) {
				const c = dict.charCodeAt(i);
				if (c === 0x5c) i++;
				else if (c === 0x28) pDepth++;
				else if (c === 0x29) pDepth--;
			}
			i--;
			continue;
		}
		if (ch === 0x3c) {
			if (i + 1 < dict.length && dict.charCodeAt(i + 1) === 0x3c) {
				dictDepth++;
				i++;
			} else {
				const close = dict.indexOf(">", i + 1);
				if (close < 0) return null;
				i = close;
			}
			continue;
		}
		if (ch === 0x3e && i + 1 < dict.length && dict.charCodeAt(i + 1) === 0x3e) {
			dictDepth--;
			i++;
			continue;
		}
		if (ch === 0x5b) {
			arrDepth++;
			continue;
		}
		if (ch === 0x5d) {
			arrDepth = Math.max(0, arrDepth - 1);
			continue;
		}
		if (dictDepth !== 1 || arrDepth !== 0 || ch !== 0x2f) continue;
		if (!dict.startsWith(needle, i)) continue;
		const afterIdx = i + needle.length;
		if (afterIdx < dict.length && !isPdfDelim(dict.charCodeAt(afterIdx))) continue;
		let v = afterIdx;
		for (;;) {
			while (v < dict.length && dict.charCodeAt(v) <= 0x20) v++;
			if (v < dict.length && dict.charCodeAt(v) === 0x25) {
				while (v < dict.length && dict.charCodeAt(v) !== 0x0a && dict.charCodeAt(v) !== 0x0d) v++;
				continue;
			}
			break;
		}
		if (v >= dict.length) return null;
		if (dict.charCodeAt(v) === 0x3c && dict.charCodeAt(v + 1) === 0x3c) {
			const sub = extractDict(dict, v);
			return sub ? { inline: sub.dict } : null;
		}
		if (dict.charCodeAt(v) === 0x5b) {
			let d = 1;
			let j = v + 1;
			for (; j < dict.length && d > 0; j++) {
				const c = dict.charCodeAt(j);
				if (c === 0x28) {
					let pd = 1;
					j++;
					for (; j < dict.length && pd > 0; j++) {
						const cc = dict.charCodeAt(j);
						if (cc === 0x5c) j++;
						else if (cc === 0x28) pd++;
						else if (cc === 0x29) pd--;
					}
					j--;
				} else if (c === 0x5b) d++;
				else if (c === 0x5d) d--;
			}
			const arr = dict.slice(v + 1, j - 1);
			return { arrayRefs: [...arr.matchAll(/(\d+)\s+\d+\s+R\b/g)].map((m) => Number(m[1])) };
		}
		const refM = /^(\d+)\s+\d+\s+R\b/.exec(dict.slice(v));
		if (refM) return { ref: Number(refM[1]) };
		// `/Key` may have appeared as a name value of a preceding key (e.g. `/Tag /Contents /Contents 4 0 R`); keep scanning.
	}
	return null;
}

/** Coalesces sorted byte spans separated by at most `gap`, bounded by `maxBytes`. */
export function coalesceSpans(rawSpans: [number, number][], gap = DEFAULT_COALESCE_GAP, maxBytes = DEFAULT_MAX_RESOURCE_BYTES): [number, number][] {
	if (!rawSpans.length || maxBytes <= 0) return [];
	const sorted = rawSpans
		.filter(([s, e]) => e > s)
		.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
	const merged: [number, number][] = [];
	for (const [s, e] of sorted) {
		const last = merged[merged.length - 1];
		if (last && s <= last[1]) last[1] = Math.max(last[1], e);
		else merged.push([s, e]);
	}
	const out: [number, number][] = [];
	let total = 0;
	for (const [s, e] of merged) {
		const last = out[out.length - 1];
		if (last && s - last[1] <= gap) {
			const added = e - last[1];
			if (total + added <= maxBytes) {
				last[1] = e;
				total += added;
				continue;
			}
		}
		const len = e - s;
		if (total + len <= maxBytes) {
			out.push([s, e]);
			total += len;
		}
	}
	return out;
}

interface PageWalkResult {
	offsets: number[];
	targetPageNum: number | null;
	targetPageText: string | null;
	inheritedResources: DictKeyValue | null;
	readObjText: (num: number) => Promise<string | null>;
}

async function walkPagePath(xref: ParsedXref, target: number | ((pageCount: number) => number), reader: PageTreeReader): Promise<PageWalkResult | null> {
	const { offsets, compressed, trailer } = xref;
	const objStmCache = new Map<number, Map<number, string> | null>();
	const offsetOf = (num: number | null): number | undefined => {
		if (num === null) return undefined;
		const direct = offsets.get(num);
		if (direct !== undefined) return direct;
		const comp = compressed?.get(num);
		return comp ? offsets.get(comp[0]) : undefined;
	};
	const readObjText = async (num: number): Promise<string | null> => {
		const direct = offsets.get(num);
		if (direct !== undefined) {
			const bytes = await reader.read(num, direct);
			return bytes ? objectText(bytes, num) : null;
		}
		const comp = compressed?.get(num);
		if (!comp) return null;
		const stmNum = comp[0];
		let stm = objStmCache.get(stmNum);
		if (stm === undefined) {
			const stmAt = offsets.get(stmNum);
			if (stmAt === undefined) return null;
			const bytes = await reader.read(stmNum, stmAt);
			stm = bytes ? await parseObjStm(bytes, stmNum) : null;
			objStmCache.set(stmNum, stm);
		}
		return stm?.get(num) ?? null;
	};
	const readManyTexts = async (nums: number[]): Promise<(string | null)[]> => {
		const directFetch: [number, number][] = [];
		const stmFetch: [number, number][] = [];
		const seenStm = new Set<number>();
		for (const num of nums) {
			const direct = offsets.get(num);
			if (direct !== undefined) directFetch.push([num, direct]);
			else {
				const comp = compressed?.get(num);
				if (comp && !objStmCache.has(comp[0]) && !seenStm.has(comp[0])) {
					const stmAt = offsets.get(comp[0]);
					if (stmAt !== undefined) {
						seenStm.add(comp[0]);
						stmFetch.push([comp[0], stmAt]);
					}
				}
			}
		}
		// Fetch uncached /ObjStm containers through `reader.read` (64 KiB) rather than 4 KiB `readMany` so multi-ObjStm trees don't truncate.
		const [directBytes, stmBytesList] = await Promise.all([
			directFetch.length ? reader.readMany(directFetch) : Promise.resolve([] as (Uint8Array | null)[]),
			Promise.all(stmFetch.map(([id, at]) => reader.read(id, at))),
		]);
		const directMap = new Map<number, Uint8Array | null>();
		for (let i = 0; i < directFetch.length; i++) directMap.set(directFetch[i]![0], directBytes[i] ?? null);
		for (let i = 0; i < stmFetch.length; i++) {
			const [id] = stmFetch[i]!;
			const bytes = stmBytesList[i] ?? null;
			objStmCache.set(id, bytes ? await parseObjStm(bytes, id) : null);
		}
		return nums.map((num) => {
			const direct = directMap.get(num);
			if (direct) return objectText(direct, num);
			const comp = compressed?.get(num);
			return comp ? (objStmCache.get(comp[0])?.get(num) ?? null) : null;
		});
	};

	const rootNum = refOf(stripStrings(trailer), "Root");
	if (offsetOf(rootNum) === undefined) return null;
	const catalog = await readObjText(rootNum!);
	let nodeNum = catalog ? refOf(catalog, "Pages") : null;
	const wanted: number[] = [];
	const wantedSet = new Set<number>();
	const pushOffset = (off: number) => {
		if (!wantedSet.has(off)) {
			wantedSet.add(off);
			wanted.push(off);
		}
	};
	let skip = typeof target === "number" ? target : -1;
	let nodeText: string | null = null;
	let inheritedResources: DictKeyValue | null = null;
	for (let depth = 0; depth < 8 && nodeNum !== null; depth++) {
		const nodeAt = offsetOf(nodeNum);
		if (nodeAt === undefined) return null;
		pushOffset(nodeAt);
		const node = nodeText ?? (await readObjText(nodeNum));
		nodeText = null;
		if (node) {
			const res = extractTopLevelKey(node, "Resources");
			if (res) inheritedResources = res;
		}
		let kids = node ? kidsOf(node) : null;
		if (!kids && node) {
			const kidsSpec = extractTopLevelKey(node, "Kids");
			if (kidsSpec?.arrayRefs) {
				kids = kidsSpec.arrayRefs;
			} else if (kidsSpec?.ref !== undefined) {
				const kidsOff = offsetOf(kidsSpec.ref);
				if (kidsOff !== undefined) pushOffset(kidsOff);
				const kidsText = await readObjText(kidsSpec.ref);
				if (kidsText) {
					const cleanKids = stripStrings(kidsText);
					const arrStart = cleanKids.indexOf("[");
					const arrEnd = arrStart >= 0 ? cleanKids.lastIndexOf("]") : -1;
					if (arrStart >= 0 && arrEnd > arrStart) {
						kids = [...cleanKids.slice(arrStart + 1, arrEnd).matchAll(/(\d+)\s+\d+\s+R\b/g)].map((k) => Number(k[1]));
					}
				}
			}
		}
		if (!kids || kids.length === 0) return null;
		const kidAt = kids.map((k) => offsetOf(k));
		if (kidAt.some((o) => o === undefined)) return null;
		const count = countOf(node!);
		if (skip < 0) skip = count ? Math.max(0, Math.min(count - 1, Math.floor((target as (n: number) => number)(count)))) : 0;
		// Every kid is one page: the target is kid `skip`, and PDFium reads the kids before it.
		if (count === kids.length) {
			const last = Math.min(kids.length - 1, skip + 2);
			for (let i = 0; i <= last; i++) pushOffset(kidAt[i]!);
			const targetIdx = Math.max(0, Math.min(kids.length - 1, skip));
			return { offsets: wanted, targetPageNum: kids[targetIdx] ?? null, targetPageText: null, inheritedResources, readObjText };
		}
		// Subtrees: when descending to the first page (skip === 0), only inspect kids from the left
		// until a non-empty subtree/page is found instead of fanning out requests for every sibling subtree.
		let next: number | null = null;
		if (skip === 0) {
			for (let i = 0; i < kids.length; i++) {
				pushOffset(kidAt[i]!);
				const t = await readObjText(kids[i]!);
				if (!t) return null;
				const isPages = /\/Type\s*\/Pages\b/.test(t);
				const n = isPages ? countOf(t) : 1;
				if (n === null) return null;
				if (n > 0) {
					next = n > 1 || isPages ? kids[i]! : null;
					if (next === null) return { offsets: wanted, targetPageNum: kids[i]!, targetPageText: t, inheritedResources, readObjText };
					nodeText = t;
					break;
				}
			}
		} else {
			const texts = await readManyTexts(kids);
			for (let i = 0; i < kids.length; i++) {
				pushOffset(kidAt[i]!);
				const t = texts[i];
				if (!t) return null;
				const isPages = /\/Type\s*\/Pages\b/.test(t);
				const n = isPages ? countOf(t) : 1;
				if (n === null) return null;
				if (skip < n) {
					next = n > 1 || isPages ? kids[i]! : null;
					if (next === null) {
						return { offsets: wanted, targetPageNum: kids[i]!, targetPageText: extractDict(t) ? t : null, inheritedResources, readObjText };
					}
					// Do NOT cache `t` into `nodeText` here: `readMany` may return only a 4 KiB prefix
					// that truncates a large `/Kids [...]` array; the next depth re-reads with `NODE_BYTES`.
					break;
				}
				skip -= n;
			}
		}
		nodeNum = next;
	}
	return null;
}

/**
 * The objects PDFium loads to reach `target`: every kid before it in each
 * node along its path (PDFium reads a kid to learn whether it is a page or a
 * subtree), plus the target and the next two pages. Supports both uncompressed
 * objects and objects inside PDF 1.5+ `/ObjStm` containers. Returns file offsets
 * to prefetch.
 */
export async function pagePathObjects(xref: ParsedXref, target: number | ((pageCount: number) => number), reader: PageTreeReader): Promise<number[] | null> {
	const res = await walkPagePath(xref, target, reader);
	return res ? res.offsets : null;
}

/**
 * Walks the page tree like `pagePathObjects` and additionally collects coalesced
 * byte spans for the target page's `/Contents` and `/Resources` -> `/XObject`
 * streams (recursing up to depth 2 into `/Subtype /Form` XObjects such as
 * embedded LaTeX teaser figures). Stream lengths are inferred from adjacent
 * sorted xref offsets so dozens of embedded images require zero per-image header
 * round trips.
 */
export async function pagePathResources(
	xref: ParsedXref,
	target: number | ((pageCount: number) => number),
	reader: PageTreeReader,
	opts: PageResourceOptions,
): Promise<PagePathResources | null> {
	const walked = await walkPagePath(xref, target, reader);
	if (!walked) return null;
	if (!walked.targetPageNum || opts.completeXref === false || opts.fileLength <= 0) {
		return { offsets: walked.offsets, spans: [] };
	}
	const maxBytes = opts.maxBytes ?? DEFAULT_MAX_RESOURCE_BYTES;
	const maxSingleBytes = opts.maxSingleBytes ?? DEFAULT_MAX_SINGLE_RESOURCE_BYTES;
	const coalesceGap = opts.coalesceGap ?? DEFAULT_COALESCE_GAP;
	const sortedOffs: number[] = [];
	for (const off of xref.offsets.values()) {
		if (off >= 0 && off < opts.fileLength) sortedOffs.push(off);
	}
	if (opts.xrefOffset !== undefined && opts.xrefOffset > 0 && opts.xrefOffset < opts.fileLength) {
		sortedOffs.push(opts.xrefOffset);
	}
	if (opts.boundaryOffsets) {
		for (const off of opts.boundaryOffsets) {
			if (off >= 0 && off < opts.fileLength) sortedOffs.push(off);
		}
	}
	sortedOffs.push(opts.fileLength);
	sortedOffs.sort((a, b) => a - b);
	// Deduplicate in-place for exact binary search.
	let uniqueLen = 0;
	for (let i = 0; i < sortedOffs.length; i++) {
		if (uniqueLen === 0 || sortedOffs[i] !== sortedOffs[uniqueLen - 1]) sortedOffs[uniqueLen++] = sortedOffs[i]!;
	}
	sortedOffs.length = uniqueLen;

	const spanOf = (num: number): [number, number] | null => {
		const off = xref.offsets.get(num);
		if (off === undefined || off < 0 || off >= opts.fileLength) return null;
		let lo = 0;
		let hi = sortedOffs.length;
		while (lo < hi) {
			const mid = (lo + hi) >> 1;
			if (sortedOffs[mid]! <= off) lo = mid + 1;
			else hi = mid;
		}
		const end = lo < sortedOffs.length ? sortedOffs[lo]! : opts.fileLength;
		if (end <= off || end - off > maxSingleBytes) return null;
		return [off, end];
	};

	const pageText = walked.targetPageText ?? (await walked.readObjText(walked.targetPageNum));
	if (!pageText) return { offsets: walked.offsets, spans: [] };

	const contentSpans: [number, number][] = [];
	const contents = extractTopLevelKey(pageText, "Contents");
	const contentRefs = contents?.ref !== undefined ? [contents.ref] : (contents?.arrayRefs ?? []);
	for (let i = 0; i < contentRefs.length && i < MAX_CONTENT_REFS; i++) {
		const sp = spanOf(contentRefs[i]!);
		if (sp) contentSpans.push(sp);
	}

	const xobjSpans: [number, number][] = [];
	const visitedXObj = new Set<number>();
	const headerReader = reader.readHeaders ?? reader.readMany;

	const resolveDict = async (spec: DictKeyValue | null): Promise<string | null> => {
		if (!spec) return null;
		if (spec.inline) return spec.inline;
		if (spec.ref !== undefined) return walked.readObjText(spec.ref);
		return null;
	};

	const collectXObjects = async (dictText: string, depth: number, fallbackRes: DictKeyValue | null) => {
		if (depth > 2 || visitedXObj.size >= MAX_XOBJECT_REFS) return;
		const resSpec = extractTopLevelKey(dictText, "Resources") ?? fallbackRes;
		const resText = await resolveDict(resSpec);
		if (!resText) return;
		const xoSpec = extractTopLevelKey(resText, "XObject");
		const xoText = await resolveDict(xoSpec);
		if (!xoText) return;
		const cleanXo = stripStrings(xoText);
		const newRefs: number[] = [];
		for (const m of cleanXo.matchAll(/(\d+)\s+\d+\s+R\b/g)) {
			const id = Number(m[1]);
			if (visitedXObj.has(id)) continue;
			visitedXObj.add(id);
			newRefs.push(id);
			const sp = spanOf(id);
			if (sp) xobjSpans.push(sp);
			if (visitedXObj.size >= MAX_XOBJECT_REFS) break;
		}
		if (depth >= 2 || newRefs.length === 0) return;
		// Probe headers in parallel to discover nested /Subtype /Form XObjects (e.g. embedded LaTeX figures)
		// and image /SMask / /Mask streams without extra round trips.
		if (depth === 1 && newRefs.length > MAX_FORM_PROBES_NESTED) return;
		const probeLimit = depth === 0 ? MAX_FORM_PROBES_TOP : MAX_FORM_PROBES_NESTED;
		const toProbe: [number, number][] = [];
		for (let i = 0; i < newRefs.length && toProbe.length < probeLimit; i++) {
			const id = newRefs[i]!;
			const off = xref.offsets.get(id);
			if (off !== undefined) toProbe.push([id, off]);
		}
		if (toProbe.length === 0) return;
		const headers = await headerReader(toProbe);
		for (let i = 0; i < toProbe.length; i++) {
			const raw = headers[i];
			if (!raw) continue;
			const text = objectText(raw, toProbe[i]![0]);
			if (!text) continue;
			const head = extractDict(text);
			if (!head) continue;
			const cleanHead = stripStrings(head.dict);
			if (/\/Subtype\s*\/Form\b/.test(cleanHead)) {
				await collectXObjects(head.dict, depth + 1, null);
			} else if (/\/Subtype\s*\/Image\b/.test(cleanHead)) {
				for (const maskKey of ["SMask", "Mask"] as const) {
					const maskRef = extractTopLevelKey(head.dict, maskKey)?.ref;
					if (maskRef !== undefined && !visitedXObj.has(maskRef) && visitedXObj.size < MAX_XOBJECT_REFS) {
						visitedXObj.add(maskRef);
						const sp = spanOf(maskRef);
						if (sp) xobjSpans.push(sp);
					}
				}
			}
		}
	};

	await collectXObjects(pageText, 0, walked.inheritedResources);
	// Reserve budget for page /Contents first so heavy figures never crowd out the page's own drawing commands.
	const keptContents = coalesceSpans(contentSpans, coalesceGap, maxBytes);
	const contentBudget = keptContents.reduce((sum, [s, e]) => sum + (e - s), 0);
	const remainingBudget = Math.max(0, maxBytes - contentBudget);
	const keptXObjs = coalesceSpans(xobjSpans, coalesceGap, remainingBudget);
	// Merge overlaps unconditionally (total is already <= maxBytes) and only bridge gaps that fit remaining headroom,
	// so already-reserved /Contents spans can never be dropped.
	const combined = [...keptContents, ...keptXObjs].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
	const merged: [number, number][] = [];
	for (const [s, e] of combined) {
		const last = merged[merged.length - 1];
		if (last && s <= last[1]) last[1] = Math.max(last[1], e);
		else merged.push([s, e]);
	}
	let total = merged.reduce((sum, [s, e]) => sum + (e - s), 0);
	const spans: [number, number][] = [];
	for (const [s, e] of merged) {
		const last = spans[spans.length - 1];
		const gapBytes = last ? s - last[1] : Infinity;
		if (last && gapBytes <= coalesceGap && total + gapBytes <= maxBytes) {
			last[1] = e;
			total += gapBytes;
		} else {
			spans.push([s, e]);
		}
	}
	return { offsets: walked.offsets, spans };
}
