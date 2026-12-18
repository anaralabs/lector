// Text search: folding (case, ligatures, quotes, optional diacritics and
// hyphenation), exact and fuzzy (bounded edit distance) matching. Matches use
// the same ranking as @anaralabs/lector's searchDocument. Pure functions: the
// core feeds pages in as their text arrives, so results stream.

export interface SearchOptions {
	/** fuzzy matches score at least this (0-1, 1 = exact only; default 0.7, like lector) */
	threshold?: number;
	/** max matches returned per kind (default 100) */
	limit?: number;
	/** false folds Latin, Greek and Cyrillic accents ("resume" finds "résumé"); default true */
	matchDiacritics?: boolean;
	/** join words hyphenated at a line break ("pro-\ngram" matches "program"); default false */
	ignoreHyphenation?: boolean;
	/** only these pages (0-based) */
	pages?: number[];
}

export interface Haystack {
	/** folded text: lower case, whitespace runs collapsed to one space */
	text: string;
	/** char index (as `rects` takes) of each UTF-16 unit of `text` */
	map: Int32Array;
}

const LIGATURES = ["ff", "fi", "fl", "ffi", "ffl", "st", "st"];
const QUOTES: Record<string, string> = {
	"‘": "'",
	"’": "'",
	"‚": "'",
	"‛": "'",
	"′": "'",
	"´": "'",
	"`": "'",
	"“": '"',
	"”": '"',
	"„": '"',
	"‟": '"',
	"″": '"',
	"«": '"',
	"»": '"',
	"‐": "-",
	"‑": "-",
	"‒": "-",
	"–": "-",
	"—": "-",
	"−": "-",
};
const FOLDABLE = /[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}]/u;
const MARK = /\p{M}/u;
const SPACE = /\s/u;
const LOWER = /\p{Ll}/u;

const isZeroWidth = (code: number) => code === 0x200b || code === 0xfeff;
const isSpace = (code: number) =>
	code === 0 || code === 0x20 || code === 0x0a || code === 0x0d || code === 0x09 || code === 0x0c || code === 0x0b || (code >= 0x80 && SPACE.test(String.fromCodePoint(code)));

/** If a line-end hyphen at `i` is followed by a line break and a lowercase letter, return that letter's index; else -1. */
function hyphenBreakNext(codes: Uint32Array, i: number): number {
	const n = codes.length;
	let j = i + 1;
	let br = false;
	while (j < n) {
		const cj = codes[j]!;
		if (cj === 0x0a || cj === 0x0d) br = true;
		else if (!isZeroWidth(cj) && !isSpace(cj)) break;
		j++;
	}
	if (!br || j >= n) return -1;
	const raw = codes[j]!;
	const next = raw >= 0xff01 && raw <= 0xff5e ? raw - 0xfee0 : raw;
	if ((next >= 0x61 && next <= 0x7a) || (next >= 0x80 && LOWER.test(String.fromCodePoint(next)))) return j;
	return -1;
}

/** Fold one character (a code point as a string) for matching; "" drops it. */
function foldChar(ch: string, matchDiacritics: boolean, prevFoldable: boolean): string {
	const code = ch.codePointAt(0)!;
	if (code === 0x02 || code === 0xad || isZeroWidth(code)) return ""; // PDFium line-end hyphen, soft hyphen, ZWSP/BOM
	if (code >= 0xff01 && code <= 0xff5e) ch = String.fromCharCode(code - 0xfee0);
	if (code >= 0xfb00 && code <= 0xfb06) return LIGATURES[code - 0xfb00]!;
	const q = QUOTES[ch];
	if (q) return q;
	if (!matchDiacritics) {
		// A decomposed accent after a Latin/Greek/Cyrillic letter is dropped.
		if (MARK.test(ch)) return prevFoldable ? "" : ch;
		const d = ch.normalize("NFD");
		if (d.length > 1 && FOLDABLE.test(d[0]!)) ch = d.replace(/\p{M}+/gu, "");
	}
	return ch.toLowerCase();
}

export interface FoldScratch {
	map: Int32Array;
	len: number;
}

const MAX_REUSABLE_OUT = 65536;
let sharedOutCodes = new Uint16Array(8192);

