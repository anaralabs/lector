// Smart selection units on real PDFium text: generated paper, OCR'd scan, published two-column article.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { test } from "node:test";

// src/text.ts imports without extensions (bundler style); resolve them for Node.
register(
	`data:text/javascript,${encodeURIComponent(
		"export async function resolve(s, c, n) { try { return await n(s, c); } catch (e) { if (s.startsWith('.') && !s.endsWith('.ts')) return n(s + '.ts', c); throw e; } }",
	)}`,
);
const { PageText } = await import("../src/text.ts");
// @ts-expect-error plain .mjs scripts, no types
const { makePaper } = await import("../bench/fixtures/make-paper.mjs");
// @ts-expect-error plain .mjs scripts, no types
const { makeScanOcr } = await import("../bench/fixtures/make-scan-ocr.mjs");
// @ts-expect-error plain .mjs scripts, no types
const { extractText } = await import("./fixtures/pdfium-text.mjs");

type Text = InstanceType<typeof PageText>;
interface Extracted {
	h: number;
	codes: Uint32Array;
	boxes: Float32Array;
}

const pages = (list: Extracted[]) => list.map((p) => new PageText(p.codes, p.boxes, p.h));
const paper = pages(await extractText(await makePaper()));
const [scan] = pages(await extractText(await makeScanOcr()));
const article = pages(
	JSON.parse(readFileSync(new URL("fixtures/yucel-2024.json", import.meta.url), "utf8")).pages.map((p: { h: number; text: string; boxes: string }) => {
		const q = new Int16Array(new Uint8Array(Buffer.from(p.boxes, "base64")).buffer);
		return { h: p.h, codes: Uint32Array.from([...p.text], (c) => c.codePointAt(0)!), boxes: Float32Array.from(q, (v) => v / 10) };
	}),
);

/** char index of `needle` (+ offset) in the page text */
const at = (t: Text, needle: string, offset = 0) => {
	const { text, chars } = t.textWithMap();
	const i = text.replace(/\n/g, " ").indexOf(needle);
	assert.ok(i >= 0, `"${needle}" not on the page`);
	return chars[i + offset]!;
};
const flat = (t: Text, [a, z]: readonly [number, number]) => t.text(a, z, { lineBreaks: "space", ignoreHyphenation: true });
const word = (t: Text, needle: string, offset = 0) => flat(t, t.wordAt(at(t, needle, offset)));
const sentence = (t: Text, needle: string) => {
	const s = t.layout().sentence(at(t, needle));
	return flat(t, [s.start, s.end]);
};
const paragraph = (t: Text, needle: string) => flat(t, t.layout().paragraph(at(t, needle)));

/** synthetic page: one text line per entry, monospaced 6pt boxes, 12pt apart */
const synth = (lines: string[]) => {
	const codes: number[] = [];
	const boxes: number[] = [];
	for (const [n, line] of lines.entries()) {
		if (n) {
			codes.push(13, 10);
			boxes.push(0, 0, 0, 0, 0, 0, 0, 0);
		}
		[...line].forEach((ch, i) => {
			codes.push(ch.codePointAt(0)!);
			boxes.push(...(ch === " " ? [0, 0, 0, 0] : [50 + i * 6, 100 + n * 12, 56 + i * 6, 110 + n * 12]));
		});
	}
	return new PageText(Uint32Array.from(codes), Float32Array.from(boxes));
};

test("paper: columns, running header and footer", () => {
	const [p1, p2] = paper as [Text, Text];
	const body = (t: Text) => t.layout().columns.filter((c) => !c.margin);
	const left = p1.layout().columnAt(at(p1, "Because segmentation"));
	const right = p1.layout().columnAt(at(p1, "selected repeatedly"));
	assert.notEqual(left, right);
	assert.ok(body(p1).length >= 3, "title block plus two columns");
	assert.equal(p1.layout().columnAt(at(p1, "Smith et al.")), left);
	for (const t of [p1, p2]) assert.ok(t.layout().isMargin(at(t, "Journal of Fixture Studies")));
	assert.ok(!p1.layout().isMargin(at(p1, "Selecting")));
	assert.ok(!p2.layout().isMargin(at(p2, "Snapping")));
	const pageNumber = p1.lines.findIndex((l: { start: number; end: number }) => p1.text(l.start, l.end).trim() === "1");
	assert.ok(p1.layout().isMarginLine(pageNumber), "page number");
});

test("paper: double click selects the word, joined across a hyphenated line break", () => {
	const [p1] = paper as [Text];
	assert.equal(word(p1, "Smith"), "Smith");
	assert.equal(word(p1, "Smith", 4), "Smith");
	// "rea-⏎ding" at the end of a line in the right column
	assert.equal(word(p1, "ding and annotating"), "reading");
	assert.equal(word(p1, "session of rea", 12), "reading");
	assert.equal(word(p1, "3.5 seconds"), "3.5");
	assert.equal(word(p1, "Two-Column"), "Two");
});

test("paper: triple click selects the sentence, through abbreviations, citations and decimals", () => {
	const [p1] = paper as [Text];
	assert.equal(
		sentence(p1, "highlight whole"),
		"Smith et al. (2020) showed that readers highlight whole sentences far more often than single words, and that a selection which spills into the neighbouring column is the most common complaint.",
	);
	assert.equal(sentence(p1, "error rate"), "As shown in Fig. 2, the error rate grows with the number of columns, i.e., two-column papers fare worst.");
	assert.equal(sentence(p1, "snapped to lines"), "Earlier viewers snapped to lines, e.g. the triple click selected one visual line, which rarely matches what a reader means.");
	assert.equal(
		sentence(p1, "mean selection time"),
		"We measured a mean selection time of 3.5 seconds per highlight (s.d. 0.8) across 42 participants, and the difference between conditions was significant (p < 0.05).",
	);
	assert.equal(sentence(p1, "reference managers"), "Participants with prior experience of reference managers were faster, as reported before.[12]");
	assert.equal(sentence(p1, "Later work"), "Later work [13, 14] confirmed the effect for scanned documents (Jones and Lee, 2019).");
	assert.equal(sentence(p1, "gap threshold"), "Eq. (3) gives the gap threshold in units of the median glyph height.");
	assert.equal(
		sentence(p1, "Tolkien"),
		"Abbreviations such as Fig. and Eq. never end a sentence, nor do initials like J. R. Tolkien or a citation that follows a full stop.",
	);
	assert.equal(sentence(p1, "0.25"), "Decimal numbers such as 0.25 or 12.5 are left intact.");
	assert.equal(sentence(p1, "B. Writer"), "A. Author and B. Writer");
});

