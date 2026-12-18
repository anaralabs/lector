// Just enough PDF syntax to find where the page tree's objects live, so the
// main thread can fetch, in parallel, the dictionaries PDFium will read one by
// one (one synchronous request each) before it can open a page in the middle.
// Supports both classic xref tables and PDF 1.5+ compressed /Type /XRef streams
// (including FlateDecode + PNG predictors, /Prev chains, and /ObjStm containers).
// No runtime imports: tests load this file in Node.

const latin1Decoder = new TextDecoder("latin1");
const latin1 = (bytes: Uint8Array) => latin1Decoder.decode(bytes);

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

/** Skips PDF whitespace and `%...` line comments in raw bytes starting at `pos`. */
function skipByteWsAndComments(bytes: Uint8Array, pos: number): number {
	const len = bytes.length;
	while (pos < len) {
		const ch = bytes[pos]!;
		if (ch <= 0x20) {
			pos++;
		} else if (ch === 0x25) {
			while (pos < len && bytes[pos]! !== 0x0a && bytes[pos]! !== 0x0d) pos++;
		} else {
			break;
		}
	}
	return pos;
}

/**
 * Detailed classic xref parser distinguishing `truncated` (ran off the end of
 * `bytes` mid-table/trailer, so a larger Range window can complete it) from
 * `invalid` (syntax/format mismatch that retrying with more bytes cannot fix).
 */
export function parseXrefDetailed(bytes: Uint8Array, base: number, at: number, offsetShift = 0): ParseXrefResult {
	if (at < base || at >= base + bytes.length) return { status: "invalid" };
	const shift = offsetShift > 0 && Number.isSafeInteger(offsetShift) ? offsetShift : 0;
	const len = bytes.length;
	let pos = skipByteWsAndComments(bytes, at - base);
	if (pos >= len) return { status: "truncated" };
	// Verify "xref" directly on raw bytes before decoding any JS string (avoids decoding 4 MiB on /Type /XRef streams).
	if (pos + 4 > len) {
		for (let i = 0; pos + i < len; i++) {
			if (bytes[pos + i] !== (i === 0 ? 0x78 : i === 1 ? 0x72 : i === 2 ? 0x65 : 0x66)) return { status: "invalid" };
		}
		return { status: "truncated" };
	}
	if (bytes[pos] !== 0x78 || bytes[pos + 1] !== 0x72 || bytes[pos + 2] !== 0x65 || bytes[pos + 3] !== 0x66) {
		return { status: "invalid" };
	}
	if (pos + 4 < len && !isPdfDelim(bytes[pos + 4]!)) return { status: "invalid" };
	const offsets = new Map<number, number>();
	const free = new Set<number>();
	pos += 4;
	for (;;) {
		pos = skipByteWsAndComments(bytes, pos);
		if (pos >= len) return { status: "truncated" };
		const b0 = bytes[pos]!;
		if (b0 < 0x30 || b0 > 0x39) break;
		let p = pos;
		let first = 0;
		while (p < len) {
			const c = bytes[p]!;
			if (c < 0x30 || c > 0x39) break;
			first = first * 10 + (c - 0x30);
			p++;
		}
		const afterFirst = p;
		while (p < len && bytes[p]! <= 0x20) p++;
		if (p >= len) return { status: "truncated" };
		if (p === afterFirst) break;
		const c2 = bytes[p]!;
		if (c2 < 0x30 || c2 > 0x39) break;
		let count = 0;
		while (p < len) {
			const c = bytes[p]!;
			if (c < 0x30 || c > 0x39) break;
			count = count * 10 + (c - 0x30);
			p++;
		}
		if (!Number.isSafeInteger(first) || !Number.isSafeInteger(count)) return { status: "invalid" };
		while (p < len && bytes[p]! <= 0x20) p++;
		pos = p;
		for (let i = 0; i < count; i++) {
			if (pos + 18 > len) return { status: "truncated" };
			// 10-digit byte offset + ' ' + 5-digit gen + ' ' + ('n' | 'f') + up to 2 whitespace bytes.
			let offVal = 0;
			for (let d = 0; d < 10; d++) {
				const ch = bytes[pos + d]!;
				if (ch < 0x30 || ch > 0x39) return { status: "invalid" };
				offVal = offVal * 10 + (ch - 0x30);
			}
			if (bytes[pos + 10] !== 0x20) return { status: "invalid" };
			for (let d = 11; d < 16; d++) {
				const ch = bytes[pos + d]!;
				if (ch < 0x30 || ch > 0x39) return { status: "invalid" };
			}
			if (bytes[pos + 16] !== 0x20) return { status: "invalid" };
			const flag = bytes[pos + 17]!;
			if (flag !== 0x6e && flag !== 0x66) return { status: "invalid" };
			pos += 18;
			if (pos < len && bytes[pos]! <= 0x20) {
				pos++;
				if (pos < len && bytes[pos]! <= 0x20) pos++;
			}
			const num = first + i;
			if (offsets.has(num) || free.has(num)) continue;
			if (flag === 0x6e) offsets.set(num, offVal + shift);
			else free.add(num);
		}
	}
	pos = skipByteWsAndComments(bytes, pos);
	if (pos >= len) return { status: "truncated" };
	// Only decode the trailer tail after the entries table (cap to 16 KiB unless trailer exceeds it,
	// avoiding multi-MB decode when a linearized head classic xref sits at the start of a large buffer).
	const trailerLimit = Math.min(len, pos + 16384);
	let text = latin1(bytes.subarray(pos, trailerLimit));
	let tpos = 0;
	if (!text.startsWith("trailer", tpos)) {
		return trailerLimit === len && "trailer".startsWith(text.slice(tpos)) ? { status: "truncated" } : { status: "invalid" };
	}
	if (tpos + 7 < text.length && !isPdfDelim(text.charCodeAt(tpos + 7))) return { status: "invalid" };
	tpos = skipWsAndComments(text, tpos + 7);
	if (tpos + 2 > text.length && trailerLimit < len) {
		text = latin1(bytes.subarray(pos));
		tpos = skipWsAndComments(text, 7);
	}
	if (tpos + 2 > text.length) return { status: "truncated" };
	if (text.charCodeAt(tpos) !== 0x3c || text.charCodeAt(tpos + 1) !== 0x3c) return { status: "invalid" };
	let dictRes = extractDict(text, tpos);
	if (!dictRes && trailerLimit < len) {
		text = latin1(bytes.subarray(pos));
		dictRes = extractDict(text, tpos);
	}
	if (!dictRes) return { status: "truncated" };
	let afterTrailer = skipWsAndComments(text, dictRes.end);
	if (afterTrailer + 10 >= text.length && pos + text.length < len) {
		text = latin1(bytes.subarray(pos));
		afterTrailer = skipWsAndComments(text, dictRes.end);
	}
	if (afterTrailer >= text.length) return { status: "truncated" };
	if (!text.startsWith("startxref", afterTrailer)) {
		return "startxref".startsWith(text.slice(afterTrailer)) ? { status: "truncated" } : { status: "invalid" };
	}
	if (afterTrailer + 9 < text.length && !isPdfDelim(text.charCodeAt(afterTrailer + 9))) return { status: "invalid" };
	const trailer = dictRes.dict;
	const strippedTrailer = stripStrings(trailer);
	const rawPrev = numOf(strippedTrailer, "Prev");
	const prev = rawPrev !== null ? rawPrev + shift : null;
	const rawXrefStm = numOf(strippedTrailer, "XRefStm");
	const xrefStm = rawXrefStm !== null ? rawXrefStm + shift : null;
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
export function parseXref(bytes: Uint8Array, base: number, at: number, offsetShift = 0): ParsedXref | null {
	const res = parseXrefDetailed(bytes, base, at, offsetShift);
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
export async function parseXrefAsyncDetailed(bytes: Uint8Array, base: number, at: number, offsetShift = 0): Promise<ParseXrefResult> {
	if (at < base || at >= base + bytes.length) return { status: "invalid" };
	const shift = offsetShift > 0 && Number.isSafeInteger(offsetShift) ? offsetShift : 0;
	const classic = parseXrefDetailed(bytes, base, at, shift);
	if (classic.status !== "invalid") return classic;
	const local = at - base;
	// Reject mid-token starts only when probing a shifted offset (e.g. X+1 landing on `5 0 obj` inside `15 0 obj`);
	// shift === 0 preserves the prior path even for malformed `endobj15 0 obj` boundaries.
	if (shift > 0 && local > 0 && !isPdfDelim(bytes[local - 1]!)) return { status: "invalid" };
	const headSlice = bytes.subarray(local, Math.min(bytes.length, local + 16384));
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
			if (type === 1) offsets.set(num, f1 + shift);
			else if (type === 2) compressed.set(num, [f1, f2]);
			else free.add(num); // type 0 (free) or unknown type (>2, treated as null object per PDF 1.7 §7.5.8.3)
		}
	}
	const rawPrev = numOf(clean, "Prev");
	const prev = rawPrev !== null ? rawPrev + shift : null;
	return { status: "ok", xref: { offsets, compressed, ...(free.size > 0 && { free }), trailer: dict, ...(prev !== null && { prev }) } };
}