function foldCore(
	codes: Uint32Array,
	options: Pick<SearchOptions, "matchDiacritics" | "ignoreHyphenation">,
	buildMap: boolean,
	scratch?: FoldScratch,
): Haystack {
	const matchDiacritics = options.matchDiacritics !== false;
	const ignoreHyphenation = !!options.ignoreHyphenation;
	const n = codes.length;
	let cap = n > 0 ? n : 0;
	let outCodes: Uint16Array;
	if (cap <= sharedOutCodes.length) {
		outCodes = sharedOutCodes;
		cap = sharedOutCodes.length;
	} else if (cap <= MAX_REUSABLE_OUT) {
		let next = sharedOutCodes.length;
		while (next < cap) next *= 2;
		sharedOutCodes = new Uint16Array(Math.min(MAX_REUSABLE_OUT, next));
		outCodes = sharedOutCodes;
		cap = outCodes.length;
	} else {
		outCodes = new Uint16Array(cap);
	}
	let map: Int32Array | null;
	if (scratch) {
		if (scratch.map.length < cap) scratch.map = new Int32Array(cap);
		map = scratch.map;
	} else {
		map = buildMap ? new Int32Array(cap) : null;
	}
	let outLen = 0;
	const grow = (need: number) => {
		const nextCap = Math.max(need, cap ? cap * 2 : 16);
		const nextOut = new Uint16Array(nextCap);
		nextOut.set(outCodes.subarray(0, outLen));
		outCodes = nextOut;
		if (nextCap <= MAX_REUSABLE_OUT) sharedOutCodes = nextOut;
		if (map) {
			const nextMap = new Int32Array(nextCap);
			nextMap.set(map.subarray(0, outLen));
			map = nextMap;
			if (scratch) scratch.map = nextMap;
		}
		cap = nextCap;
	};
	let space = false;
	let prevFoldable = false;
	for (let i = 0; i < n; i++) {
		const c = codes[i]!;
		// Fast ASCII + Fullwidth ASCII (U+FF01..U+FF5E) path: avoids String.fromCodePoint, regexes, QUOTES lookup and toLowerCase().
		const ac = c < 0x80 ? c : c >= 0xff01 && c <= 0xff5e ? c - 0xfee0 : c;
		if (ac < 0x80) {
			if (ac > 0x20) {
				if (ignoreHyphenation && ac === 0x2d) {
					const j = hyphenBreakNext(codes, i);
					if (j >= 0) {
						i = j - 1;
						continue;
					}
				}
				const mapped = ac >= 0x41 && ac <= 0x5a ? ac + 32 : ac === 0x60 ? 0x27 : ac;
				prevFoldable = (ac >= 0x41 && ac <= 0x5a) || (ac >= 0x61 && ac <= 0x7a);
				space = false;
				if (outLen >= cap) grow(outLen + 1);
				outCodes[outLen] = mapped;
				if (map !== null) map[outLen] = i;
				outLen++;
				continue;
			}
			if (ac === 0x20 || ac === 0x0a || ac === 0x0d || ac === 0 || ac === 0x09 || ac === 0x0c || ac === 0x0b) {
				if (!space && outLen > 0) {
					if (outLen >= cap) grow(outLen + 1);
					outCodes[outLen] = 0x20;
					if (map !== null) map[outLen] = i;
					outLen++;
				}
				space = true;
				continue;
			}
			if (ac === 0x02) {
				prevFoldable = false;
				continue; // PDFium line-end hyphen marker
			}
			prevFoldable = false;
			space = false;
			if (outLen >= cap) grow(outLen + 1);
			outCodes[outLen] = ac;
			if (map !== null) map[outLen] = i;
			outLen++;
			continue;
		}
		// Fast non-ASCII common PDF code points (NBSP, soft hyphen, ZWSP/BOM, typographic quotes/dashes, ligatures).
		if (c === 0x00a0) {
			if (!space && outLen > 0) {
				if (outLen >= cap) grow(outLen + 1);
				outCodes[outLen] = 0x20;
				if (map !== null) map[outLen] = i;
				outLen++;
			}
			space = true;
			continue;
		}
		if (c === 0x00ad || c === 0x200b || c === 0xfeff) {
			prevFoldable = false;
			continue;
		}
		if (c >= 0x2010 && c <= 0x2014) {
			if (ignoreHyphenation && c === 0x2010) {
				const j = hyphenBreakNext(codes, i);
				if (j >= 0) {
					i = j - 1;
					continue;
				}
			}
			prevFoldable = false;
			space = false;
			if (outLen >= cap) grow(outLen + 1);
			outCodes[outLen] = 0x2d;
			if (map !== null) map[outLen] = i;
			outLen++;
			continue;
		}
		if (c === 0x2212) {
			prevFoldable = false;
			space = false;
			if (outLen >= cap) grow(outLen + 1);
			outCodes[outLen] = 0x2d;
			if (map !== null) map[outLen] = i;
			outLen++;
			continue;
		}
		if (c >= 0x2018 && c <= 0x201f) {
			prevFoldable = false;
			space = false;
			if (outLen >= cap) grow(outLen + 1);
			outCodes[outLen] = c <= 0x201b ? 0x27 : 0x22;
			if (map !== null) map[outLen] = i;
			outLen++;
			continue;
		}
		if (c >= 0xfb00 && c <= 0xfb06) {
			const lig = LIGATURES[c - 0xfb00]!;
			if (!matchDiacritics) prevFoldable = true;
			space = false;
			if (outLen + lig.length > cap) grow(outLen + lig.length);
			for (let k = 0; k < lig.length; k++) {
				outCodes[outLen] = lig.charCodeAt(k);
				if (map !== null) map[outLen] = i;
				outLen++;
			}
			continue;
		}
		const ch = String.fromCodePoint(c);
		if (SPACE.test(ch)) {
			if (!space && outLen > 0) {
				if (outLen >= cap) grow(outLen + 1);
				outCodes[outLen] = 0x20;
				if (map !== null) map[outLen] = i;
				outLen++;
			}
			space = true;
			continue;
		}
		const folded = foldChar(ch, matchDiacritics, prevFoldable);
		if (!matchDiacritics && !MARK.test(ch)) prevFoldable = FOLDABLE.test(ch);
		if (!folded) continue;
		space = false;
		if (outLen + folded.length > cap) grow(outLen + folded.length);
		for (let k = 0; k < folded.length; k++) {
			outCodes[outLen] = folded.charCodeAt(k);
			if (map !== null) map[outLen] = i;
			outLen++;
		}
	}
	// Chunked String.fromCharCode avoids call-stack limits on very dense pages.
	let text = "";
	if (outLen <= 8192) {
		if (outLen > 0) text = String.fromCharCode.apply(null, outCodes.subarray(0, outLen) as unknown as number[]);
	} else {
		for (let i = 0; i < outLen; i += 8192) {
			text += String.fromCharCode.apply(null, outCodes.subarray(i, Math.min(outLen, i + 8192)) as unknown as number[]);
		}
	}
	if (scratch) {
		scratch.len = outLen;
		return { text, map: scratch.map };
	}
	return { text, map: map ? (outLen === map.length ? map : map.slice(0, outLen)) : new Int32Array(0) };
}

