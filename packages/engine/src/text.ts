// Page text as geometry: characters, lines, hit testing and selection rects.
// Everything works on PDFium's char boxes; the DOM is never measured.

export interface Rect {
	x: number;
	y: number;
	w: number;
	h: number;
}

export interface Line {
	/** first char index (inclusive) */
	start: number;
	/** last char index (exclusive), excluding trailing generated newline chars */
	end: number;
	l: number;
	t: number;
	r: number;
	b: number;
	/** right-to-left (its first strong char is Hebrew/Arabic/...), vertical top to bottom (CJK), or bottom to top (text rotated 90° anticlockwise) */
	dir?: "rtl" | "ttb" | "btt";
}

export const isVertical = (dir: Line["dir"]) => dir === "ttb" || dir === "btt";

export interface TextPoint {
	page: number;
	/** caret position: before char `index` */
	index: number;
}

import { buildHaystack, type Haystack, type SearchOptions } from "./search";
import { PageLayout } from "./structure";

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
/** strong right-to-left scripts (Unicode bidi classes R and AL) */
const RTL = /[\p{Script=Hebrew}\p{Script=Arabic}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}\p{Script=Samaritan}\p{Script=Mandaic}\p{Script=Adlam}]/u;
/** strong left-to-right: letters of every other script */
const STRONG_LTR = /(?![\p{Script=Hebrew}\p{Script=Arabic}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}\p{Script=Samaritan}\p{Script=Mandaic}\p{Script=Adlam}])\p{L}/u;
const NUM = /\p{N}/u;

const CHUNK = 8192;
const MAX_SHARED_TEXT = 65536;
let sharedTextBuf = new Uint16Array(8192);
let derivedVersion = 0;

/** Monotonic counter bumped whenever any PageText mutates its derived caches (lines, layout, haystacks). */
export function textDerivedVersion(): number {
	return derivedVersion;
}

function decodeUnits(buf: Uint16Array, len: number): string {
	if (len === 0) return "";
	if (len <= CHUNK) return String.fromCharCode.apply(null, buf.subarray(0, len) as unknown as number[]);
	let s = "";
	for (let i = 0; i < len; i += CHUNK) {
		s += String.fromCharCode.apply(null, buf.subarray(i, Math.min(len, i + CHUNK)) as unknown as number[]);
	}
	return s;
}

/** How selected text is copied, like @anaralabs/lector's `copyOptions`. */
export interface SelectionTextOptions {
	/** "preserve" (default) keeps line breaks; "space" joins lines with a space */
	lineBreaks?: "preserve" | "space";
	/** join words hyphenated across a line break ("pro-⏎gram" → "program"); default false */
	ignoreHyphenation?: boolean;
}

export class PageText {
	private linesCache: Line[] | null = null;

	readonly codes: Uint32Array;
	readonly boxes: Float32Array;

	private pageHeight?: number;
	private layoutCache: PageLayout | null = null;

	constructor(codes: Uint32Array, boxes: Float32Array, pageHeight?: number) {
		this.codes = codes;
		this.boxes = boxes;
		this.pageHeight = pageHeight;
	}

	/** Lines grouped from char boxes in PDFium logical order (built on first use). */
	get lines(): Line[] {
		if (!this.linesCache) {
			this.linesCache = this.buildLines();
			derivedVersion++;
		}
		return this.linesCache;
	}

	get length() {
		return this.codes.length;
	}

	/** Estimated JS heap bytes held by this page's text arrays, lines and derived caches. */
	byteSize(): number {
		const lineCount = this.linesCache ? this.linesCache.length : 0;
		let bytes = this.codes.byteLength + this.boxes.byteLength + lineCount * 64;
		for (const h of this.haystacks.values()) bytes += h.text.length * 2 + h.map.byteLength;
		if (this.layoutCache) bytes += lineCount * 96 + this.codes.length * 4;
		return bytes;
	}