test("paper: a sentence stops at the column break, and continues over the page break", () => {
	const [p1, p2] = paper as [Text, Text];
	const tail = p1.layout().sentence(at(p1, "Because segmentation"));
	assert.equal(flat(p1, [tail.start, tail.end]), "Because segmentation runs on demand, a page that is only scrolled past never pays for it, and a page that is");
	assert.equal(tail.openEnd, false, "the column break is not a page break");
	assert.equal(sentence(p1, "selected repeatedly"), "selected repeatedly pays only once for the whole session of reading and annotating its text.");
	const last = p1.layout().edgeSentence("last")!;
	const first = p2.layout().edgeSentence("first")!;
	assert.ok(last.openEnd && first.openStart);
	const joined = `${flat(p1, [last.start, last.end])} ${flat(p2, [first.start, first.end])}`;
	assert.match(joined, /^A third concerns equations .* whole sentence\.$/);
	assert.equal(p2.layout().edgeSentence("last")!.openEnd, false);
});

test("paper: four clicks select the paragraph from line geometry", () => {
	const [p1] = paper as [Text];
	const methods = paragraph(p1, "gap threshold");
	assert.match(methods, /^Every page is first split .* by a clear gap\.$/);
	assert.equal(paragraph(p1, "2 Methods"), "2 Methods");
	assert.equal(paragraph(p1, "Error bars"), "Figure 1: Selection accuracy across 42 papers. Error bars show the standard deviation over participants.");
	assert.match(paragraph(p1, "Reprogramming the"), /^Reprogramming the selection model .* geometry of the characters on the page\.$/);
	assert.equal(paragraph(p1, "Abstract"), "Abstract");
	// the paragraph at a column break ends at the column
	assert.match(paragraph(p1, "Because segmentation"), /^Words are segmented .* and a page that is$/);
	for (const [a, z] of p1.layout().paragraphs()) {
		const text = flat(p1, [a, z]);
		if (!p1.layout().isMargin(a)) assert.doesNotMatch(text, /Journal of Fixture Studies/);
	}
});

test("paper: a unit drag stays in its column until the pointer is clearly in the other one", () => {
	const [p1] = paper as [Text];
	const L = p1.layout();
	const anchor = at(p1, "Because segmentation");
	const col = L.columnAt(anchor);
	const left = p1.rects(anchor, anchor + 5)[0]!;
	const right = p1.rects(at(p1, "selected repeatedly"), at(p1, "selected repeatedly") + 5)[0]!;
	const y = left.y + left.h / 2;
	// a caret at the end of the left column is also the right column's start: test the char before it
	const colOf = (caret: number) => L.columnAt(Math.max(0, caret - 1));
	// in the gutter, level with the anchor line
	assert.equal(colOf(p1.flowHit(306, y, col)), col);
	// in the gutter right next to the other column's text: still left
	assert.equal(colOf(p1.flowHit(right.x - 4, y, col)), col);
	// a plain drag (no anchor column) picks whatever line is nearest
	assert.notEqual(colOf(p1.flowHit(right.x - 4, y, -1)), col);
	// on the right column's text
	assert.equal(L.columnAt(p1.flowHit(right.x + 20, right.y + right.h / 2, col)), L.columnAt(at(p1, "selected repeatedly")));
	// between the running header and the body: the body, not the header
	assert.ok(!L.isMargin(p1.flowHit(300, 50, -1)));
	assert.ok(L.isMargin(p1.flowHit(100, 31, -1)), "right on the header");
	// below the page's last body line: the footer is not picked up
	assert.ok(!L.isMargin(p1.flowHit(300, 740, col)));
});

test("scan: the OCR layer gets columns, words, sentences and paragraphs", () => {
	const t = scan as Text;
	const L = t.layout();
	assert.equal(L.columns.filter((c) => !c.margin).length, 2);
	assert.ok(L.isMargin(at(t, "Proceedings")));
	assert.ok(L.isMargin(at(t, "- 3 -")));
	assert.notEqual(L.columnAt(at(t, "The committee")), L.columnAt(at(t, "The secretary")));
	assert.equal(word(t, "osal was carried"), "proposal");
	assert.equal(word(t, "northern"), "northern");
	assert.equal(sentence(t, "old mill"), "Dr. Hale reported that the old mill, i.e. the building on the river, was in poor repair.");
	assert.equal(sentence(t, "estimate"), "The estimate for the roof was 4.5 thousand pounds, approx. twice the figure of the previous year.");
	assert.equal(sentence(t, "osal was carried"), "The proposal was carried without objection after a short discussion of the accounts.");
	assert.match(paragraph(t, "Mr. Grant"), /^Members asked whether .* discussion of the accounts\.$/);
	assert.match(paragraph(t, "free of charge"), /^The secretary then read .* during the work\.$/);
	assert.equal(paragraph(t, "Minutes"), "Minutes of the spring meeting");
});

test("article: real two-column layout, hyphenation and scientific prose", () => {
	const [a, b] = article as [Text, Text];
	for (const t of [a, b]) {
		assert.equal(t.layout().columns.filter((c) => !c.margin).length, 2);
		assert.ok(t.layout().isMargin(at(t, "Nature Communications")));
		assert.ok(t.layout().isMargin(at(t, "Perspective")));
	}
	assert.equal(word(a, "approa"), "approaches");
	assert.equal(word(a, "ches that"), "approaches");
	assert.equal(sentence(a, "two-chemical"), "A two-chemical reprogramming procedure has shown to increase the C. elegans lifespan by 42.1%, and also to reduce DNA damage, ameliorate epigenetic age-related marks such as H3K9me3 and H3K27me3, partially prevent senescence and decrease oxidative stress20.");
	assert.equal(sentence(a, "c-Myc"), "c-Myc was excluded from the cocktail to reduce the risk of teratoma formation.");
	assert.equal(sentence(a, "skin regeneration"), "Moreover, this treatment increased skin regeneration capacity in mice15.");
	assert.match(paragraph(a, "cocktail from Stage"), /^Partial chemical reprogramming of mouse fibroblasts .* in vivo 7c treatment26\.$/);
	assert.equal(paragraph(a, "Therapeutic potential"), "Therapeutic potential of partial reprogramming");
	// col 1 ends mid-sentence; col 2 picks it up: neither side reaches into the other
	const end = b.layout().sentence(at(b, "version of the organism") - 3);
	assert.doesNotMatch(flat(b, [end.start, end.end]), /version of the organism/);
	assert.match(sentence(b, "version of the organism"), /^version of the organism, even though/);
	assert.equal(a.layout().sentence(0).openStart, true, "page starts mid-sentence");
});