/**
 * Parses either a classic xref table or a PDF 1.5+ `/Type /XRef` stream at `at`
 * within `bytes` (starting at file offset `base`).
 */
export async function parseXrefAsync(bytes: Uint8Array, base: number, at: number, offsetShift = 0): Promise<ParsedXref | null> {
	const res = await parseXrefAsyncDetailed(bytes, base, at, offsetShift);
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
	/** precomputed deduplicated sorted bounds from `buildSortedBounds` to avoid O(N log N) re-sorting per jump */
	sortedBounds?: number[];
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
	/** the page's XObjects: once `spans` arrived, `imageMaskSpans` reads their dictionaries for the masks no header probe found */
	xobjects?: number[];
	/** what `spans` left of `maxBytes` */
	bytesLeft?: number;
}

const DEFAULT_MAX_RESOURCE_BYTES = 12 * 1024 * 1024;
const DEFAULT_MAX_SINGLE_RESOURCE_BYTES = 8 * 1024 * 1024;
const DEFAULT_COALESCE_GAP = 64 * 1024;
const MAX_XOBJECT_REFS = 256;
const MAX_FONT_REFS = 64;
const MAX_FONT_STREAM_REFS = MAX_FONT_REFS * 8;
const MAX_CONTENT_REFS = 32;
const MAX_FORM_PROBES_TOP = 16;
const MAX_FORM_PROBES_NESTED = 8;
const MAX_AUX_REFS = 32;
const MAX_AUX_INSPECT_REFS = 8;
const MAX_AUX_INSPECT_BYTES = 4096;
const MAX_ANNOT_REFS = 128;
const MAX_AUX_SINGLE_BYTES = 512 * 1024;
const MAX_META_SINGLE_BYTES = 128 * 1024;
const MAX_ANNOT_SINGLE_BYTES = 64 * 1024;
const MAX_PRECEDING_SUBTREE_NODES = 128;
const MAX_PRECEDING_PAGE_OFFSETS = 512;

/** Deduplicated sorted byte offsets across all xref objects and boundaries, ending with `fileLength`. */
export function buildSortedBounds(
	xref: ParsedXref,
	fileLength: number,
	xrefOffset?: number,
	boundaryOffsets?: Iterable<number>,
): number[] {
	const sortedOffs: number[] = [];
	if (!(fileLength > 0)) return sortedOffs;
	for (const off of xref.offsets.values()) {
		if (off >= 0 && off < fileLength) sortedOffs.push(off);
	}
	if (xrefOffset !== undefined && xrefOffset > 0 && xrefOffset < fileLength) {
		sortedOffs.push(xrefOffset);
	}
	if (boundaryOffsets) {
		for (const off of boundaryOffsets) {
			if (off >= 0 && off < fileLength) sortedOffs.push(off);
		}
	}
	sortedOffs.push(fileLength);
	sortedOffs.sort((a, b) => a - b);
	let uniqueLen = 0;
	for (let i = 0; i < sortedOffs.length; i++) {
		if (uniqueLen === 0 || sortedOffs[i] !== sortedOffs[uniqueLen - 1]) sortedOffs[uniqueLen++] = sortedOffs[i]!;
	}
	sortedOffs.length = uniqueLen;
	return sortedOffs;
}

/** Byte offset of the next object/boundary strictly after `off`, or `null` when `off` is out of range. */
export function nextBoundAfter(sortedBounds: number[], off: number, fileLength: number): number | null {
	if (!sortedBounds.length || off < 0 || off >= fileLength) return null;
	let lo = 0;
	let hi = sortedBounds.length;
	while (lo < hi) {
		const mid = (lo + hi) >> 1;
		if (sortedBounds[mid]! <= off) lo = mid + 1;
		else hi = mid;
	}
	const end = lo < sortedBounds.length ? sortedBounds[lo]! : fileLength;
	return end > off ? end : null;
}

interface DictKeyValue {
	ref?: number;
	inline?: string;
	arrayRefs?: number[];
	arrayRaw?: string;
}

/** Skips a `[ ... ]` PDF array starting at `start` (`text[start] === '['`), returning the index right after the matching `]`, or `-1` if unclosed. */
function skipBracketArray(text: string, start: number): number {
	let d = 1;
	let j = start + 1;
	for (; j < text.length && d > 0; j++) {
		const c = text.charCodeAt(j);
		if (c === 0x25) {
			while (j < text.length && text.charCodeAt(j) !== 0x0a && text.charCodeAt(j) !== 0x0d) j++;
		} else if (c === 0x28) {
			let pd = 1;
			j++;
			for (; j < text.length && pd > 0; j++) {
				const cc = text.charCodeAt(j);
				if (cc === 0x5c) j++;
				else if (cc === 0x28) pd++;
				else if (cc === 0x29) pd--;
			}
			j--;
		} else if (c === 0x3c) {
			if (j + 1 < text.length && text.charCodeAt(j + 1) === 0x3c) {
				j++;
			} else {
				const close = text.indexOf(">", j + 1);
				if (close < 0) return -1;
				j = close;
			}
		} else if (c === 0x5b) d++;
		else if (c === 0x5d) d--;
	}
	return d === 0 ? j : -1;
}