/**
 * Folded text of a page's chars with a char map. `codes` are PDFium code
 * points (generated spaces and \r\n line breaks included).
 */
export function buildHaystack(codes: Uint32Array, options: Pick<SearchOptions, "matchDiacritics" | "ignoreHyphenation"> = {}): Haystack {
	return foldCore(codes, options, true);
}

/** Folded text only (skips allocating the UTF-16 -> char index map for non-matching search pre-scans). */
export function foldCodes(codes: Uint32Array, options: Pick<SearchOptions, "matchDiacritics" | "ignoreHyphenation"> = {}): string {
	return foldCore(codes, options, false).text;
}

/** Folds codes into a caller-reused scratch map so matching pages can slice `scratch.map` without re-folding. */
export function foldCodesInto(
	codes: Uint32Array,
	options: Pick<SearchOptions, "matchDiacritics" | "ignoreHyphenation">,
	scratch: FoldScratch,
): string {
	return foldCore(codes, options, true, scratch).text;
}

/** The query folded like page text. */
export function foldQuery(query: string, options: Pick<SearchOptions, "matchDiacritics"> = {}) {
	const codes = Uint32Array.from(Array.from(query.trim(), (c) => c.codePointAt(0)!));
	return foldCodes(codes, { matchDiacritics: options.matchDiacritics }).trim();
}

/** Edit distance of `query` against text at `offset` (same length), giving up past `max`. Two reused rows, band only. */
export function boundedDistance(query: string, max: number) {
	const length = query.length;
	const qCodes = new Uint16Array(length);
	for (let i = 0; i < length; i++) qCodes[i] = query.charCodeAt(i);
	let previous = new Int32Array(length + 1);
	let current = new Int32Array(length + 1);
	const exceeded = max + 1;
	return (text: string, offset: number): number => {
		const size = Math.min(length, text.length - offset);
		if (length - size > max) return exceeded;
		for (let j = 0; j <= length; j++) previous[j] = j;
		for (let i = 1; i <= size; i++) {
			const start = i > max ? i - max : 1;
			const end = i + max < length ? i + max : length;
			current[0] = i;
			if (start > 1) current[start - 1] = exceeded;
			let minimum = exceeded;
			const code = text.charCodeAt(offset + i - 1);
			for (let j = start; j <= end; j++) {
				const del = previous[j]! + 1;
				const ins = current[j - 1]! + 1;
				const sub = previous[j - 1]! + (qCodes[j - 1] === code ? 0 : 1);
				const value = del < ins ? (del < sub ? del : sub) : ins < sub ? ins : sub;
				current[j] = value;
				if (value < minimum) minimum = value;
			}
			if (end < length) current[end + 1] = exceeded;
			if (minimum > max) return exceeded;
			const tmp = previous;
			previous = current;
			current = tmp;
		}
		return previous[length]!;
	};
}