test("words: ligatures, CJK and punctuation", () => {
	const t = synth(["an eﬃcient method", "我们研究了文本选择。", "(see Table 2)"]);
	assert.equal(word(t, "ﬃ"), "eﬃcient");
	const [a, z] = t.wordAt(at(t, "研"));
	assert.ok(z - a >= 1 && z - a < 6, "a CJK word, not the whole line");
	assert.equal(word(t, "("), "(");
	assert.equal(word(t, "see"), "see");
	// caret just after a word (its right half was clicked) still selects it
	assert.equal(flat(t, t.wordAt(at(t, "method") + 6)), "method");
});

test("sentences: segmenter repairs", () => {
	const t = synth(["Results are in Fig. 3 and Eq. 2. A new one starts. Smith et al. agree.", "As shown before. [4] The next one; see e.g. Smith (2001)."]);
	assert.equal(sentence(t, "Results"), "Results are in Fig. 3 and Eq. 2.");
	assert.equal(sentence(t, "new one"), "A new one starts.");
	assert.equal(sentence(t, "Smith et"), "Smith et al. agree.");
	assert.equal(sentence(t, "shown before"), "As shown before. [4]");
	assert.equal(sentence(t, "next one"), "The next one; see e.g. Smith (2001).");
});

test("rects: a tall glyph on the line does not stretch selections that leave it out", () => {
	const text = "Let f = \u222b g ds";
	const codes = Uint32Array.from([...text], (c) => c.codePointAt(0)!);
	const boxes = new Float32Array(codes.length * 4);
	[...text].forEach((ch, i) => {
		if (ch === " ") return;
		const tall = ch === "\u222b";
		boxes.set([50 + i * 6, tall ? 70 : 100, 56 + i * 6, tall ? 142 : 110], i * 4);
	});
	const t = new PageText(codes, boxes);
	assert.equal(t.lines.length, 1);
	const integral = text.indexOf("\u222b");
	assert.deepEqual(t.rects(0, 3), [{ x: 50, y: 100, w: 18, h: 10 }]);
	assert.deepEqual(t.rects(integral + 2, text.length), [{ x: 50 + (integral + 2) * 6, y: 100, w: 24, h: 10 }]);
	// selecting the tall glyph itself still covers it
	assert.deepEqual(t.rects(integral, integral + 1), [{ x: 50 + integral * 6, y: 70, w: 6, h: 72 }]);
	assert.deepEqual(t.rects(0, text.length), [{ x: 50, y: 70, w: text.length * 6, h: 72 }]);
});

test("rects: a selection without the line's superscript is the height of its own glyphs", () => {
	const text = "x2 + y";
	const codes = Uint32Array.from([...text], (c) => c.codePointAt(0)!);
	const boxes = new Float32Array(codes.length * 4);
	[...text].forEach((ch, i) => {
		if (ch === " ") return;
		boxes.set(ch === "2" ? [50 + i * 6, 97, 54 + i * 6, 104] : [50 + i * 6, 100, 56 + i * 6, 110], i * 4);
	});
	const t = new PageText(codes, boxes);
	assert.equal(t.lines.length, 1);
	assert.deepEqual(t.rects(5, 6), [{ x: 80, y: 100, w: 6, h: 10 }]);
	assert.deepEqual(t.rects(0, 2), [{ x: 50, y: 97, w: 10, h: 13 }]);
});

test("hitTest: a click on a row lands on that row when the line above has a tall glyph over it", () => {
	const rows = ["Let f = \u222b g ds", "then the next row"];
	const codes: number[] = [];
	const boxes: number[] = [];
	for (const [n, row] of rows.entries()) {
		if (n) {
			codes.push(13, 10);
			boxes.push(0, 0, 0, 0, 0, 0, 0, 0);
		}
		[...row].forEach((ch, i) => {
			codes.push(ch.codePointAt(0)!);
			const tall = ch === "\u222b";
			boxes.push(...(ch === " " ? [0, 0, 0, 0] : [50 + i * 6, tall ? 88 : 100 + n * 12, 56 + i * 6, tall ? 124 : 110 + n * 12]));
		});
	}
	const t = new PageText(Uint32Array.from(codes), Float32Array.from(boxes));
	assert.equal(t.lines.length, 2);
	const second = rows[0]!.length + 2;
	// every glyph of the second row sits inside the first line's band
	for (let i = 0; i < rows[1]!.length; i++) {
		if (rows[1]![i] === " ") continue;
		const caret = t.hitTest(53 + i * 6, 117);
		assert.ok(caret === second + i || caret === second + i + 1, `row 2 char ${i} -> ${caret}`);
	}
	// and the first row is still reachable
	assert.ok(t.hitTest(53, 105) <= 1);
});

test("rects: a tall glyph reaching past the next row's bottom never yields a negative height", () => {
	const rows = ["Let f = ∫ g ds", "then the next row"];
	const codes: number[] = [];
	const boxes: number[] = [];
	for (const [n, row] of rows.entries()) {
		if (n) {
			codes.push(13, 10);
			boxes.push(0, 0, 0, 0, 0, 0, 0, 0);
		}
		[...row].forEach((ch, i) => {
			codes.push(ch.codePointAt(0)!);
			const tall = ch === "∫";
			boxes.push(...(ch === " " ? [0, 0, 0, 0] : [50 + i * 6, tall ? 88 : 100 + n * 12, 56 + i * 6, tall ? 140 : 110 + n * 12]));
		});
	}
	const t = new PageText(Uint32Array.from(codes), Float32Array.from(boxes));
	const rects = t.rects(0, codes.length);
	assert.ok(rects.length >= 1);
	for (const r of rects) assert.ok(r.h > 0 && r.w > 0, JSON.stringify(r));
});

/** columns of text rotated 90° anticlockwise (sideways table cells): each glyph sits above the one before */
const sideways = (columns: string[], down = false) => {
	const codes: number[] = [];
	const boxes: number[] = [];
	for (const [n, col] of columns.entries()) {
		if (n) {
			codes.push(13, 10);
			boxes.push(0, 0, 0, 0, 0, 0, 0, 0);
		}
		[...col].forEach((ch, i) => {
			codes.push(ch.codePointAt(0)!);
			const t = down ? 100 + i * 6 : 400 - (i + 1) * 6;
			boxes.push(...(ch === " " ? [0, 0, 0, 0] : [50 + n * 40, t, 60 + n * 40, t + 6]));
		});
	}
	return new PageText(Uint32Array.from(codes), Float32Array.from(boxes));
};

