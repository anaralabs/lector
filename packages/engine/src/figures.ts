// Figures, charts, diagrams and tables on a page, found from PDFium page objects
// (images, vector paths) and the page text (captions). `readFigureInput` runs in
// the raster workers; `detectFigures` is pure so it can be tested on its own.

import { loadTextPage } from "./char-boxes";
import type { Pdfium } from "./pdfium/pdfium.js";
import type { Rect } from "./text";

export type FigureKind = "image" | "vector" | "table";

export interface PageFigure {
	page: number;
	/** page points, top-left origin, as displayed; includes axis labels but not the caption */
	rect: Rect;
	kind: FigureKind;
	/** "Figure 3", "Table 2", "Fig. 4b" as printed */
	label?: string;
	caption?: { text: string; rect: Rect };
}

/** [x0, y0, x1, y1] in page points, top-left origin */
export type Box = [number, number, number, number];

export interface FigureLine {
	text: string;
	box: Box;
}

export interface FigureInput {
	page: number;
	w: number;
	h: number;
	images: Box[];
	paths: Box[];
	lines: FigureLine[];
}

/** paths closer than this (points) belong to the same graphic */
const JOIN_GAP = 8;
/** a path thinner than this, and long for its width, is a rule (table line, underline, fraction bar) */
const RULE_MAX = 3;
/** smallest graphic worth a menu, as a fraction of the page, and in points per side */
const MIN_AREA_FRACTION = 0.012;
const MIN_SIDE = 36;
/** paths an uncaptioned vector graphic needs, so lone boxes and frames stay out */
const MIN_UNCAPTIONED_PATHS = 6;
/** a graphic covering more of the page than this is a page background, not a figure */
const MAX_AREA_FRACTION = 0.85;
/** an uncaptioned image this big is a scanned page */
const SCAN_AREA_FRACTION = 0.7;
/** how far (fraction of page height) a caption may sit from its graphic */
const CAPTION_REACH = 0.22;
const MAX_CAPTION_LINES = 12;
const MAX_CAPTION_CHARS = 800;

const CAPTION =
	/^\s*((?:(?:extended\s+data|supplementary|supp\.?|appendix|si)\s+)?(?:(?:figure|fig\.?|table|tab\.?|exhibit|chart|scheme|plate|diagram|graph|map|algorithm|alg\.?|box|listing|abb(?:ildung)?\.?|tabelle|figura|tabla|tableau)\s+|(?:fig\.|tab\.|alg\.|abb\.|[图図表])\s*)(?:[a-z]\.?\d+(?:\.\d+)*[a-z]?|\d+(?:\.\d+)*[a-z]?|[ivxlc]+))(\s*[:.|—–\-：．、]|\s|$)/i;
const SUBCAPTION = /^\s*(?:\([a-z]\)|[a-z]\))\s+\S/i;
const SECTION_HEADING =
	/^\s*(?:(?:[1-9]\d?(?:\.\d+)*\.|[1-9]\d?\.\d+(?:\.\d+)*)\s+(?:[A-Z][a-z]{2,}|[A-Z]{4,})|(?:I{1,3}|IV|VI{0,3}|IX|XI{0,3})\.\s+(?:[A-Z][a-z]{2,}|[A-Z]{4,})|(?:Abstract|Introduction|Background|Related\s+Work|Methods|Methodology|Materials\s+and\s+Methods|Experiments?|Results?(?:\s+and\s+Discussion)?|Discussion|Conclusions?|References|Acknowledgments?|Appendix(?:\s+[A-Z0-9]+)?)\s*$)/;
const TABLE_LABEL =
	/^(?:(?:extended\s+data|supplementary|supp\.?|appendix|si)\s+)?(?:tab|表)/i;
const CJK_LABEL = /^[图図表]/;

const area = (b: Box) => Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);
const union = (a: Box, b: Box): Box => [
	Math.min(a[0], b[0]),
	Math.min(a[1], b[1]),
	Math.max(a[2], b[2]),
	Math.max(a[3], b[3]),
];
const grow = (b: Box, dx: number, dy = dx): Box => [
	b[0] - dx,
	b[1] - dy,
	b[2] + dx,
	b[3] + dy,
];
const hits = (a: Box, b: Box) =>
	a[0] <= b[2] && b[0] <= a[2] && a[1] <= b[3] && b[1] <= a[3];
const overlapX = (a: Box, b: Box) =>
	Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0]));
const overlapY = (a: Box, b: Box) =>
	Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
const inside = (a: Box, b: Box) => {
	const ix = overlapX(a, b);
	const iy = overlapY(a, b);
	return area(a) > 0 ? (ix * iy) / area(a) : 0;
};
const toRect = (b: Box): Rect => ({
	x: b[0],
	y: b[1],
	w: b[2] - b[0],
	h: b[3] - b[1],
});

interface Region {
	box: Box;
	paths: number;
	rules: number;
	imageArea: number;
}

/** grid resolution (points) for connected components on standard pages, scaled up on huge posters to cap memory */
const CELL = 2;
const MAX_GRID_CELLS = 250_000;

/** Connected components of the items' boxes grown by half the join gap, on a bounded occupancy grid: linear in items. */
function clusterGrid(
	items: { box: Box; image: boolean; rule: boolean }[],
	w: number,
	h: number,
): Region[] {
	if (!items.length) return [];
	const cell = Math.max(
		CELL,
		Math.ceil(Math.sqrt((w * h) / MAX_GRID_CELLS)),
		Math.ceil((2 * (w + h)) / MAX_GRID_CELLS),
	);
	const gw = Math.ceil(w / cell) + 1;
	const gh = Math.ceil(h / cell) + 1;
	const diff = new Int32Array((gw + 1) * (gh + 1));
	const cells = new Int32Array(items.length);
	for (let i = 0; i < items.length; i++) {
		const b = grow(items[i]!.box, JOIN_GAP / 2);
		const x0 = Math.max(0, Math.floor(b[0] / cell));
		const y0 = Math.max(0, Math.floor(b[1] / cell));
		const x1 = Math.min(gw - 1, Math.floor(b[2] / cell));
		const y1 = Math.min(gh - 1, Math.floor(b[3] / cell));
		if (x1 < x0 || y1 < y0) {
			cells[i] = -1;
			continue;
		}
		diff[y0 * (gw + 1) + x0]!++;
		diff[y0 * (gw + 1) + x1 + 1]!--;
		diff[(y1 + 1) * (gw + 1) + x0]!--;
		diff[(y1 + 1) * (gw + 1) + x1 + 1]!++;
		cells[i] = ((y0 + y1) >> 1) * gw + ((x0 + x1) >> 1);
	}
	const totalCells = gw * gh;
	const label = new Int32Array(totalCells).fill(-1);
	const filled = new Uint8Array(totalCells);
	const row = new Int32Array(gw + 1);
	for (let y = 0; y < gh; y++) {
		let run = 0;
		const dOff = y * (gw + 1);
		const fOff = y * gw;
		for (let x = 0; x < gw; x++) {
			run += diff[dOff + x]!;
			const v = row[x]! + run;
			row[x] = v;
			filled[fOff + x] = v > 0 ? 1 : 0;
		}
	}
	let next = 0;
	const stack: number[] = [];
	for (let start = 0; start < totalCells; start++) {
		if (!filled[start] || label[start]! >= 0) continue;
		label[start] = next;
		stack.push(start);
		while (stack.length) {
			const c = stack.pop()!;
			const x = c % gw;
			if (x > 0) {
				const n = c - 1;
				if (filled[n] && label[n]! < 0) {
					label[n] = next;
					stack.push(n);
				}
			}
			if (x < gw - 1) {
				const n = c + 1;
				if (filled[n] && label[n]! < 0) {
					label[n] = next;
					stack.push(n);
				}
			}
			if (c >= gw) {
				const n = c - gw;
				if (filled[n] && label[n]! < 0) {
					label[n] = next;
					stack.push(n);
				}
			}
			const down = c + gw;
			if (down < totalCells && filled[down] && label[down]! < 0) {
				label[down] = next;
				stack.push(down);
			}
		}
		next++;
	}
	const groups = new Map<number, Region>();
	for (let i = 0; i < items.length; i++) {
		const cellIdx = cells[i]!;
		if (cellIdx < 0) continue;
		const it = items[i]!;
		const root = label[cellIdx]!;
		const g = groups.get(root);
		const addPaths = it.image ? 0 : 1;
		const addRules = it.rule ? 1 : 0;
		const addImg = it.image ? area(it.box) : 0;
		if (!g) {
			groups.set(root, {
				box: [...it.box],
				paths: addPaths,
				rules: addRules,
				imageArea: addImg,
			});
		} else {
			g.box = union(g.box, it.box);
			g.paths += addPaths;
			g.rules += addRules;
			g.imageArea += addImg;
		}
	}
	return [...groups.values()];
}

