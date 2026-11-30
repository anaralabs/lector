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

/**
 * Object number -> byte offset from a classic xref table at `at` in `bytes`
 * (which start at file offset `base`), plus its trailer. Null for an xref
 * stream or a table that is not all inside `bytes`.
 */
export function parseXref(bytes: Uint8Array, base: number, at: number): ParsedXref | null {
	if (at < base || at >= base + bytes.length) return null;
	const text = latin1(bytes.subarray(at - base));
	if (!text.startsWith("xref")) return null;
	const offsets = new Map<number, number>();
	const free = new Set<number>();
	let pos = 4;
	const section = /\s*(\d+)\s+(\d+)\s*/y;
	const entry = /(\d{10}) (\d{5}) ([nf])\s{0,2}/y;
	for (;;) {
		section.lastIndex = pos;
		const s = section.exec(text);
		if (!s) break;
		pos = section.lastIndex;
		const first = Number(s[1]);
		const count = Number(s[2]);
		for (let i = 0; i < count; i++) {
			entry.lastIndex = pos;
			const e = entry.exec(text);
			if (!e) return null;
			pos = entry.lastIndex;
			const num = first + i;
			if (offsets.has(num) || free.has(num)) continue;
			if (e[3] === "n") offsets.set(num, Number(e[1]));
			else free.add(num);
		}
	}
	const trailer = /^\s*trailer\s*(<<[\s\S]*?>>)\s*startxref/.exec(text.slice(pos))?.[1];
	if (!trailer) return null;
	const strippedTrailer = stripStrings(trailer);
	const prev = numOf(strippedTrailer, "Prev");
	const xrefStm = numOf(strippedTrailer, "XRefStm");
	return { offsets, ...(free.size > 0 && { free }), trailer, ...(prev !== null && { prev }), ...(xrefStm !== null && { xrefStm }) };
}

/** Replaces literal `(...)` and hex `<...>` string contents with spaces so key regexes cannot match inside string values. */
function stripStrings(dict: string): string {
	let out = "";
	let last = 0;
	for (let i = 0; i < dict.length; i++) {
		const ch = dict.charCodeAt(i);
		if (ch === 0x28) {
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

/** Extracts the balanced `<< ... >>` dictionary starting at or after `from`, skipping literal and hex strings. */
function extractDict(text: string, from = 0): { dict: string; end: number } | null {
	const start = text.indexOf("<<", from);
	if (start < 0) return null;
	let depth = 0;
	for (let i = start; i < text.length; i++) {
		const ch = text.charCodeAt(i);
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
 * Parses either a classic xref table or a PDF 1.5+ `/Type /XRef` stream at `at`
 * within `bytes` (starting at file offset `base`).
 */
export async function parseXrefAsync(bytes: Uint8Array, base: number, at: number): Promise<ParsedXref | null> {
	if (at < base || at >= base + bytes.length) return null;
	const classic = parseXref(bytes, base, at);
	if (classic) return classic;
	const local = at - base;
	const headSlice = bytes.subarray(local, Math.min(bytes.length, local + 4096));
	const headText = latin1(headSlice);
	const objHead = /^\s*\d+\s+\d+\s+obj\b/.exec(headText);
	if (!objHead) return null;
	const dictRes = extractDict(headText, objHead[0].length);
	if (!dictRes) return null;
	const { dict, end: dictEnd } = dictRes;
	const clean = stripStrings(dict);
	if (!/\/Type\s*\/XRef\b/.test(clean)) return null;
	const w = numArrayOf(clean, "W");
	const size = numOf(clean, "Size");
	if (!w || w.length !== 3 || size === null) return null;
	const [w0, w1, w2] = w as [number, number, number];
	const entryWidth = w0 + w1 + w2;
	if (entryWidth <= 0 || entryWidth > 24) return null;
	const streamKw = /^\s*stream(\r\n|\n|\r)/.exec(headText.slice(dictEnd));
	if (!streamKw) return null;
	const streamStart = local + dictEnd + streamKw[0].length;
	const declaredLen = numOf(clean, "Length");
	let streamEnd: number;
	if (declaredLen !== null) {
		streamEnd = streamStart + declaredLen;
		if (streamEnd > bytes.length) return null;
	} else {
		const tailText = latin1(bytes.subarray(streamStart));
		const endIdx = tailText.indexOf("endstream");
		if (endIdx < 0) return null;
		streamEnd = trimStreamEnd(bytes, streamStart, streamStart + endIdx);
	}
	if (INDIRECT_DECODE_KEY.test(clean)) return null;
	let raw = bytes.subarray(streamStart, streamEnd);
	if (SINGLE_FLATE.test(clean)) {
		const inflated = await inflateZlib(raw);
		if (!inflated) return null;
		raw = inflated;
	} else if (/\/Filter\b/.test(clean)) {
		return null;
	}
	const predictor = numOf(clean, "Predictor") ?? 1;
	if (predictor >= 10 && predictor <= 15) {
		if ((numOf(clean, "Colors") ?? 1) !== 1 || (numOf(clean, "BitsPerComponent") ?? 8) !== 8) return null;
		const cols = numOf(clean, "Columns") ?? 1;
		const unfiltered = unfilterPng(raw, cols);
		if (!unfiltered) return null;
		raw = unfiltered;
	} else if (predictor !== 1) {
		return null;
	}
	const hasIndex = /\/Index\b/.test(clean);
	const parsedIndex = numArrayOf(clean, "Index");
	if (hasIndex && !parsedIndex) return null;
	const index = parsedIndex ?? [0, size];
	if (index.length < 2 || index.length % 2 !== 0) return null;
	const offsets = new Map<number, number>();
	const compressed = new Map<number, [number, number]>();
	const free = new Set<number>();
	let pos = 0;
	for (let s = 0; s < index.length; s += 2) {
		const first = index[s]!;
		const count = index[s + 1]!;
		for (let i = 0; i < count; i++) {
			if (pos + entryWidth > raw.length) return null;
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
	return { offsets, compressed, ...(free.size > 0 && { free }), trailer: dict, ...(prev !== null && { prev }) };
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
}

/**
 * The objects PDFium loads to reach `target`: every kid before it in each
 * node along its path (PDFium reads a kid to learn whether it is a page or a
 * subtree), plus the target and the next two pages. Supports both uncompressed
 * objects and objects inside PDF 1.5+ `/ObjStm` containers. Returns file offsets
 * to prefetch.
 */
export async function pagePathObjects(xref: ParsedXref, target: number | ((pageCount: number) => number), reader: PageTreeReader): Promise<number[] | null> {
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
	for (let depth = 0; depth < 8 && nodeNum !== null; depth++) {
		const nodeAt = offsetOf(nodeNum);
		if (nodeAt === undefined) return null;
		pushOffset(nodeAt);
		const node = nodeText ?? (await readObjText(nodeNum));
		nodeText = null;
		const kids = node ? kidsOf(node) : null;
		if (!kids || kids.length === 0) return null;
		const kidAt = kids.map((k) => offsetOf(k));
		if (kidAt.some((o) => o === undefined)) return null;
		const count = countOf(node!);
		if (skip < 0) skip = count ? Math.max(0, Math.min(count - 1, Math.floor((target as (n: number) => number)(count)))) : 0;
		// Every kid is one page: the target is kid `skip`, and PDFium reads the kids before it.
		if (count === kids.length) {
			const last = Math.min(kids.length - 1, skip + 2);
			for (let i = 0; i <= last; i++) pushOffset(kidAt[i]!);
			return wanted;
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
					if (next === null) return wanted;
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
					if (next === null) return wanted;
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