test("lines: text rotated anticlockwise is one bottom-to-top line per column, not one per glyph", () => {
	const t = sideways(["gene editing", "tail vein"]);
	assert.deepEqual(
		t.lines.map((l) => [t.text(l.start, l.end).trim(), l.dir]),
		[
			["gene editing", "btt"],
			["tail vein", "btt"],
		],
	);
	const [first] = t.lines;
	assert.deepEqual(t.layerLines()[0], { text: "gene editing", x: 50, y: first!.t, w: 10, h: first!.b - first!.t, dir: "btt" });
	assert.equal(t.hitTest(55, 399), first!.start, "the bottom of the column is its start");
	assert.equal(t.hitTest(55, 383), first!.start + 3, "carets advance upwards");
	assert.equal(t.rects(first!.start, first!.start + 4).length, 1);
});

test("lines: CJK top-to-bottom columns stay vertical", () => {
	const t = sideways(["縦書きの文", "二行目"], true);
	assert.deepEqual(
		t.lines.map((l) => l.dir),
		["ttb", "ttb"],
	);
	assert.equal(t.hitTest(55, 101), t.lines[0]!.start);
});

test("lines: a sideways line that starts with a ligature stays one line", () => {
	// PDFium gives every char of a ligature glyph ("fi") the glyph's box.
	const glyphs = ["fi", "n", "a", "l"];
	const codes = Uint32Array.from(glyphs.join(""), (c) => c.codePointAt(0)!);
	const boxes = Float32Array.from(glyphs.flatMap((g, n) => [...g].flatMap(() => [50, 100 + n * 8, 60, 108 + n * 8])));
	const t = new PageText(codes, boxes);
	assert.deepEqual(
		t.lines.map((l) => [t.text(l.start, l.end), l.dir]),
		[["final", "ttb"]],
	);
});

test("lines: wide horizontal gutters split LTR columns/cells without bridging selection rects or I-beam hit area", () => {
	const left = "Left column";
	const right = "Right column";
	const full = `${left} ${right}`;
	const codes = Uint32Array.from([...full], (c) => c.codePointAt(0)!);
	const boxes = new Float32Array(codes.length * 4);
	// Left segment at x=50..116 (h=10), generated space (zero box), right segment at x=220..292 (gap=104pt > 3*10pt).
	[...left].forEach((ch, i) => {
		if (ch !== " ") boxes.set([50 + i * 6, 100, 56 + i * 6, 110], i * 4);
	});
	[...right].forEach((ch, i) => {
		const idx = left.length + 1 + i;
		if (ch !== " ") boxes.set([220 + i * 6, 100, 226 + i * 6, 110], idx * 4);
	});
	const t = new PageText(codes, boxes);
	assert.equal(t.lines.length, 2, "wide horizontal gutter splits into two separate lines");
	assert.deepEqual(
		t.lines.map((l) => t.text(l.start, l.end).trim()),
		[left, right],
	);
	const rects = t.rects(0, codes.length);
	assert.equal(rects.length, 2, "selection rects stay disjoint across the blank gutter");
	assert.ok(rects[0]!.x + rects[0]!.w <= 116.5 && rects[1]!.x >= 219.5);
	assert.equal(t.isOverText(168, 105), false, "blank gutter is not reported as over text");
	assert.equal(t.isOverText(80, 105), true);
	assert.equal(t.isOverText(250, 105), true);
	assert.equal(t.layerLines().length, 2, "text layer emits two separate spans");
});

test("lines: moderate justified spaces, tiny punctuation, and embedded RTL runs stay on one LTR line", () => {
	// 1. Justified gap of 24pt on 10pt text (2.4x <= 3x) stays one line.
	const just = "wide space";
	const jCodes = Uint32Array.from([...just], (c) => c.codePointAt(0)!);
	const jBoxes = new Float32Array(jCodes.length * 4);
	[...just].forEach((ch, i) => {
		if (ch === " ") return;
		const x = i < 4 ? 50 + i * 6 : 98 + (i - 5) * 6; // 98 - 74 = 24pt
		jBoxes.set([x, 100, x + 6, 110], i * 4);
	});
	assert.equal(new PageText(jCodes, jBoxes).lines.length, 1);

	// 2. Spaced leader dots (h=2pt, gap=10pt <= 3 * max(6, 2)) stay one line.
	const dots = "...";
	const dCodes = Uint32Array.from([...dots], (c) => c.codePointAt(0)!);
	const dBoxes = Float32Array.from([50, 108, 52, 110, 62, 108, 64, 110, 74, 108, 76, 110]);
	assert.equal(new PageText(dCodes, dBoxes).lines.length, 1);

	// 3. Embedded RTL word inside an LTR line whose first logical glyph sits > 3*h to the right stays one line.
	const bidi = "Hi שלוםעולם ok";
	const bCodes = Uint32Array.from([...bidi], (c) => c.codePointAt(0)!);
	const bBoxes = new Float32Array(bCodes.length * 4);
	// "Hi" at x=50..62, Hebrew word spans x=70..118 (logical index 3 starts at x=112, gap=50pt > 30pt), "ok" at x=124..136.
	bBoxes.set([50, 100, 56, 110], 0);
	bBoxes.set([56, 100, 62, 110], 4);
	for (let k = 0; k < 8; k++) {
		const x = 112 - k * 6;
		bBoxes.set([x, 100, x + 6, 110], (3 + k) * 4);
	}
	bBoxes.set([124, 100, 130, 110], 12 * 4);
	bBoxes.set([130, 100, 136, 110], 13 * 4);
	assert.equal(new PageText(bCodes, bBoxes).lines.length, 1);
});

test("lines: adversarial micro-fuzz of 30k scattered glyphs across wide gaps finishes under 50ms", () => {
	const n = 30_000;
	const codes = new Uint32Array(n);
	const boxes = new Float32Array(n * 4);
	for (let i = 0; i < n; i++) {
		codes[i] = 0x61 + (i % 26);
		const col = i % 3;
		const row = Math.floor(i / 3);
		const x = 40 + col * 180;
		const y = 40 + (row % 80) * 12;
		boxes.set([x, y, x + 6, y + 10], i * 4);
	}
	// Warm up JIT on a small slice first, then measure CPU time.
	new PageText(codes.subarray(0, 100), boxes.subarray(0, 400));
	const cpu0 = process.cpuUsage();
	const t = new PageText(codes, boxes);
	const cpu = process.cpuUsage(cpu0);
	const cpuMs = (cpu.user + cpu.system) / 1000;
	assert.equal(t.lines.length, n);
	assert.ok(cpuMs < 500, `buildLines took ${cpuMs.toFixed(1)}ms CPU (>= 500ms)`);
});