	/** Drops rebuildable derived caches (search haystacks, line boxes and column layout) to shed memory. */
	trimDerived() {
		if (this.haystacks.size || this.layoutCache || this.linesCache) derivedVersion++;
		this.haystacks.clear();
		this.layoutCache = null;
		this.linesCache = null;
	}

	private hasBox(i: number) {
		const b = this.boxes;
		return b[i * 4 + 2]! > b[i * 4]! || b[i * 4 + 3]! > b[i * 4 + 1]!;
	}

	/**
	 * Groups chars into lines from their boxes, in PDFium's (logical) order.
	 * Horizontal lines break when a char leaves the line's band or jumps back
	 * against the reading direction (a new column). A run against the line's
	 * direction (Hebrew inside Latin, Latin or digits inside Hebrew) is laid
	 * out mirrored: it starts at its far edge and moves back, so it is checked
	 * glyph by glyph against its own direction instead. A line whose second
	 * char sits below the first, in the same column, is vertical (CJK top to
	 * bottom) and continues while chars keep going down that column.
	 */
	private buildLines(): Line[] {
		const { codes, boxes } = this;
		const lines: Line[] = [];
		let line: Line | null = null;
		/** the line's direction is settled (first strong char seen / orientation known) */
		let dirSet = false;
		let lastL = 0;
		let lastT = 0;
		let lastR = 0;
		let lastB = 0;
		/** chars in the line with their own box (a ligature's extra chars share its box) */
		let glyphs = 0;
		/**
		 * The embedded opposite-direction run in progress: the line's far edge when
		 * it began (`floor`) and the run's own far edge (`edge`: its right in an LTR
		 * line, its left in an RTL one). Its glyphs stay between the two.
		 */
		let run = null as { floor: number; edge: number } | null;
		const close = () => {
			if (line) lines.push(line);
			line = null;
		};
		for (let i = 0; i < codes.length; i++) {
			const code = codes[i]!;
			if (code === 0x0a || code === 0x0d) {
				close();
				continue;
			}
			const off = i * 4;
			const l = boxes[off]!;
			const t = boxes[off + 1]!;
			const r = boxes[off + 2]!;
			const b = boxes[off + 3]!;
			if (!(r > l || b > t)) {
				// Generated space: belongs to the current line, adds no geometry.
				if (line) {
					line.end = i + 1;
				}
				continue;
			}
			if (line && l === lastL && t === lastT && r === lastR && b === lastB) {
				// Another char of the previous glyph ("fi" ligature): same box, same line.
				(line as Line).end = i + 1;
				continue;
			}
			let ch: string | null = null;
			if (line) {
				const cur: Line = line;
				const h = cur.b - cur.t;
				const vOverlap = Math.min(b, cur.b) - Math.max(t, cur.t);
				const minH = Math.min(b - t, h);
				let breaks: boolean;
				if (glyphs > 1 && cur.dir === undefined && run === null && code < 0x80) {
					const stepH = Math.max(6, lastB - lastT, b - t);
					breaks = vOverlap < minH * 0.5 || l < cur.r - h * 2 || l > cur.r + stepH * 3;
					if (!breaks && !dirSet && ((code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a))) dirSet = true;
				} else {
					const w = cur.r - cur.l;
					const hOverlap = Math.min(r, cur.r) - Math.max(l, cur.l);
					const minW = Math.min(r - l, w);
					const stacked = glyphs === 1 && !isVertical(cur.dir) && hOverlap > minW * 0.5 && vOverlap < minH * 0.5;
					if (stacked && t >= cur.t + h * 0.5 && t - cur.b < h) {
						// Second char directly below the first: a vertical line.
						cur.dir = "ttb";
						breaks = false;
					} else if (stacked && b <= cur.b - h * 0.5 && cur.t - b < h) {
						cur.dir = "btt";
						breaks = false;
					} else if (cur.dir === "ttb") {
						breaks = hOverlap < minW * 0.5 || t < lastT - w * 0.5 || t - cur.b > w * 2;
					} else if (cur.dir === "btt") {
						breaks = hOverlap < minW * 0.5 || b > lastB + w * 0.5 || cur.t - b > w * 2;
					} else {
						const rtlLine = cur.dir === "rtl";
						const prev = run;
						let kind: "rtl" | "ltr" | "num" | "neutral";
						if (code < 0x80) {
							kind = (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a) ? "ltr" : code >= 0x30 && code <= 0x39 ? "num" : "neutral";
						} else {
							ch = String.fromCodePoint(code);
							kind = RTL.test(ch) ? "rtl" : STRONG_LTR.test(ch) ? "ltr" : NUM.test(ch) ? "num" : "neutral";
						}
						// Digits run left to right, so in an RTL line they form a run like Latin.
						const against = rtlLine ? kind === "ltr" || kind === "num" : kind === "rtl";
						// RTL lines move left (Latin and digits may step right a little); LTR lines move right.
						// Break on wide horizontal jumps (column gutters, table cells, form labels) as well as backward column jumps.
						const stepH = Math.max(6, lastB - lastT, b - t);
						const leavesBase = rtlLine ? l > cur.r + h * 0.5 || r < cur.l - h * 2 : l < cur.r - h * 2 || l > cur.r + stepH * 3;
						// A run starts beyond the line's far edge, then moves back towards it.
						const leavesRun = !prev
							? rtlLine
								? r > cur.l + h * 2
								: l < cur.r - h * 2
							: rtlLine
								? l > prev.floor + h * 2 || r < prev.edge - h * 0.5
								: r < prev.floor - h * 2 || l > prev.edge + h * 0.5;
						// Neutrals inside a run stay in it, and so do numbers inside an RTL run
						// in an LTR line (a nested left-to-right level), unless they leave it.
						const nested = !rtlLine && kind === "num";
						const inRun: boolean = against || (!!prev && (kind === "neutral" || nested) && !leavesRun);
						breaks = vOverlap < minH * 0.5 || (inRun ? leavesRun : leavesBase);
						if (!breaks) {
							run = inRun
								? { floor: prev?.floor ?? (rtlLine ? cur.l : cur.r), edge: prev ? (rtlLine ? Math.min(prev.edge, l) : Math.max(prev.edge, r)) : rtlLine ? l : r }
								: null;
						}
					}
				}
				if (breaks) close();
			}
			if (!line) {
				line = { start: i, end: i + 1, l, t, r, b };
				dirSet = false;
				run = null;
				glyphs = 1;
			} else {
				glyphs++;
				line.end = i + 1;
				line.l = Math.min(line.l, l);
				line.t = Math.min(line.t, t);
				line.r = Math.max(line.r, r);
				line.b = Math.max(line.b, b);
			}
			if (!dirSet && !isVertical(line.dir)) {
				if (code < 0x80) {
					if ((code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a)) dirSet = true;
				} else {
					if (ch === null) ch = String.fromCodePoint(code);
					if (RTL.test(ch)) {
						line.dir = "rtl";
						dirSet = true;
					} else if (STRONG_LTR.test(ch)) dirSet = true;
				}
			}
			lastL = l;
			lastT = t;
			lastR = r;
			lastB = b;
		}
		close();
		return lines;
	}

