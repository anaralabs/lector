// Smart-selection page structure from char boxes; no runtime imports (tests load it in Node).

export interface LayoutLine {
	start: number;
	end: number;
	l: number;
	t: number;
	r: number;
	b: number;
	dir?: "rtl" | "ttb" | "btt";
}

export interface Box {
	l: number;
	t: number;
	r: number;
	b: number;
}

interface Row extends Box {
	start: number;
	end: number;
	/** median glyph height */
	h: number;
	ttb: boolean;
	rtl: boolean;
	margin: boolean;
	column: number;
	para: number;
}

export interface Column extends Box {
	/** a running header or footer (page numbers, journal lines) */
	margin: boolean;
}

interface Para {
	start: number;
	end: number;
	first: number;
	last: number;
	margin: boolean;
}

interface Flow {
	text: string;
	/** char index of each UTF-16 unit of `text` */
	map: number[];
}

interface Seg {
	start: number;
	end: number;
	word: boolean;
}

export interface SentenceRange {
	start: number;
	end: number;
	/** may begin on the previous page (first body sentence, starts lowercase) */
	openStart: boolean;
	/** may continue on the next page (last body sentence, no closing punctuation) */
	openEnd: boolean;
}

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const WORD_CHAR = /[\p{L}\p{N}\p{M}_]/u;
const HYPHENS = new Set([0x2d, 0xad, 0x2010, 0x2011]);
const TERMINAL = /[.!?…‽。！？][\s"'”’»)\]]*$/u;
/** abbreviations a period does not end a sentence after (lowercase, no period) */
const ABBREVIATIONS = new Set(
	(
		"al fig figs eq eqs ref refs sec secs sect ch chap tab tabs no nos vol vols pp p cf vs viz approx ca resp " +
		"dr mr mrs ms prof jr sr st inc ltd corp dept univ ed eds suppl thm lem def prop cor alg app apps ex est " +
		"incl esp fn ser rev trans sp spp ibid cit lit orig ff op pl sing var subsp col cols diag eqn eqns"
	).split(" "),
);
const CITATION = /^\s*(?:\[[\d\s,;–—-]+\]|\([^()]{0,80}?\d{4}[a-z]?\)|\d{1,3}(?:[,–-]\d{1,3})*(?=\s|$))/u;

type SegmenterLike = { segment(s: string): Iterable<{ segment: string; index: number; isWordLike?: boolean }> };
const segmenters = new Map<string, SegmenterLike | null>();
function segmenter(granularity: "word" | "sentence"): SegmenterLike | null {
	if (!segmenters.has(granularity)) {
		const Ctor = (Intl as unknown as { Segmenter?: new (l?: string, o?: { granularity: string }) => SegmenterLike }).Segmenter;
		segmenters.set(granularity, Ctor ? new Ctor(undefined, { granularity }) : null);
	}
	return segmenters.get(granularity)!;
}

const median = (xs: number[]) => {
	const n = xs.length;
	if (!n) return 0;
	if (n === 1) return xs[0]!;
	if (n === 2) return xs[0]! > xs[1]! ? xs[0]! : xs[1]!;
	const s = xs.slice().sort((a, b) => a - b);
	return s[n >> 1]!;
};
const quantile = (xs: number[], q: number) => {
	const n = xs.length;
	if (!n) return 0;
	if (n === 1) return xs[0]!;
	const s = xs.slice().sort((a, b) => a - b);
	return s[Math.min(n - 1, Math.floor(q * n))]!;
};
const xOverlap = (a: Box, b: Box) => Math.min(a.r, b.r) - Math.max(a.l, b.l);

// Standalone page-number folio: Arabic 1..9999 (bare or symmetrically dash-wrapped), "Page N" / "p. N" / "N of M" / "N / M", or strictly lowercase Roman i..xxxix.
const FOLIO =
	/^(?:[-–—―]\s*[1-9]\d{0,3}\s*[-–—―]|[1-9]\d{0,3}|(?:[Pp][Aa][Gg][Ee]\s+|[Pp]\.\s*|[Pp]\s+)[1-9]\d{0,3}(?:\s*(?:[Oo][Ff]|\/)\s*[1-9]\d{0,3})?|[1-9]\d{0,3}\s*(?:[Oo][Ff]|\/)\s*[1-9]\d{0,3}|(?:x{1,3}(?:ix|iv|v?i{0,3})|ix|iv|v?i{1,3}|v))$/;
// Numeric axis-tick or table-column value (including ASCII minus, Unicode minus, and en-dash) to avoid misclassifying Y-axis ticks as page folios.
const NUM_TICK = /^[-+−–]?\d+(?:[.,]\d+)?%?$/;

/** Extract trimmed text for a short row (folding fullwidth ASCII digits/letters for folio checks); null if > 32 chars. */
function shortRowText(codes: Uint32Array, start: number, end: number): string | null {
	if (end - start > 32) return null;
	let out = "";
	for (let i = start; i < end; i++) {
		const c = codes[i]!;
		if (c === 0 || c === 0x0a || c === 0x0d || c === 0x200b || c === 0xfeff) continue;
		out += String.fromCodePoint(c >= 0xff01 && c <= 0xff5e ? c - 0xfee0 : c);
	}
	return out.trim();
}

export class PageLayout {
	readonly columns: Column[] = [];
	private rows: Row[] = [];
	private paras: Para[] = [];
	private rowOfLine: Int32Array;
	/** body line height (median glyph height) */
	private unit = 0;
	private flows = new Map<number, Flow>();
	private words = new Map<number, Seg[]>();
	private sentences = new Map<number, Seg[]>();
	private codes: Uint32Array;
	private boxes: Float32Array;
	private lines: readonly LayoutLine[];

	constructor(codes: Uint32Array, boxes: Float32Array, lines: readonly LayoutLine[], pageHeight?: number) {
		this.codes = codes;
		this.boxes = boxes;
		this.lines = lines;
		this.rowOfLine = new Int32Array(lines.length).fill(-1);
		this.buildRows();
		this.markMargins(pageHeight);
		this.buildColumns();
		this.buildParagraphs();
	}

	private hasBox(i: number) {
		const b = this.boxes;
		return b[i * 4 + 2]! > b[i * 4]! || b[i * 4 + 3]! > b[i * 4 + 1]!;
	}

	/** Lines sharing a band (superscripts, split runs) form one visual row. */
	private buildRows() {
		const { lines, boxes } = this;
		const heights = new Float64Array(256);
		let hBuf = heights;
		const rowHeights: number[] = [];
		for (let li = 0; li < lines.length; li++) {
			const L = lines[li]!;
			const vertical = L.dir === "ttb" || L.dir === "btt";
			let h: number;
			if (vertical) {
				h = L.r - L.l;
			} else {
				const span = L.end - L.start;
				if (span > hBuf.length) {
					let cap = hBuf.length * 2;
					while (cap < span) cap *= 2;
					hBuf = new Float64Array(cap);
				}
				let count = 0;
				let allSame = true;
				let firstH = 0;
				for (let i = L.start; i < L.end; i++) {
					const off = i * 4;
					const bl = boxes[off]!;
					const bt = boxes[off + 1]!;
					const br = boxes[off + 2]!;
					const bb = boxes[off + 3]!;
					if (!(br > bl || bb > bt)) continue;
					const gh = bb - bt;
					if (count === 0) firstH = gh;
					else if (gh !== firstH) allSame = false;
					hBuf[count++] = gh;
				}
				if (count === 0) h = L.b - L.t;
				else if (allSame) h = firstH || L.b - L.t;
				else {
					hBuf.subarray(0, count).sort();
					h = hBuf[count >> 1]! || L.b - L.t;
				}
			}
			const R = this.rows[this.rows.length - 1];
			if (R && !vertical && !R.ttb && this.joins(R, L, h)) {
				R.end = L.end;
				if (L.l < R.l) R.l = L.l;
				if (L.t < R.t) R.t = L.t;
				if (L.r > R.r) R.r = L.r;
				if (L.b > R.b) R.b = L.b;
				if (L.end - L.start > 2 && h > R.h) R.h = h;
			} else {
				this.rows.push({ start: L.start, end: L.end, l: L.l, t: L.t, r: L.r, b: L.b, h, ttb: vertical, rtl: L.dir === "rtl", margin: false, column: -1, para: -1 });
			}
			this.rowOfLine[li] = this.rows.length - 1;
		}
		for (let i = 0; i < this.rows.length; i++) {
			const r = this.rows[i]!;
			if (!r.ttb && r.end - r.start > 3) rowHeights.push(r.h);
		}
		this.unit = median(rowHeights) || 10;
	}

	private joins(R: Row, L: LayoutLine, h: number) {
		const v = Math.min(L.b, R.b) - Math.max(L.t, R.t);
		if (v < 0.4 * Math.min(h, R.h, L.b - L.t)) return false;
		const H = Math.max(R.h, h);
		return R.rtl ? L.r <= R.l + 0.5 * H && R.l - L.r <= H : L.l >= R.r - 0.5 * H && L.l - R.r <= H;
	}

	/** Running headers/footers: a few rows in the page's outer 8% (or an isolated page folio in the outer 15%), set apart by a gap. */
	private markMargins(pageHeight?: number) {
		const rows = this.rows.filter((r) => !r.ttb);
		if (rows.length < 4) return;
		let minT = Infinity;
		let maxB = -Infinity;
		for (const r of rows) {
			if (r.t < minT) minT = r.t;
			if (r.b > maxB) maxB = r.b;
		}
		const hasHeight = Number.isFinite(pageHeight) && pageHeight! > 0;
		const top = hasHeight ? 0 : minT;
		const bottom = hasHeight ? pageHeight! : maxB;
		const band = (bottom - top) * 0.08;
		const gap = this.unit * 0.8;
		const pick = (inBand: (r: Row) => boolean, depth: (r: Row) => number, toward: 1 | -1): boolean => {
			const cand: Row[] = [];
			let restCount = 0;
			let restEdge = toward === 1 ? Infinity : -Infinity;
			for (const r of rows) {
				if (inBand(r)) {
					cand.push(r);
				} else {
					restCount++;
					if (toward === 1 ? r.t < restEdge : r.b > restEdge) restEdge = toward === 1 ? r.t : r.b;
				}
			}
			if (cand.length === 0 || restCount === 0) return false;
			cand.sort((a, b) => depth(a) - depth(b));
			const prefixInner = new Float64Array(cand.length);
			let acc = toward === 1 ? -Infinity : Infinity;
			for (let i = 0; i < cand.length; i++) {
				const v = toward === 1 ? cand[i]!.b : cand[i]!.t;
				if (toward === 1 ? v > acc : v < acc) acc = v;
				prefixInner[i] = acc;
			}
			let len = cand.length;
			while (len > 0) {
				const inner = prefixInner[len - 1]!;
				if (toward * (restEdge - inner) >= gap) break;
				const popped = cand[--len]!;
				restCount++;
				if (toward === 1 ? popped.t < restEdge : popped.b > restEdge) restEdge = toward === 1 ? popped.t : popped.b;
			}
			if (len === 0 || restCount < 2) return false;
			const bands = new Set<number>();
			for (let i = 0; i < len; i++) bands.add(Math.round(cand[i]!.t / this.unit));
			if (bands.size > 3) return false;
			for (let i = 0; i < len; i++) cand[i]!.margin = true;
			return true;
		};
		const topMarked = pick((r) => (r.t + r.b) / 2 < top + band, (r) => r.b - top, 1);
		const botMarked = pick((r) => (r.t + r.b) / 2 > bottom - band, (r) => bottom - r.t, -1);

		// Standard academic layouts (e.g. LaTeX article) place centered page folios at 8–15% from the page edge.
		// When the outer 8% had no margin on that side, mark a lone outermost folio row separated by >= 1.2 * unit.
		if (hasHeight) {
			const h = pageHeight!;
			const folioBand = h * 0.15;
			const folioGap = this.unit * 1.2;
			const pickFolio = (toward: 1 | -1) => {
				let extreme: Row | null = null;
				let count = 0;
				for (const r of rows) {
					if (r.margin) continue;
					count++;
					if (!extreme || (toward === 1 ? r.t < extreme.t : r.b > extreme.b)) extreme = r;
				}
				if (!extreme || count < 3) return;
				// Real folios are body-sized or smaller (never display chapter numbers) and sit inside the outer 15%.
				if (extreme.h > this.unit * 1.35) return;
				const midY = (extreme.t + extreme.b) / 2;
				if (toward === 1 ? midY >= folioBand : midY <= h - folioBand) return;
				const txt = shortRowText(this.codes, extreme.start, extreme.end);
				if (!txt || !FOLIO.test(txt)) return;
				// Reject if any other row overlaps vertically or sits closer than folioGap, and find the nearest X-overlapping row.
				let minXSep = Infinity;
				for (const r of rows) {
					if (r === extreme || r.margin) continue;
					const sep = toward === 1 ? r.t - extreme.b : extreme.t - r.b;
					if (sep < folioGap) return;
					if (xOverlap(extreme, r) > 0 && sep < minXSep) minXSep = sep;
				}
				// Guard against top/bottom Y-axis tick stacks (e.g. "100" above "80" at the same X) even when another column sits closer vertically.
				if (Number.isFinite(minXSep)) {
					for (const r of rows) {
						if (r === extreme || r.margin || xOverlap(extreme, r) <= 0 || r.r - r.l > this.unit * 5) continue;
						const sep = toward === 1 ? r.t - extreme.b : extreme.t - r.b;
						if (sep <= minXSep + this.unit) {
							const nTxt = shortRowText(this.codes, r.start, r.end);
							if (nTxt && NUM_TICK.test(nTxt)) return;
						}
					}
				}
				extreme.margin = true;
			};
			if (!topMarked) pickFolio(1);
			if (!botMarked) pickFolio(-1);
		}
	}

	/** XY-cut blocks stacked over each other form a column; a block spanning two side-by-side ones is its own. */
	private buildColumns() {
		const body: number[] = [];
		const rows = this.rows;
		for (let i = 0; i < rows.length; i++) if (!rows[i]!.ttb && !rows[i]!.margin) body.push(i);
		const blocks: number[][] = [];
		if (body.length > 0) {
			const byX = body.slice().sort((a, b) => rows[a]!.l - rows[b]!.l);
			const byY = body.slice().sort((a, b) => rows[a]!.t - rows[b]!.t);
			const tag = new Int32Array(rows.length);
			let tagGen = 0;
			const xMin = this.unit * 0.8;
			const yMin = this.unit * 0.5;
			const cutPresorted = (ids: number[], sx: number[], sy: number[], depth: number) => {
				const len = ids.length;
				if (len <= 1 || depth > 64) {
					if (len) blocks.push(ids);
					return;
				}
				// Try vertical gutter split (by row.l / row.r), then horizontal gap split (by row.t / row.b).
				let reach = -Infinity;
				let best = -1;
				let width = xMin;
				for (let k = 0; k < len; k++) {
					const r = rows[sx[k]!]!;
					if (k > 0 && r.l - reach > width) {
						width = r.l - reach;
						best = k;
					}
					if (r.r > reach) reach = r.r;
				}
				let splitX = true;
				if (best < 0) {
					splitX = false;
					reach = -Infinity;
					width = yMin;
					for (let k = 0; k < len; k++) {
						const r = rows[sy[k]!]!;
						if (k > 0 && r.t - reach > width) {
							width = r.t - reach;
							best = k;
						}
						if (r.b > reach) reach = r.b;
					}
				}
				if (best < 0) {
					blocks.push(ids);
					return;
				}
				const src = splitX ? sx : sy;
				const g = ++tagGen;
				for (let k = 0; k < best; k++) tag[src[k]!] = g;
				const leftIds: number[] = [];
				const rightIds: number[] = [];
				for (let k = 0; k < len; k++) {
					const id = ids[k]!;
					if (tag[id] === g) leftIds.push(id);
					else rightIds.push(id);
				}
				const leftX: number[] = splitX ? sx.slice(0, best) : [];
				const rightX: number[] = splitX ? sx.slice(best) : [];
				if (!splitX) {
					for (let k = 0; k < len; k++) {
						const id = sx[k]!;
						if (tag[id] === g) leftX.push(id);
						else rightX.push(id);
					}
				}
				const leftY: number[] = splitX ? [] : sy.slice(0, best);
				const rightY: number[] = splitX ? [] : sy.slice(best);
				if (splitX) {
					for (let k = 0; k < len; k++) {
						const id = sy[k]!;
						if (tag[id] === g) leftY.push(id);
						else rightY.push(id);
					}
				}
				cutPresorted(leftIds, leftX, leftY, depth + 1);
				cutPresorted(rightIds, rightX, rightY, depth + 1);
			};
			cutPresorted(body, byX, byY, 0);
		}
		const boxes = blocks.map((ids) => this.union(ids));
		const n = boxes.length;
		if (n === 1) {
			const g = boxes[0]!;
			const c = this.columns.push({ l: g.l, t: g.t, r: g.r, b: g.b, margin: false }) - 1;
			for (const id of blocks[0]!) rows[id]!.column = c;
		} else if (n > 1) {
			const same = (a: Box, b: Box) => {
				const minW = Math.min(a.r - a.l, b.r - b.l);
				return minW > 0 && xOverlap(a, b) >= 0.5 * minW;
			};
			const sideBySide = (a: Box, b: Box) => Math.min(a.b, b.b) - Math.max(a.t, b.t) > 0 && !same(a, b);
			const sameSpanWidth = (a: Box, b: Box) => {
				const maxW = Math.max(a.r - a.l, b.r - b.l);
				return maxW > 0 && xOverlap(a, b) >= 0.5 * maxW;
			};
			const nextPow2 = (k: number) => {
				let s = 1;
				while (s < k) s <<= 1;
				return s;
			};
			const lowerBound = (len: number, less: (i: number) => boolean) => {
				let lo = 0;
				let hi = len;
				while (lo < hi) {
					const mid = (lo + hi) >>> 1;
					if (less(mid)) lo = mid + 1;
					else hi = mid;
				}
				return lo;
			};
			const idxArr = () => Array.from({ length: n }, (_, i) => i);
			const xOrder = idxArr().sort((a, b) => boxes[a]!.l - boxes[b]!.l || boxes[a]!.t - boxes[b]!.t);
			const xRank = new Int32Array(n);
			for (let p = 0; p < n; p++) xRank[xOrder[p]!] = p;
			const yOrder = idxArr().sort((a, b) => boxes[a]!.t - boxes[b]!.t || boxes[a]!.l - boxes[b]!.l);
			const bOrder = idxArr().sort((a, b) => boxes[a]!.b - boxes[b]!.b);

			// Coordinate-compress all X endpoints into elementary intervals [xs[j], xs[j+1]) for O(log n) 2D overlap trees.
			const rawX = new Float64Array(n * 2);
			for (let i = 0; i < n; i++) {
				rawX[i * 2] = boxes[i]!.l;
				rawX[i * 2 + 1] = boxes[i]!.r;
			}
			rawX.sort();
			const xs: number[] = [rawX[0]!];
			for (let i = 1; i < rawX.length; i++) if (rawX[i]! !== rawX[i - 1]!) xs.push(rawX[i]!);
			const bLi = new Int32Array(n);
			const bRi = new Int32Array(n);
			for (let i = 0; i < n; i++) {
				bLi[i] = lowerBound(xs.length, (m) => xs[m]! < boxes[i]!.l);
				bRi[i] = lowerBound(xs.length, (m) => xs[m]! < boxes[i]!.r);
			}

			// A block spans multiple columns only when it overlaps two blocks that sit side by side vertically.
			// Sweep top-to-bottom in O(n log n) using a min-`r` segment tree over xRank with bOrder expiration.
			const Sn = nextPow2(n);
			const actMinR = new Float64Array(Sn * 2).fill(Infinity);
			const setActive = (rank: number, val: number) => {
				let u = Sn + rank;
				actMinR[u] = val;
				for (u >>= 1; u >= 1; u >>= 1) actMinR[u] = Math.min(actMinR[u << 1]!, actMinR[(u << 1) | 1]!);
			};
			const prevActiveR = (limitRank: number, maxR: number) => {
				for (let l = Sn, r = Sn + limitRank; l < r; l >>= 1, r >>= 1) {
					if (r & 1 && actMinR[--r]! <= maxR) {
						let u = r;
						while (u < Sn) u = actMinR[(u << 1) | 1]! <= maxR ? (u << 1) | 1 : u << 1;
						return u - Sn;
					}
				}
				return -1;
			};
			const nextActive = (startRank: number) => {
				if (startRank >= n) return -1;
				for (let l = Sn + startRank, r = Sn * 2; l < r; l >>= 1, r >>= 1) {
					if (l & 1) {
						if (actMinR[l]! < Infinity) {
							let u = l;
							while (u < Sn) u = actMinR[u << 1]! < Infinity ? u << 1 : (u << 1) | 1;
							return u - Sn;
						}
						l++;
					}
				}
				return -1;
			};

			const sbsSeen = new Set<string>();
			const sbsPairs: [Box, Box][] = [];
			const addSbs = (a: Box, b: Box) => {
				const [left, right] = a.l <= b.l ? [a, b] : [b, a];
				const key = `${left.l},${left.r},${right.l},${right.r}`;
				if (sbsSeen.has(key)) return;
				sbsSeen.add(key);
				sbsPairs.push([left, right]);
			};
			let bp = 0;
			for (let p = 0; p < n; p++) {
				const idx = yOrder[p]!;
				const cur = boxes[idx]!;
				if (!(cur.b > cur.t && cur.r > cur.l)) continue;
				while (bp < n && boxes[bOrder[bp]!]!.b <= cur.t) {
					const bi = bOrder[bp++]!;
					if (actMinR[Sn + xRank[bi]!]! < Infinity) setActive(xRank[bi]!, Infinity);
				}
				const rank = xRank[idx]!;
				const dL = prevActiveR(rank, cur.l);
				if (dL >= 0) addSbs(boxes[xOrder[dL]!]!, cur);
				for (let k = prevActiveR(rank, Number.MAX_VALUE), steps = 0; k > dL && steps < 8; k = prevActiveR(k, Number.MAX_VALUE), steps++) {
					const other = boxes[xOrder[k]!]!;
					if (!same(other, cur)) addSbs(other, cur);
				}
				const firstGE = lowerBound(n, (m) => boxes[xOrder[m]!]!.l < cur.r);
				const dR = nextActive(firstGE);
				if (dR >= 0) addSbs(cur, boxes[xOrder[dR]!]!);
				for (let k = nextActive(rank + 1), steps = 0; k >= 0 && k < firstGE && steps < 8; k = nextActive(k + 1), steps++) {
					const other = boxes[xOrder[k]!]!;
					if (!same(other, cur)) addSbs(cur, other);
				}
				setActive(rank, cur.r);
			}

			// For any side-by-side pair (b, c) with b.l <= c.l and !same(b, c), positive-width `a` satisfies
			// `same(a, b) && same(a, c)` iff (a.l <= mid(b) || mid(a) <= b.r) && (a.r >= mid(c) || mid(a) >= c.l).
			// Each of the 4 clauses is a 2D dominance query solved in O((n + m) log n) via delete-on-hit max-segtree.
			const spans = new Uint8Array(n);
			if (sbsPairs.length > 0) {
				const xsA = new Float64Array(n);
				const ysA = new Float64Array(n);
				const markDom = (xOf: (a: Box) => number, yOf: (a: Box) => number, qx: (b: Box, c: Box) => number, qy: (b: Box, c: Box) => number) => {
					const items: number[] = [];
					for (let i = 0; i < n; i++) {
						if (!spans[i] && boxes[i]!.r > boxes[i]!.l) {
							items.push(i);
							xsA[i] = xOf(boxes[i]!);
							ysA[i] = yOf(boxes[i]!);
						}
					}
					const m = items.length;
					if (m === 0) return;
					items.sort((a, b) => xsA[a]! - xsA[b]!);
					const Sm = nextPow2(m);
					const tree = new Float64Array(Sm * 2).fill(-Infinity);
					for (let k = 0; k < m; k++) tree[Sm + k] = ysA[items[k]!]!;
					for (let u = Sm - 1; u >= 1; u--) tree[u] = Math.max(tree[u << 1]!, tree[(u << 1) | 1]!);
					const pop = (root: number, minY: number) => {
						let u = root;
						while (u < Sm) u = tree[u << 1]! >= minY ? u << 1 : (u << 1) | 1;
						spans[items[u - Sm]!] = 1;
						tree[u] = -Infinity;
						for (u >>= 1; u >= 1; u >>= 1) tree[u] = Math.max(tree[u << 1]!, tree[(u << 1) | 1]!);
					};
					for (let s = 0; s < sbsPairs.length; s++) {
						const [b, c] = sbsPairs[s]!;
						const X = qx(b, c);
						const Y = qy(b, c);
						const hi = lowerBound(m, (k) => xsA[items[k]!]! <= X);
						for (let l = Sm, r = Sm + hi; l < r; l >>= 1, r >>= 1) {
							if (l & 1) {
								while (tree[l]! >= Y) pop(l, Y);
								l++;
							}
							if (r & 1) {
								--r;
								while (tree[r]! >= Y) pop(r, Y);
							}
						}
					}
				};
				const midX = (a: Box) => (a.l + a.r) * 0.5;
				markDom((a) => a.l, (a) => a.r, (b) => midX(b), (_, c) => midX(c));
				markDom((a) => a.l, midX, (b) => midX(b), (_, c) => c.l);
				markDom(midX, (a) => a.r, (b) => b.r, (_, c) => midX(c));
				markDom(midX, midX, (b) => b.r, (_, c) => c.l);
			}

			// Interval segment trees over elementary X intervals [xs[j], xs[j+1]) for O(log n) 2D collision checks:
			// `future` tracks min `t` of unassigned blocks; `assigned`/`curTTree` track top-2 distinct column `b` values.
			const Sx = nextPow2(Math.max(1, xs.length - 1));
			const forRange = (li: number, ri: number, onCanon: (u: number) => void, onAnc?: (u: number) => void) => {
				if (li >= ri) return;
				const L = Sx + li;
				const R = Sx + ri;
				for (let l = L, r = R; l < r; l >>= 1, r >>= 1) {
					if (l & 1) onCanon(l++);
					if (r & 1) onCanon(--r);
				}
				if (onAnc) {
					for (let u = L >> 1; u >= 1; u >>= 1) onAnc(u);
					for (let u = (R - 1) >> 1; u >= 1; u >>= 1) onAnc(u);
				}
			};
			const futLists: (number[] | undefined)[] = new Array(Sx * 2);
			const futHead = new Int32Array(Sx * 2);
			const futEx = new Float64Array(Sx * 2).fill(Infinity);
			const futSub = new Float64Array(Sx * 2).fill(Infinity);
			const pullFut = (u: number) => {
				futSub[u] = u >= Sx ? futEx[u]! : Math.min(futEx[u]!, futSub[u << 1]!, futSub[(u << 1) | 1]!);
			};
			for (let p = 0; p < n; p++) {
				const idx = yOrder[p]!;
				const bi = boxes[idx]!;
				if (bi.b > bi.t && bi.r > bi.l) forRange(bLi[idx]!, bRi[idx]!, (u) => (futLists[u] ??= []).push(p));
			}
			for (let u = Sx * 2 - 1; u >= 1; u--) {
				const list = futLists[u];
				if (list) futEx[u] = boxes[yOrder[list[0]!]!]!.t;
				pullFut(u);
			}
			const popFuture = (idx: number, p: number) =>
				forRange(
					bLi[idx]!,
					bRi[idx]!,
					(u) => {
						const list = futLists[u];
						if (!list || futHead[u]! >= list.length || list[futHead[u]!] !== p) return;
						const h = ++futHead[u]!;
						futEx[u] = h < list.length ? boxes[yOrder[list[h]!]!]!.t : Infinity;
						pullFut(u);
					},
					pullFut,
				);
			const minFutureT = (li: number, ri: number) => {
				let ans = Infinity;
				forRange(li, ri, (u) => (ans = Math.min(ans, futSub[u]!)), (u) => (ans = Math.min(ans, futEx[u]!)));
				return ans;
			};

			const makeMaxBTree = () => {
				const sz = Sx * 2;
				const exB = new Float64Array(sz * 2).fill(-Infinity);
				const exI = new Int32Array(sz * 2).fill(-1);
				const subB = new Float64Array(sz * 2).fill(-Infinity);
				const subI = new Int32Array(sz * 2).fill(-1);
				const stamp = new Int32Array(sz);
				let gen = 1;
				const touch = (u: number) => {
					if (stamp[u] === gen) return;
					stamp[u] = gen;
					const k = u << 1;
					exB[k] = exB[k + 1] = subB[k] = subB[k + 1] = -Infinity;
					exI[k] = exI[k + 1] = subI[k] = subI[k + 1] = -1;
				};
				const addTop2 = (B: Float64Array, I: Int32Array, u: number, val: number, id: number) => {
					if (id < 0) return;
					const k = u << 1;
					if (I[k] === id) {
						if (val > B[k]!) B[k] = val;
					} else if (val > B[k]!) {
						B[k + 1] = B[k]!;
						I[k + 1] = I[k]!;
						B[k] = val;
						I[k] = id;
					} else if (val > B[k + 1]!) {
						B[k + 1] = val;
						I[k + 1] = id;
					}
				};
				const pull = (u: number) => {
					touch(u);
					const k = u << 1;
					subB[k] = exB[k]!;
					subI[k] = exI[k]!;
					subB[k + 1] = exB[k + 1]!;
					subI[k + 1] = exI[k + 1]!;
					if (u < Sx) {
						for (let c = u << 1; c <= ((u << 1) | 1); c++) {
							if (stamp[c] !== gen) continue;
							const ck = c << 1;
							addTop2(subB, subI, u, subB[ck]!, subI[ck]!);
							addTop2(subB, subI, u, subB[ck + 1]!, subI[ck + 1]!);
						}
					}
				};
				const pick = (B: Float64Array, I: Int32Array, u: number, ex: number) =>
					stamp[u] !== gen ? -Infinity : I[u << 1] !== ex ? B[u << 1]! : B[(u << 1) | 1]!;
				return {
					clear: () => gen++,
					insert: (li: number, ri: number, b: number, id: number) =>
						forRange(li, ri, (u) => (touch(u), addTop2(exB, exI, u, b, id), pull(u)), pull),
					maxOther: (li: number, ri: number, ex: number) => {
						let ans = -Infinity;
						forRange(li, ri, (u) => (ans = Math.max(ans, pick(subB, subI, u, ex))), (u) => (ans = Math.max(ans, pick(exB, exI, u, ex))));
						return ans;
					},
				};
			};
			const assigned = makeMaxBTree();
			const curTTree = makeMaxBTree();

			// Maintain currently-open non-overlapping columns sorted by `l` in a simple treap (O(log C) range query/replace,
			// avoiding O(C) `open.splice()` shifts on wide multi-column layouts).
			// Pool capacity allows multiple re-insertions of kept boundary nodes across n steps (grows dynamically if needed).
			let openCap = Math.max(16, n * 4 + 8);
			let openL = new Int32Array(openCap);
			let openR = new Int32Array(openCap);
			let openPrio = new Uint32Array(openCap);
			let openVal = new Int32Array(openCap);
			let openRoot = 0;
			let openPool = 0;
			let rngState = 0x9e3779b9;
			const allocOpen = (c: number) => {
				const u = ++openPool;
				if (u >= openCap) {
					openCap *= 2;
					const growI = (a: Int32Array) => {
						const b = new Int32Array(openCap);
						b.set(a);
						return b;
					};
					openL = growI(openL);
					openR = growI(openR);
					openVal = growI(openVal);
					const nextP = new Uint32Array(openCap);
					nextP.set(openPrio);
					openPrio = nextP;
				}
				openVal[u] = c;
				openL[u] = 0;
				openR[u] = 0;
				rngState ^= rngState << 13;
				rngState ^= rngState >>> 17;
				rngState ^= rngState << 5;
				openPrio[u] = rngState >>> 0;
				return u;
			};
			const mergeTreap = (a: number, b: number): number => {
				if (!a) return b;
				if (!b) return a;
				if (openPrio[a]! > openPrio[b]!) {
					openR[a] = mergeTreap(openR[a]!, b);
					return a;
				}
				openL[b] = mergeTreap(a, openL[b]!);
				return b;
			};
			const splitByRightLE = (u: number, x: number): [number, number] => {
				if (!u) return [0, 0];
				if (cols[openVal[u]!]!.r <= x) {
					const [a, b] = splitByRightLE(openR[u]!, x);
					openR[u] = a;
					return [u, b];
				}
				const [a, b] = splitByRightLE(openL[u]!, x);
				openL[u] = b;
				return [a, u];
			};
			const splitByLeftLT = (u: number, x: number): [number, number] => {
				if (!u) return [0, 0];
				if (cols[openVal[u]!]!.l < x) {
					const [a, b] = splitByLeftLT(openR[u]!, x);
					openR[u] = a;
					return [u, b];
				}
				const [a, b] = splitByLeftLT(openL[u]!, x);
				openL[u] = b;
				return [a, u];
			};
			const collectTreap = (u: number, out: number[]) => {
				if (!u) return;
				collectTreap(openL[u]!, out);
				out.push(openVal[u]!);
				collectTreap(openR[u]!, out);
			};

			// Top-down assignment: stack each block onto the closest compatible open column above it,
			// refusing merges whose combined box would swallow another column or an intervening future block.
			const cols: { l: number; t: number; r: number; b: number; li: number; ri: number; span: number }[] = [];
			const blockCol = new Int32Array(n).fill(-1);
			let curT = -Infinity;
			const sameTCols: number[] = [];
			const sameTMark = new Int32Array(n);
			let sameTGen = 1;
			const hasOtherCol = (li: number, ri: number, minB: number, mb: number, excludeCol: number) =>
				li < ri && (assigned.maxOther(li, ri, excludeCol) > minB || (mb > curT && curTTree.maxOther(li, ri, excludeCol) > minB));
			const candCols: number[] = [];
			const keptCols: number[] = [];

			for (let p = 0; p < n; p++) {
				const i = yOrder[p]!;
				const bi = boxes[i]!;
				const biLi = bLi[i]!;
				const biRi = bRi[i]!;
				const sp = spans[i]!;
				if (bi.t > curT) {
					for (let k = 0; k < sameTCols.length; k++) {
						const c = sameTCols[k]!;
						assigned.insert(cols[c]!.li, cols[c]!.ri, cols[c]!.b, c);
					}
					sameTCols.length = 0;
					sameTGen++;
					curTTree.clear();
					curT = bi.t;
				}
				if (bi.b > bi.t && bi.r > bi.l) popFuture(i, p);

				const [leftTree, geTree] = splitByRightLE(openRoot, bi.l);
				const [midTree, rightTree] = splitByLeftLT(geTree, bi.r);
				candCols.length = 0;
				collectTreap(midTree, candCols);

				let best = -1;
				let bestGap = Infinity;
				if (bi.b > bi.t || candCols.length <= 2) {
					for (let oi = 0; oi < candCols.length; oi++) {
						const c = candCols[oi]!;
						const col = cols[c]!;
						if (col.span !== sp || !same(col, bi) || (sp && !sameSpanWidth(col, bi)) || sideBySide(col, bi)) continue;
						const mlLi = Math.min(col.li, biLi);
						const mrRi = Math.max(col.ri, biRi);
						const mb = Math.max(col.b, bi.b);
						const bridgeT = Math.min(col.b, bi.t);
						if (minFutureT(mlLi, mrRi) < mb) continue;
						if (hasOtherCol(col.li, col.ri, bridgeT, mb, c)) continue;
						if (mlLi < col.li && hasOtherCol(mlLi, col.li, col.t, mb, c)) continue;
						if (mrRi > col.ri && hasOtherCol(col.ri, mrRi, col.t, mb, c)) continue;
						const gap = Math.max(0, bi.t - col.b);
						if (gap < bestGap) {
							bestGap = gap;
							best = c;
						}
					}
				}
				if (best < 0) {
					best = cols.push({ l: bi.l, t: bi.t, r: bi.r, b: bi.b, li: biLi, ri: biRi, span: sp }) - 1;
					if (bi.b > bi.t) {
						keptCols.length = 0;
						for (let oi = 0; oi < candCols.length; oi++) {
							const c = candCols[oi]!;
							if (!(bi.r > cols[c]!.l && bi.l < cols[c]!.r)) keptCols.push(c);
						}
						keptCols.splice(lowerBound(keptCols.length, (k) => cols[keptCols[k]!]!.l < bi.l), 0, best);
						let rebuilt = 0;
						for (let k = 0; k < keptCols.length; k++) rebuilt = mergeTreap(rebuilt, allocOpen(keptCols[k]!));
						openRoot = mergeTreap(mergeTreap(leftTree, rebuilt), rightTree);
					} else if (candCols.length === 0) {
						openRoot = mergeTreap(mergeTreap(leftTree, allocOpen(best)), rightTree);
					} else {
						openRoot = mergeTreap(mergeTreap(leftTree, midTree), rightTree);
					}
				} else {
					const col = cols[best]!;
					const widened = bi.l < col.l || bi.r > col.r;
					col.l = Math.min(col.l, bi.l);
					col.t = Math.min(col.t, bi.t);
					col.r = Math.max(col.r, bi.r);
					col.b = Math.max(col.b, bi.b);
					col.li = Math.min(col.li, biLi);
					col.ri = Math.max(col.ri, biRi);
					if (bi.b > bi.t || widened) {
						const [wLeft, extraL] = splitByRightLE(leftTree, col.l);
						const [extraR, wRight] = splitByLeftLT(rightTree, col.r);
						keptCols.length = 0;
						collectTreap(extraL, keptCols);
						for (let oi = 0; oi < candCols.length; oi++) keptCols.push(candCols[oi]!);
						collectTreap(extraR, keptCols);
						let write = 0;
						for (let oi = 0; oi < keptCols.length; oi++) {
							const c = keptCols[oi]!;
							if (c === best || !(col.r > cols[c]!.l && col.l < cols[c]!.r)) keptCols[write++] = c;
						}
						keptCols.length = write;
						if (keptCols.length > 1) keptCols.sort((a, b) => cols[a]!.l - cols[b]!.l);
						let rebuilt = 0;
						for (let k = 0; k < keptCols.length; k++) rebuilt = mergeTreap(rebuilt, allocOpen(keptCols[k]!));
						openRoot = mergeTreap(mergeTreap(wLeft, rebuilt), wRight);
					} else {
						openRoot = mergeTreap(mergeTreap(leftTree, midTree), rightTree);
					}
				}
				const finalCol = cols[best]!;
				if (finalCol.t < curT) {
					assigned.insert(finalCol.li, finalCol.ri, finalCol.b, best);
				} else {
					curTTree.insert(finalCol.li, finalCol.ri, finalCol.b, best);
					if (sameTMark[best] !== sameTGen) {
						sameTMark[best] = sameTGen;
						sameTCols.push(best);
					}
				}
				blockCol[i] = best;
			}

			// Emit columns in block order (matching previous reading-order numbering) and assign rows.
			const colOf = new Map<number, number>();
			for (let i = 0; i < n; i++) {
				const group = blockCol[i]!;
				let c = colOf.get(group);
				if (c === undefined) {
					const g = cols[group]!;
					c = this.columns.push({ l: g.l, t: g.t, r: g.r, b: g.b, margin: false }) - 1;
					colOf.set(group, c);
				}
				for (const id of blocks[i]!) rows[id]!.column = c;
			}
		}
		for (let i = 0; i < rows.length; i++) {
			const r = rows[i]!;
			if (r.column >= 0) continue;
			const prev = rows[i - 1];
			if (r.ttb && prev?.ttb && prev.column >= 0 && r.r <= prev.l + r.h && prev.l - r.r < r.h * 2) {
				r.column = prev.column;
				const col = this.columns[r.column]!;
				col.l = Math.min(col.l, r.l);
				col.t = Math.min(col.t, r.t);
				col.b = Math.max(col.b, r.b);
				continue;
			}
			r.column = this.columns.push({ l: r.l, t: r.t, r: r.r, b: r.b, margin: r.margin }) - 1;
		}
	}

	private union(ids: number[]): Box {
		const box = { l: Infinity, t: Infinity, r: -Infinity, b: -Infinity };
		for (const id of ids) {
			const r = this.rows[id]!;
			box.l = Math.min(box.l, r.l);
			box.t = Math.min(box.t, r.t);
			box.r = Math.max(box.r, r.r);
			box.b = Math.max(box.b, r.b);
		}
		return box;
	}

	/** Paragraphs from line geometry (gaps, indents, short lines, size changes), never across columns. */
	private buildParagraphs() {
		const { rows } = this;
		const colCount = this.columns.length;
		// Bucket rows by column in a single O(R) pass instead of O(C * R) repeated filters.
		const colRows: Row[][] = Array.from({ length: colCount }, () => []);
		for (let i = 0; i < rows.length; i++) {
			const r = rows[i]!;
			if (!r.ttb && r.column >= 0) colRows[r.column]!.push(r);
		}
		const stats: { left: number; right: number; pitch: number; justified: boolean }[] = new Array(colCount);
		const fullTol = this.unit * 1.5;
		for (let c = 0; c < colCount; c++) {
			const own = colRows[c]!;
			const len = own.length;
			if (len === 0) {
				stats[c] = { left: 0, right: 0, pitch: 0, justified: false };
				continue;
			}
			if (len === 1) {
				const r0 = own[0]!;
				stats[c] = { left: r0.l, right: r0.r, pitch: 0, justified: false };
				continue;
			}
			const pitches: number[] = [];
			const ls = new Float64Array(len);
			const rs = new Float64Array(len);
			let prevT = own[0]!.t;
			ls[0] = own[0]!.l;
			rs[0] = own[0]!.r;
			for (let k = 1; k < len; k++) {
				const r = own[k]!;
				if (r.t > prevT) pitches.push(r.t - prevT);
				prevT = r.t;
				ls[k] = r.l;
				rs[k] = r.r;
			}
			ls.sort();
			rs.sort();
			const left = ls[Math.min(len - 1, Math.floor(0.2 * len))]!;
			const right = rs[Math.min(len - 1, Math.floor(0.8 * len))]!;
			let full = 0;
			if (len >= 3) {
				for (let k = 0; k < len; k++) {
					if (right - own[k]!.r < fullTol) full++;
				}
			}
			stats[c] = { left, right, pitch: pitches.length >= 3 ? median(pitches) : 0, justified: len >= 3 && full >= len * 0.6 };
		}
		let first = 0;
		for (let k = 0; k < rows.length; k++) {
			const B = rows[k]!;
			if (k > 0 && !this.breaks(rows[k - 1]!, B, rows[first]!, stats[B.column]!)) continue;
			if (k > 0) this.closePara(first, k - 1);
			first = k;
		}
		if (rows.length) this.closePara(first, rows.length - 1);
	}

	private closePara(first: number, last: number) {
		const index = this.paras.length;
		this.paras.push({ start: this.rows[first]!.start, end: this.rows[last]!.end, first, last, margin: this.rows[first]!.margin });
		for (let k = first; k <= last; k++) this.rows[k]!.para = index;
	}

	private breaks(A: Row, B: Row, first: Row, col: { left: number; right: number; pitch: number; justified: boolean }) {
		if (A.column !== B.column) return true;
		if (A.ttb || B.ttb) return A.ttb !== B.ttb;
		if (B.t < A.t + 0.3 * A.h) return true;
		const h = Math.max(A.h, B.h);
		if (Math.abs(A.h - B.h) > 0.18 * h) return true;
		if (col.pitch ? B.t - A.t > col.pitch * 1.45 && B.t - A.b > 0.3 * h : B.t - A.b > 0.8 * h) return true;
		const indent = B.l - col.left;
		if (indent > 0.8 * h && indent < 8 * h && A.l - col.left < 0.5 * h) return true;
		if (A !== first && A.l - col.left > 0.8 * h && indent < 0.3 * h && first.l - col.left < 0.3 * h) return true;
		// a much shorter line before a capital is a heading
		const room = col.right - A.r;
		if (room > (col.justified ? 1.5 * h : 0.15 * (col.right - col.left)) && !this.hyphenEnd(A)) {
			const next = this.firstLetter(B);
			if (TERMINAL.test(this.slice(Math.max(A.start, A.end - 4), A.end))) return !(next && /\p{Ll}/u.test(next));
			const heading = room > (col.justified ? 0.3 : 0.5) * (col.right - col.left);
			if (heading && next && /\p{Lu}/u.test(next)) return true;
		}
		return false;
	}

	private lastGlyph(r: { start: number; end: number }) {
		for (let i = r.end - 1; i >= r.start; i--) if (this.hasBox(i) || this.codes[i] === 0x02) return i;
		return -1;
	}

	private hyphenEnd(r: Row) {
		const i = this.lastGlyph(r);
		return i >= 0 && (this.codes[i] === 0x02 || HYPHENS.has(this.codes[i]!));
	}

	private firstLetter(r: Row) {
		for (let i = r.start; i < r.end; i++) {
			const ch = String.fromCodePoint(this.codes[i]!);
			if (/\p{L}|\p{N}/u.test(ch)) return ch;
			if (this.hasBox(i) && !/[\s"'“‘(\[]/u.test(ch)) return null;
		}
		return null;
	}

	private slice(a: number, z: number) {
		let s = "";
		for (let i = a; i < z; i++) s += String.fromCodePoint(this.codes[i] || 0x20);
		return s;
	}

	private rowAt(index: number) {
		for (let i = Math.min(index, this.codes.length - 1), n = 0; i >= 0 && n < 4; i--, n++) {
			const li = this.lineAt(i);
			if (li >= 0) return this.rowOfLine[li]!;
		}
		return -1;
	}

	/** line containing char i, or -1 (binary search: lines are in char order) */
	private lineAt(i: number) {
		const { lines } = this;
		let lo = 0;
		let hi = lines.length - 1;
		while (lo <= hi) {
			const mid = (lo + hi) >> 1;
			const L = lines[mid]!;
			if (i < L.start) hi = mid - 1;
			else if (i >= L.end) lo = mid + 1;
			else return mid;
		}
		return -1;
	}

	private paraAt(index: number) {
		const r = this.rowAt(index);
		return r < 0 ? -1 : this.rows[r]!.para;
	}

	/** column of line `li` (-1 if unknown) */
	lineColumn(li: number) {
		const r = this.rowOfLine[li] ?? -1;
		return r < 0 ? -1 : this.rows[r]!.column;
	}

	columnAt(index: number) {
		const r = this.rowAt(index);
		return r < 0 ? -1 : this.rows[r]!.column;
	}

	isMarginLine(li: number) {
		const r = this.rowOfLine[li] ?? -1;
		return r >= 0 && this.rows[r]!.margin;
	}

	isMargin(index: number) {
		const r = this.rowAt(index);
		return r >= 0 && this.rows[r]!.margin;
	}

	/** Char ranges of header/footer rows, each including its line break. */
	marginSpans(): [number, number][] {
		const out: [number, number][] = [];
		for (let k = 0; k < this.rows.length; k++) {
			const r = this.rows[k]!;
			if (!r.margin) continue;
			const next = this.rows[k + 1];
			out.push([r.start, next ? next.start : this.codes.length]);
		}
		return out;
	}

	/** Is (x, y) inside column `c`'s box, with `pad` line heights of slack? */
	inColumn(c: number, x: number, y: number, pad = 0.25) {
		const col = this.columns[c];
		if (!col) return false;
		const p = this.unit * pad;
		return x >= col.l - p && x <= col.r + p && y >= col.t - p && y <= col.b + p;
	}

	/** A paragraph as one string for the segmenters, with hyphenated line breaks joined. */
	private flow(p: number): Flow {
		const hit = this.flows.get(p);
		if (hit) return hit;
		const para = this.paras[p]!;
		const { codes } = this;
		let text = "";
		const map: number[] = [];
		const push = (s: string, i: number) => {
			text += s;
			for (let k = 0; k < s.length; k++) map.push(i);
		};
		let joinNext = false;
		for (let k = para.first; k <= para.last; k++) {
			const row = this.rows[k]!;
			if (k > para.first) {
				const prev = text.codePointAt(text.length - 1) ?? 0x20;
				const next = this.firstChar(row);
				const cjk = CJK.test(String.fromCodePoint(prev)) && CJK.test(next);
				if (!joinNext && !cjk && !/\s/u.test(String.fromCodePoint(prev))) push(" ", row.start);
			}
			joinNext = false;
			const last = this.lastGlyph(row);
			for (let i = row.start; i < row.end; i++) {
				const c = codes[i]!;
				if (c === 0x0d || c === 0x0a) continue;
				if (c === 0x02) {
					joinNext = true;
					continue;
				}
				if (i === last && k < para.last && HYPHENS.has(c) && this.joinsAcross(i, this.rows[k + 1]!)) {
					joinNext = true;
					continue;
				}
				push(c === 0 ? " " : String.fromCodePoint(c), i);
			}
		}
		const flow = { text, map };
		this.flows.set(p, flow);
		return flow;
	}

	private firstChar(r: Row) {
		for (let i = r.start; i < r.end; i++) if (this.hasBox(i)) return String.fromCodePoint(this.codes[i]!);
		return " ";
	}

	/** "approa-⏎ches": a letter before the hyphen, a lowercase letter after the break. */
	private joinsAcross(i: number, next: Row) {
		const before = String.fromCodePoint(this.codes[i - 1] ?? 0x20);
		return /\p{L}/u.test(before) && /\p{Ll}/u.test(this.firstChar(next));
	}

	private segments(p: number, granularity: "word" | "sentence"): Seg[] {
		const cache = granularity === "word" ? this.words : this.sentences;
		const hit = cache.get(p);
		if (hit) return hit;
		const { text, map } = this.flow(p);
		const raw: { from: number; to: number; word: boolean }[] = [];
		const seg = segmenter(granularity);
		if (seg) {
			for (const s of seg.segment(text)) raw.push({ from: s.index, to: s.index + s.segment.length, word: !!s.isWordLike });
		} else if (granularity === "word") {
			const re = /\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|[\p{L}\p{N}\p{M}_'’]+|\s+|./gsu;
			for (let m = re.exec(text); m; m = re.exec(text)) raw.push({ from: m.index, to: m.index + m[0].length, word: WORD_CHAR.test(m[0]) });
		} else {
			const re = /[^.!?。！？]*(?:[.!?。！？]+["'”’)\]]*\s*|$)/gu;
			for (let m = re.exec(text); m && m[0]; m = re.exec(text)) raw.push({ from: m.index, to: m.index + m[0].length, word: false });
		}
		const spans = granularity === "sentence" ? fixSentences(text, raw) : raw;
		const out: Seg[] = [];
		for (const s of spans) {
			let from = s.from;
			let to = s.to;
			if (granularity === "sentence") {
				while (from < to && /\s/u.test(text[from]!)) from++;
				while (to > from && /\s/u.test(text[to - 1]!)) to--;
			}
			if (to <= from) continue;
			out.push({ start: map[from]!, end: map[to - 1]! + 1, word: s.word });
		}
		cache.set(p, out);
		return out;
	}

	/** Word at caret `index`, else the word just before it, else the space/punctuation run there. */
	word(index: number): [number, number] {
		const hit = (i: number) => {
			const p = this.paraAt(i);
			if (p < 0) return null;
			return this.segments(p, "word").find((s) => i >= s.start && i < s.end) ?? null;
		};
		const at = index < this.codes.length ? hit(index) : null;
		if (at?.word) return [at.start, at.end];
		const before = index > 0 ? hit(index - 1) : null;
		if (before?.word) return [before.start, before.end];
		if (at) return [at.start, at.end];
		return [index, Math.min(index + 1, this.codes.length)];
	}

	sentence(index: number): SentenceRange {
		const p = this.paraAt(index) >= 0 ? this.paraAt(index) : this.paraAt(index - 1);
		if (p < 0) return { start: index, end: index, openStart: false, openEnd: false };
		const segs = this.segments(p, "sentence");
		const s =
			segs.find((s) => index >= s.start && index < s.end) ??
			segs.find((s) => index - 1 >= s.start && index - 1 < s.end) ??
			segs.find((s) => s.start >= index) ??
			segs[segs.length - 1];
		if (!s) return { start: index, end: index, openStart: false, openEnd: false };
		const body = this.bodyParas();
		const isFirst = s === segs[0] && p === body[0];
		const isLast = s === segs[segs.length - 1] && p === body[body.length - 1];
		const text = this.slice(s.start, s.end);
		return {
			start: s.start,
			end: s.end,
			openStart: isFirst && /^[^\p{L}]*\p{Ll}/u.test(text),
			openEnd: isLast && !TERMINAL.test(text),
		};
	}

	paragraph(index: number): [number, number] {
		const p = this.paraAt(index) >= 0 ? this.paraAt(index) : this.paraAt(index - 1);
		if (p < 0) return [index, index];
		const para = this.paras[p]!;
		let a = para.start;
		let z = para.end;
		while (a < z && !this.hasBox(a)) a++;
		while (z > a && !this.hasBox(z - 1) && this.codes[z - 1] !== 0x02) z--;
		return [a, z];
	}

	/** First / last body sentence (sentences that cross a page break). */
	edgeSentence(which: "first" | "last"): SentenceRange | null {
		const body = this.bodyParas();
		const p = which === "first" ? body[0] : body[body.length - 1];
		if (p === undefined) return null;
		const segs = this.segments(p, "sentence");
		const s = which === "first" ? segs[0] : segs[segs.length - 1];
		return s ? this.sentence(which === "first" ? s.start : s.end - 1) : null;
	}

	private bodyParas() {
		const out: number[] = [];
		for (let p = 0; p < this.paras.length; p++) if (!this.paras[p]!.margin) out.push(p);
		return out;
	}

	/** Paragraph char ranges (tests, debugging). */
	paragraphs(): [number, number][] {
		return this.paras.map((p) => this.paragraph(p.start));
	}
}

type Span = { from: number; to: number; word: boolean };

const isWsUnit = (c: number) =>
	c === 0x20 ||
	(c >= 0x09 && c <= 0x0d) ||
	c === 0xa0 ||
	c === 0xfeff ||
	(c >= 0x2000 && c <= 0x200a) ||
	c === 0x2028 ||
	c === 0x2029 ||
	c === 0x202f ||
	c === 0x205f ||
	c === 0x3000 ||
	c === 0x1680;

const LOWER_WORD_START = /^\p{Ll}+(?=[\s,;:]|$)/u;
const PERIOD_END = /\.["'”’)\]]*$/u;
const LEAD_PUNCT = /^[("'“‘[]+/u;
const TRAIL_PUNCT = /["'”’)\]]+$/u;
const MULTI_INITIAL = /^(?:\p{L}\.){2,}$/u;
const SINGLE_INITIAL = /^\p{Lu}\.$/u;
const INITIAL_OPT_COMMA = /^\p{Lu}\.,?$/u;
const TITLE_WORD = /^\p{Lu}\p{Ll}/u;
const UPPER_START = /^\p{Lu}/u;

/** Unicode sentence breaks, repaired for scholarly prose. */
function fixSentences(text: string, raw: Span[]) {
	const merged: Span[] = [];
	for (const s of raw) {
		const prev = merged[merged.length - 1];
		if (prev && joinsSentenceRange(text, prev.from, prev.to, s.from, s.to)) prev.to = s.to;
		else merged.push({ ...s });
	}
	const out: Span[] = [];
	for (const s of merged.flatMap((s) => splitMissed(text, s))) {
		const prev = out[out.length - 1];
		// "growth. [12] Next": the citation belongs to the sentence before it
		const m = prev ? CITATION.exec(text.slice(s.from, s.to)) : null;
		if (prev && m) {
			let restStart = s.from + m[0].length;
			while (restStart < s.to && isWsUnit(text.charCodeAt(restStart))) restStart++;
			if (restStart >= s.to || UPPER_START.test(text.slice(restStart, Math.min(s.to, restStart + 4)))) {
				prev.to = s.from + m[0].length;
				if (restStart < s.to) out.push({ from: prev.to, to: s.to, word: false });
				continue;
			}
		}
		out.push(s);
	}
	return out;
}

/** Breaks the segmenter misses: "before.[12] Later", "chase). c-Myc", "process. p53". */
function splitMissed(text: string, s: Span): Span[] {
	const re = /\p{L}[.!?]["'”’)]*(?:\[[\d\s,;–—-]+\]|\d{1,3}(?:[,–-]\d{1,3})*)\s+(?=\p{Lu})|[.!?]["'”’)\]]*\s+(?=\p{Ll}[\p{L}\d-]*[\p{Lu}\d])/gu;
	const body = text.slice(s.from, s.to);
	const out: Span[] = [];
	let from = s.from;
	for (let m = re.exec(body); m; m = re.exec(body)) {
		const cut = s.from + m.index + m[0].length;
		const stop = s.from + m.index + m[0].search(/[.!?]/) + 1;
		if (joinsSentenceRange(text, from, stop, cut, s.to)) continue;
		out.push({ from, to: cut, word: false });
		from = cut;
	}
	out.push({ from, to: s.to, word: s.word });
	return out;
}

const isTrailClose = (c: number) =>
	isWsUnit(c) || c === 0x22 || c === 0x27 || c === 0x201d || c === 0x2019 || c === 0x00bb || c === 0x29 || c === 0x5d;
const isTerminalChar = (c: number) =>
	c === 0x2e || c === 0x21 || c === 0x3f || c === 0x2026 || c === 0x203d || c === 0x3002 || c === 0xff01 || c === 0xff1f;

/** Checks whether `[pFrom, pTo)` and `[nFrom, nTo)` belong to the same sentence in O(1) slice length (last 2 words of prev, first word of next). */
function joinsSentenceRange(text: string, pFrom: number, pTo: number, nFrom: number, nTo: number): boolean {
	let pe = pTo;
	while (pe > pFrom && isWsUnit(text.charCodeAt(pe - 1))) pe--;
	let ns = nFrom;
	while (ns < nTo && isWsUnit(text.charCodeAt(ns))) ns++;
	if (pe <= pFrom || ns >= nTo) return true;

	// Exact equivalent of `TERMINAL.test(p)` without slicing `p`: skip trailing `[\s"'”’»)\]]*`, require `[.!?…‽。！？]`.
	let termIdx = pe - 1;
	while (termIdx >= pFrom && isTrailClose(text.charCodeAt(termIdx))) termIdx--;
	if (termIdx < pFrom || !isTerminalChar(text.charCodeAt(termIdx))) return true;

	// Extract first whitespace-delimited token of `next`.
	let nwEnd = ns;
	while (nwEnd < nTo && !isWsUnit(text.charCodeAt(nwEnd))) nwEnd++;
	const nextFirst = text.slice(ns, nwEnd);
	// a plain lowercase word never starts a sentence (but "c-Myc", "p53", "mRNA" may)
	if (LOWER_WORD_START.test(nextFirst)) return true;

	// Extract last whitespace-delimited token of `prev`.
	let w1s = pe;
	while (w1s > pFrom && !isWsUnit(text.charCodeAt(w1s - 1))) w1s--;
	const lastWord = text.slice(w1s, pe);
	if (!PERIOD_END.test(lastWord)) return false;

	const token = lastWord.replace(LEAD_PUNCT, "").replace(TRAIL_PUNCT, "");
	const bare = token.slice(0, -1).toLowerCase();
	if (ABBREVIATIONS.has(bare)) return true;
	// i.e., e.g., U.S.
	if (MULTI_INITIAL.test(token)) return true;
	// initials: "J. R. Tolkien", "A. Author and B. Writer", "Smith, J. Doe"
	if (SINGLE_INITIAL.test(token)) {
		let before: string | undefined;
		if (w1s > pFrom) {
			let w2e = w1s;
			while (w2e > pFrom && isWsUnit(text.charCodeAt(w2e - 1))) w2e--;
			if (w2e === pFrom) {
				before = "";
			} else {
				let w2s = w2e;
				while (w2s > pFrom && !isWsUnit(text.charCodeAt(w2s - 1))) w2s--;
				before = text.slice(w2s, w2e);
			}
		}
		const initial = (w = "") => INITIAL_OPT_COMMA.test(w);
		if (initial(before) || initial(nextFirst)) return true;
		if (TITLE_WORD.test(nextFirst) && (before === undefined || before.endsWith(",") || before === "and" || before === "&")) return true;
	}
	return false;
}