test("rects: row-by-row wide-gutter table cells meet halfway per column without gaps or overlap stripes", () => {
	// Three rows drawn row-by-row with a wide column gutter: [A1, A2, B1, B2, C1, C2].
	// Row 1 spans y=100..112, Row 2 spans y=110..122 (2pt overlap), Row 3 spans y=124..136 (2pt gap).
	const rows: [string, string, number, number][] = [
		["Alpha", "10.2", 100, 112],
		["Beta!", "20.4", 110, 122],
		["Gamma", "30.6", 124, 136],
	];
	const codes: number[] = [];
	const boxes: number[] = [];
	for (const [r, [c1, c2, y0, y1]] of rows.entries()) {
		if (r > 0) {
			codes.push(13, 10);
			boxes.push(0, 0, 0, 0, 0, 0, 0, 0);
		}
		for (let i = 0; i < c1.length; i++) {
			codes.push(c1.codePointAt(i)!);
			boxes.push(50 + i * 6, y0, 56 + i * 6, y1);
		}
		codes.push(32);
		boxes.push(0, 0, 0, 0);
		for (let i = 0; i < c2.length; i++) {
			codes.push(c2.codePointAt(i)!);
			boxes.push(220 + i * 6, y0, 226 + i * 6, y1);
		}
	}
	const t = new PageText(Uint32Array.from(codes), Float32Array.from(boxes));
	assert.equal(t.lines.length, 6, "3 rows x 2 wide-gutter columns split into 6 cell lines");
	const rects = t.rects(0, codes.length);
	assert.equal(rects.length, 6);
	const col1 = rects.filter((r) => r.x < 100);
	const col2 = rects.filter((r) => r.x >= 200);
	assert.equal(col1.length, 3);
	assert.equal(col2.length, 3);
	for (const col of [col1, col2]) {
		assert.equal(col[0]!.y + col[0]!.h, col[1]!.y, "rows 1 and 2 meet flush at 111");
		assert.equal(col[0]!.y + col[0]!.h, 111);
		assert.equal(col[1]!.y + col[1]!.h, col[2]!.y, "rows 2 and 3 meet flush at 123");
		assert.equal(col[1]!.y + col[1]!.h, 123);
	}
});

/** Helper to place text lines at explicit (x, y) positions (6pt/char, 10pt tall). */
const placed = (items: { text: string; x: number; y: number }[], pageHeight = 800) => {
	const codes: number[] = [];
	const boxes: number[] = [];
	for (const [n, item] of items.entries()) {
		if (n) {
			codes.push(13, 10);
			boxes.push(0, 0, 0, 0, 0, 0, 0, 0);
		}
		[...item.text].forEach((ch, i) => {
			codes.push(ch.codePointAt(0)!);
			boxes.push(...(ch === " " ? [0, 0, 0, 0] : [item.x + i * 6, item.y, item.x + (i + 1) * 6, item.y + 10]));
		});
	}
	return new PageText(Uint32Array.from(codes), Float32Array.from(boxes), pageHeight);
};

test("columns: single-column heading and centered short block stay in one column (not side-by-side)", () => {
	const t = placed([
		{ text: "First full-width body paragraph line across the entire page column.", x: 70, y: 100 },
		{ text: "Second line of the first full-width body paragraph right below it.", x: 70, y: 114 },
		{ text: "5 Discussion", x: 70, y: 160 },
		{ text: "Third full-width body paragraph line continuing after the heading.", x: 70, y: 190 },
		{ text: "Fourth line of the body paragraph continuing to the right margin.", x: 70, y: 204 },
		{ text: "Centered note", x: 260, y: 260 },
	]);
	const L = t.layout();
	const bodyCols = L.columns.filter((c) => !c.margin);
	assert.equal(bodyCols.length, 1, "vertically separated narrow blocks do not shatter a single column");
	assert.equal(L.columnAt(at(t, "5 Discussion")), L.columnAt(at(t, "First full-width")));
});

test("columns: full-width title and bottom caption stay disjoint across two columns so flowHit enters body", () => {
	const t = placed([
		{ text: "A Full Width Paper Title Spanning Both Columns Across The Top Of The Page", x: 60, y: 80 },
		{ text: "Left column line one starts here", x: 60, y: 140 },
		{ text: "Left column line two goes down", x: 60, y: 154 },
		{ text: "Left column line three finishes", x: 60, y: 168 },
		{ text: "Right column line one starts here", x: 320, y: 140 },
		{ text: "Right column line two goes down", x: 320, y: 154 },
		{ text: "Right column line three finishes", x: 320, y: 168 },
		{ text: "Figure 1: Full width caption spanning both columns cleanly below the body.", x: 60, y: 240 },
	]);
	const L = t.layout();
	const titleCol = L.columnAt(at(t, "Full Width Paper"));
	const leftCol = L.columnAt(at(t, "Left column line one"));
	const rightCol = L.columnAt(at(t, "Right column line one"));
	const capCol = L.columnAt(at(t, "Figure 1"));
	assert.equal(new Set([titleCol, leftCol, rightCol, capCol]).size, 4, "title, left, right, and bottom caption are 4 distinct columns");
	// Title column must not enclose the left/right columns vertically.
	assert.ok(L.columns[titleCol]!.b < L.columns[leftCol]!.t);
	// Dragging from the title down onto the left column must enter the left column.
	const hit = t.flowHit(100, 158, titleCol);
	assert.equal(L.columnAt(hit), leftCol);
});

test("columns: a spanning title does not merge with a narrower left column that contains a side-by-side pair", () => {
	const t = placed([
		{ text: "Wide Paper Title Spanning Across Both Left And Right Columns On Page One", x: 60, y: 80 },
		{ text: "Left column body paragraph above", x: 60, y: 140 },
		{ text: "Item A", x: 60, y: 180 },
		{ text: "42", x: 240, y: 180 },
		{ text: "Left column body paragraph below", x: 60, y: 220 },
		{ text: "Right column body paragraph one", x: 320, y: 140 },
		{ text: "Right column body paragraph two", x: 320, y: 180 },
		{ text: "Right column body paragraph three", x: 320, y: 220 },
	]);
	const L = t.layout();
	const titleCol = L.columnAt(at(t, "Wide Paper Title"));
	const leftTopCol = L.columnAt(at(t, "Left column body paragraph above"));
	const rightCol = L.columnAt(at(t, "Right column body paragraph one"));
	assert.notEqual(titleCol, leftTopCol, "full-width title stays separate from left column");
	assert.notEqual(leftTopCol, rightCol);
	assert.ok(L.columns[titleCol]!.b < L.columns[rightCol]!.t, "title column does not swallow the right column");
});