	/** Is char `i` right-to-left (Hebrew, Arabic, Syriac, Thaana, N'Ko, ...)? */
	private isRtl(i: number) {
		return RTL.test(String.fromCodePoint(this.codes[i]!));
	}

	/** Is (x, y) on top of a glyph (with a little slack)? Used for the I-beam cursor. */
	isOverText(x: number, y: number) {
		for (const line of this.lines) {
			const pad = (line.b - line.t) * 0.25;
			if (x >= line.l - pad && x <= line.r + pad && y >= line.t - pad && y <= line.b + pad) return true;
		}
		return false;
	}

	/** Columns, margins, paragraphs, words and sentences (built on first use). */
	layout(): PageLayout {
		if (!this.layoutCache) {
			this.layoutCache = new PageLayout(this.codes, this.boxes, this.lines, this.pageHeight);
			derivedVersion++;
		}
		return this.layoutCache;
	}

	/** Unit-drag caret: stays in `column` unless clearly in another, and off headers/footers unless on them. */
	flowHit(x: number, y: number, column: number): number {
		const layout = this.layout();
		const near = this.nearestLine(x, y);
		if (near < 0) return 0;
		const nearCol = layout.lineColumn(near);
		const clearly = layout.inColumn(nearCol, x, y) && (column < 0 || !layout.inColumn(column, x, y));
		if (column >= 0 && nearCol !== column && !clearly) return this.hitTest(x, y, (line) => layout.lineColumn(line) === column);
		if (layout.isMarginLine(near) && !layout.inColumn(nearCol, x, y, 0)) return this.hitTest(x, y, (line) => !layout.isMarginLine(line));
		return this.hitTest(x, y);
	}

