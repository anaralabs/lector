// Pure geometry helpers for agent-first PDF editing:
// reconstructs reading-order visual lines from fragmented PDF text objects
// (kerning splits, TeX fragments, 1-glyph-per-object pages), matches lines
// by text/region without regex backtracking, and wraps text to a max width.

import type { PageLine, PageObject } from "./edit-types";
import type { Box } from "./forms";

const DESCENDERS = /[gjpqyQ,;()[\]{}|/_@$]/;
/** Hard cap so pathological pages with tens of thousands of glyph objects stay well under 50 ms even on slow CPUs. */
const MAX_GROUPED_OBJECTS = 10_000;

export function unionBox(a: Box, b: Box): Box {
	return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
}

export function boxesOverlap(a: Box, b: Box): boolean {
	return a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];
}

function sameColor(a?: [number, number, number], b?: [number, number, number]): boolean {
	if (!a && !b) return true;
	if (!a || !b) return false;
	return a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
}

function isWsCode(c: number): boolean {
	return c === 32 || c === 9 || c === 10 || c === 13 || c === 160;
}

function joinLineSlice(objs: readonly PageObject[], start: number, end: number, size: number): string {
	if (start >= end) return "";
	let out = objs[start]!.text ?? "";
	const spaceThreshold = size * 0.16 > 1.2 ? size * 0.16 : 1.2;
	for (let i = start + 1; i < end; i++) {
		const prev = objs[i - 1]!;
		const cur = objs[i]!;
		const curText = cur.text ?? "";
		if (!curText) continue;
		const gap = cur.box[0] - prev.box[2];
		const needsSpace =
			gap > spaceThreshold &&
			out.length > 0 &&
			!isWsCode(out.charCodeAt(out.length - 1)) &&
			!isWsCode(curText.charCodeAt(0));
		out += needsSpace ? ` ${curText}` : curText;
	}
	return out;
}

/**
 * Joins adjacent text objects on one baseline, inserting a space when the horizontal
 * gap exceeds a word-space threshold (preserves kerning splits and per-glyph words).
 */
export function joinLineObjects(objs: readonly PageObject[], size: number): string {
	return joinLineSlice(objs, 0, objs.length, size);
}

/**
 * Reconstructs style-homogeneous visual lines in top-to-bottom, left-to-right reading order.
 * Splits at column gutters and font/size changes so replacing one line never corrupts
 * an adjacent column or inline bold heading.
 */