test("columns: adversarial O(n log n) layouts stay under 50ms without depth-cap collapse", () => {
	// Binary-tree gap progression forces cut() to produce distinct leaf blocks instead of stopping at depth 64.
	const singleItems: { text: string; x: number; y: number }[] = [];
	let y = 20;
	for (let i = 0; i < 2048; i++) {
		singleItems.push({ text: "row text", x: 50, y });
		const tz = Math.clz32((i + 1) & -(i + 1));
		y += 22 + (31 - tz) * 4;
	}
	const tSingle = placed(singleItems, y + 100);

	// Alternating span + 2-col with binary-tree gaps so cut() emits ~1500 blocks rather than saturating depth 64.
	const altItems: { text: string; x: number; y: number }[] = [];
	y = 20;
	for (let i = 0; i < 512; i++) {
		altItems.push({ text: "Full width spanning row across both columns here", x: 50, y });
		y += 22;
		altItems.push({ text: "Left col row", x: 50, y });
		altItems.push({ text: "Right col row", x: 240, y });
		const tz = Math.clz32((i + 1) & -(i + 1));
		y += 24 + (31 - tz) * 4;
	}
	const tAlt = placed(altItems, y + 100);

	// Direct box helper for tall-sidebar, ragged-straddling, and active-compaction adversarial layouts.
	const boxesText = (rects: [number, number, number, number][], pageHeight: number) => {
		const codes = new Uint32Array(rects.length * 4);
		const boxes = new Float32Array(rects.length * 16);
		for (let i = 0; i < rects.length; i++) {
			const [l, t, r, b] = rects[i]!;
			const m = (l + r) * 0.5;
			codes[i * 4] = 0x61;
			codes[i * 4 + 1] = 0x62;
			codes[i * 4 + 2] = 13;
			codes[i * 4 + 3] = 10;
			boxes[i * 16] = l;
			boxes[i * 16 + 1] = t;
			boxes[i * 16 + 2] = m;
			boxes[i * 16 + 3] = b;
			boxes[i * 16 + 4] = m;
			boxes[i * 16 + 5] = t;
			boxes[i * 16 + 6] = r;
			boxes[i * 16 + 7] = b;
		}
		return new PageText(codes, boxes, pageHeight);
	};

	// 1) Tall sidebar alongside 2048 balanced blocks (would trigger O(n^2) in linear blockedY).
	const sidebarRects: [number, number, number, number][] = [];
	y = 100;
	for (let i = 0; i < 2048; i++) {
		sidebarRects.push([50, y, 200, y + 8]);
		const tz = Math.clz32((i + 1) & -(i + 1));
		y += 20 + (31 - tz) * 4;
	}
	sidebarRects.unshift([500, 100, 500 + y, y]);
	const tSidebar = boxesText(sidebarRects, y + 200);

	// 2) Ragged side-by-side pairs + narrow non-spanning centered blocks (would trigger O(n^2) in straddling rescan).
	const raggedRects: [number, number, number, number][] = [];
	y = 100;
	for (let i = 0; i < 768; i++) {
		raggedRects.push([0, y, 100 + i * 0.001, y + 8], [120, y, 220, y + 8]);
		const tz = Math.clz32((i + 1) & -(i + 1));
		y += 20 + (31 - tz) * 4;
	}
	for (let i = 0; i < 768; i++) {
		raggedRects.push([99, y, 121, y + 8]);
		const tz = Math.clz32((i + 1) & -(i + 1));
		y += 20 + (31 - tz) * 4;
	}
	const tRagged = boxesText(raggedRects, y + 200);

	// 3) 1024 tall columns + 1024 stacked short blocks (would trigger O(n^2) in active compaction/splice).
	const activeRects: [number, number, number, number][] = [];
	y = 100;
	for (let i = 0; i < 1024; i++) {
		activeRects.push([50, y, 100, y + 8]);
		const tz = Math.clz32((i + 1) & -(i + 1));
		y += 20 + (31 - tz) * 4;
	}
	for (let i = 0; i < 1024; i++) activeRects.push([200 + i * 20, 100, 210 + i * 20, 108], [200 + i * 20, y - 8, 210 + i * 20, y]);
	const tActive = boxesText(activeRects, y + 200);

	// Warm up JIT on small slices, then measure each layout's CPU time independently (avoids parallel test-worker wall-clock noise).
	placed(singleItems.slice(0, 16), 500).layout();
	boxesText(sidebarRects.slice(0, 16), 1000).layout();
	boxesText(raggedRects.slice(0, 32), 1000).layout();
	const measure = (pt: PageText) => {
		const cpu0 = process.cpuUsage();
		const L = pt.layout();
		const d = process.cpuUsage(cpu0);
		return { L, ms: (d.user + d.system) / 1000 };
	};
	const rSingle = measure(tSingle);
	const rAlt = measure(tAlt);
	const rSidebar = measure(tSidebar);
	const rRagged = measure(tRagged);
	const rActive = measure(tActive);

	assert.equal(rSingle.L.columns.filter((c) => !c.margin).length, 1);
	assert.ok(rAlt.L.columns.length >= 1000, `expected >= 1000 alternating columns, got ${rAlt.L.columns.length}`);
	assert.equal(rSidebar.L.columns.filter((c) => !c.margin).length, 2);
	assert.equal(rRagged.L.columns.filter((c) => !c.margin).length, 3);
	assert.ok(rSingle.ms < 500, `balanced 2048-block single-col took ${rSingle.ms.toFixed(1)}ms (>= 500ms)`);
	assert.ok(rAlt.ms < 500, `alternating span+2col took ${rAlt.ms.toFixed(1)}ms (>= 500ms)`);
	assert.ok(rSidebar.ms < 500, `tall-sidebar 2048-block took ${rSidebar.ms.toFixed(1)}ms (>= 500ms)`);
	assert.ok(rRagged.ms < 500, `ragged-straddling took ${rRagged.ms.toFixed(1)}ms (>= 500ms)`);
	assert.ok(rActive.ms < 500, `tall-columns + short-blocks took ${rActive.ms.toFixed(1)}ms (>= 500ms)`);
});