/** Extracts the inner body of the first top-level `[ ... ]` array in `text`, skipping comments and strings. */
function extractBracketBody(text: string): string | null {
	let i = 0;
	while (i < text.length) {
		const ch = text.charCodeAt(i);
		if (ch <= 0x20) {
			i++;
			continue;
		}
		if (ch === 0x25) {
			while (i < text.length && text.charCodeAt(i) !== 0x0a && text.charCodeAt(i) !== 0x0d) i++;
			continue;
		}
		if (ch !== 0x5b) return null;
		const end = skipBracketArray(text, i);
		return end >= 0 ? text.slice(i + 1, end - 1) : null;
	}
	return null;
}

/** Parses top-level entries of a PDF array body (`...` inside `[...]`), yielding indirect refs and inline dicts while skipping strings/comments. */
function parseTopLevelArray(body: string): { refs: number[]; inlines: string[] } {
	const refs: number[] = [];
	const inlines: string[] = [];
	let i = 0;
	while (i < body.length) {
		const ch = body.charCodeAt(i);
		if (ch <= 0x20) {
			i++;
			continue;
		}
		if (ch === 0x25) {
			while (i < body.length && body.charCodeAt(i) !== 0x0a && body.charCodeAt(i) !== 0x0d) i++;
			continue;
		}
		if (ch === 0x28) {
			let pd = 1;
			i++;
			for (; i < body.length && pd > 0; i++) {
				const c = body.charCodeAt(i);
				if (c === 0x5c) i++;
				else if (c === 0x28) pd++;
				else if (c === 0x29) pd--;
			}
			continue;
		}
		if (ch === 0x3c) {
			if (i + 1 < body.length && body.charCodeAt(i + 1) === 0x3c) {
				const sub = extractDict(body, i);
				if (!sub) break;
				inlines.push(sub.dict);
				i = sub.end;
			} else {
				const close = body.indexOf(">", i + 1);
				if (close < 0) break;
				i = close + 1;
			}
			continue;
		}
		if (ch === 0x5b) {
			const end = skipBracketArray(body, i);
			if (end < 0) break;
			i = end;
			continue;
		}
		if (ch >= 0x30 && ch <= 0x39) {
			const m = /^(\d+)\s+\d+\s+R(?=$|[\s[\]<>()/%])/.exec(body.slice(i, i + 32));
			if (m) {
				refs.push(Number(m[1]));
				i += m[0].length;
				continue;
			}
		}
		i++;
		while (i < body.length && !isPdfDelim(body.charCodeAt(i))) i++;
	}
	return { refs, inlines };
}

/**
 * Single-pass scanner over the top-level key/value pairs of a PDF dictionary.
 * Scans directly from the leading `<<` until the matching `>>` (or end of buffer), so complete
 * keys before a truncated trailing array (e.g. a >4 KiB CIDFont `/W [...]` table) are recovered
 * while incomplete values are never partially emitted.
 */
function scanTopLevelDict(text: string, wantedKeys?: Set<string>): Map<string, DictKeyValue> {
	const out = new Map<string, DictKeyValue>();
	const skipWsAndComments = (p: number) => {
		for (;;) {
			while (p < text.length && text.charCodeAt(p) <= 0x20) p++;
			if (p < text.length && text.charCodeAt(p) === 0x25) {
				while (p < text.length && text.charCodeAt(p) !== 0x0a && text.charCodeAt(p) !== 0x0d) p++;
				continue;
			}
			return p;
		}
	};
	let i = skipWsAndComments(0);
	if (i + 1 >= text.length || text.charCodeAt(i) !== 0x3c || text.charCodeAt(i + 1) !== 0x3c) return out;
	i += 2;
	const skipValue = (p: number): number => {
		if (p >= text.length) return p;
		const c = text.charCodeAt(p);
		if (c === 0x3c) {
			if (p + 1 < text.length && text.charCodeAt(p + 1) === 0x3c) {
				const sub = extractDict(text, p);
				return sub ? sub.end : text.length;
			}
			const close = text.indexOf(">", p + 1);
			return close < 0 ? text.length : close + 1;
		}
		if (c === 0x5b) {
			const end = skipBracketArray(text, p);
			return end < 0 ? text.length : end;
		}
		if (c === 0x28) {
			let pd = 1;
			let j = p + 1;
			for (; j < text.length && pd > 0; j++) {
				const cc = text.charCodeAt(j);
				if (cc === 0x5c) j++;
				else if (cc === 0x28) pd++;
				else if (cc === 0x29) pd--;
			}
			return j;
		}
		if (c >= 0x30 && c <= 0x39) {
			const refM = /^(\d+)\s+\d+\s+R(?=$|[\s[\]<>()/%])/.exec(text.slice(p, p + 32));
			if (refM) return p + refM[0].length;
		}
		let j = p + 1;
		while (j < text.length && !isPdfDelim(text.charCodeAt(j))) j++;
		return j;
	};
	while (i < text.length) {
		i = skipWsAndComments(i);
		if (i >= text.length) break;
		if (text.charCodeAt(i) === 0x3e && i + 1 < text.length && text.charCodeAt(i + 1) === 0x3e) break;
		if (text.charCodeAt(i) !== 0x2f) {
			i = skipValue(i);
			continue;
		}
		let kEnd = i + 1;
		while (kEnd < text.length && !isPdfDelim(text.charCodeAt(kEnd))) kEnd++;
		const key = text.slice(i + 1, kEnd);
		const v = skipWsAndComments(kEnd);
		if (v >= text.length || (text.charCodeAt(v) === 0x3e && v + 1 < text.length && text.charCodeAt(v + 1) === 0x3e)) break;
		const want = !wantedKeys || (wantedKeys.has(key) && !out.has(key));
		const vc = text.charCodeAt(v);
		if (vc === 0x3c && v + 1 < text.length && text.charCodeAt(v + 1) === 0x3c) {
			const sub = extractDict(text, v);
			if (!sub) break;
			if (want) out.set(key, { inline: sub.dict });
			i = sub.end;
		} else if (vc === 0x5b) {
			const j = skipBracketArray(text, v);
			if (j < 0) break;
			if (want) {
				const arrRaw = text.slice(v + 1, j - 1);
				const parsed = parseTopLevelArray(arrRaw);
				out.set(key, { arrayRefs: parsed.refs, arrayRaw: arrRaw });
			}
			i = j;
		} else {
			if (vc >= 0x30 && vc <= 0x39) {
				const refM = /^(\d+)\s+\d+\s+R(?=$|[\s[\]<>()/%])/.exec(text.slice(v, v + 32));
				if (refM) {
					if (want) out.set(key, { ref: Number(refM[1]) });
					i = v + refM[0].length;
					if (wantedKeys && out.size === wantedKeys.size) break;
					continue;
				}
			}
			i = skipValue(v);
		}
		if (wantedKeys && out.size === wantedKeys.size) break;
	}
	return out;
}

/** Reads a top-level `/Key` value (indirect ref, inline `<< ... >>`, or ref array `[ ... ]`) from a PDF dictionary. */
function extractTopLevelKey(text: string, key: string): DictKeyValue | null {
	return scanTopLevelDict(text, new Set([key])).get(key) ?? null;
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
	catalogText: string | null;
	targetPageNum: number | null;
	targetPageText: string | null;
	inheritedResources: DictKeyValue | null;
	readObjText: (num: number) => Promise<string | null>;
	readManyTexts: (nums: number[]) => Promise<(string | null)[]>;
	finishPreceding: () => Promise<void>;
}