/** A match in folded-text offsets: [start, end) of `text`, which may run into the next page's head. */
export interface RawMatch {
	start: number;
	end: number;
	score: number;
}

/**
 * Exact pigeonhole prefilter: any window with Levenshtein distance <= k from
 * `query` must contain at least one of k+1 disjoint pieces verbatim within ±k
 * of its query offset. Returns sorted, disjoint [lo, hi] candidate start ranges
 * in [0, pageEnd - 1], or null to fall back to a full scan (when pieces are
 * < 2 chars or candidates already cover >= half the page).
 */
function fuzzyCandidateRanges(text: string, pageEnd: number, query: string, maxDistance: number): [number, number][] | null {
	const len = query.length;
	const parts = maxDistance + 1;
	if (len < parts * 2 || pageEnd <= len * 2) return null;
	const pairs: [number, number][] = [];
	const halfPage = pageEnd >>> 1;
	for (let p = 0; p < parts; p++) {
		const s = Math.floor((p * len) / parts);
		const e = Math.floor(((p + 1) * len) / parts);
		const plen = e - s;
		const piece = query.slice(s, e);
		const maxShift = Math.min(len - plen, s + maxDistance);
		const minShift = Math.max(0, s - maxDistance);
		const maxPos = Math.min(text.length - plen, pageEnd - 1 + maxShift);
		const pieceStart = pairs.length;
		let covered = 0;
		for (let pos = text.indexOf(piece); pos !== -1 && pos <= maxPos; pos = text.indexOf(piece, pos + 1)) {
			const lo = pos > maxShift ? pos - maxShift : 0;
			const rawHi = pos - minShift;
			const hi = rawHi < pageEnd ? rawHi : pageEnd - 1;
			if (lo > hi) continue;
			if (pairs.length > pieceStart && lo <= pairs[pairs.length - 1]![1] + 1) {
				const prev = pairs[pairs.length - 1]!;
				if (hi > prev[1]) {
					covered += hi - prev[1];
					prev[1] = hi;
				}
			} else {
				pairs.push([lo, hi]);
				covered += hi - lo + 1;
			}
			if (covered >= halfPage) return null;
		}
	}
	if (pairs.length <= 1) return pairs;
	pairs.sort((a, b) => a[0] - b[0]);
	let write = 0;
	for (let i = 1; i < pairs.length; i++) {
		const cur = pairs[i]!;
		const prev = pairs[write]!;
		if (cur[0] <= prev[1] + 1) {
			if (cur[1] > prev[1]) prev[1] = cur[1];
		} else {
			pairs[++write] = cur;
		}
	}
	pairs.length = write + 1;
	return pairs;
}

function scanFuzzyRange(
	text: string,
	from: number,
	toInclusive: number,
	query: string,
	maxDistance: number,
	distance: ReturnType<typeof boundedDistance>,
	starts: number[],
	startCursor: number,
	fuzzy: RawMatch[],
): { index: number; cursor: number } {
	let index = from;
	let k = startCursor;
	const qLen = query.length;
	while (index <= toInclusive) {
		while (k < starts.length && starts[k]! + qLen <= index) k++;
		const s = starts[k];
		if (s !== undefined && index >= s) {
			index = s + qLen;
			continue;
		}
		// A window starting on a space only shifts a word match: skip it.
		if (text.charCodeAt(index) === 0x20) {
			index++;
			continue;
		}
		const edits = distance(text, index);
		if (edits > 0 && edits <= maxDistance) {
			fuzzy.push({ start: index, end: Math.min(text.length, index + qLen), score: 1 - edits / qLen });
			index += qLen;
		} else index++;
	}
	return { index, cursor: k };
}

/**
 * Exact then fuzzy matches starting on this page. `text` is the page's folded
 * text, optionally followed by the next page's head so matches can cross the
 * page break; matches must start before `pageEnd`.
 */