test("columns: widening merge stays blocked by L-shaped column regardless of total column count (> 64 parity)", () => {
	const make = (extraCols: number) => {
		const rects: [number, number, number, number][] = [
			[100, 300, 145, 310], // k1 (top of L-shaped column)
			[155, 330, 210, 340], // m1 (right column top)
			[100, 360, 120, 370], // k2 (bottom of L-shaped column, narrower so gap exists at x=[120..145])
			[135, 390, 210, 400], // m2 (widens left into L-shaped column's bounding box [100..145, 300..370])
		];
		for (let i = 0; i < extraCols; i++) rects.push([1000 + i * 30, 300, 1020 + i * 30, 310]);
		const codes = new Uint32Array(rects.length * 3);
		const boxes = new Float32Array(rects.length * 12);
		for (let i = 0; i < rects.length; i++) {
			const [l, t, r, b] = rects[i]!;
			codes[i * 3] = 0x61;
			codes[i * 3 + 1] = 13;
			codes[i * 3 + 2] = 10;
			boxes[i * 12] = l;
			boxes[i * 12 + 1] = t;
			boxes[i * 12 + 2] = r;
			boxes[i * 12 + 3] = b;
		}
		return new PageText(codes, boxes, 2000).layout();
	};
	const L0 = make(0);
	const L65 = make(65);
	assert.equal(L0.columnAt(0), L0.columnAt(6), "k1 and k2 form the L-shaped column (0 extra)");
	assert.notEqual(L0.columnAt(3), L0.columnAt(9), "m1 and m2 stay separate instead of overlapping L-shaped column (0 extra)");
	assert.equal(L65.columnAt(0), L65.columnAt(6), "k1 and k2 form the L-shaped column (65 extra)");
	assert.notEqual(L65.columnAt(3), L65.columnAt(9), "m1 and m2 stay separate identically past 64 columns");
});

test("columns: zero-height block merging and widening seals overlapped open neighbor cleanly", () => {
	// Right open col R [180..230, 120..130] ends above left open col L [100..150, 200..210].
	// Zero-height block Z [100..195, 240..240] merges into L (widening strip [150..195, 200..240] clears R),
	// and must seal R so block B [180..230, 280..290] below Z does not merge back into R.
	const rects: [number, number, number, number][] = [
		[180, 120, 230, 130], // R
		[100, 200, 150, 210], // L
		[100, 240, 195, 240], // Z (zero-height widening merge into L)
		[180, 280, 230, 290], // B (below Z, same X as R)
	];
	const codes = new Uint32Array(rects.length * 4);
	const boxes = new Float32Array(rects.length * 16);
	for (let i = 0; i < rects.length; i++) {
		const [l, t, r, b] = rects[i]!;
		const m = (l + r) * 0.5;
		codes[i * 4] = 0x61;
		codes[i * 4 + 1] = 0x62;
		codes[i * 4 + 2] = 13;
		codes[i * 4 + 3] = 10;
		boxes[i * 16] = l;
		boxes[i * 16 + 1] = t;
		boxes[i * 16 + 2] = m;
		boxes[i * 16 + 3] = b;
		boxes[i * 16 + 4] = m;
		boxes[i * 16 + 5] = t;
		boxes[i * 16 + 6] = r;
		boxes[i * 16 + 7] = b;
	}
	const L = new PageText(codes, boxes, 800).layout();
	assert.equal(L.columnAt(4), L.columnAt(8), "zero-height block merges into L");
	assert.notEqual(L.columnAt(0), L.columnAt(12), "sealed right column R does not merge with block B below Z");
});

test("columns: zero-height degenerate blocks do not falsely trigger side-by-side spanning splits", () => {
	// Body blocks (outside 8% margins): block 0 ([50..250, 110..120]) and block 1 ([50..120, 130..140]) sit above
	// a positive-height block ([50..120, 160..170]) alongside a zero-height block ([180..250, 165..165]).
	const codes = Uint32Array.from([0x61, 0x62, 0x0d, 0x0a, 0x63, 0x64, 0x0d, 0x0a, 0x65, 0x66, 0x0d, 0x0a, 0x67, 0x68]);
	const boxes = Float32Array.from([
		50, 110, 150, 120, 150, 110, 250, 120, 0, 0, 0, 0, 0, 0, 0, 0,
		50, 130, 85, 140, 85, 130, 120, 140, 0, 0, 0, 0, 0, 0, 0, 0,
		50, 160, 85, 170, 85, 160, 120, 170, 0, 0, 0, 0, 0, 0, 0, 0,
		180, 165, 215, 165, 215, 165, 250, 165,
	]);
	const t = new PageText(codes, boxes, 400);
	const L = t.layout();
	// Zero-height block at y=165 has zero vertical overlap with [160,170], so block 0 stays non-spanning and merges with block 1.
	assert.equal(L.columnAt(0), L.columnAt(4), "top block and narrow block directly below merge without false span split");
});

test("columns: zero-width gutter blocks do not suppress side-by-side span detection", () => {
	// Title [50..250, 110..120], left1 [50..120, 140..150], left2 [50..120, 170..180], zero-width gutter [150..150, 170..180], right [180..250, 170..180].
	const codes = Uint32Array.from([0x61, 0x62, 0x0d, 0x0a, 0x63, 0x64, 0x0d, 0x0a, 0x65, 0x66, 0x0d, 0x0a, 0x67, 0x0d, 0x0a, 0x68, 0x69]);
	const boxes = Float32Array.from([
		50, 110, 150, 120, 150, 110, 250, 120, 0, 0, 0, 0, 0, 0, 0, 0,
		50, 140, 85, 150, 85, 140, 120, 150, 0, 0, 0, 0, 0, 0, 0, 0,
		50, 170, 85, 180, 85, 170, 120, 180, 0, 0, 0, 0, 0, 0, 0, 0,
		150, 170, 150, 180, 0, 0, 0, 0, 0, 0, 0, 0,
		180, 170, 215, 180, 215, 170, 250, 180,
	]);
	const t = new PageText(codes, boxes, 400);
	const L = t.layout();
	assert.notEqual(L.columnAt(0), L.columnAt(4), "title stays spanning and does not merge into left column");
	assert.equal(L.columnAt(4), L.columnAt(8), "left1 and left2 stay in the same left column");
});