export function groupPageLines(objects: readonly PageObject[]): PageLine[] {
	const texts: PageObject[] = [];
	for (let i = 0; i < objects.length && texts.length < MAX_GROUPED_OBJECTS; i++) {
		const o = objects[i]!;
		if (o.type !== "text") continue;
		if (!o.text || !o.text.length) continue;
		if (o.box[2] <= o.box[0] || o.box[3] <= o.box[1]) continue;
		texts.push(o);
	}
	if (!texts.length) return [];

	// Strictly transitive sort by vertical center, then left x (fast O(N log N) TimSort).
	texts.sort((a, b) => a.box[1] + a.box[3] - (b.box[1] + b.box[3]) || a.box[0] - b.box[0]);

	// Partition into horizontal baseline bands (O(N) sweep over y-sorted centers).
	const bands: PageObject[][] = [];
	const bandRefY: number[] = [];
	const bandRefTop: number[] = [];
	const bandRefBot: number[] = [];
	for (let i = 0; i < texts.length; i++) {
		const obj = texts[i]!;
		const top = obj.box[1];
		const bot = obj.box[3];
		const h = bot - top;
		const yc = (top + bot) * 0.5;
		let placed = false;
		const start = bands.length > 8 ? bands.length - 8 : 0;
		for (let b = bands.length - 1; b >= start; b--) {
			const rTop = bandRefTop[b]!;
			const rBot = bandRefBot[b]!;
			const overlap = (bot < rBot ? bot : rBot) - (top > rTop ? top : rTop);
			const rH = rBot - rTop;
			const minH = h < rH ? h : rH;
			if (overlap > 0.45 * minH || Math.abs(yc - bandRefY[b]!) <= 0.35 * minH) {
				bands[b]!.push(obj);
				placed = true;
				break;
			}
		}
		if (!placed) {
			bands.push([obj]);
			bandRefY.push(yc);
			bandRefTop.push(top);
			bandRefBot.push(bot);
		}
	}

	const lines: PageLine[] = [];
	const flushSlice = (band: PageObject[], runStart: number, runEnd: number) => {
		if (runStart >= runEnd) return;
		const first = band[runStart]!;
		const size = first.size && first.size > 0 ? first.size : first.box[3] - first.box[1];
		let x0 = first.box[0];
		let y0 = first.box[1];
		let x1 = first.box[2];
		let y1 = first.box[3];
		const len = runEnd - runStart;
		const objIndices = new Array<number>(len);
		objIndices[0] = first.index;
		for (let i = 1; i < len; i++) {
			const o = band[runStart + i]!;
			objIndices[i] = o.index;
			if (o.box[0] < x0) x0 = o.box[0];
			if (o.box[1] < y0) y0 = o.box[1];
			if (o.box[2] > x1) x1 = o.box[2];
			if (o.box[3] > y1) y1 = o.box[3];
		}
		const text = joinLineSlice(band, runStart, runEnd, size).trim();
		if (!text) return;
		const baseline = y1 - (DESCENDERS.test(text) ? 0.21 * size : 0);
		lines.push({
			index: lines.length,
			text,
			box: [x0, y0, x1, y1],
			baseline,
			objects: objIndices,
			font: first.font ?? "",
			size,
			flags: first.flags ?? 0,
			embedded: !!first.embedded,
			invisible: !!first.invisible,
			...(first.color && { color: first.color }),
		});
	};

	for (let b = 0; b < bands.length; b++) {
		const band = bands[b]!;
		const blen = band.length;
		if (blen > 1) {
			let sorted = true;
			for (let i = 1; i < blen; i++) {
				const a = band[i - 1]!;
				const c = band[i]!;
				if (a.box[0] > c.box[0] || (a.box[0] === c.box[0] && a.index > c.index)) {
					sorted = false;
					break;
				}
			}
			if (!sorted) band.sort((a, c) => a.box[0] - c.box[0] || a.index - c.index);
		}
		let runStart = 0;
		for (let i = 1; i < blen; i++) {
			const prev = band[i - 1]!;
			const cur = band[i]!;
			const prevSize = prev.size && prev.size > 0 ? prev.size : prev.box[3] - prev.box[1];
			const curSize = cur.size && cur.size > 0 ? cur.size : cur.box[3] - cur.box[1];
			const gap = cur.box[0] - prev.box[2];
			const maxGap = prevSize * 1.5 > 10 ? prevSize * 1.5 : 10;
			const sameStyle =
				prev.font === cur.font &&
				Math.abs(prevSize - curSize) <= (prevSize * 0.08 > 0.5 ? prevSize * 0.08 : 0.5) &&
				!!prev.invisible === !!cur.invisible &&
				sameColor(prev.color, cur.color);
			if (!(sameStyle && gap <= maxGap && gap >= -prevSize * 0.5)) {
				flushSlice(band, runStart, i);
				runStart = i;
			}
		}
		flushSlice(band, runStart, blen);
	}

	// Strictly transitive reading-order sort: bucketed baseline y (2pt grid), then left x.
	lines.sort((a, b) => Math.round(a.box[1] * 0.5) - Math.round(b.box[1] * 0.5) || a.box[0] - b.box[0]);
	for (let i = 0; i < lines.length; i++) lines[i]!.index = i;
	return lines;
}

export interface LineMatch {
	line: PageLine;
	/** UTF-16 start offset in `line.text` */
	start: number;
	/** UTF-16 end offset (exclusive) in `line.text` */
	end: number;
}

const MAX_LINE_MATCHES = 2000;

/**
 * Case-folds `text` while tracking the exact UTF-16 start/end offset in `text` for every
 * UTF-16 code unit of the folded string (handles length-changing folds like `İ` -> `i\u0307`).
 */
function foldWithMap(text: string): { folded: string; starts: number[]; ends: number[] } {
	let folded = "";
	const starts: number[] = [];
	const ends: number[] = [];
	for (let i = 0; i < text.length; ) {
		const cp = text.codePointAt(i)!;
		const step = cp > 0xffff ? 2 : 1;
		const piece = text.slice(i, i + step).toLowerCase();
		for (let k = 0; k < piece.length; k++) {
			starts.push(i);
			ends.push(i + step);
		}
		folded += piece;
		i += step;
	}
	return { folded, starts, ends };
}

/**
 * Finds literal substring occurrences across reconstructed `PageLine`s.
 * Uses pure linear `indexOf` (immune to ReDoS / backtracking) and maps
 * case-folded matches back to exact UTF-16 offsets in `line.text`.
 */