	/** Index of the line nearest (x, y), among lines `accept` allows (-1 if none). */
	nearestLine(x: number, y: number, accept?: (line: number) => boolean): number {
		let best = -1;
		let bestD = Infinity;
		for (let i = 0; i < this.lines.length; i++) {
			if (accept && !accept(i)) continue;
			const line = this.lines[i]!;
			const dx = x < line.l ? line.l - x : x > line.r ? x - line.r : 0;
			const dy = y < line.t ? line.t - y : y > line.b ? y - line.b : 0;
			// Distance across lines matters more: prefer the line you are level with
			// (for vertical lines, the column you are in).
			const d = isVertical(line.dir) ? dx * 4 + dy : dy * 4 + dx;
			if (d < bestD) {
				bestD = d;
				best = i;
			}
		}
		return best;
	}

	/** Nearest caret position to (x, y) in page points; `accept` limits which lines it may land on. */
	hitTest(x: number, y: number, accept?: (line: number) => boolean): number {
		if (this.lines.length === 0) return 0;
		const n = this.nearestLine(x, y, accept);
		if (n < 0) return accept ? this.hitTest(x, y) : 0;
		let best = this.lines[n]!;
		// Lines that overlap the point's band (split mixed-direction runs): the one
		// with the nearest glyph wins, not the first in logical order.
		if (!isVertical(best.dir) && y >= best.t && y <= best.b) {
			let nearest = Infinity;
			for (let i = 0; i < this.lines.length; i++) {
				const line = this.lines[i]!;
				if ((accept && !accept(i)) || isVertical(line.dir) || y < line.t || y > line.b) continue;
				const d = this.glyphDistance(line, x, y);
				if (d < nearest) {
					nearest = d;
					best = line;
				}
			}
		}
		return this.caretInLine(best, x, y);
	}

	/**
	 * Distance from (x, y) to the nearest glyph of a line. A line's band is as
	 * tall as its tallest glyph, so it can cover the rows next to it: the
	 * glyph's own box decides which row the point is on.
	 */
	private glyphDistance(line: Line, x: number, y: number) {
		let d = Infinity;
		for (let i = line.start; i < line.end; i++) {
			if (!this.hasBox(i)) continue;
			const l = this.boxes[i * 4]!;
			const t = this.boxes[i * 4 + 1]!;
			const r = this.boxes[i * 4 + 2]!;
			const b = this.boxes[i * 4 + 3]!;
			const dx = x < l ? l - x : x > r ? x - r : 0;
			const dy = y < t ? t - y : y > b ? y - b : 0;
			// loose boxes of neighbouring rows overlap a little: the nearer centre breaks the tie
			d = Math.min(d, dx + dy + Math.abs(y - (t + b) / 2) * 0.01);
		}
		return d;
	}