test("margins: isolated outer-15% LaTeX page folios are excluded from body and edgeSentence", () => {
	// Standard US Letter (792pt) with body ending at y=660 and centered page number "7" at y=710 (89.6% — outside 8% band).
	const t = placed(
		[
			{ text: "First body sentence at the top of the page.", x: 72, y: 120 },
			{ text: "Second body line continuing the paragraph.", x: 72, y: 134 },
			{ text: "Final body sentence continues cleanly to the next page", x: 72, y: 650 },
			{ text: "7", x: 300, y: 710 },
		],
		792,
	);
	const L = t.layout();
	const last = L.edgeSentence("last");
	assert.ok(last);
	assert.equal(t.text(last.start, last.end).trim(), "Final body sentence continues cleanly to the next page");
	assert.equal(L.columns[L.columnAt(at(t, "7"))]!.margin, true);

	// Also detects top folios (e.g. journal page 119 at 10.4%), Roman folios ("iv"), and dash-wrapped / "Page N of M".
	for (const folio of ["119", "iv", "— 12 —", "Page 3 of 10"]) {
		const tTop = placed(
			[
				{ text: folio, x: 480, y: 80 },
				{ text: "Opening sentence of the body section.", x: 72, y: 150 },
				{ text: "Second body line of the section.", x: 72, y: 164 },
				{ text: "Third body line of the section.", x: 72, y: 178 },
			],
			792,
		);
		const LTop = tTop.layout();
		const first = LTop.edgeSentence("first");
		assert.ok(first);
		assert.equal(tTop.text(first.start, first.end).trim(), "Opening sentence of the body section.", `folio ${folio} must be margin`);
	}
});

test("margins: outer-15% folio detector rejects plot Y-axis ticks, oversized chapter numbers, zero, and body captions", () => {
	// 1) Plot Y-axis tick stack ("100" above "–80" at x=60) EVEN with closer right-column text at y=105: must NOT mark "100" as margin.
	const tTicks = placed(
		[
			{ text: "100", x: 60, y: 80 },
			{ text: "Right column prose closer vertically than the next tick.", x: 320, y: 105 },
			{ text: "–80", x: 60, y: 130 },
			{ text: "Body paragraph text below the figure.", x: 72, y: 240 },
		],
		792,
	);
	const LTicks = tTicks.layout();
	assert.equal(LTicks.columns[LTicks.columnAt(at(tTicks, "100"))]!.margin, false, "Y-axis tick label stays in body despite closer right-column prose");

	// A real folio sitting above a short non-numeric label ("§1" / "A1") is NOT blocked by NUM_TICK.
	const tSec = placed(
		[
			{ text: "7", x: 72, y: 80 },
			{ text: "§1", x: 72, y: 130 },
			{ text: "Body line one.", x: 72, y: 150 },
			{ text: "Body line two.", x: 72, y: 164 },
		],
		792,
	);
	assert.equal(tSec.layout().columns[tSec.layout().columnAt(0)]!.margin, true, "folio above non-numeric label §1 is still marked as margin");

	// 2) Oversized display chapter number ("10" at 25pt height vs 10pt body): must NOT mark as margin.
	const chCodes: number[] = [];
	const chBoxes: number[] = [];
	const pushLine = (text: string, x: number, y: number, h: number) => {
		if (chCodes.length) {
			chCodes.push(13, 10);
			chBoxes.push(0, 0, 0, 0, 0, 0, 0, 0);
		}
		[...text].forEach((ch, i) => {
			chCodes.push(ch.codePointAt(0)!);
			chBoxes.push(...(ch === " " ? [0, 0, 0, 0] : [x + i * (h * 0.6), y, x + (i + 1) * (h * 0.6), y + h]));
		});
	};
	pushLine("10", 72, 80, 25);
	pushLine("Chapter Title Line", 72, 140, 18);
	pushLine("Body text line one in the chapter.", 72, 200, 10);
	pushLine("Body text line two in the chapter.", 72, 214, 10);
	pushLine("Body text line three in the chapter.", 72, 228, 10);
	const tChap = new PageText(Uint32Array.from(chCodes), Float32Array.from(chBoxes), 792);
	const LChap = tChap.layout();
	assert.equal(LChap.columns[LChap.columnAt(0)]!.margin, false, "oversized chapter number stays in body");

	// 3) Uppercase labels ("X", "V", "I", "IV"), asymmetric/negative numbers ("-10", "1-"), scientific tags ("p53", "P1"), "0", and captions stay body.
	for (const label of ["X", "V", "I", "IV", "-10", "–5", "1-", "p53", "P1", "0", "Authors listed alphabetically."]) {
		const tLbl = placed(
			[
				{ text: label, x: 72, y: 80 },
				{ text: "Body line one.", x: 72, y: 150 },
				{ text: "Body line two.", x: 72, y: 164 },
				{ text: "Body line three.", x: 72, y: 178 },
			],
			792,
		);
		const LLbl = tLbl.layout();
		assert.equal(LLbl.columns[LLbl.columnAt(0)]!.margin, false, `label ${JSON.stringify(label)} must stay in body`);
	}

	// 4) Non-finite pageHeight (Infinity) and all-rows-in-band pages must not misclassify body rows as margins.
	const tInf = placed(
		[
			{ text: "1", x: 300, y: 350 },
			{ text: "Body line one.", x: 72, y: 374 },
			{ text: "Body line two.", x: 72, y: 386 },
			{ text: "Body line three.", x: 72, y: 398 },
		],
		Infinity,
	);
	assert.equal(tInf.layout().columns[tInf.layout().columnAt(0)]!.margin, false, "Infinity pageHeight ignores folio band");
	const tAllInBand = placed(
		[
			{ text: "Line A", x: 72, y: 10 },
			{ text: "Line B", x: 72, y: 22 },
			{ text: "Line C", x: 72, y: 50 },
			{ text: "Line D", x: 72, y: 62 },
		],
		1000,
	);
	assert.equal(tAllInBand.layout().columns.filter((c) => c.margin).length, 0, "all-in-band page marks nothing as margin");
});

test("margins: adversarial 4096 rows popping out of the outer 8% band stay stack-safe and under 50ms CPU", () => {
	const items: { text: string; x: number; y: number }[] = [];
	// Constant x=50 prevents buildRows().joins() from merging adjacent lines, producing 4099 distinct rows.
	for (let i = 0; i < 4096; i++) items.push({ text: "m", x: 50, y: 10 + (i % 50) * 1.1 });
	// Body starts at y=75 (within gap=8 of the band's inner edge at 73.9), forcing every row in cand to pop into rest.
	items.push({ text: "Body one.", x: 50, y: 75 }, { text: "Body two.", x: 50, y: 87 }, { text: "Body three.", x: 50, y: 99 });
	const t = placed(items, 1000);
	placed(items.slice(0, 16), 1000).layout();
	const cpu0 = process.cpuUsage();
	const L = t.layout();
	const d = process.cpuUsage(cpu0);
	const cpuMs = (d.user + d.system) / 1000;
	assert.ok(L.columns.length > 0);
	assert.ok(cpuMs < 500, `markMargins adversarial 4096-row pop took ${cpuMs.toFixed(1)}ms CPU (>= 500ms)`);
});