async function walkPagePath(xref: ParsedXref, target: number | ((pageCount: number) => number), reader: PageTreeReader): Promise<PageWalkResult | null> {
	const { offsets, compressed, trailer } = xref;
	const objStmCache = new Map<number, Promise<Map<number, string> | null>>();
	const loadObjStm = (stmNum: number): Promise<Map<number, string> | null> => {
		let p = objStmCache.get(stmNum);
		if (p === undefined) {
			const stmAt = offsets.get(stmNum);
			p = stmAt === undefined ? Promise.resolve(null) : reader.read(stmNum, stmAt).then((bytes) => (bytes ? parseObjStm(bytes, stmNum) : null));
			objStmCache.set(stmNum, p);
		}
		return p;
	};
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
		const stm = await loadObjStm(comp[0]);
		return stm?.get(num) ?? null;
	};
	const readManyTexts = async (nums: number[]): Promise<(string | null)[]> => {
		const directFetch: [number, number][] = [];
		const seenDirect = new Set<number>();
		const stmNums: number[] = [];
		const seenStm = new Set<number>();
		for (const num of nums) {
			const direct = offsets.get(num);
			if (direct !== undefined) {
				if (!seenDirect.has(num)) {
					seenDirect.add(num);
					directFetch.push([num, direct]);
				}
			} else {
				const comp = compressed?.get(num);
				if (comp && !seenStm.has(comp[0])) {
					seenStm.add(comp[0]);
					stmNums.push(comp[0]);
				}
			}
		}
		// Fetch uncached /ObjStm containers through `reader.read` (64 KiB) rather than 4 KiB `readMany` so multi-ObjStm trees don't truncate.
		const [directBytes, stmMaps] = await Promise.all([
			directFetch.length
				? reader.readMany
					? reader.readMany(directFetch)
					: Promise.all(directFetch.map(([id, off]) => reader.read(id, off)))
				: Promise.resolve([] as (Uint8Array | null)[]),
			Promise.all(stmNums.map((id) => loadObjStm(id))),
		]);
		const directMap = new Map<number, Uint8Array | null>();
		for (let i = 0; i < directFetch.length; i++) directMap.set(directFetch[i]![0], directBytes[i] ?? null);
		const resolvedStms = new Map<number, Map<number, string> | null>();
		for (let i = 0; i < stmNums.length; i++) resolvedStms.set(stmNums[i]!, stmMaps[i] ?? null);
		return nums.map((num) => {
			const direct = directMap.get(num);
			if (direct) return objectText(direct, num);
			const comp = compressed?.get(num);
			return comp ? (resolvedStms.get(comp[0])?.get(num) ?? null) : null;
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
	const visitedNodes = new Set<number>();
	const precedingSubtrees: { num: number; text: string }[] = [];

	// PDFium's CPDF_Document::TraversePDFPages does not trust /Count on /Pages nodes and descends into
	// every preceding /Pages subtree to count leaf /Page objects. Expand those preceding subtrees in
	// parallel (bounded) so their leaf /Page dicts are prefetched instead of causing serial worker misses.
	const expandPrecedingSubtrees = async () => {
		if (!precedingSubtrees.length) return;
		let frontier: { num: number; text: string | null }[] = precedingSubtrees;
		const seenSub = new Set<number>(visitedNodes);
		let expandedNodes = 0;
		let addedOffsets = 0;
		let inspectedKids = 0;
		for (let lvl = 0; lvl < 8 && frontier.length > 0 && expandedNodes < MAX_PRECEDING_SUBTREE_NODES && addedOffsets < MAX_PRECEDING_PAGE_OFFSETS; lvl++) {
			// Deduplicate and enforce the remaining node cap BEFORE dispatching any full reads.
			const batch: { num: number; text: string | null }[] = [];
			for (const item of frontier) {
				if (expandedNodes >= MAX_PRECEDING_SUBTREE_NODES) break;
				if (seenSub.has(item.num)) continue;
				seenSub.add(item.num);
				expandedNodes++;
				batch.push(item);
			}
			if (batch.length === 0) break;
			const needFull: number[] = [];
			for (const item of batch) {
				if (!item.text || !extractDict(item.text)) needFull.push(item.num);
			}
			const fullMap = new Map<number, string | null>();
			if (needFull.length > 0) {
				const fullTexts = await Promise.all(needFull.map((id) => readObjText(id)));
				for (let i = 0; i < needFull.length; i++) fullMap.set(needFull[i]!, fullTexts[i] ?? null);
			}
			const nextChildNums: number[] = [];
			const seenChild = new Set<number>();
			const indirectKidsRefs: number[] = [];
			const processKids = (kList: number[]) => {
				for (const k of kList) {
					if (addedOffsets >= MAX_PRECEDING_PAGE_OFFSETS) break;
					const off = offsetOf(k);
					if (off !== undefined) {
						if (!wantedSet.has(off)) addedOffsets++;
						pushOffset(off);
					}
					if (!seenSub.has(k) && !seenChild.has(k) && inspectedKids + nextChildNums.length < MAX_PRECEDING_PAGE_OFFSETS) {
						seenChild.add(k);
						nextChildNums.push(k);
					}
				}
			};
			for (const item of batch) {
				if (addedOffsets >= MAX_PRECEDING_PAGE_OFFSETS) break;
				const txt = fullMap.has(item.num) ? fullMap.get(item.num)! : item.text;
				if (!txt) continue;
				let kList = kidsOf(txt);
				if (!kList) {
					const kidsSpec = extractTopLevelKey(txt, "Kids");
					if (kidsSpec?.arrayRefs) kList = kidsSpec.arrayRefs;
					else if (kidsSpec?.ref !== undefined) {
						const kidsOff = offsetOf(kidsSpec.ref);
						if (kidsOff !== undefined) pushOffset(kidsOff);
						indirectKidsRefs.push(kidsSpec.ref);
						continue;
					}
				}
				if (kList && kList.length > 0) processKids(kList);
			}
			if (indirectKidsRefs.length > 0) {
				const indTexts = await Promise.all(indirectKidsRefs.map((ref) => readObjText(ref)));
				for (let i = 0; i < indirectKidsRefs.length; i++) {
					const kidsText = indTexts[i];
					if (!kidsText) continue;
					const cleanKids = stripStrings(kidsText);
					const arrStart = cleanKids.indexOf("[");
					const arrEnd = arrStart >= 0 ? cleanKids.lastIndexOf("]") : -1;
					if (arrStart >= 0 && arrEnd > arrStart) {
						const kList = [...cleanKids.slice(arrStart + 1, arrEnd).matchAll(/(\d+)\s+\d+\s+R\b/g)].map((k) => Number(k[1]));
						if (kList.length > 0) processKids(kList);
					}
				}
			}
			if (nextChildNums.length === 0 || expandedNodes >= MAX_PRECEDING_SUBTREE_NODES || addedOffsets >= MAX_PRECEDING_PAGE_OFFSETS) break;
			inspectedKids += nextChildNums.length;
			const childTexts = await readManyTexts(nextChildNums);
			const nextFrontier: { num: number; text: string | null }[] = [];
			for (let i = 0; i < nextChildNums.length; i++) {
				const ct = childTexts[i];
				if (ct && /\/Type\s*\/Pages\b/.test(ct)) nextFrontier.push({ num: nextChildNums[i]!, text: ct });
			}
			frontier = nextFrontier;
		}
	};
	for (let depth = 0; depth < 8 && nodeNum !== null; depth++) {
		if (visitedNodes.has(nodeNum)) return null;
		visitedNodes.add(nodeNum);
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
		const count = countOf(node!);
		if (skip < 0) skip = count ? Math.max(0, Math.min(count - 1, Math.floor((target as (n: number) => number)(count)))) : 0;
		// Every kid is one page: the target is kid `skip`, and PDFium reads the kids before it.
		if (count === kids.length) {
			const last = Math.min(kids.length - 1, skip + 2);
			for (let i = 0; i <= last; i++) {
				if (kidAt[i] === undefined) return null;
				pushOffset(kidAt[i]!);
			}
			const targetIdx = Math.max(0, Math.min(kids.length - 1, skip));
			return { offsets: wanted, catalogText: catalog, targetPageNum: kids[targetIdx] ?? null, targetPageText: null, inheritedResources, readObjText, readManyTexts, finishPreceding: expandPrecedingSubtrees };
		}
		// Subtrees: when descending to the first page (skip === 0), only inspect kids from the left
		// until a non-empty subtree/page is found instead of fanning out requests for every sibling subtree.
		let next: number | null = null;
		if (skip === 0) {
			for (let i = 0; i < kids.length; i++) {
				if (kidAt[i] === undefined) return null;
				pushOffset(kidAt[i]!);
				const t = await readObjText(kids[i]!);
				if (!t) return null;
				const isPages = /\/Type\s*\/Pages\b/.test(t);
				const n = isPages ? countOf(t) : 1;
				if (n === null) return null;
				if (n > 0) {
					next = n > 1 || isPages ? kids[i]! : null;
					// Seed the next 1-2 sibling entries so hintedPages() sizeOf(1..2) hits cache without sync XHRs.
					if (next === null || n < 3) {
						const extra = next === null ? 2 : 3 - n;
						for (let k = 1; k <= extra && i + k < kids.length; k++) {
							if (kidAt[i + k] !== undefined) pushOffset(kidAt[i + k]!);
						}
					}
					if (next === null) {
						return { offsets: wanted, catalogText: catalog, targetPageNum: kids[i]!, targetPageText: t, inheritedResources, readObjText, readManyTexts, finishPreceding: expandPrecedingSubtrees };
					}
					nodeText = t;
					break;
				}
			}
		} else {
			if (kidAt.some((o) => o === undefined)) return null;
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
						return { offsets: wanted, catalogText: catalog, targetPageNum: kids[i]!, targetPageText: extractDict(t) ? t : null, inheritedResources, readObjText, readManyTexts, finishPreceding: expandPrecedingSubtrees };
					}
					// Do NOT cache `t` into `nodeText` here: `readMany` may return only a 4 KiB prefix
					// that truncates a large `/Kids [...]` array; the next depth re-reads with `NODE_BYTES`.
					break;
				}
				if (isPages && n > 0) precedingSubtrees.push({ num: kids[i]!, text: t });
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
	if (!res) return null;
	await res.finishPreceding();
	return res.offsets;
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
	// Expand preceding /Pages subtrees concurrently with target-page resource discovery (zero extra RTTs).
	const precedingDone = walked.finishPreceding().catch(() => {});
	if (!walked.targetPageNum || opts.completeXref === false || opts.fileLength <= 0) {
		await precedingDone;
		return { offsets: walked.offsets, spans: [] };
	}
	const maxBytes = opts.maxBytes ?? DEFAULT_MAX_RESOURCE_BYTES;
	const maxSingleBytes = opts.maxSingleBytes ?? DEFAULT_MAX_SINGLE_RESOURCE_BYTES;
	const coalesceGap = opts.coalesceGap ?? DEFAULT_COALESCE_GAP;
	const sortedOffs = opts.sortedBounds ?? buildSortedBounds(xref, opts.fileLength, opts.xrefOffset, opts.boundaryOffsets);

	const spanOf = (num: number, limit = maxSingleBytes): [number, number] | null => {
		const off = xref.offsets.get(num);
		if (off === undefined) return null;
		const end = nextBoundAfter(sortedOffs, off, opts.fileLength);
		if (end === null || end - off > limit) return null;
		return [off, end];
	};

	const pageText = walked.targetPageText ?? (await walked.readObjText(walked.targetPageNum));
	if (!pageText) {
		await precedingDone;
		return { offsets: walked.offsets, spans: [] };
	}

	const contentSpans: [number, number][] = [];
	const contents = extractTopLevelKey(pageText, "Contents");
	const contentRefs = contents?.ref !== undefined ? [contents.ref] : (contents?.arrayRefs ?? []);
	for (let i = 0; i < contentRefs.length && i < MAX_CONTENT_REFS; i++) {
		const sp = spanOf(contentRefs[i]!);
		if (sp) contentSpans.push(sp);
	}

	const xobjSpans: [number, number][] = [];
	const fontSpans: [number, number][] = [];
	const auxSpans: [number, number][] = [];
	const annotSpans: [number, number][] = [];
	const visitedXObj = new Set<number>();
	const probedXObj = new Set<number>();
	const inspectedFont = new Set<number>();
	const inspectedCidFont = new Set<number>();
	const inspectedDescArr = new Set<number>();
	const inspectedFontDesc = new Set<number>();
	const inspectedAux = new Set<number>();
	const visitedFontStream = new Set<number>();
	const visitedAux = new Set<number>();
	const visitedAnnot = new Set<number>();
	const headerReader =
		reader.readHeaders ??
		reader.readMany ??
		((objs: [number, number][]) => Promise.all(objs.map(([id, off]) => reader.read(id, off))));

	const FONT_KEYS = new Set(["ToUnicode", "Encoding", "CIDToGIDMap", "FontDescriptor", "DescendantFonts"]);
	const CID_FONT_KEYS = new Set(["CIDToGIDMap", "FontDescriptor"]);
	const DESC_KEYS = new Set(["FontFile", "FontFile2", "FontFile3"]);
	const RES_KEYS = new Set(["XObject", "Font", "ColorSpace", "ExtGState", "Pattern", "Shading"]);
	const EXT_GSTATE_KEYS = new Set(["SMask"]);
	const SMASK_KEYS = new Set(["G"]);
	const IMAGE_KEYS = new Set(["SMask", "Mask", "ColorSpace"]);

	const spanOfObj = (num: number, limit = maxSingleBytes): [number, number] | null => {
		const direct = spanOf(num, limit);
		if (direct) return direct;
		const comp = xref.compressed?.get(num);
		return comp ? spanOf(comp[0], limit) : null;
	};

	const addAuxRef = (num: number, limit = MAX_AUX_SINGLE_BYTES) => {
		if (visitedAux.has(num) || visitedAux.size >= MAX_AUX_REFS) return;
		visitedAux.add(num);
		const sp = spanOfObj(num, Math.min(maxSingleBytes, limit));
		if (sp) auxSpans.push(sp);
	};

	const addAnnotRef = (num: number) => {
		if (visitedAnnot.has(num) || visitedAnnot.size >= MAX_ANNOT_REFS) return;
		visitedAnnot.add(num);
		const sp = spanOfObj(num, Math.min(maxSingleBytes, MAX_ANNOT_SINGLE_BYTES));
		if (sp) annotSpans.push(sp);
	};

	// Piggyback small document-open metadata (/Info, /AcroForm) onto the final parallel batch
	// (zero extra RTTs) so attemptOpen() avoids worker sync XHRs. Target-page /Annots are budgeted
	// in their own tier after /ColorSpace and /ExtGState so citation-heavy pages never starve them.
	const infoRef = refOf(stripStrings(xref.trailer), "Info");
	if (infoRef !== null) addAuxRef(infoRef, MAX_META_SINGLE_BYTES);
	const acroFormRef = walked.catalogText ? refOf(stripStrings(walked.catalogText), "AcroForm") : null;
	if (acroFormRef !== null) addAuxRef(acroFormRef, MAX_META_SINGLE_BYTES);

	const addFontStream = (num: number) => {
		if (visitedFontStream.has(num) || visitedFontStream.size >= MAX_FONT_STREAM_REFS) return;
		visitedFontStream.add(num);
		const sp = spanOfObj(num);
		if (sp) fontSpans.push(sp);
	};

	const resolveDict = async (spec: DictKeyValue | null): Promise<string | null> => {
		if (!spec) return null;
		if (spec.inline) return spec.inline;
		if (spec.ref !== undefined) return walked.readObjText(spec.ref);
		return null;
	};

	// Resolve a /Font dictionary's full dependency chain (/ToUnicode, /Encoding, /CIDToGIDMap,
	// /DescendantFonts, /FontDescriptor, /FontFile*) concurrently with Form XObject probing.
	const resolveFontChain = async (fontText: string | null): Promise<number[]> => {
		if (!fontText) return [];
		const streams: number[] = [];
		const pendingRefs: number[] = [];
		const inlineDicts: string[] = [];
		const fontEntries = scanTopLevelDict(fontText);
		for (const entry of fontEntries.values()) {
			if (pendingRefs.length + inlineDicts.length >= MAX_FONT_REFS) break;
			if (entry.ref !== undefined) {
				streams.push(entry.ref);
				if (inspectedFont.has(entry.ref) || inspectedFont.size >= MAX_FONT_REFS) continue;
				inspectedFont.add(entry.ref);
				pendingRefs.push(entry.ref);
			} else if (entry.inline) {
				inlineDicts.push(entry.inline);
			}
		}
		if (pendingRefs.length === 0 && inlineDicts.length === 0) return streams;
		const inspectFontDescriptor = (descText: string) => {
			const fields = scanTopLevelDict(descText, DESC_KEYS);
			for (const key of DESC_KEYS) {
				const ref = fields.get(key)?.ref;
				if (ref !== undefined) streams.push(ref);
			}
		};
		const queueDesc = (spec: DictKeyValue | undefined, target: number[]) => {
			if (!spec) return;
			if (spec.inline) inspectFontDescriptor(spec.inline);
			else if (spec.ref !== undefined) {
				streams.push(spec.ref);
				if (!inspectedFontDesc.has(spec.ref) && inspectedFontDesc.size < MAX_FONT_REFS) {
					inspectedFontDesc.add(spec.ref);
					target.push(spec.ref);
				}
			}
		};
		const inspectCidFontDict = (cidText: string, targetDesc: number[]) => {
			const fields = scanTopLevelDict(cidText, CID_FONT_KEYS);
			const cidMap = fields.get("CIDToGIDMap")?.ref;
			if (cidMap !== undefined) streams.push(cidMap);
			queueDesc(fields.get("FontDescriptor"), targetDesc);
		};
		const inspectDescendantArrayBody = (body: string, targetCid: number[], targetDesc: number[]) => {
			const parsed = parseTopLevelArray(body);
			for (const id of parsed.refs) {
				streams.push(id);
				if (inspectedCidFont.size < MAX_FONT_REFS && !inspectedCidFont.has(id)) {
					inspectedCidFont.add(id);
					targetCid.push(id);
				}
			}
			for (const inlineCid of parsed.inlines) inspectCidFontDict(inlineCid, targetDesc);
		};
		const fetchedFonts = pendingRefs.length > 0 ? await walked.readManyTexts(pendingRefs) : [];
		const descRefs: number[] = [];
		const cidRefs: number[] = [];
		const descArrRefs: number[] = [];
		const inspectFontDict = (text: string) => {
			const fields = scanTopLevelDict(text, FONT_KEYS);
			const toUni = fields.get("ToUnicode")?.ref;
			if (toUni !== undefined) streams.push(toUni);
			const enc = fields.get("Encoding")?.ref;
			if (enc !== undefined) streams.push(enc);
			const cidMap = fields.get("CIDToGIDMap")?.ref;
			if (cidMap !== undefined) streams.push(cidMap);
			queueDesc(fields.get("FontDescriptor"), descRefs);
			const descFonts = fields.get("DescendantFonts");
			if (descFonts?.arrayRaw !== undefined) {
				inspectDescendantArrayBody(descFonts.arrayRaw, cidRefs, descRefs);
			} else if (descFonts?.ref !== undefined) {
				streams.push(descFonts.ref);
				if (!inspectedDescArr.has(descFonts.ref) && inspectedDescArr.size < MAX_FONT_REFS) {
					inspectedDescArr.add(descFonts.ref);
					descArrRefs.push(descFonts.ref);
				}
			}
		};
		for (const t of inlineDicts) inspectFontDict(t);
		for (const t of fetchedFonts) if (t) inspectFontDict(t);

		// Stage 2: fetch simple /FontDescriptor, direct CIDFonts, and indirect /DescendantFonts arrays in one batch.
		if (descRefs.length > 0 || cidRefs.length > 0 || descArrRefs.length > 0) {
			const batch = [...descRefs, ...cidRefs, ...descArrRefs];
			const batchTexts = await walked.readManyTexts(batch);
			const cidDescRefs: number[] = [];
			const moreCidRefs: number[] = [];
			const cidEnd = descRefs.length + cidRefs.length;
			for (let i = 0; i < descRefs.length; i++) {
				const t = batchTexts[i];
				if (t) inspectFontDescriptor(t);
			}
			for (let i = descRefs.length; i < cidEnd; i++) {
				const t = batchTexts[i];
				if (t) inspectCidFontDict(t, cidDescRefs);
			}
			for (let i = cidEnd; i < batch.length; i++) {
				const arrText = batchTexts[i];
				if (!arrText) continue;
				const body = extractBracketBody(arrText);
				if (body !== null) inspectDescendantArrayBody(body, moreCidRefs, cidDescRefs);
			}
			// Stage 3: fetch CIDFont descriptors and any CIDFonts discovered via indirect /DescendantFonts arrays in one batch.
			if (cidDescRefs.length > 0 || moreCidRefs.length > 0) {
				const stage3 = [...cidDescRefs, ...moreCidRefs];
				const stage3Texts = await walked.readManyTexts(stage3);
				const finalDescRefs: number[] = [];
				for (let i = 0; i < cidDescRefs.length; i++) {
					const t = stage3Texts[i];
					if (t) inspectFontDescriptor(t);
				}
				for (let i = cidDescRefs.length; i < stage3.length; i++) {
					const t = stage3Texts[i];
					if (t) inspectCidFontDict(t, finalDescRefs);
				}
				if (finalDescRefs.length > 0) {
					const finalTexts = await walked.readManyTexts(finalDescRefs);
					for (const t of finalTexts) if (t) inspectFontDescriptor(t);
				}
			}
		}
		return streams;
	};

	// Inspect small indirect /ColorSpace (e.g. [/ICCBased N 0 R], [/Indexed ...]) and /ExtGState
	// (/SMask << /G N 0 R >>) dicts concurrently with Form/Font probes to catch their referenced streams.
	const inspectAuxSubRefs = async (candidates: { id: number; kind: "dict" | "cs" | "gs" }[]): Promise<number[]> => {
		const batch: { id: number; kind: "dict" | "cs" | "gs" }[] = [];
		for (const item of candidates) {
			if (batch.length >= MAX_AUX_INSPECT_REFS || inspectedAux.size >= MAX_AUX_INSPECT_REFS * 2) break;
			if (inspectedAux.has(item.id)) continue;
			const sp = spanOfObj(item.id, MAX_AUX_INSPECT_BYTES);
			if (!sp) continue;
			inspectedAux.add(item.id);
			batch.push(item);
		}
		if (batch.length === 0) return [];
		const texts = await walked.readManyTexts(batch.map((b) => b.id));
		const discovered: number[] = [];
		for (let i = 0; i < batch.length; i++) {
			const rawText = texts[i];
			if (!rawText) continue;
			const streamPos = rawText.indexOf("stream");
			const headOnly = streamPos >= 0 ? rawText.slice(0, streamPos) : rawText;
			const kind = batch[i]!.kind;
			if (kind === "cs" || kind === "dict") {
				const body = kind === "cs" ? extractBracketBody(headOnly) : null;
				if (body !== null) {
					for (const ref of parseTopLevelArray(body).refs) discovered.push(ref);
				} else {
					const dictRes = extractDict(headOnly);
					if (dictRes) {
						for (const m of stripStrings(dictRes.dict).matchAll(/(\d+)\s+\d+\s+R\b/g)) {
							discovered.push(Number(m[1]));
							if (discovered.length >= MAX_AUX_REFS) break;
						}
					}
				}
			} else {
				const fields = scanTopLevelDict(headOnly, EXT_GSTATE_KEYS);
				const smask = fields.get("SMask");
				if (smask?.ref !== undefined) discovered.push(smask.ref);
				else if (smask?.inline) {
					const gRef = scanTopLevelDict(smask.inline, SMASK_KEYS).get("G")?.ref;
					if (gRef !== undefined) discovered.push(gRef);
				}
			}
		}
		return discovered;
	};

	interface ResourceNode {
		fontRef?: number;
		fontStreams: number[];
		xoRefs: number[];
		imageMasks: number[];
		auxRefs: number[];
		children: ResourceNode[];
	}

	const fetchResourceTree = async (dictText: string, depth: number, fallbackRes: DictKeyValue | null): Promise<ResourceNode | null> => {
		if (depth > 2) return null;
		const resSpec = extractTopLevelKey(dictText, "Resources") ?? fallbackRes;
		const resText = await resolveDict(resSpec);
		if (!resText) return null;
		const resFields = scanTopLevelDict(resText, RES_KEYS);
		const xoSpec = resFields.get("XObject") ?? null;
		const fontSpec = resFields.get("Font") ?? null;
		const auxRefs: number[] = [];
		const auxInspect: { id: number; kind: "dict" | "cs" | "gs" }[] = [];
		const seenAuxLocal = new Set<number>();
		const pushAuxLocal = (id: number, inspectKind?: "dict" | "cs" | "gs") => {
			if (seenAuxLocal.has(id) || auxRefs.length >= MAX_AUX_REFS) return;
			seenAuxLocal.add(id);
			auxRefs.push(id);
			if (inspectKind && auxInspect.length < MAX_AUX_INSPECT_REFS) auxInspect.push({ id, kind: inspectKind });
		};
		for (const auxKey of ["ColorSpace", "ExtGState", "Pattern", "Shading"] as const) {
			const spec = resFields.get(auxKey);
			if (!spec) continue;
			const inspectKind = auxKey === "ColorSpace" ? "cs" : auxKey === "ExtGState" ? "gs" : undefined;
			if (spec.ref !== undefined) pushAuxLocal(spec.ref, inspectKind ? "dict" : undefined);
			else if (spec.inline) {
				for (const m of stripStrings(spec.inline).matchAll(/(\d+)\s+\d+\s+R\b/g)) {
					pushAuxLocal(Number(m[1]), inspectKind);
					if (auxRefs.length >= MAX_AUX_REFS) break;
				}
			}
		}
		const [xoText, fontText] = await Promise.all([resolveDict(xoSpec), resolveDict(fontSpec)]);
		const xoRefs: number[] = [];
		const seenLocal = new Set<number>();
		if (xoText) {
			for (const m of stripStrings(xoText).matchAll(/(\d+)\s+\d+\s+R\b/g)) {
				const id = Number(m[1]);
				if (seenLocal.has(id)) continue;
				seenLocal.add(id);
				xoRefs.push(id);
				if (xoRefs.length >= MAX_XOBJECT_REFS) break;
			}
		}
		const imageMasks: number[] = [];
		// Start /Font resolution and small /ColorSpace+/ExtGState sub-ref inspection CONCURRENTLY
		// with Form XObject header probing instead of waiting for depth 0->1->2 Forms to finish first.
		const fontWork = resolveFontChain(fontText);
		const auxSubWork = auxInspect.length > 0 ? inspectAuxSubRefs(auxInspect) : Promise.resolve([] as number[]);
		const xobjWork = (async (): Promise<ResourceNode[]> => {
			if (!(depth < 2 && xoRefs.length > 0 && !(depth === 1 && xoRefs.length > MAX_FORM_PROBES_NESTED))) return [];
			const probeLimit = depth === 0 ? MAX_FORM_PROBES_TOP : MAX_FORM_PROBES_NESTED;
			const toProbe: [number, number][] = [];
			for (let i = 0; i < xoRefs.length && toProbe.length < probeLimit; i++) {
				const id = xoRefs[i]!;
				if (probedXObj.has(id)) continue;
				const off = xref.offsets.get(id);
				if (off !== undefined) {
					probedXObj.add(id);
					toProbe.push([id, off]);
				}
			}
			if (toProbe.length === 0) return [];
			const headers = await headerReader(toProbe);
			const nestedForms: string[] = [];
			for (let i = 0; i < toProbe.length; i++) {
				const raw = headers[i];
				if (!raw) continue;
				const text = objectText(raw, toProbe[i]![0]);
				if (!text) continue;
				const head = extractDict(text);
				if (!head) continue;
				const cleanHead = stripStrings(head.dict);
				if (/\/Subtype\s*\/Form\b/.test(cleanHead)) {
					nestedForms.push(head.dict);
				} else if (/\/Subtype\s*\/Image\b/.test(cleanHead)) {
					const imgFields = scanTopLevelDict(head.dict, IMAGE_KEYS);
					const smaskRef = imgFields.get("SMask")?.ref;
					if (smaskRef !== undefined) imageMasks.push(smaskRef);
					const maskRef = imgFields.get("Mask")?.ref;
					if (maskRef !== undefined) imageMasks.push(maskRef);
					const csSpec = imgFields.get("ColorSpace");
					if (csSpec?.ref !== undefined) pushAuxLocal(csSpec.ref);
					else if (csSpec?.arrayRefs) for (const id of csSpec.arrayRefs) pushAuxLocal(id);
				}
			}
			if (nestedForms.length === 0) return [];
			const resolved = await Promise.all(nestedForms.map((dict) => fetchResourceTree(dict, depth + 1, null)));
			return resolved.filter((n): n is ResourceNode => n !== null);
		})();
		const [fontStreams, auxSubRefs, children] = await Promise.all([fontWork, auxSubWork, xobjWork]);
		for (const id of auxSubRefs) pushAuxLocal(id);
		return { ...(fontSpec?.ref !== undefined && { fontRef: fontSpec.ref }), fontStreams, xoRefs, imageMasks, auxRefs, children };
	};

	const applyResourceTree = (node: ResourceNode | null) => {
		if (!node) return;
		if (node.fontRef !== undefined) addFontStream(node.fontRef);
		for (const id of node.fontStreams) addFontStream(id);
		for (const auxId of node.auxRefs) addAuxRef(auxId);
		if (visitedXObj.size < MAX_XOBJECT_REFS) {
			for (const id of node.xoRefs) {
				if (visitedXObj.has(id)) continue;
				visitedXObj.add(id);
				const sp = spanOf(id);
				if (sp) xobjSpans.push(sp);
				if (visitedXObj.size >= MAX_XOBJECT_REFS) break;
			}
			for (const maskRef of node.imageMasks) {
				if (visitedXObj.has(maskRef) || visitedXObj.size >= MAX_XOBJECT_REFS) continue;
				visitedXObj.add(maskRef);
				const sp = spanOf(maskRef);
				if (sp) xobjSpans.push(sp);
			}
		}
		for (const child of node.children) applyResourceTree(child);
	};

	const annotsSpec = extractTopLevelKey(pageText, "Annots");
	const indirectAnnotsWork =
		annotsSpec?.ref !== undefined && spanOfObj(annotsSpec.ref, Math.min(maxSingleBytes, MAX_ANNOT_SINGLE_BYTES))
			? walked.readObjText(annotsSpec.ref)
			: Promise.resolve(null);
	const [resourceTree, indirectAnnotsText] = await Promise.all([
		fetchResourceTree(pageText, 0, walked.inheritedResources),
		indirectAnnotsWork,
	]);
	applyResourceTree(resourceTree);
	if (annotsSpec?.ref !== undefined) {
		addAnnotRef(annotsSpec.ref);
		if (indirectAnnotsText) {
			const body = extractBracketBody(indirectAnnotsText);
			if (body !== null) {
				for (const id of parseTopLevelArray(body).refs) addAnnotRef(id);
			}
		}
	} else if (annotsSpec?.arrayRefs) {
		for (const id of annotsSpec.arrayRefs) addAnnotRef(id);
	}

	// Reserve budget for page /Contents first, then /Font streams, then aux resources (/ColorSpace,
	// /ExtGState, /Pattern, /Shading, /Info, /AcroForm), then /Annots, then /XObjects so heavy
	// figures and large annotation lists never crowd out drawing commands or color/graphics state.
	const keptContents = coalesceSpans(contentSpans, coalesceGap, maxBytes);
	const contentBudget = keptContents.reduce((sum, [s, e]) => sum + (e - s), 0);
	const keptFonts = coalesceSpans(fontSpans, coalesceGap, Math.max(0, maxBytes - contentBudget));
	const fontBudget = keptFonts.reduce((sum, [s, e]) => sum + (e - s), 0);
	const keptAux = coalesceSpans(auxSpans, coalesceGap, Math.max(0, maxBytes - contentBudget - fontBudget));
	const auxBudget = keptAux.reduce((sum, [s, e]) => sum + (e - s), 0);
	const keptAnnots = coalesceSpans(annotSpans, coalesceGap, Math.max(0, maxBytes - contentBudget - fontBudget - auxBudget));
	const annotBudget = keptAnnots.reduce((sum, [s, e]) => sum + (e - s), 0);
	const remainingBudget = Math.max(0, maxBytes - contentBudget - fontBudget - auxBudget - annotBudget);
	const keptXObjs = coalesceSpans(xobjSpans, coalesceGap, remainingBudget);
	// Merge overlaps unconditionally (total is already <= maxBytes) and only bridge gaps that fit remaining headroom,
	// so already-reserved /Contents and /Font spans can never be dropped.
	const combined = [...keptContents, ...keptFonts, ...keptAux, ...keptAnnots, ...keptXObjs].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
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
	await precedingDone;
	return { offsets: walked.offsets, spans, xobjects: [...visitedXObj], bytesLeft: Math.max(0, maxBytes - total) };
}

/** bytes read at an image's offset for its dictionary */
const IMAGE_DICT_BYTES = 4096;
const MASK_KEYS = new Set(["SMask", "Mask"]);

/**
 * The `/SMask` and `/Mask` streams of the images among `ids` whose
 * dictionaries `cached` already holds, minus masks it holds too. The page walk
 * reads image headers only for the first few XObjects of a resource dict (and
 * none in a nested Form with many), so PDFium would otherwise read each mask
 * with its own synchronous request while drawing the page.
 */
export function imageMaskSpans(
	xref: ParsedXref,
	ids: Iterable<number>,
	sortedBounds: number[],
	fileLength: number,
	cached: (start: number, end: number) => Uint8Array | null,
	maxBytes: number,
	maxSingleBytes = DEFAULT_MAX_SINGLE_RESOURCE_BYTES,
	hasCached?: (start: number, end: number) => boolean,
): [number, number][] {
	if (!(maxBytes > 0)) return [];
	const spans: [number, number][] = [];
	const seen = new Set<number>();
	const spanOf = (num: number): [number, number] | null => {
		const off = xref.offsets.get(num);
		const end = off === undefined ? null : nextBoundAfter(sortedBounds, off, fileLength);
		return end === null ? null : [off!, end];
	};
	const read = new Set<number>();
	for (const id of ids) {
		if (read.has(id)) continue;
		// as many dictionaries as the page walk keeps XObjects, and their masks
		if (read.add(id).size > MAX_XOBJECT_REFS * 2) break;
		const span = spanOf(id);
		const raw = span && cached(span[0], Math.min(span[1], span[0] + IMAGE_DICT_BYTES));
		const text = raw ? objectText(raw, id) : null;
		const head = text ? extractDict(text) : null;
		if (!head || !/\/Subtype\s*\/Image\b/.test(stripStrings(head.dict))) continue;
		const fields = scanTopLevelDict(head.dict, MASK_KEYS);
		for (const key of MASK_KEYS) {
			const ref = fields.get(key)?.ref;
			if (ref === undefined || seen.has(ref)) continue;
			seen.add(ref);
			const mask = spanOf(ref);
			if (!mask || mask[1] - mask[0] > maxSingleBytes) continue;
			const isCached = hasCached ? hasCached(mask[0], mask[1]) : Boolean(cached(mask[0], mask[1]));
			if (!isCached) spans.push(mask);
		}
	}
	return coalesceSpans(spans, DEFAULT_COALESCE_GAP, maxBytes);
}