	/**
	 * Caret at a point on a line. Horizontal lines hit-test the glyph under (or
	 * nearest to) x in visual order, then map it to a logical caret: before the
	 * char on its leading half (the left half of an LTR char, the right half of
	 * an RTL one), after it on the trailing half. Mixed runs (Latin in Hebrew,
	 * Hebrew in Latin) are not visually monotonic in logical order, so the
	 * glyph boxes decide, not a logical scan. Vertical lines go along their direction.
	 */
	private caretInLine(line: Line, x: number, y: number) {
		const { boxes } = this;
		if (isVertical(line.dir)) {
			const up = line.dir === "btt";
			let last = line.start;
			for (let i = line.start; i < line.end; i++) {
				if (!this.hasBox(i)) continue;
				const mid = (boxes[i * 4 + 1]! + boxes[i * 4 + 3]!) / 2;
				if (up ? y > mid : y < mid) return i;
				last = i + 1;
			}
			return last;
		}
		let best = -1;
		let bestD = Infinity;
		let bestMid = Infinity;
		for (let i = line.start; i < line.end; i++) {
			if (!this.hasBox(i)) continue;
			const l = boxes[i * 4]!;
			const r = boxes[i * 4 + 2]!;
			const d = x < l ? l - x : x > r ? x - r : 0;
			// Loose boxes overlap: among glyphs under the point, the nearest centre wins.
			const mid = Math.abs(x - (l + r) / 2);
			if (d < bestD || (d === bestD && mid < bestMid)) {
				best = i;
				bestD = d;
				bestMid = mid;
			}
		}
		if (best < 0) return line.start;
		const ch = String.fromCodePoint(this.codes[best]!);
		const rtl = this.isRtl(best) || (line.dir === "rtl" && !STRONG_LTR.test(ch) && !/\p{N}/u.test(ch));
		const mid = (boxes[best * 4]! + boxes[best * 4 + 2]!) / 2;
		return (rtl ? x > mid : x < mid) ? best : best + 1;
	}

	/** Selection rects for chars [from, to), one per line, in page points. */
	rects(from: number, to: number): Rect[] {
		const out: Rect[] = [];
		if (from >= to) return out;
		const { boxes, lines } = this;
		// Lines are in strictly increasing non-overlapping char-index order: binary-search first line with line.end > from.
		let lo = 0;
		let hi = lines.length;
		while (lo < hi) {
			const mid = (lo + hi) >>> 1;
			if (lines[mid]!.end <= from) lo = mid + 1;
			else hi = mid;
		}
		for (let li = lo; li < lines.length; li++) {
			const line = lines[li]!;
			if (line.start >= to) break;
			const a = from > line.start ? from : line.start;
			const z = to < line.end ? to : line.end;
			if (isVertical(line.dir)) {
				let t = Infinity;
				let b = -Infinity;
				for (let i = a; i < z; i++) {
					const off = i * 4;
					const bl = boxes[off]!;
					const bt = boxes[off + 1]!;
					const br = boxes[off + 2]!;
					const bb = boxes[off + 3]!;
					if (!(br > bl || bb > bt)) continue;
					if (bt < t) t = bt;
					if (bb > b) b = bb;
				}
				if (t < b) out.push({ x: line.l, y: t, w: line.r - line.l, h: b - t });
				continue;
			}
			let l = Infinity;
			let r = -Infinity;
			// the selected glyphs' own band: the line's includes its tallest glyph (an integral, a big bracket)
			let t = Infinity;
			let b = -Infinity;
			for (let i = a; i < z; i++) {
				const off = i * 4;
				const bl = boxes[off]!;
				const bt = boxes[off + 1]!;
				const br = boxes[off + 2]!;
				const bb = boxes[off + 3]!;
				if (!(br > bl || bb > bt)) continue;
				if (bl < l) l = bl;
				if (br > r) r = br;
				if (bt < t) t = bt;
				if (bb > b) b = bb;
			}
			if (l < r) out.push({ x: l, y: t, w: r - l, h: b - t });
		}
		// Consecutive same-column lines meet halfway: loose boxes overlap (translucent
		// fills would double up into stripes) or leave hairline gaps. Walk back across
		// sibling cells on the same row so row-by-row split tables still meet per column.
		if (out.length <= 1) return out;
		const bottomFixed = new Uint8Array(out.length);
		for (let i = 1; i < out.length; i++) {
			const b = out[i]!;
			const minJ = Math.max(0, i - 32);
			let bestIdx = -1;
			let bestGap = Infinity;
			for (let j = i - 1; j >= minJ; j--) {
				const a = out[j]!;
				const aBottom = a.y + a.h;
				const lineH = Math.min(a.h, b.h);
				const gap = b.y - aBottom;
				const sameColumn = b.x < a.x + a.w && a.x < b.x + b.w;
				if (!sameColumn || b.y <= a.y || aBottom >= b.y + b.h || gap > lineH * 0.6) continue;
				if (gap < bestGap) {
					bestGap = gap;
					bestIdx = j;
				}
			}
			if (bestIdx < 0) continue;
			const a = out[bestIdx]!;
			const aBottom = a.y + a.h;
			const mid = bottomFixed[bestIdx] ? aBottom : (aBottom + b.y) / 2;
			if (!bottomFixed[bestIdx]) {
				a.h = mid - a.y;
				bottomFixed[bestIdx] = 1;
			}
			b.h = b.y + b.h - mid;
			b.y = mid;
		}
		return out;
	}