export function matchPage(text: string, pageEnd: number, query: string, maxDistance: number, distance: ReturnType<typeof boundedDistance> | null) {
	const exact: RawMatch[] = [];
	const fuzzy: RawMatch[] = [];
	const starts: number[] = [];
	for (let at = text.indexOf(query); at !== -1 && at < pageEnd; at = text.indexOf(query, at + query.length)) {
		exact.push({ start: at, end: at + query.length, score: 1 });
		starts.push(at);
	}
	if (!distance || maxDistance <= 0 || pageEnd <= 0) return { exact, fuzzy };
	const ranges = fuzzyCandidateRanges(text, pageEnd, query, maxDistance);
	if (ranges) {
		let index = 0;
		let k = 0;
		for (let r = 0; r < ranges.length; r++) {
			const [lo, hi] = ranges[r]!;
			if (index < lo) index = lo;
			if (index > hi) continue;
			const next = scanFuzzyRange(text, index, hi, query, maxDistance, distance, starts, k, fuzzy);
			index = next.index;
			k = next.cursor;
		}
		return { exact, fuzzy };
	}
	scanFuzzyRange(text, 0, pageEnd - 1, query, maxDistance, distance, starts, 0, fuzzy);
	return { exact, fuzzy };
}

/**
 * Extends page-local matches (`local = matchPage(pageText, pageEnd, ...)`) once
 * the next page's head has been appended into `combined`. Only the <= query.length - 1
 * character tail at the page boundary can differ, avoiding a second full-page scan.
 * Passing `baseOffset` lets callers supply only a boundary slice starting at
 * `baseOffset` (so `pageEnd` and returned match offsets stay in full-page coordinates
 * without allocating a full-page string concatenation).
 */
export function extendMatchPage(
	local: { exact: RawMatch[]; fuzzy: RawMatch[] },
	combined: string,
	pageEnd: number,
	query: string,
	maxDistance: number,
	distance: ReturnType<typeof boundedDistance> | null,
	baseOffset = 0,
) {
	const qLen = query.length;
	if (pageEnd < qLen) {
		if (baseOffset === 0) return matchPage(combined, pageEnd, query, maxDistance, distance);
		const m = matchPage(combined, pageEnd - baseOffset, query, maxDistance, distance);
		for (const x of m.exact) {
			x.start += baseOffset;
			x.end += baseOffset;
		}
		for (const x of m.fuzzy) {
			x.start += baseOffset;
			x.end += baseOffset;
		}
		return m;
	}
	const safeEnd = pageEnd - qLen;
	const exact = local.exact.slice();
	const lastExactEnd = exact.length > 0 ? exact[exact.length - 1]!.end : 0;
	const tailStarts: number[] = [];
	const relPageEnd = pageEnd - baseOffset;
	const exactFrom = Math.max(safeEnd + 1, lastExactEnd) - baseOffset;
	for (let at = combined.indexOf(query, exactFrom); at !== -1 && at < relPageEnd; at = combined.indexOf(query, at + qLen)) {
		exact.push({ start: at + baseOffset, end: at + baseOffset + qLen, score: 1 });
		tailStarts.push(at);
	}
	if (!distance || maxDistance <= 0) return { exact, fuzzy: [] as RawMatch[] };
	const fuzzy: RawMatch[] = [];
	for (const m of local.fuzzy) if (m.start <= safeEnd) fuzzy.push(m);
	const lastFuzzyEnd = fuzzy.length > 0 ? fuzzy[fuzzy.length - 1]!.start + qLen : 0;
	const resume = Math.max(safeEnd + 1, lastExactEnd, lastFuzzyEnd);
	if (resume < pageEnd) {
		const beforeLen = fuzzy.length;
		scanFuzzyRange(combined, resume - baseOffset, relPageEnd - 1, query, maxDistance, distance, tailStarts, 0, fuzzy);
		if (baseOffset !== 0) {
			for (let k = beforeLen; k < fuzzy.length; k++) {
				fuzzy[k]!.start += baseOffset;
				fuzzy[k]!.end += baseOffset;
			}
		}
	}
	return { exact, fuzzy };
}

/** Keep the best `limit` items by score; ties keep document order. */
export function insertRanked<T extends { score: number }>(list: T[], item: T, limit: number) {
	if (!limit || (list.length === limit && list[limit - 1]!.score >= item.score)) return;
	let lo = 0;
	let hi = list.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if (list[mid]!.score >= item.score) lo = mid + 1;
		else hi = mid;
	}
	list.splice(lo, 0, item);
	if (list.length > limit) list.pop();
}

/** lector's split: keep exact/fuzzy balance when both exist, fill unused slots. */
export function splitLimit(exactCount: number, fuzzyCount: number, limit: number) {
	const exactLimit = Math.min(exactCount, Math.max(Math.ceil(limit / 2), limit - fuzzyCount));
	return { exactLimit, fuzzyLimit: limit - exactLimit };
}