/** Booktabs-style tables are separate rules with text between: stacked rules of the same width become one region, never crossing a caption or body paragraph. */
function joinRules(
	regions: Region[],
	captions: readonly Caption[],
	lines: readonly FigureLine[],
): Region[] {
	const ruleOnly = (r: Region) => r.paths === r.rules && r.imageArea === 0;
	const rules = regions.filter(ruleOnly).sort((a, b) => a.box[1] - b.box[1]);
	const others = regions.filter((r) => !ruleOnly(r));
	const out: Region[] = [];
	for (const r of rules) {
		const prev = out.findLast(
			(o) =>
				Math.abs(o.box[0] - r.box[0]) < 4 && Math.abs(o.box[2] - r.box[2]) < 4,
		);
		const between: Box | null = prev
			? [r.box[0], prev.box[3], r.box[2], r.box[1]]
			: null;
		const bw = r.box[2] - r.box[0];
		const blockedByCaption =
			between !== null &&
			captions.some(
				(c) =>
					c.box[3] > between[1] + 2 &&
					c.box[1] < between[3] - 2 &&
					overlapX(c.box, between) >= 0.25 * Math.min(bw, c.box[2] - c.box[0]),
			);
		let proseBetween = 0;
		if (between && !blockedByCaption) {
			for (const l of lines) {
				if (
					l.box[1] >= between[1] - 1 &&
					l.box[3] <= between[3] + 1 &&
					l.box[2] - l.box[0] >= 0.72 * bw &&
					overlapX(l.box, between) >= 0.5 * (l.box[2] - l.box[0]) &&
					bodyProse(l.text)
				) {
					proseBetween++;
					if (proseBetween >= 2) break;
				}
			}
		}
		if (
			prev &&
			between &&
			r.box[1] - prev.box[3] < 260 &&
			!blockedByCaption &&
			proseBetween < 2 &&
			!others.some((o) => hits(o.box, between))
		) {
			prev.box = union(prev.box, r.box);
			prev.paths += r.paths;
			prev.rules += r.rules;
		} else out.push({ ...r, box: [...r.box] });
	}
	return [...others, ...out];
}

/** Clusters whose boxes overlap (an image on a vector frame, a legend over a plot) become one. */
function mergeOverlapping(regions: Region[]): Region[] {
	let changed = true;
	while (changed) {
		changed = false;
		outer: for (let i = 0; i < regions.length; i++)
			for (let j = i + 1; j < regions.length; j++) {
				const a = regions[i]!;
				const b = regions[j]!;
				if (
					overlapX(a.box, b.box) * overlapY(a.box, b.box) <=
					0.2 * Math.min(area(a.box), area(b.box))
				)
					continue;
				regions[i] = {
					box: union(a.box, b.box),
					paths: a.paths + b.paths,
					rules: a.rules + b.rules,
					imageArea: a.imageArea + b.imageArea,
				};
				regions.splice(j, 1);
				changed = true;
				break outer;
			}
	}
	return regions;
}

interface Caption {
	label: string;
	table: boolean;
	strong: boolean;
	text: string;
	box: Box;
	first: number;
	last: number;
}