	/**
	 * Text of chars [from, to). By default line-end hyphens stay joined (as
	 * PDFium reports them) and line breaks are kept; `options` follow lector's
	 * copy options (SelectionTextOptions).
	 */
	text(from: number, to: number, options: SelectionTextOptions = { ignoreHyphenation: true }) {
		const codes = this.codes;
		const start = from > 0 ? from : 0;
		const end = to < codes.length ? to : codes.length;
		if (start >= end) return "";
		const space = options.lineBreaks === "space";
		const keepHyphen = !options.ignoreHyphenation;
		const span = end - start;
		let buf: Uint16Array;
		let cap: number;
		if (span <= sharedTextBuf.length) {
			buf = sharedTextBuf;
			cap = sharedTextBuf.length;
		} else if (span <= MAX_SHARED_TEXT) {
			let next = sharedTextBuf.length;
			while (next < span) next *= 2;
			sharedTextBuf = new Uint16Array(Math.min(MAX_SHARED_TEXT, next));
			buf = sharedTextBuf;
			cap = buf.length;
		} else {
			buf = new Uint16Array(span);
			cap = span;
		}
		let len = 0;
		const grow = (need: number) => {
			cap = Math.max(need, cap * 2);
			const next = new Uint16Array(cap);
			next.set(buf.subarray(0, len));
			buf = next;
			if (cap <= MAX_SHARED_TEXT) sharedTextBuf = next;
		};
		for (let i = start; i < end; i++) {
			const c = codes[i]!;
			if (c === 0x0d) continue;
			if (c === 0x02) {
				// PDFium's marker for a hyphen it joined across a line break.
				if (keepHyphen) {
					if (len + 2 > cap) grow(len + 2);
					buf[len++] = 0x2d;
					buf[len++] = space ? 0x20 : 0x0a;
				}
				continue;
			}
			if (c === 0x0a && space) {
				// Chinese/Japanese wrap without a separator; everything else gets a space.
				const prev = len > 0 ? buf[len - 1]! : 0;
				const next = codes[i + 1] ?? 0;
				if (!(prev >= 0x2e00 && next >= 0x2e00 && CJK.test(String.fromCharCode(prev)) && CJK.test(String.fromCodePoint(next)))) {
					if (len >= cap) grow(len + 1);
					buf[len++] = 0x20;
				}
				continue;
			}
			const cp = c || 0x20;
			if (cp <= 0xffff) {
				if (len >= cap) grow(len + 1);
				buf[len++] = cp;
			} else {
				if (len + 2 > cap) grow(len + 2);
				const v = cp - 0x10000;
				buf[len++] = 0xd800 | (v >> 10);
				buf[len++] = 0xdc00 | (v & 0x3ff);
			}
		}
		return decodeUnits(buf, len);
	}