export function findLineMatches(lines: readonly PageLine[], query: string, options: { caseSensitive?: boolean; rect?: Box } = {}): LineMatch[] {
	if (!query) return [];
	const caseSensitive = options.caseSensitive !== false;
	const needle = caseSensitive ? query : query.toLowerCase();
	const nLen = needle.length;
	const out: LineMatch[] = [];
	for (let i = 0; i < lines.length && out.length < MAX_LINE_MATCHES; i++) {
		const line = lines[i]!;
		if (options.rect && !boxesOverlap(line.box, options.rect)) continue;
		if (caseSensitive) {
			const hay = line.text;
			const limit = hay.length - nLen;
			let pos = 0;
			while (pos <= limit && out.length < MAX_LINE_MATCHES) {
				const at = hay.indexOf(needle, pos);
				if (at < 0) break;
				out.push({ line, start: at, end: at + nLen });
				pos = at + nLen;
			}
		} else {
			const { folded, starts, ends } = foldWithMap(line.text);
			const limit = folded.length - nLen;
			let pos = 0;
			while (pos <= limit && out.length < MAX_LINE_MATCHES) {
				const at = folded.indexOf(needle, pos);
				if (at < 0) break;
				out.push({ line, start: starts[at]!, end: ends[at + nLen - 1]! });
				pos = at + nLen;
			}
		}
	}
	return out;
}

/**
 * Deterministic greedy word wrapper respecting explicit newlines (`\n`) and
 * breaking overlong words by code unit when a single token exceeds `maxWidth`.
 */
export function wrapText(text: string, maxWidth: number, measureWidth: (s: string) => number): string[] {
	const paragraphs = text.replace(/\r\n?/g, "\n").split("\n");
	if (!(maxWidth > 0) || !Number.isFinite(maxWidth)) return paragraphs;
	const out: string[] = [];
	for (const para of paragraphs) {
		if (!para) {
			out.push("");
			continue;
		}
		if (measureWidth(para) <= maxWidth) {
			out.push(para);
			continue;
		}
		const words = para.split(/(\s+)/).filter((w) => w.length > 0);
		let current = "";
		for (const token of words) {
			const isSpace = /^\s+$/.test(token);
			if (!current) {
				if (isSpace) continue;
				if (measureWidth(token) <= maxWidth) {
					current = token;
				} else {
					// Break an overlong token deterministically using binary search per chunk.
					let rest = token;
					while (rest.length > 0) {
						let lo = 1;
						let hi = rest.length;
						while (lo < hi) {
							const mid = (lo + hi + 1) >> 1;
							if (measureWidth(rest.slice(0, mid)) <= maxWidth) lo = mid;
							else hi = mid - 1;
						}
						const chunk = rest.slice(0, lo);
						rest = rest.slice(lo);
						if (rest.length > 0) out.push(chunk);
						else current = chunk;
					}
				}
				continue;
			}
			const candidate = current + token;
			if (isSpace) {
				current = candidate;
			} else if (measureWidth(candidate) <= maxWidth) {
				current = candidate;
			} else {
				out.push(current.trimEnd());
				if (measureWidth(token) <= maxWidth) {
					current = token;
				} else {
					current = "";
					let rest = token;
					while (rest.length > 0) {
						let lo = 1;
						let hi = rest.length;
						while (lo < hi) {
							const mid = (lo + hi + 1) >> 1;
							if (measureWidth(rest.slice(0, mid)) <= maxWidth) lo = mid;
							else hi = mid - 1;
						}
						const chunk = rest.slice(0, lo);
						rest = rest.slice(lo);
						if (rest.length > 0) out.push(chunk);
						else current = chunk;
					}
				}
			}
		}
		if (current.trimEnd().length > 0) out.push(current.trimEnd());
	}
	return out.length ? out : [""];
}

/**
 * Finds the nearest neighboring text object on the same visual baseline strictly
 * to the right of `box`, returning its left x-coordinate (or undefined if clear).
 */
export function nextRightNeighborX(objects: readonly PageObject[], box: Box, excludeIndices: ReadonlySet<number>): number | undefined {
	const h = box[3] - box[1];
	let nearest = Infinity;
	for (const o of objects) {
		if (o.type !== "text" || excludeIndices.has(o.index)) continue;
		if (!o.text?.trim()) continue;
		const oh = o.box[3] - o.box[1];
		const overlap = Math.min(o.box[3], box[3]) - Math.max(o.box[1], box[1]);
		if (overlap <= 0.4 * Math.min(h, oh)) continue;
		if (o.box[0] >= box[2] - 1 && o.box[0] < nearest) nearest = o.box[0];
	}
	return Number.isFinite(nearest) ? nearest : undefined;
}