/** Caption paragraphs: a line opening with "Figure 3:"-style text and the lines that continue it. */
export function findCaptions(
	lines: FigureLine[],
	blockers: Box[] = [],
): Caption[] {
	const out: Caption[] = [];
	const median = (xs: number[]): number => {
		const s = [...xs].sort((a, b) => a - b);
		return s[s.length >> 1]!;
	};
	for (let i = 0; i < lines.length; i++) {
		const m = CAPTION.exec(lines[i]!.text);
		if (!m) continue;
		const label = m[1]!.replace(/\s+/g, " ").trim();
		let strong = /[:.|—–\-：．、]/.test(m[2] ?? "") || CJK_LABEL.test(label);
		let box = lines[i]!.box;
		let curRowBox = box;
		let curRowText = lines[i]!.text.trim();
		let rowCount = 1;
		let baseLh = Math.max(4, curRowBox[3] - curRowBox[1]);
		const rowPitches: number[] = [];
		const parts = [curRowText];
		let last = i;
		for (
			let j = i + 1;
			j < lines.length && j - i < MAX_CAPTION_LINES * 4;
			j++
		) {
			const next = lines[j]!.box;
			const nextText = lines[j]!.text.trim();
			if (CAPTION.test(lines[j]!.text)) break;
			const curH = curRowBox[3] - curRowBox[1];
			const nextH = next[3] - next[1];
			const labelOnlyFirstRow =
				rowCount === 1 && curRowText.length <= label.length + 3;

			// 1. Same-row horizontal continuation (e.g. bold "Figure 3." + regular caption text,
			// or inline math/superscript fragments split onto separate FigureLines on the same baseline).
			const minH = Math.min(curH, nextH);
			const sameRowY =
				(minH > 0 && overlapY(curRowBox, next) >= 0.4 * minH) ||
				(nextH < baseLh * 0.5 &&
					next[1] >= curRowBox[1] - 3 &&
					next[3] <= curRowBox[3] + 3);
			const maxInlineGap = labelOnlyFirstRow
				? Math.max(12, baseLh * 1.3)
				: Math.max(4, baseLh * 0.55);
			const curRowW = curRowBox[2] - curRowBox[0];
			const nextW = next[2] - next[0];
			const dx = next[0] - curRowBox[2];
			const looksLikeColumnGutter =
				!labelOnlyFirstRow &&
				curRowW >= 120 &&
				nextW >= 120 &&
				dx > baseLh * 0.45;
			if (sameRowY && dx >= -4 && dx <= maxInlineGap && !looksLikeColumnGutter) {
				const clean = nextText.replace(/\u00ad/g, "");
				if (clean.length > 0) {
					const startsPunct = /^[:.|—–\-：．、]/.test(clean);
					if (labelOnlyFirstRow && startsPunct) strong = true;
					if (
						(dx <= 1.5 && parts.length > 0 && !labelOnlyFirstRow) ||
						(labelOnlyFirstRow && startsPunct && parts.length > 0)
					) {
						parts[parts.length - 1] += clean;
						curRowText += clean;
					} else {
						parts.push(clean);
						curRowText = curRowText ? `${curRowText} ${clean}` : clean;
					}
				}
				curRowBox = union(curRowBox, next);
				box = union(box, next);
				if (
					labelOnlyFirstRow &&
					nextH < baseLh &&
					(nextH >= baseLh * 0.65 || (nextH >= 7 && nextW >= 40))
				) {
					baseLh = nextH;
				}
				last = j;
				continue;
			}

			// 2. Next vertical row of the caption paragraph.
			if (rowCount >= MAX_CAPTION_LINES) break;
			const refLh = Math.min(Math.max(curH, baseLh), baseLh * 1.25);
			const gap = next[1] - curRowBox[3];
			const effectiveCurTop =
				curH > baseLh * 1.3
					? Math.max(curRowBox[1], curRowBox[3] - baseLh)
					: curRowBox[1];
			const pitch = next[1] - effectiveCurTop;
			if (gap < -refLh * 0.5 || gap > refLh * 0.7) break;
			if (rowPitches.length > 0) {
				const typicalPitch = Math.max(median(rowPitches), baseLh);
				if (pitch > typicalPitch * 1.4 + 0.5 && gap > baseLh * 0.25) break;
			}
			// Stop at a clear non-centered first-line paragraph indent after a short sentence-ending line,
			// while preserving hanging-indent captions whose continuation lines share the same x0.
			const capW = box[2] - box[0];
			if (
				rowCount >= 2 &&
				curRowW < capW * 0.78 &&
				/[.!?。)]$/.test(curRowText) &&
				Math.abs(next[0] - curRowBox[0]) > Math.max(2, baseLh * 0.25)
			) {
				const leftIndent = next[0] - box[0];
				const rightInset = box[2] - next[2];
				const nextCentered =
					curRowBox[0] - box[0] > Math.max(2, baseLh * 0.25) &&
					rightInset > 0 &&
					rightInset >= leftIndent * 0.5 &&
					Math.abs(leftIndent - rightInset) <= Math.max(8, baseLh * 0.8);
				if (
					!nextCentered &&
					leftIndent > baseLh * 0.6 &&
					leftIndent < capW * 0.25
				)
					break;
			}
			const headerAligned =
				labelOnlyFirstRow &&
				(Math.abs(next[0] - box[0]) <= Math.max(2, baseLh * 0.25) ||
					Math.abs(next[0] + next[2] - box[0] - box[2]) <= Math.max(8, baseLh));
			const minOverlap = headerAligned
				? 0.5 * Math.min(next[2] - next[0], box[2] - box[0])
				: 0.5 * (next[2] - next[0]);
			if (overlapX(next, box) < minOverlap) break;
			// A table's top rule between two lines ends the caption above it.
			if (
				blockers.some(
					(b) =>
						b[1] >= curRowBox[3] - 2 &&
						b[1] <= next[3] &&
						overlapX(b, box) >= 0.4 * (box[2] - box[0]),
				)
			)
				break;
			if (
				nextH < baseLh &&
				(nextH >= baseLh * 0.65 || (nextH >= 7 && nextW >= 40))
			) {
				baseLh = nextH;
			}
			const rawPitch = next[1] - curRowBox[1];
			if (
				curH <= baseLh * 1.3 &&
				nextH <= baseLh * 1.3 &&
				rawPitch >= baseLh * 0.85
			) {
				rowPitches.push(rawPitch);
			}
			box = union(box, next);
			curRowBox = next;
			curRowText = nextText;
			rowCount++;
			parts.push(nextText);
			last = j;
		}
		const firstBox = lines[i]!.box;
		const firstLh = Math.max(
			4,
			Math.min(Math.max(firstBox[3] - firstBox[1], baseLh), baseLh * 1.25),
		);
		if (last + 1 < lines.length && rowCount > 1) {
			const next = lines[last + 1]!;
			const nextH = next.box[3] - next.box[1];
			// Two-column figure captions (e.g. Nature): right column starts at the same y and ends at/above the left column's bottom.
			if (
				next.box[0] > box[2] &&
				next.box[0] - box[2] <= 40 &&
				Math.abs(next.box[1] - firstBox[1]) <= firstLh * 1.5 &&
				Math.abs(nextH - firstLh) <= firstLh * 0.4 &&
				!CAPTION.test(next.text)
			) {
				let colLast = last + 1;
				let colBox = next.box;
				const colParts = [next.text.trim()];
				for (
					let j = last + 2;
					j < lines.length && j - (last + 1) < MAX_CAPTION_LINES;
					j++
				) {
					const prev = lines[colLast]!.box;
					const cur = lines[j]!.box;
					const lh = prev[3] - prev[1];
					const gap = cur[1] - prev[3];
					if (
						gap < -lh * 0.5 ||
						gap > lh * 0.7 ||
						overlapX(cur, colBox) < 0.5 * (cur[2] - cur[0]) ||
						CAPTION.test(lines[j]!.text)
					)
						break;
					if (
						blockers.some(
							(b) =>
								b[1] >= prev[3] - 2 &&
								b[1] <= cur[3] &&
								overlapX(b, colBox) >= 0.4 * (colBox[2] - colBox[0]),
						)
					)
						break;
					colBox = union(colBox, cur);
					colParts.push(lines[j]!.text.trim());
					colLast = j;
				}
				if (colBox[3] <= box[3] + firstLh * 1.5) {
					box = union(box, colBox);
					parts.push(...colParts);
					last = colLast;
				}
			}
		}
		const text = parts
			.join(" ")
			.replace(/(\p{L})-\s+(?=\p{Ll})/gu, "$1")
			.replace(/\s+/g, " ")
			.slice(0, MAX_CAPTION_CHARS);
		out.push({
			label,
			table: TABLE_LABEL.test(label),
			strong,
			text,
			box,
			first: i,
			last,
		});
		i = last;
	}
	return out;
}

/**
 * Vertical gap between a caption and a region on the asked side, or null when it is not there.
 * Path bounds ignore clipping, so a region may overshoot into its caption: it is cut at the caption.
 */
function gapTo(
	region: Box,
	caption: Box,
	side: "above" | "below",
): { gap: number; box: Box } | null {
	if (
		overlapX(region, caption) <
		0.3 * Math.min(region[2] - region[0], caption[2] - caption[0])
	)
		return null;
	const ch = caption[3] - caption[1];
	const rh = region[3] - region[1];
	const slack = Math.min(ch, 36) + 16;
	if (side === "above") {
		if (region[3] <= caption[1] + 4)
			return { gap: Math.max(0, caption[1] - region[3]), box: region };
		if (
			region[1] < caption[1] - 20 &&
			(region[3] <= caption[3] + slack ||
				caption[1] - region[1] >= Math.max(36, 0.45 * rh))
		)
			return { gap: 0, box: [region[0], region[1], region[2], caption[1]] };
		return null;
	}
	if (region[1] >= caption[3] - 4)
		return { gap: Math.max(0, region[1] - caption[3]), box: region };
	if (
		region[3] > caption[3] + 20 &&
		(region[1] >= caption[1] - slack ||
			region[3] - caption[3] >= Math.max(36, 0.45 * rh))
	)
		return { gap: 0, box: [region[0], caption[3], region[2], region[3]] };
	return null;
}