	/** All page text (as `text()`), plus the char index of each UTF-16 unit. */
	textWithMap(): { text: string; chars: Int32Array } {
		const codes = this.codes;
		const n = codes.length;
		if (n === 0) return { text: "", chars: new Int32Array(0) };
		let buf: Uint16Array;
		let cap: number;
		if (n <= sharedTextBuf.length) {
			buf = sharedTextBuf;
			cap = sharedTextBuf.length;
		} else if (n <= MAX_SHARED_TEXT) {
			let next = sharedTextBuf.length;
			while (next < n) next *= 2;
			sharedTextBuf = new Uint16Array(Math.min(MAX_SHARED_TEXT, next));
			buf = sharedTextBuf;
			cap = buf.length;
		} else {
			buf = new Uint16Array(n);
			cap = n;
		}
		let chars = new Int32Array(n);
		let charsCap = n;
		let len = 0;
		const grow = (need: number) => {
			if (need > cap) {
				cap = Math.max(need, cap * 2);
				const nextBuf = new Uint16Array(cap);
				nextBuf.set(buf.subarray(0, len));
				buf = nextBuf;
				if (cap <= MAX_SHARED_TEXT) sharedTextBuf = nextBuf;
			}
			if (need > charsCap) {
				charsCap = Math.max(need, charsCap * 2);
				const nextChars = new Int32Array(charsCap);
				nextChars.set(chars.subarray(0, len));
				chars = nextChars;
			}
		};
		for (let i = 0; i < n; i++) {
			const c = codes[i]!;
			if (c === 0x0d || c === 0x02) continue;
			const cp = c || 0x20;
			if (cp <= 0xffff) {
				if (len >= charsCap || len >= cap) grow(len + 1);
				buf[len] = cp;
				chars[len] = i;
				len++;
			} else {
				if (len + 2 > charsCap || len + 2 > cap) grow(len + 2);
				const v = cp - 0x10000;
				buf[len] = 0xd800 | (v >> 10);
				chars[len] = i;
				len++;
				buf[len] = 0xdc00 | (v & 0x3ff);
				chars[len] = i;
				len++;
			}
		}
		return { text: decodeUnits(buf, len), chars: len === chars.length ? chars : chars.slice(0, len) };
	}

	private haystacks = new Map<number, Haystack>();

	/** Returns an already-built search haystack for these options without folding. */
	peekHaystack(options: Pick<SearchOptions, "matchDiacritics" | "ignoreHyphenation"> = {}): Haystack | undefined {
		const key = (options.matchDiacritics === false ? 1 : 0) | (options.ignoreHyphenation ? 2 : 0);
		return this.haystacks.get(key);
	}

	/** Caches an already-built search haystack for these options (avoids re-folding matching pages). */
	setHaystack(options: Pick<SearchOptions, "matchDiacritics" | "ignoreHyphenation">, haystack: Haystack) {
		const key = (options.matchDiacritics === false ? 1 : 0) | (options.ignoreHyphenation ? 2 : 0);
		this.haystacks.set(key, haystack);
		derivedVersion++;
	}

	/** Folded text for search (see buildHaystack), cached per folding variant. */
	haystack(options: Pick<SearchOptions, "matchDiacritics" | "ignoreHyphenation"> = {}): Haystack {
		const key = (options.matchDiacritics === false ? 1 : 0) | (options.ignoreHyphenation ? 2 : 0);
		let h = this.haystacks.get(key);
		if (!h) {
			this.haystacks.set(key, (h = buildHaystack(this.codes, options)));
			derivedVersion++;
		}
		return h;
	}

	/** One entry per line for the hidden DOM text layer (page points). */
	layerLines(): { text: string; x: number; y: number; w: number; h: number; dir?: Line["dir"] }[] {
		return this.lines.map((line) => ({
			text: this.text(line.start, line.end).replace(/[\r\n]+$/, ""),
			x: line.l,
			y: line.t,
			w: line.r - line.l,
			h: line.b - line.t,
			...(line.dir ? { dir: line.dir } : {}),
		}));
	}

	/** Word around caret `index` (Unicode word rules, hyphenated line breaks joined). */
	wordAt(index: number): [number, number] {
		return this.layout().word(index);
	}
}

export function comparePoints(a: TextPoint, b: TextPoint) {
	return a.page - b.page || a.index - b.index;
}