/** Horizontal gap between a side-by-side caption and an adjacent region (e.g. margin captions). */
function gapToSide(region: Box, caption: Box): number | null {
	const oy = overlapY(region, caption);
	const minH = Math.min(region[3] - region[1], caption[3] - caption[1]);
	if (minH <= 0 || oy < 0.35 * minH) return null;
	if (region[2] <= caption[0] + 4) return Math.max(0, caption[0] - region[2]);
	if (region[0] >= caption[2] - 4) return Math.max(0, region[0] - caption[2]);
	return null;
}

/** Fallback box for a strong borderless Table caption with compact non-prose tabular rows below it. */
function borderlessTableBox(
	cap: Caption,
	captions: readonly Caption[],
	lines: readonly FigureLine[],
	captionLines: ReadonlySet<number>,
): Box | null {
	const cw = cap.box[2] - cap.box[0];
	const capSpan = grow(cap.box, 24, 0);
	let stopY = Infinity;
	for (const other of captions) {
		if (
			other !== cap &&
			other.box[1] >= cap.box[3] - 2 &&
			overlapX(other.box, capSpan) >= 0.25 * Math.min(cw, other.box[2] - other.box[0])
		) {
			if (other.box[1] < stopY) stopY = other.box[1];
		}
	}
	const candidates: FigureLine[] = [];
	for (let i = 0; i < lines.length; i++) {
		if (captionLines.has(i)) continue;
		const l = lines[i]!;
		if (l.box[1] < cap.box[3] - 2 || l.box[1] >= stopY - 1) continue;
		if (overlapX(l.box, capSpan) < 0.4 * (l.box[2] - l.box[0])) continue;
		candidates.push(l);
	}
	candidates.sort((a, b) => a.box[1] - b.box[1] || a.box[0] - b.box[0]);
	let box: Box | null = null;
	let rowBottom = cap.box[3];
	let rows = 0;
	for (const l of candidates) {
		const lh = Math.max(6, l.box[3] - l.box[1]);
		const gap = l.box[1] - rowBottom;
		if (gap > (rows === 0 ? 28 : Math.max(16, lh * 1.6))) break;
		if (l.box[2] - l.box[0] >= 0.75 * cw && bodyProse(l.text)) break;
		if (!box || l.box[1] >= rowBottom - lh * 0.3) rows++;
		box = box ? union(box, l.box) : [...l.box];
		rowBottom = Math.max(rowBottom, l.box[3]);
	}
	return box && rows >= 3 && box[2] - box[0] >= MIN_SIDE && box[3] - box[1] >= MIN_SIDE
		? box
		: null;
}

/** a sentence of body text rather than a label */
const prose = (text: string) => text.split(/\s+/).length >= 5;
const ALPHA_WORD = /^\p{L}[\p{L}'’.,;:()\-]*$/u;
const LOWER_WORD = /^\p{Ll}[\p{Ll}'’.,;:()\-]*$/u;
/** stricter narrative prose check that excludes multi-column numeric rows and TitleCase/ALLCAPS table headers */
function bodyProse(text: string): boolean {
	if (text.length < 16) return false;
	const words = text.trim().split(/\s+/);
	if (words.length < 6) return false;
	let alpha = 0;
	let lower = 0;
	for (const w of words) {
		if (ALPHA_WORD.test(w)) alpha++;
		if (LOWER_WORD.test(w)) lower++;
	}
	return alpha / words.length >= 0.7 && lower / words.length >= 0.5;
}

/**
 * Text that belongs to a graphic: tick labels, legends, panel letters, box labels.
 * Lines inside the graphic always count; short non-prose lines just outside it
 * count too, measured against the graphic itself so absorbing cannot snowball.
 */
function absorbText(
	box: Box,
	lines: FigureLine[],
	captionLines: Set<number>,
	pageH: number,
	captionBox?: Box,
): Box {
	const width = box[2] - box[0];
	const topChromeY = 0.095 * pageH;
	const botChromeY = 0.93 * pageH;
	const capAbove = Boolean(captionBox && captionBox[3] <= box[1] + 4);
	const capBelow = Boolean(captionBox && captionBox[1] >= box[3] - 4);
	const isRunningChrome = (line: FigureLine) => {
		if (line.box[3] <= box[1] - 2 && line.box[3] <= topChromeY) {
			if (capAbove && line.box[1] >= captionBox![3] - 2) return false;
			return true;
		}
		if (line.box[1] >= box[3] + 2 && line.box[1] >= botChromeY) {
			if (capBelow && line.box[3] <= captionBox![1] + 2) return false;
			return true;
		}
		return false;
	};
	const isLabel = (line: FigureLine) =>
		line.box[2] - line.box[0] <= Math.max(60, width * 0.6) &&
		!prose(line.text) &&
		!isRunningChrome(line);
	let out = box;
	lines.forEach((line, i) => {
		if (!captionLines.has(i) && inside(line.box, grow(box, 2)) >= 0.9)
			out = union(out, line.box);
	});
	// Two rings of labels: tick labels, then the axis titles beyond them.
	for (let ring = 0; ring < 2; ring++) {
		const near = grow(out, 16, 18);
		let next = out;
		lines.forEach((line, i) => {
			if (
				!captionLines.has(i) &&
				isLabel(line) &&
				inside(line.box, near) >= 0.6
			)
				next = union(next, line.box);
		});
		if (next === out) break;
		out = next;
	}
	return out;
}

export function detectFigures(input: FigureInput): PageFigure[] {
	const { w, h } = input;
	const pageArea = w * h;
	if (!(w > 0 && h > 0 && Number.isFinite(pageArea))) return [];
	const items: { box: Box; image: boolean; rule: boolean }[] = [];
	// Precompute prose lines once so `underText` never rescans/resplits every line per large path.
	const proseLines = input.lines.filter((l) => prose(l.text));
	// A box or image under paragraphs (an abstract panel, a page background, an OCR scan) is layout.
	const underText = (b: Box) => {
		const bw = b[2] - b[0];
		const minCover = 0.2 * area(b);
		let wide = 0;
		let covered = 0;
		for (const l of proseLines) {
			if (inside(l.box, b) <= 0.8) continue;
			if (l.box[2] - l.box[0] >= 0.6 * bw && ++wide >= 3) return true;
			covered += area(l.box);
			if (covered >= minCover) return true;
		}
		return false;
	};
	// Index surviving wide horizontal rules (excluding unconditionally dropped <8% / >92% chrome rules)
	// by 1pt-quantized (x0, x1) with sorted y0s/y1s so marginal 8-10% / 90-92% sibling checks stay O(log R).
	const wideRuleBuckets = new Map<
		number,
		Map<number, { y0s: number[]; y1s: number[]; sorted: boolean }>
	>();
	for (const box of input.paths) {
		const bw = box[2] - box[0];
		const bh = box[3] - box[1];
		if (
			bw > 0.75 * w &&
			bh < RULE_MAX &&
			bw > 12 * bh &&
			bw * bh < MAX_AREA_FRACTION * pageArea &&
			box[3] >= 0.08 * h &&
			box[1] <= 0.92 * h
		) {
			const rx0 = Math.round(box[0]);
			const rx1 = Math.round(box[2]);
			let inner = wideRuleBuckets.get(rx0);
			if (!inner) {
				inner = new Map();
				wideRuleBuckets.set(rx0, inner);
			}
			let bucket = inner.get(rx1);
			if (!bucket) {
				bucket = { y0s: [], y1s: [], sorted: false };
				inner.set(rx1, bucket);
			}
			bucket.y0s.push(box[1]);
			bucket.y1s.push(box[3]);
		}
	}
	const hasSiblingTableRule = (rule: Box, dir: 1 | -1): boolean => {
		const rx0 = Math.round(rule[0]);
		const rx1 = Math.round(rule[2]);
		for (let dx0 = -3; dx0 <= 3; dx0++) {
			const inner = wideRuleBuckets.get(rx0 + dx0);
			if (!inner) continue;
			for (let dx1 = -3; dx1 <= 3; dx1++) {
				const bucket = inner.get(rx1 + dx1);
				if (!bucket) continue;
				if (!bucket.sorted) {
					bucket.y0s.sort((a, b) => a - b);
					bucket.y1s.sort((a, b) => a - b);
					bucket.sorted = true;
				}
				if (dir === 1) {
					const ys = bucket.y0s;
					const minY = rule[3] + 4;
					const maxY = rule[3] + 260;
					let lo = 0;
					let hi = ys.length;
					while (lo < hi) {
						const mid = (lo + hi) >> 1;
						if (ys[mid]! < minY) lo = mid + 1;
						else hi = mid;
					}
					if (lo < ys.length && ys[lo]! <= maxY) return true;
				} else {
					const ys = bucket.y1s;
					const minY = rule[1] - 260;
					const maxY = rule[1] - 4;
					let lo = 0;
					let hi = ys.length;
					while (lo < hi) {
						const mid = (lo + hi) >> 1;
						if (ys[mid]! <= maxY) lo = mid + 1;
						else hi = mid;
					}
					if (lo > 0 && ys[lo - 1]! >= minY) return true;
				}
			}
		}
		return false;
	};
	for (const box of input.images)
		if (
			area(box) < MAX_AREA_FRACTION * pageArea &&
			box[2] - box[0] >= 4 &&
			box[3] - box[1] >= 4 &&
			!underText(box)
		)
			items.push({ box, image: true, rule: false });
	for (const box of input.paths) {
		const bw = box[2] - box[0];
		const bh = box[3] - box[1];
		const boxArea = bw * bh;
		if (boxArea >= MAX_AREA_FRACTION * pageArea || (bw < 0.5 && bh < 0.5))
			continue;
		const isRule =
			Math.min(bw, bh) < RULE_MAX && Math.max(bw, bh) > 12 * Math.min(bw, bh);
		// Drop page-chrome margin rules (e.g. Nature vertical spine rules, header/footer rules)
		// and large page-wrapping background/clip paths behind body text so they never swallow figures.
		if (isRule) {
			if (bh > 0.72 * h && bw < RULE_MAX) continue;
			if (bw > 0.75 * w && bh < RULE_MAX) {
				if (box[3] < 0.08 * h || box[1] > 0.92 * h) continue;
				if (box[3] < 0.1 * h && !hasSiblingTableRule(box, 1)) continue;
				if (box[1] > 0.9 * h && !hasSiblingTableRule(box, -1)) continue;
			}
		} else if (boxArea >= 0.4 * pageArea && underText(box)) {
			continue;
		}
		items.push({ box, image: false, rule: isRule });
	}
	const rawRegions = clusterGrid(items, w, h);
	const captions = findCaptions(
		input.lines,
		rawRegions.map((r) => r.box),
	);
	const regions = mergeOverlapping(
		joinRules(rawRegions, captions, input.lines),
	);
	const captionLines = new Set<number>();
	for (const c of captions)
		for (let i = c.first; i <= c.last; i++) captionLines.add(i);

	const claimed = new Set<Region>();
	const figures: {
		box: Box;
		kind: FigureKind;
		caption?: Caption;
		image: boolean;
		region: Region;
	}[] = [];
	const reach = CAPTION_REACH * h;
	// Every caption-region pairing, nearest first: a caption takes the closest free graphic on either side (or beside it for margin captions).
	const candidates: {
		cap: Caption;
		region: Region;
		side: "above" | "below" | "side";
		gap: number;
		box: Box;
	}[] = [];
	for (const cap of captions) {
		let hasVertical = false;
		for (const region of regions) {
			if (
				region.paths === region.rules &&
				region.imageArea === 0 &&
				!cap.table
			)
				continue;
			for (const side of ["above", "below"] as const) {
				const hit = gapTo(region.box, cap.box, side);
				if (hit && hit.gap <= reach) {
					const top = Math.min(hit.box[3], cap.box[3]);
					const bot = Math.max(hit.box[1], cap.box[1]);
					const spanBox = union(hit.box, cap.box);
					const spanW = spanBox[2] - spanBox[0];
					const blockedByStrongCap =
						bot > top &&
						spanW > 0 &&
						captions.some((other) => {
							if (other === cap || !other.strong) return false;
							const ow = other.box[2] - other.box[0];
							return (
								ow > 0 &&
								other.box[3] > top + 2 &&
								other.box[1] < bot - 2 &&
								overlapX(other.box, spanBox) >= 0.25 * Math.min(ow, spanW)
							);
						});
					hasVertical = true;
					if (blockedByStrongCap) continue;
					candidates.push({ cap, region, side, ...hit });
				}
			}
		}
		// Margin/side captions only consider side-by-side regions (>= MIN_SIDE) when the caption has no vertical candidate,
		// preventing two-column gutters from stealing a neighbour column's figure.
		if (cap.strong && !hasVertical) {
			for (const region of regions) {
				if (
					region.paths === region.rules &&
					region.imageArea === 0 &&
					!cap.table
				)
					continue;
				if (
					region.box[2] - region.box[0] < MIN_SIDE ||
					region.box[3] - region.box[1] < MIN_SIDE
				)
					continue;
				const sg = gapToSide(region.box, cap.box);
				if (sg !== null && sg <= 40)
					candidates.push({ cap, region, side: "side", gap: sg, box: region.box });
			}
		}
	}
	// Which side captions sit on is a house style: captions with only one candidate side vote for the page.
	const votes = {
		table: { above: 0, below: 0 },
		figure: { above: 0, below: 0 },
	};
	for (const cap of captions) {
		const sides = new Set(
			candidates
				.filter((c) => c.cap === cap && c.side !== "side")
				.map((c) => c.side as "above" | "below"),
		);
		if (sides.size === 1)
			votes[cap.table ? "table" : "figure"][[...sides][0]!]++;
	}
	const preferredSide = (cap: Caption) => {
		const v = votes[cap.table ? "table" : "figure"];
		if (v.above !== v.below) return v.above > v.below ? "above" : "below";
		return cap.table ? "below" : "above";
	};
	const pairs = candidates.map((c) => ({
		...c,
		score:
			c.gap +
			(c.side === "side" ? 12 : c.side === preferredSide(c.cap) ? 0 : 8) +
			(c.cap.strong ? 0 : 12),
	}));
	pairs.sort((a, b) => a.score - b.score);
	const placed = new Set<Caption>();
	// Lazily built sorted line indices for O(log L) stacked-panel gap checks (zero per-check sort/regex).
	type IndexedLine = {
		box: Box;
		heading: boolean;
		subcaption: boolean;
		prose: boolean;
	};
	let gapIndicesBuilt = false;
	let sortedNonCap: Box[] = [];
	let sortedNonCapMaxY1: Float64Array = new Float64Array(0);
	let sortedGapBlockers: IndexedLine[] = [];
	let sortedGapBlockersMaxY1: Float64Array = new Float64Array(0);
	const ensureGapIndices = () => {
		if (gapIndicesBuilt) return;
		gapIndicesBuilt = true;
		const all: Box[] = [];
		const blockers: IndexedLine[] = [];
		for (let li = 0; li < input.lines.length; li++) {
			if (captionLines.has(li)) continue;
			const l = input.lines[li]!;
			all.push(l.box);
			if (l.text.length < 3) continue;
			const heading = SECTION_HEADING.test(l.text);
			const subcaption = SUBCAPTION.test(l.text);
			const isProse = bodyProse(l.text);
			if (heading || subcaption || isProse) {
				blockers.push({ box: l.box, heading, subcaption, prose: isProse });
			}
		}
		all.sort((a, b) => a[1] - b[1] || a[0] - b[0]);
		sortedNonCap = all;
		sortedNonCapMaxY1 = new Float64Array(all.length);
		let maxY = -Infinity;
		for (let i = 0; i < all.length; i++) {
			const y1 = all[i]![3];
			if (y1 > maxY) maxY = y1;
			sortedNonCapMaxY1[i] = maxY;
		}
		blockers.sort((a, b) => a.box[1] - b.box[1] || a.box[0] - b.box[0]);
		sortedGapBlockers = blockers;
		sortedGapBlockersMaxY1 = new Float64Array(blockers.length);
		maxY = -Infinity;
		for (let i = 0; i < blockers.length; i++) {
			const y1 = blockers[i]!.box[3];
			if (y1 > maxY) maxY = y1;
			sortedGapBlockersMaxY1[i] = maxY;
		}
	};
	const firstAboveY = (maxY1: Float64Array, threshold: number): number => {
		let lo = 0;
		let hi = maxY1.length;
		while (lo < hi) {
			const mid = (lo + hi) >> 1;
			if (maxY1[mid]! <= threshold) lo = mid + 1;
			else hi = mid;
		}
		return lo;
	};
	const hasAnyGapLine = (gapTop: number, gapBot: number, mergedBox: Box): boolean => {
		const mergedW = mergedBox[2] - mergedBox[0];
		if (mergedW <= 0) return false;
		for (let i = firstAboveY(sortedNonCapMaxY1, gapTop + 2); i < sortedNonCap.length; i++) {
			const lb = sortedNonCap[i]!;
			if (lb[1] >= gapBot - 2) break;
			if (lb[3] <= gapTop + 2) continue;
			const lw = lb[2] - lb[0];
			if (lw > 0 && overlapX(lb, mergedBox) >= 0.4 * Math.min(lw, mergedW)) return true;
		}
		return false;
	};
	const isGapBlockedByProseOrHeading = (
		gapTop: number,
		gapBot: number,
		mergedBox: Box,
	): boolean => {
		const mergedW = mergedBox[2] - mergedBox[0];
		if (mergedW <= 0) return false;
		let inSubcaption = false;
		let subLh = 10;
		let subWidth = 0;
		let subLines = 0;
		let prevBottom = -Infinity;
		for (
			let i = firstAboveY(sortedGapBlockersMaxY1, gapTop + 2);
			i < sortedGapBlockers.length;
			i++
		) {
			const entry = sortedGapBlockers[i]!;
			const lb = entry.box;
			if (lb[1] >= gapBot - 2) break;
			if (lb[3] <= gapTop + 2) continue;
			const lw = lb[2] - lb[0];
			if (lw <= 0 || overlapX(lb, mergedBox) < 0.4 * Math.min(lw, mergedW)) continue;
			if (entry.heading) return true;
			if (entry.subcaption) {
				inSubcaption = true;
				subLh = Math.max(6, lb[3] - lb[1]);
				subWidth = lw;
				subLines = 1;
				prevBottom = lb[3];
				continue;
			}
			if (inSubcaption) {
				if (
					lb[1] - prevBottom > subLh * 0.7 ||
					(subWidth > 0 && lw > subWidth * 1.8 && entry.prose) ||
					subLines >= 4
				) {
					inSubcaption = false;
				} else {
					subLines++;
					prevBottom = Math.max(prevBottom, lb[3]);
					continue;
				}
			}
			if (entry.prose) return true;
		}
		return false;
	};
	const crossesOtherCaption = (
		cap: Caption,
		gapTop: number,
		gapBot: number,
		mergedBox: Box,
	): boolean => {
		const mergedW = mergedBox[2] - mergedBox[0];
		if (gapBot <= gapTop || mergedW <= 0) return false;
		return captions.some((other) => {
			if (other === cap) return false;
			const ow = other.box[2] - other.box[0];
			return (
				ow > 0 &&
				other.box[3] > gapTop + 2 &&
				other.box[1] < gapBot - 2 &&
				overlapX(other.box, mergedBox) >= 0.25 * Math.min(ow, mergedW)
			);
		});
	};

	// Pass 1 (strong captions first, then unplaced-label weak captions such as bare IEEE "TABLE I"):
	// claim each caption's primary region + same-row siblings within its span so Pass 2 vertical growth
	// cannot swallow a weak-captioned table or figure into an adjacent strong figure.
	const primaries: {
		cap: Caption;
		side: "above" | "below" | "side";
		box: Box;
		region: Region;
		merged: Region[];
		span: Box;
	}[] = [];
	const placedLabels = new Set<string>();
	for (const strongTier of [true, false]) {
		for (const best of pairs) {
			if (best.cap.strong !== strongTier) continue;
			if (!strongTier && placedLabels.has(best.cap.label.toLowerCase())) continue;
			if (placed.has(best.cap) || claimed.has(best.region)) continue;
			const cap = best.cap;
			placed.add(cap);
			placedLabels.add(cap.label.toLowerCase());
			claimed.add(best.region);
			let box = best.box;
			const merged = [best.region];
			const span = grow(union(cap.box, box), 12, 0);
			if (best.side !== "side") {
				let grewRow = true;
				while (grewRow) {
					grewRow = false;
					for (const region of regions) {
						if (claimed.has(region) || area(region.box) < 0.002 * pageArea)
							continue;
						if (
							region.paths === region.rules &&
							region.imageArea === 0 &&
							!cap.table
						)
							continue;
						if (overlapX(region.box, span) < 0.9 * (region.box[2] - region.box[0]))
							continue;
						const onSide =
							best.side === "above"
								? region.box[3] <= cap.box[1] + 4
								: region.box[1] >= cap.box[3] - 4;
						if (!onSide) continue;
						const sameRow =
							overlapY(region.box, box) >= 0.5 * (region.box[3] - region.box[1]);
						if (!sameRow) continue;
						const gapTop = Math.min(box[3], region.box[3]);
						const gapBot = Math.max(box[1], region.box[1]);
						const mergedBox = union(box, region.box);
						if (crossesOtherCaption(cap, gapTop, gapBot, mergedBox)) continue;
						claimed.add(region);
						merged.push(region);
						box = mergedBox;
						grewRow = true;
					}
				}
			}
			primaries.push({
				cap,
				side: best.side,
				box,
				region: best.region,
				merged,
				span,
			});
		}
	}

	// Pass 2: expand each primary vertically to near-neighbour and stacked sub-panels.
	for (const primary of primaries) {
		const { cap, merged, span } = primary;
		let box = primary.box;
		let grew = primary.side !== "side";
		while (grew) {
			grew = false;
			for (const region of regions) {
				if (claimed.has(region) || area(region.box) < 0.002 * pageArea)
					continue;
				if (
					region.paths === region.rules &&
					region.imageArea === 0 &&
					!cap.table
				)
					continue;
				if (overlapX(region.box, span) < 0.9 * (region.box[2] - region.box[0]))
					continue;
				const onSide =
					primary.side === "above"
						? region.box[3] <= cap.box[1] + 4
						: region.box[1] >= cap.box[3] - 4;
				if (!onSide) continue;
				const sameRow =
					overlapY(region.box, box) >= 0.5 * (region.box[3] - region.box[1]);
				const nearNeighbour = !cap.table && hits(grow(box, 24, 24), region.box);
				const gapTop = Math.min(box[3], region.box[3]);
				const gapBot = Math.max(box[1], region.box[1]);
				const vGap = gapBot - gapTop;
				const mergedBox = union(box, region.box);
				if (crossesOtherCaption(cap, gapTop, gapBot, mergedBox)) continue;
				let stackedPanel = false;
				if (!sameRow && !nearNeighbour && !cap.table && vGap > 0 && vGap <= 95) {
					const rw = region.box[2] - region.box[0];
					const rh = region.box[3] - region.box[1];
					const bw = box[2] - box[0];
					const isBanner =
						rh < 0.1 * h && (region.box[3] < 0.12 * h || region.box[1] > 0.9 * h);
					const hasVisualContent =
						region.imageArea > 0 || region.paths - region.rules >= 3;
					const colOverlap = overlapX(region.box, box);
					const colAligned = colOverlap >= 0.25 * Math.min(rw, bw);
					if (!isBanner && hasVisualContent && colAligned) {
						ensureGapIndices();
						if (!isGapBlockedByProseOrHeading(gapTop, gapBot, mergedBox)) {
							const tightBlankStack =
								vGap <= 48 &&
								colOverlap >= 0.6 * Math.min(rw, bw) &&
								Math.min(rw, bw) >= 0.4 * Math.max(rw, bw);
							if (tightBlankStack || hasAnyGapLine(gapTop, gapBot, mergedBox)) {
								stackedPanel = true;
							}
						}
					}
				}
				if (!(sameRow || nearNeighbour || stackedPanel)) continue;
				claimed.add(region);
				merged.push(region);
				box = mergedBox;
				grew = true;
			}
		}
		const imageArea = merged.reduce((sum, r) => sum + r.imageArea, 0);
		figures.push({
			box,
			kind: cap.table ? "table" : "vector",
			caption: cap,
			image: imageArea >= 0.5 * area(box),
			region: primary.region,
		});
	}

	// Borderless tables for remaining unmatched strong table captions.
	for (const cap of captions) {
		if (placed.has(cap) || !cap.strong || !cap.table) continue;
		const tb = borderlessTableBox(cap, captions, input.lines, captionLines);
		if (tb && !figures.some((f) => inside(tb, f.box) > 0.5 || inside(f.box, tb) > 0.5)) {
			placed.add(cap);
			figures.push({
				box: tb,
				kind: "table",
				caption: cap,
				image: false,
				region: { box: tb, paths: 0, rules: 0, imageArea: 0 },
			});
		}
	}

	const clipToPage = (b: Box): Box => [
		Math.max(0, b[0]),
		Math.max(0, b[1]),
		Math.min(w, b[2]),
		Math.min(h, b[3]),
	];

	for (const region of regions) {
		if (claimed.has(region)) continue;
		const b = region.box;
		const bw = b[2] - b[0];
		const bh = b[3] - b[1];
		if (
			bw < MIN_SIDE ||
			bh < MIN_SIDE ||
			area(b) < MIN_AREA_FRACTION * pageArea
		)
			continue;
		// Journal banners and footer logos
		if (bh < 0.1 * h && (b[3] < 0.15 * h || b[1] > 0.9 * h)) continue;
		const clippedArea = area(clipToPage(b));
		if (clippedArea >= MAX_AREA_FRACTION * pageArea) continue;
		const image = region.imageArea >= 0.5 * area(b);
		if (image && clippedArea >= SCAN_AREA_FRACTION * pageArea) continue;
		if (!image && region.paths - region.rules < MIN_UNCAPTIONED_PATHS) continue;
		if (underText(b)) continue;
		figures.push({ box: b, kind: "vector", image, region });
	}

	const out: PageFigure[] = [];
	for (const f of figures) {
		let box = clipToPage(
			absorbText(f.box, input.lines, captionLines, h, f.caption?.box),
		);
		if (box[2] - box[0] < 8 || box[3] - box[1] < 8) continue;
		const boxArea = area(box);
		if (
			!f.caption &&
			(boxArea >= MAX_AREA_FRACTION * pageArea ||
				(f.image && boxArea >= SCAN_AREA_FRACTION * pageArea))
		)
			continue;
		const kind: FigureKind =
			f.kind === "table" ? "table" : f.image ? "image" : "vector";
		out.push({
			page: input.page,
			rect: toRect(box),
			kind,
			...(f.caption
				? {
						label: f.caption.label,
						caption: { text: f.caption.text, rect: toRect(f.caption.box) },
					}
				: {}),
		});
	}
	// Absorbed text can make two figures overlap; the smaller one goes.
	const kept = out.filter(
		(f, i) =>
			!out.some(
				(g, j) =>
					j !== i &&
					area(boxOf(g.rect)) > area(boxOf(f.rect)) &&
					inside(boxOf(f.rect), boxOf(g.rect)) > 0.8,
			),
	);
	return kept.sort((a, b) => a.rect.y - b.rect.y || a.rect.x - b.rect.x);
}

const boxOf = (r: Rect): Box => [r.x, r.y, r.x + r.w, r.y + r.h];

/** The figure whose rect contains the point (page points), smallest first. */
export function figureAt(
	figures: readonly PageFigure[],
	x: number,
	y: number,
): PageFigure | null {
	let best: PageFigure | null = null;
	for (const f of figures) {
		const r = f.rect;
		if (x < r.x || y < r.y || x > r.x + r.w || y > r.y + r.h) continue;
		if (!best || r.w * r.h < best.rect.w * best.rect.h) best = f;
	}
	return best;
}

/** Page text as lines from per-char codes and boxes (l, t, r, b; all zero for generated chars). */
export function linesFromChars(
	codes: ArrayLike<number>,
	boxes: ArrayLike<number>,
): FigureLine[] {
	const lines: FigureLine[] = [];
	let text = "";
	let box: Box | null = null;
	const flush = () => {
		if (box && text.trim())
			lines.push({ text: text.replace(/\s+/g, " ").trim(), box });
		text = "";
		box = null;
	};
	for (let i = 0; i < codes.length; i++) {
		const code = codes[i]!;
		if (code === 10 || code === 13) {
			flush();
			continue;
		}
		const l = boxes[i * 4]!;
		const t = boxes[i * 4 + 1]!;
		const r = boxes[i * 4 + 2]!;
		const b = boxes[i * 4 + 3]!;
		const ch = String.fromCodePoint(code);
		if (r - l <= 0 && b - t <= 0) {
			if (box) text += ch;
			continue;
		}
		if (box) {
			const lh = box[3] - box[1];
			const sameLine =
				overlapY(box, [l, t, r, b]) > 0.4 * Math.min(lh, b - t) &&
				l > box[0] - lh &&
				l - box[2] < lh * 4;
			if (!sameLine) flush();
		}
		box = box ? union(box, [l, t, r, b]) : [l, t, r, b];
		text += ch;
	}
	flush();
	return lines;
}

// ---------------------------------------------------------------- raster-worker side

export interface FigureContext {
	P: Pdfium;
	heap(): Uint8Array;
	/** PDF user space -> page points (top-left origin, as displayed) */
	toPage(x: number, y: number): [number, number];
}

const FPDF_PAGEOBJ_PATH = 2;
const FPDF_PAGEOBJ_IMAGE = 3;
const FPDF_PAGEOBJ_SHADING = 4;
const FPDF_PAGEOBJ_FORM = 5;
/** a page with more objects than this is read up to it (a dense plot is still one figure) */
const MAX_OBJECTS = 60000;
const MAX_FORM_DEPTH = 16;

type Matrix = [number, number, number, number, number, number];

const concat = (m: Matrix, n: Matrix): Matrix => [
	n[0] * m[0] + n[2] * m[1],
	n[1] * m[0] + n[3] * m[1],
	n[0] * m[2] + n[2] * m[3],
	n[1] * m[2] + n[3] * m[3],
	n[0] * m[4] + n[2] * m[5] + n[4],
	n[1] * m[4] + n[3] * m[5] + n[5],
];

/** Image and path boxes on the page in page points, walking into form XObjects. */
export function readFigureObjects(
	ctx: FigureContext,
	page: number,
): { images: Box[]; paths: Box[] } {
	const { P, toPage } = ctx;
	const images: Box[] = [];
	const paths: Box[] = [];
	let seen = 0;
	const mem = P.pdfium.wasmExports.malloc(24);
	let f32Buf: ArrayBufferLike | null = null;
	let f32View: Float32Array | null = null;
	const f32 = () => {
		const buf = ctx.heap().buffer;
		if (buf !== f32Buf) {
			f32Buf = buf;
			f32View = new Float32Array(buf, mem, 6);
		}
		return f32View!;
	};
	const walk = (
		count: number,
		get: (i: number) => number,
		m: Matrix,
		depth: number,
	) => {
		if (depth > MAX_FORM_DEPTH) return;
		const m0 = m[0];
		const m1 = m[1];
		const m2 = m[2];
		const m3 = m[3];
		const m4 = m[4];
		const m5 = m[5];
		for (let i = 0; i < count && seen < MAX_OBJECTS; i++) {
			seen++;
			const obj = get(i);
			const type = P.FPDFPageObj_GetType(obj);
			if (type === FPDF_PAGEOBJ_FORM) {
				if (!P.FPDFPageObj_GetMatrix(obj, mem)) continue;
				const f = f32();
				walk(
					P.FPDFFormObj_CountObjects(obj),
					(j) => P.FPDFFormObj_GetObject(obj, j),
					concat([f[0]!, f[1]!, f[2]!, f[3]!, f[4]!, f[5]!], m),
					depth + 1,
				);
				continue;
			}
			if (
				type !== FPDF_PAGEOBJ_PATH &&
				type !== FPDF_PAGEOBJ_IMAGE &&
				type !== FPDF_PAGEOBJ_SHADING
			)
				continue;
			if (!P.FPDFPageObj_GetBounds(obj, mem, mem + 4, mem + 8, mem + 12))
				continue;
			const f = f32();
			const l = f[0]!;
			const b = f[1]!;
			const r = f[2]!;
			const t = f[3]!;
			const p0 = toPage(m0 * l + m2 * b + m4, m1 * l + m3 * b + m5);
			const p1 = toPage(m0 * r + m2 * b + m4, m1 * r + m3 * b + m5);
			const p2 = toPage(m0 * l + m2 * t + m4, m1 * l + m3 * t + m5);
			const p3 = toPage(m0 * r + m2 * t + m4, m1 * r + m3 * t + m5);
			const x0 = Math.min(p0[0], p1[0], p2[0], p3[0]);
			const y0 = Math.min(p0[1], p1[1], p2[1], p3[1]);
			const x1 = Math.max(p0[0], p1[0], p2[0], p3[0]);
			const y1 = Math.max(p0[1], p1[1], p2[1], p3[1]);
			if (!Number.isFinite(x0 + y0 + x1 + y1)) continue;
			(type === FPDF_PAGEOBJ_IMAGE ? images : paths).push([x0, y0, x1, y1]);
		}
	};
	try {
		walk(
			P.FPDFPage_CountObjects(page),
			(i) => P.FPDFPage_GetObject(page, i),
			[1, 0, 0, 1, 0, 0],
			0,
		);
	} finally {
		P.pdfium.wasmExports.free(mem);
	}
	return { images, paths };
}

/** Text lines from PDFium's text page, in page points. */
export function readFigureLines(
	ctx: FigureContext,
	page: number,
): FigureLine[] {
	const { P, toPage } = ctx;
	const tp = loadTextPage(P, page);
	if (!tp) return [];
	const rect = P.pdfium.wasmExports.malloc(16);
	let f32Buf: ArrayBufferLike | null = null;
	let f32View: Float32Array | null = null;
	const f32 = () => {
		const buf = ctx.heap().buffer;
		if (buf !== f32Buf) {
			f32Buf = buf;
			f32View = new Float32Array(buf, rect, 4);
		}
		return f32View!;
	};
	try {
		const n = Math.max(0, P.FPDFText_CountChars(tp));
		const codes = new Uint32Array(n);
		const boxes = new Float32Array(n * 4);
		for (let i = 0; i < n; i++) {
			codes[i] = P.FPDFText_GetUnicode(tp, i);
			if (
				P.FPDFText_IsGenerated(tp, i) ||
				!P.FPDFText_GetLooseCharBox(tp, i, rect)
			)
				continue;
			const f = f32();
			const a = toPage(f[0]!, f[1]!);
			const b = toPage(f[2]!, f[3]!);
			const off = i * 4;
			boxes[off] = a[0] < b[0] ? a[0] : b[0];
			boxes[off + 1] = a[1] < b[1] ? a[1] : b[1];
			boxes[off + 2] = a[0] > b[0] ? a[0] : b[0];
			boxes[off + 3] = a[1] > b[1] ? a[1] : b[1];
		}
		return linesFromChars(codes, boxes);
	} finally {
		P.pdfium.wasmExports.free(rect);
		P.FPDFText_ClosePage(tp);
	}
}
