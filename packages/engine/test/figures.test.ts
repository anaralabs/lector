import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire, register } from "node:module";
import { test } from "node:test";

// src/ imports without extensions (bundler style); resolve them for Node.
register(
	`data:text/javascript,${encodeURIComponent(
		"export async function resolve(s, c, n) { try { return await n(s, c); } catch (e) { if (s.startsWith('.') && !s.endsWith('.ts')) return n(s + '.ts', c); throw e; } }",
	)}`,
);
import type { Box, FigureLine, PageFigure } from "../src/figures.ts";

const { detectFigures, figureAt, findCaptions, linesFromChars, readFigureLines, readFigureObjects } = await import("../src/figures.ts");

const require = createRequire(import.meta.url);
const W = 612;
const H = 792;
const line = (
	text: string,
	x: number,
	y: number,
	w = 400,
	h = 10,
): FigureLine => ({ text, box: [x, y, x + w, y + h] });
const grid = (
	x0: number,
	y0: number,
	x1: number,
	y1: number,
	n: number,
): Box[] => {
	const out: Box[] = [];
	for (let i = 0; i < n; i++) {
		const x = x0 + ((x1 - x0 - 6) * (i % 10)) / 9;
		const y =
			y0 +
			((y1 - y0 - 6) * Math.floor(i / 10)) / Math.max(1, Math.ceil(n / 10) - 1);
		out.push([x, y, x + 6, y + 6]);
	}
	return out;
};

test("lines: chars group into lines, generated spaces join words, newlines split", () => {
	const chars = "Fig 1\nab";
	const codes = [...chars].map((c) => c.codePointAt(0)!);
	const boxes = [
		0, 0, 5, 10, 5, 0, 10, 10, 10, 0, 15, 10, 0, 0, 0, 0, 20, 0, 25, 10, 0, 0,
		0, 0, 0, 20, 5, 30, 5, 20, 10, 30,
	];
	assert.deepEqual(
		linesFromChars(codes, boxes).map((l) => l.text),
		["Fig 1", "ab"],
	);
});

test("captions: label, continuation lines, and in-text references that are not captions", () => {
	const caps = findCaptions([
		line("Figure 3: The Transformer - model archi-", 100, 400),
		line("tecture.", 100, 411, 60),
		line("As shown in Figure 3 the model works.", 100, 440),
		line("Table 2. Results", 100, 600),
		line("FIG. 4 Growth curves", 100, 700),
	]);
	assert.deepEqual(
		caps.map((c) => [c.label, c.table, c.strong]),
		[
			["Figure 3", false, true],
			["Table 2", true, true],
			["FIG. 4", false, false],
		],
	);
	assert.equal(
		caps[0]!.text,
		"Figure 3: The Transformer - model architecture.",
	);
});

test("a vector plot takes its caption below, tick labels, and not the caption", () => {
	const [fig, ...rest] = detectFigures({
		page: 0,
		w: W,
		h: H,
		images: [],
		paths: [[120, 100, 480, 300], ...grid(130, 110, 470, 290, 60)],
		lines: [
			line("0.5", 100, 290, 14),
			line("Epoch", 280, 312, 30),
			line("Figure 1: Loss over training.", 72, 330, 468),
			line(
				"Body text continues here at full column width, as usual.",
				72,
				380,
				468,
			),
		],
	});
	assert.equal(rest.length, 0);
	assert.equal(fig!.kind, "vector");
	assert.equal(fig!.label, "Figure 1");
	assert.equal(fig!.caption!.text, "Figure 1: Loss over training.");
	assert.ok(
		fig!.rect.x <= 100 && fig!.rect.y + fig!.rect.h >= 322,
		"absorbs tick and axis labels",
	);
	assert.ok(fig!.rect.y + fig!.rect.h < 330, "stops above the caption");
});

test("sub-panels side by side share one caption", () => {
	const figs = detectFigures({
		page: 0,
		w: W,
		h: H,
		images: [
			[150, 100, 250, 260],
			[350, 100, 470, 280],
		],
		paths: [],
		lines: [line("Figure 2: (left) A. (right) B.", 100, 300, 420)],
	});
	assert.equal(figs.length, 1);
	assert.equal(figs[0]!.kind, "image");
	assert.deepEqual([figs[0]!.rect.x, figs[0]!.rect.w], [150, 320]);
});

test("a booktabs table: separate rules with text between, caption above", () => {
	const figs = detectFigures({
		page: 0,
		w: W,
		h: H,
		images: [],
		paths: [
			[100, 120, 500, 121],
			[100, 135, 500, 135.5],
			[100, 220, 500, 221],
		],
		lines: [
			line("Table 1: Scores.", 100, 100),
			line("Model BLEU", 110, 124, 300),
			line("Base 27.3", 110, 140, 300),
			line("Big 28.4", 110, 152, 300),
		],
	});
	assert.equal(figs.length, 1);
	assert.equal(figs[0]!.kind, "table");
	assert.equal(figs[0]!.label, "Table 1");
	assert.deepEqual(
		[figs[0]!.rect.y, figs[0]!.rect.y + figs[0]!.rect.h],
		[120, 221],
	);
});

test("not figures: lone rules, a framed paragraph box, page-sized scans, banners", () => {
	const para = [0, 1, 2, 3].map((i) =>
		line(
			"A long abstract sentence that fills the shaded box width.",
			80,
			110 + i * 12,
			440,
		),
	);
	assert.deepEqual(
		detectFigures({
			page: 0,
			w: W,
			h: H,
			images: [[0, 0, W, H * 0.8]],
			paths: [
				[72, 700, 200, 700.5],
				[70, 100, 530, 170],
				...grid(75, 105, 525, 165, 10),
				[56, 20, 540, 60],
				...grid(60, 25, 530, 55, 10),
			],
			lines: para,
		}),
		[],
	);
});

test("figureAt: the smallest figure under the point", () => {
	const figs: PageFigure[] = [
		{ page: 0, kind: "vector", rect: { x: 0, y: 0, w: 100, h: 100 } },
		{ page: 0, kind: "image", rect: { x: 10, y: 10, w: 20, h: 20 } },
	];
	assert.equal(figureAt(figs, 15, 15)?.kind, "image");
	assert.equal(figureAt(figs, 50, 50)?.kind, "vector");
	assert.equal(figureAt(figs, 150, 50), null);
});

test("attention-is-all-you-need: every figure and table found with its label", async () => {
	const { init } = await import(
		require.resolve("@embedpdf/pdfium").replace(/index\.cjs$/, "index.js")
	);
	const P = await init({
		wasmBinary: readFileSync(require.resolve("@embedpdf/pdfium/pdfium.wasm")),
	});
	P.PDFiumExt_Init();
	const bytes = readFileSync(
		new URL(
			"../../docs/public/pdf/attention-is-all-you-need.pdf",
			import.meta.url,
		),
	);
	const heap = () => (P.pdfium as { HEAPU8: Uint8Array }).HEAPU8;
	const ptr = P.pdfium.wasmExports.malloc(bytes.length);
	heap().set(bytes, ptr);
	const doc = P.FPDF_LoadMemDocument(ptr, bytes.length, "");
	const found: string[] = [];
	for (let i = 0; i < P.FPDF_GetPageCount(doc); i++) {
		const page = P.FPDF_LoadPage(doc, i);
		const w = P.FPDF_GetPageWidthF(page);
		const h = P.FPDF_GetPageHeightF(page);
		const out = P.pdfium.wasmExports.malloc(8);
		const toPage = (x: number, y: number): [number, number] => {
			P.FPDF_PageToDevice(
				page,
				0,
				0,
				Math.round(w * 64),
				Math.round(h * 64),
				0,
				x,
				y,
				out,
				out + 4,
			);
			const v = new Int32Array(heap().buffer, out, 2);
			return [v[0]! / 64, v[1]! / 64];
		};
		const ctx = { P, heap, toPage };
		for (const f of detectFigures({
			page: i,
			w,
			h,
			...readFigureObjects(ctx, page),
			lines: readFigureLines(ctx, page),
		}))
			found.push(`p${i + 1} ${f.kind} ${f.label ?? "-"}`);
		P.pdfium.wasmExports.free(out);
		P.FPDF_ClosePage(page);
	}
	assert.deepEqual(found, [
		"p3 image Figure 1",
		"p4 image Figure 2",
		"p6 table Table 1",
		"p8 table Table 2",
		"p9 table Table 3",
		"p10 table Table 4",
		"p13 vector Figure 3",
		"p14 vector Figure 4",
		"p15 vector Figure 5",
	]);
});

test("figure lines on sideways pages are in reading order", async () => {
	const { init } = await import(require.resolve("@embedpdf/pdfium").replace(/index\.cjs$/, "index.js"));
	const P = await init({ wasmBinary: readFileSync(require.resolve("@embedpdf/pdfium/pdfium.wasm")) });
	P.PDFiumExt_Init();
	// @ts-expect-error plain .mjs script, no types
	const { makeRotated, ROTATED_LINES } = await import("./fixtures/make-rotated.mjs");
	const bytes: Uint8Array = makeRotated([90, 270]);
	const heap = () => (P.pdfium as { HEAPU8: Uint8Array }).HEAPU8;
	const ptr = P.pdfium.wasmExports.malloc(bytes.length);
	heap().set(bytes, ptr);
	const doc = P.FPDF_LoadMemDocument(ptr, bytes.length, "");
	for (const i of [0, 1]) {
		const page = P.FPDF_LoadPage(doc, i);
		const lines = readFigureLines({ P, heap, toPage: (x: number, y: number): [number, number] => [x, y] }, page);
		assert.deepEqual(
			lines.map((l: FigureLine) => l.text.trim()),
			ROTATED_LINES,
		);
		assert.equal(P.FPDFPage_GetRotation(page), i === 0 ? 1 : 3, "/Rotate restored");
		P.FPDF_ClosePage(page);
	}
	P.FPDF_CloseDocument(doc);
});

test("page-chrome margin/header rules and two-column captions (Nature style) keep figures intact", () => {
	const figs = detectFigures({
		page: 1,
		w: 595,
		h: 791,
		images: [[186, 250, 381, 378]],
		paths: [
			// Decorative full-height margin spine rule + top header rule meeting at (34, 45)
			[0, 44, 562, 45],
			[34, 49, 34, 744],
			[107, 145, 473, 236],
			...grid(115, 152, 465, 228, 20),
		],
		lines: [
			line("Fig. 1 | System architecture. Left column caption", 40, 385, 250, 9),
			line("describing the planner and tool modules in detail.", 40, 396, 250, 9),
			line("Right column continuation of the same caption.", 306, 385, 245, 9),
			line("Final line of caption.", 306, 396, 120, 9),
			line("Body text in left column starts cleanly below the caption.", 40, 445, 255, 10),
			line("More body text continuing down the page in normal prose.", 40, 457, 255, 10),
			line("Third line of body text filling the left column width.", 40, 469, 255, 10),
		],
	});
	assert.equal(figs.length, 1);
	assert.equal(figs[0]!.label, "Fig. 1");
	assert.ok(figs[0]!.caption!.text.includes("Right column continuation"), "merges two-column caption tail");
	assert.ok(figs[0]!.rect.y + figs[0]!.rect.h <= 385, "figure rect stays above caption");
});

test("large background path behind body prose never swallows figure images above it", () => {
	const figs = detectFigures({
		page: 0,
		w: W,
		h: H,
		images: [
			[70, 50, 250, 310],
			[260, 50, 540, 310],
		],
		paths: [[36, 0, 573, 615]],
		lines: [
			line("Fig. 2 – Depth comparisons across indoor scenes.", 55, 326, 480, 10),
			line("Body paragraph line one explaining experimental setup details.", 55, 400, 480, 10),
			line("Body paragraph line two continuing the main narrative prose.", 55, 414, 480, 10),
			line("Body paragraph line three completing the paragraph block.", 55, 428, 480, 10),
		],
	});
	assert.equal(figs.length, 1);
	assert.equal(figs[0]!.kind, "image");
	assert.equal(figs[0]!.label, "Fig. 2");
	// Tight figure rect excludes the background path [36, 0, 573, 615] — fails if background-path filtering is reverted.
	assert.deepEqual(figs[0]!.rect, { x: 70, y: 50, w: 470, h: 260 });
});

test("clipped image bounds overshooting >52pt past caption still match and clip at caption top", () => {
	const figs = detectFigures({
		page: 0,
		w: W,
		h: H,
		images: [[60, 75, 550, 298]],
		paths: [[60, 79, 550, 180]],
		lines: [
			line("Fig. 2. Pipeline overview of the stitching network.", 52, 191, 500, 10),
			line("Second line of the figure caption describing stages.", 52, 203, 460, 10),
		],
	});
	assert.equal(figs.length, 1);
	assert.equal(figs[0]!.label, "Fig. 2");
	assert.equal(Math.round(figs[0]!.rect.y + figs[0]!.rect.h), 191);
});

test("stacked tables with captions between them stay separate instead of welding into one region", () => {
	const figs = detectFigures({
		page: 0,
		w: W,
		h: H,
		images: [],
		paths: [
			// Table 3 booktabs rules
			[80, 145, 520, 146],
			[80, 160, 520, 161],
			[80, 210, 520, 211],
			// Table 4 booktabs rules (only 45pt below Table 3, separated by caption)
			[80, 255, 520, 256],
			[80, 270, 520, 271],
			[80, 320, 520, 321],
		],
		lines: [
			line("Table 3. Action-space comparison across models.", 80, 122, 400, 10),
			line("A 91.2", 90, 175, 100, 10),
			line("Table 4. Policy-optimization comparison across seeds.", 80, 232, 400, 10),
			line("B 93.4", 90, 285, 100, 10),
		],
	});
	assert.deepEqual(
		figs.map((f) => [f.kind, f.label]),
		[
			["table", "Table 3"],
			["table", "Table 4"],
		],
	);
	assert.ok(figs[0]!.rect.y + figs[0]!.rect.h <= 220);
	assert.ok(figs[1]!.rect.y >= 250);
});

test("extended, supplementary, algorithm, CJK captions, side captions, and borderless tables", () => {
	const caps = findCaptions([
		line("Extended Data Fig. 2 | Code generated by the agent.", 50, 100, 400),
		line("Supplementary Table S1. Hyperparameters.", 50, 140, 300),
		line("Appendix Figure A.1: Ablation curves.", 50, 180, 300),
		line("Algorithm 1: Online Routing", 50, 220, 220),
		line("图1 文献分析方法示意图", 50, 260, 220),
		line("表2 关键词突现统计", 50, 300, 220),
		line("图3：模型整体架构图", 50, 340, 220),
		line("表4：实验对比", 50, 380, 220),
		line("図5：システムの概要", 50, 420, 220),
		line("图6、实验流程", 50, 460, 220),
		line("Tablets 1 and Mapping 2 are not captions.", 50, 500, 300),
	]);
	assert.deepEqual(
		caps.map((c) => [c.label, c.table, c.strong]),
		[
			["Extended Data Fig. 2", false, true],
			["Supplementary Table S1", true, true],
			["Appendix Figure A.1", false, true],
			["Algorithm 1", false, true],
			["图1", false, true],
			["表2", true, true],
			["图3", false, true],
			["表4", true, true],
			["図5", false, true],
			["图6", false, true],
		],
	);

	// Side-by-side caption + borderless strong table on the same page.
	const figs = detectFigures({
		page: 0,
		w: W,
		h: H,
		images: [[60, 80, 360, 280]],
		paths: [],
		lines: [
			line("Figure 5: Side caption for panel.", 378, 120, 180, 10),
			line("Continuation next to figure.", 378, 132, 160, 10),
			line("Table 1: Borderless summary metrics.", 80, 360, 320, 10),
			line("Model   P50   P90", 80, 378, 220, 10),
			line("Base    42    113", 80, 392, 220, 10),
			line("New     34     70", 80, 406, 220, 10),
		],
	});
	assert.deepEqual(
		figs.map((f) => [f.kind, f.label]),
		[
			["image", "Figure 5"],
			["table", "Table 1"],
		],
	);
});

test("large-format poster page (14400x14400pt) bounds occupancy grid memory and still detects figures", () => {
	const t0 = performance.now();
	const figs = detectFigures({
		page: 0,
		w: 14400,
		h: 14400,
		images: [[1000, 1000, 5000, 4000]],
		paths: [],
		lines: [line("Figure 1: Large-format poster graphic.", 1000, 4100, 3000, 80)],
	});
	assert.equal(figs.length, 1);
	assert.equal(figs[0]!.label, "Figure 1");
	assert.ok(performance.now() - t0 < 500, "large-format page completed quickly without OOM");

	// Extreme aspect-ratio (with a real >=4x4pt image so clusterGrid runs its perimeter bound) and invalid/NaN/negative page dimensions never OOM or throw.
	assert.deepEqual(detectFigures({ page: 0, w: 1e12, h: 10, images: [[10, 0, 20, 10]], paths: [], lines: [] }), []);
	assert.deepEqual(detectFigures({ page: 0, w: -600, h: -800, images: [[10, 10, 100, 100]], paths: [], lines: [] }), []);
	assert.deepEqual(detectFigures({ page: 0, w: Number.NaN, h: 800, images: [[10, 10, 100, 100]], paths: [], lines: [] }), []);
});

test("6-column numeric booktabs and borderless tables are never broken by body-prose checks", () => {
	// Caption above and caption below 6-column numeric booktabs tables.
	const booktabs = detectFigures({
		page: 0,
		w: W,
		h: H,
		images: [],
		paths: [
			[80, 120, 520, 121],
			[80, 136, 520, 137],
			[80, 230, 520, 231],
			[80, 320, 520, 321],
			[80, 336, 520, 337],
			[80, 430, 520, 431],
		],
		lines: [
			line("Table 1: Benchmark scores across six datasets.", 80, 100, 380, 10),
			line("Model MMLU GSM8K HumanEval MATH BBH", 88, 124, 380, 9),
			line("GPT-4 86.4 92.0 67.0 52.9 83.1", 88, 150, 380, 9),
			line("Claude 88.7 95.0 84.9 60.1 86.2", 88, 168, 380, 9),
			line("Gemini 90.0 94.4 74.4 53.2 83.6", 88, 186, 380, 9),
			line("Llama 79.5 89.2 72.6 48.1 78.4", 88, 204, 380, 9),
			line("Narrative paragraph explaining the latency benchmark results below.", 80, 260, 420, 10),
			line("Second sentence of body prose separating the two tables cleanly.", 80, 274, 420, 10),
			line("Model P50 P90 P95 P99 Max", 88, 324, 380, 9),
			line("Base 42.1 113.0 145.2 210.4 312.0", 88, 350, 380, 9),
			line("Stack 34.2 70.1 89.3 121.5 180.2", 88, 368, 380, 9),
			line("Table 2: Latency percentiles (caption below).", 80, 444, 380, 10),
		],
	});
	assert.deepEqual(
		booktabs.map((f) => [f.kind, f.label]),
		[
			["table", "Table 1"],
			["table", "Table 2"],
		],
	);
	assert.ok(booktabs[0]!.rect.h >= 100, `Table 1 spans full booktabs height, got ${booktabs[0]!.rect.h}`);
	assert.ok(booktabs[1]!.rect.h >= 100, `Table 2 spans full booktabs height, got ${booktabs[1]!.rect.h}`);

	// 6-column numeric borderless table + adjacent unmatched Table caption above it.
	const borderless = detectFigures({
		page: 0,
		w: W,
		h: H,
		images: [],
		paths: [],
		lines: [
			line("Table 1: Empty reference table caption.", 80, 100, 300, 10),
			line("Table 2: Six-column borderless metrics.", 80, 118, 340, 10),
			line("Model MMLU GSM8K HumanEval MATH BBH", 80, 136, 320, 9),
			line("Base 80.1 88.2 71.0 49.5 79.0", 80, 150, 320, 9),
			line("New 89.4 95.1 86.2 61.3 87.4", 80, 164, 320, 9),
		],
	});
	assert.deepEqual(
		borderless.map((f) => [f.kind, f.label]),
		[["table", "Table 2"]],
		"Table 1 must not steal Table 2's borderless rows across Table 2's caption",
	);
});

test("two-column gutter never lets a vertical caption steal the neighbouring column's figure via side matching", () => {
	const figs = detectFigures({
		page: 0,
		w: W,
		h: H,
		images: [
			[50, 80, 290, 220], // left column figure
			[304, 180, 544, 320], // right column figure (14pt gutter, overlaps left caption vertically)
		],
		paths: [],
		lines: [
			// Left caption sits 28pt below left figure (e.g. x-axis labels in between)
			line("Figure 1: Left column plot.", 50, 248, 240, 10),
			line("Figure 2: Right column plot.", 304, 336, 240, 10),
		],
	});
	assert.equal(figs.length, 2);
	const f1 = figs.find((f) => f.label === "Figure 1");
	const f2 = figs.find((f) => f.label === "Figure 2");
	assert.ok(f1 && f2, "both captions matched");
	assert.ok(f1.rect.x < 100, "Figure 1 matched its own left-column image");
	assert.ok(f2.rect.x > 290, "Figure 2 matched its own right-column image");
});

test("captions: joins bold same-row lead-ins, inline math splits, and label-only header lines", () => {
	const caps = findCaptions([
		// Bold "Figure 3." split onto its own FigureLine at the same y as the caption body + inline math fragment
		line("Figure 3.", 155.9, 515.4, 32.9, 12.5),
		line("Manhattan plot visualizing results across loci.", 194.3, 515.7, 340.9, 12.2),
		line("The dashed line marks significance (P = 5 ×", 155.9, 526.0, 314.8, 12.2),
		line("\u00ad", 471.2, 535.0, 0.5, 0),
		line("10−8).", 471.7, 526.0, 20.0, 12.2),
		// Label-only line above a wider caption body
		line("Table 1.", 72, 600, 42, 11),
		line("Summary of evaluation metrics across every dataset split.", 72, 613, 380, 11),
		// Split punctuation after label updates strong without inserting a stray space
		line("Figure 4", 72, 680, 38, 11),
		line(": Accuracy across temperature settings.", 111, 680, 220, 11),
	]);
	assert.equal(caps.length, 3);
	assert.equal(
		caps[0]!.text,
		"Figure 3. Manhattan plot visualizing results across loci. The dashed line marks significance (P = 5 ×10−8).",
	);
	assert.ok(caps[0]!.box[2] > 530, "same-row continuation expands caption box width");
	assert.equal(
		caps[1]!.text,
		"Table 1. Summary of evaluation metrics across every dataset split.",
	);
	assert.equal(caps[2]!.strong, true);
	assert.equal(caps[2]!.text, "Figure 4: Accuracy across temperature settings.");
});

test("captions: stops before body paragraph even when superscripts inflate line height or paragraph indents", () => {
	const caps = findCaptions([
		line("Figure 5. Mass fraction fM(t) across temperature regimes.", 90, 364.7, 432, 11.9),
		line("Regime 1 has Tg < 100 K; Regime 2 has 100 ≤ Tg < 9000 K;", 90, 376.4, 431.9, 18.9),
		line("and Regime 5 has Tg ≥ 10^5 K.", 90, 389.0, 128.8, 20.4),
		// Body paragraph starts 12.7pt below the inflated superscript box (pitch 33.1pt vs 12pt caption pitch)
		line("When the cell size is refined, the cold phase fraction increases", 90, 422.1, 432.3, 12.7),
		line("monotonically across the simulation runs.", 90, 437.7, 260, 12.0),
		// Second case: tight gap (4pt) but indented body paragraph after short sentence-ending caption line
		line("Figure 6: Training loss curves for all baseline models.", 72, 500, 400, 10),
		line("Lower values indicate better fit.", 72, 512, 150, 10),
		line("In Section 4 we compare these curves against the ablation.", 88, 526, 384, 10),
		// Third case: centered multi-line caption must NOT split on symmetrical inset
		line("Figure 7: Comparison across all benchmark suites and ablations.", 72, 600, 400, 10),
		line("All models evaluated on identical splits.", 132, 612, 280, 10),
		line("Shaded bands denote 95% CI.", 162, 624, 220, 10),
	]);
	assert.equal(caps.length, 3);
	assert.ok(
		!caps[0]!.text.includes("When the cell size"),
		`caption 5 must not bleed into body paragraph, got: ${caps[0]!.text}`,
	);
	assert.ok(
		caps[0]!.text.endsWith("Tg ≥ 10^5 K."),
		`caption 5 should keep its final line, got: ${caps[0]!.text}`,
	);
	assert.ok(
		!caps[1]!.text.includes("In Section 4"),
		`caption 6 must not bleed into indented body paragraph, got: ${caps[1]!.text}`,
	);
	assert.ok(
		caps[2]!.text.includes("Shaded bands denote 95% CI."),
		`centered caption 7 must stay intact, got: ${caps[2]!.text}`,
	);

	// Pitch-jump break where gap (6pt) is <= refLh * 0.7 (7.0pt) so only rowPitches stops the bleed.
	const pitchCaps = findCaptions([
		line("Figure 8: Tight-leading caption line one.", 72, 100, 360, 10),
		line("Second line at 11pt baseline pitch.", 72, 111, 360, 10),
		line("Third line ends caption.", 72, 122, 200, 10),
		line("Body paragraph starts after a 6pt gap (16pt pitch vs 11pt).", 72, 138, 360, 10),
	]);
	assert.ok(
		!pitchCaps[0]!.text.includes("Body paragraph"),
		`pitch jump must stop body bleed even when gap <= 0.7*lh, got: ${pitchCaps[0]!.text}`,
	);

	// Lone "Figure 3." wrapped body line followed directly by an indented next paragraph must not absorb the paragraph.
	const loneLabel = findCaptions([
		line("Figure 3.", 72, 300, 40, 11.5),
		line("Next paragraph starts with a normal first-line indent directly below.", 87, 313, 453, 11.5),
		line("Second line of that body paragraph at full column width.", 72, 326, 468, 11.5),
	]);
	assert.equal(loneLabel.length, 1);
	assert.equal(loneLabel[0]!.text, "Figure 3.");
	// Centered label-only header above wider centered caption line still joins.
	const centeredHeader = findCaptions([
		line("Table 2.", 260, 400, 40, 11.5),
		line("Centered caption description beneath the label.", 160, 413, 240, 11.5),
	]);
	assert.equal(centeredHeader.length, 1);
	assert.equal(centeredHeader[0]!.text, "Table 2. Centered caption description beneath the label.");

	// Math-inflated Row 1 (20.4pt -> 11.9pt) and larger-font label Row 1 (15pt -> 9pt) must still shrink baseLh and stop before body prose,
	// and a ragged-right indented body line after a flush-left short caption line must not be treated as centered.
	const row1Caps = findCaptions([
		line("Figure 14. Mass fraction with Tg >= 10^5 K across bins.", 90, 100, 432, 20.4),
		line("Solid curve shows the median across simulation runs.", 90, 123.3, 432, 11.9),
		line("When the cell size is refined, the cold phase increases.", 90, 147.9, 432, 12.7),
		line("Table 2.", 72, 240, 50, 15),
		line("Summary of benchmark scores across splits.", 72, 258, 360, 9),
		line("Body text begins here after a 9pt gap.", 72, 276, 400, 10),
		line("Figure 15: Training loss curves for all baseline models.", 72, 340, 400, 10),
		line("Lower values indicate better fit.", 72, 352, 150, 10),
		line("In Section 4 we compare these curves against our new", 87, 366, 373, 10),
	]);
	assert.ok(!row1Caps[0]!.text.includes("When the cell size"), "math-inflated Row 1 must not bleed into body prose");
	assert.ok(!row1Caps[1]!.text.includes("Body text begins"), "larger-font label Row 1 must not bleed into body prose");
	assert.ok(!row1Caps[2]!.text.includes("In Section 4"), "ragged-right indented body line after flush-left caption must stop");

	// Hanging-indent caption, small inline superscript fragment, upward-inflated math row, narrow 2-col gutter, and 2-col right column after inline math splits.
	const edgeCaps = findCaptions([
		// Hanging indent: row 2 short ending in ".", row 3 aligned with row 2 x0=118 must stay joined
		line("Figure 9: Summary of results across all tasks and models.", 72, 100, 400, 10),
		line("(a) Baseline accuracy on test split.", 118, 112, 160, 10),
		line("(b) Proposed method with adaptive regularization.", 118, 124, 354, 10),
		// Small inline superscript fragment (h=6.2) must NOT shrink baseLh and drop row 2 at 6pt gap
		line("Figure 10: Distribution of P < 10", 72, 200, 180, 12),
		line("−8", 253, 200, 10, 6.2),
		line("across cohorts.", 265, 200, 90, 12),
		line("Error bars denote 95% confidence intervals.", 72, 218, 280, 12),
		// Narrow 9pt two-column gutter must NOT bridge left caption into right column body
		line("Figure 11: Left column caption text.", 50, 385, 240, 11),
		line("Right column body paragraph begins here.", 299, 385, 240, 11),
		// Upward-inflated math row (y=469.5..487.5) must NOT poison rowPitches and drop row 3
		line("Figure 12: Spectrum with tall inline fraction.", 72, 460, 300, 12),
		line("Normalized by E/E0 = 1/2 across bins.", 72, 469.5, 300, 18),
		line("Solid curve shows the median fit.", 72, 491, 240, 12),
	]);
	assert.ok(edgeCaps[0]!.text.includes("(b) Proposed method"), "hanging-indent row 3 must stay joined");
	assert.ok(edgeCaps[1]!.text.includes("Error bars denote"), "inline superscript must not collapse baseLh");
	assert.ok(!edgeCaps[2]!.text.includes("Right column body"), "narrow 9pt 2-col gutter must not merge right column");
	assert.ok(edgeCaps[3]!.text.includes("Solid curve shows"), "upward-inflated math row must not poison rowPitches");

	// Two-column caption whose left column has 24 FigureLines (8 rows x 3 inline fragments) still reads right column rows 1+
	const twoColLines: FigureLine[] = [];
	for (let r = 0; r < 8; r++) {
		const y = 100 + r * 12;
		twoColLines.push(line(r === 0 ? "Figure 13: Left" : "Left part", 50, y, 60, 10));
		twoColLines.push(line("x2", 112, y, 10, 6));
		twoColLines.push(line("rest of row.", 124, y, 120, 10));
	}
	twoColLines.push(line("Right column row zero.", 264, 100, 200, 10));
	twoColLines.push(line("Right column row one.", 264, 112, 200, 10));
	twoColLines.push(line("Right column row two.", 264, 124, 200, 10));
	const twoColCaps = findCaptions(twoColLines);
	assert.ok(
		twoColCaps[0]!.text.includes("Right column row two."),
		`two-column right column must not be starved by left-column inline fragments, got: ${twoColCaps[0]!.text}`,
	);

	// Adversarial micro-fuzz: 16k caption-like lines stay linear and fast (< 50ms locally, < 250ms CPU on CI).
	const fuzz: FigureLine[] = [];
	for (let k = 0; k < 16_000; k++) {
		fuzz.push(line(k % 10 === 0 ? `Figure ${k}:` : "continuation text", 72 + (k % 10) * 20, k * 12, 40, 10));
	}
	findCaptions(fuzz.slice(0, 20));
	const fuzzCpuStart = process.cpuUsage();
	const fuzzCaps = findCaptions(fuzz);
	const fuzzCpu = process.cpuUsage(fuzzCpuStart);
	const fuzzCpuMs = (fuzzCpu.user + fuzzCpu.system) / 1000;
	assert.ok(fuzzCaps.length > 0);
	assert.ok(fuzzCpuMs < 250, `findCaptions on 16k lines must stay under 250ms CPU, took ${fuzzCpuMs.toFixed(1)}ms`);
});

test("running headers, page numbers, and header rules do not bleed into top figures while preserving booktabs rules and axis labels", () => {
	// Running header + page number sitting 11pt above a top-of-page figure (y=52..64 vs image y=76..356)
	const headerFigs = detectFigures({
		page: 0,
		w: 612,
		h: 792,
		images: [[90, 76, 518, 356]],
		paths: [[42, 74, 550, 75]], // full-width running header rule at 9.4% of page height (no sibling table rule)
		lines: [
			line("16", 90, 52.7, 12, 11.9),
			line("Journal Running Header", 250, 52.7, 120, 11.9),
			line("1.0", 76, 74, 12, 9), // top y-axis tick label beside the figure (must stay absorbed)
			line("Figure 5. Evolution of gas mass fraction.", 90, 368, 420, 12),
		],
	});
	assert.equal(headerFigs.length, 1);
	const hRect = headerFigs[0]!.rect;
	assert.ok(
		hRect.y >= 74 && hRect.x >= 75 && hRect.x <= 77 && hRect.x + hRect.w <= 520,
		`top figure must reject running header/rule while keeping side tick label, got rect=${JSON.stringify(hRect)}`,
	);

	// Top (caption below) and bottom 1-inch US Letter full-width booktabs tables keep their toprule/bottomrule.
	const letterTables = detectFigures({
		page: 0,
		w: 612,
		h: 792,
		images: [],
		paths: [
			[72, 72, 540, 73],
			[72, 88, 540, 89],
			[72, 220, 540, 221],
			[72, 600, 540, 601],
			[72, 616, 540, 617],
			[72, 716, 540, 717],
		],
		lines: [
			line("ColA ColB ColC", 80, 75, 420, 10),
			line("Table 1: Top booktabs with caption below.", 72, 232, 340, 11),
			line("Table 2: Bottom booktabs table.", 72, 580, 340, 11),
			line("Metric Score Delta", 80, 603, 420, 10),
		],
	});
	const t1 = letterTables.find((f) => f.label === "Table 1");
	const t2 = letterTables.find((f) => f.label === "Table 2");
	assert.ok(t1 && t1.rect.y <= 73 && t1.rect.h >= 145, `top 1-inch booktabs must keep toprule, got ${JSON.stringify(t1?.rect)}`);
	assert.ok(t2 && t2.rect.h >= 115, `bottom 1-inch booktabs must keep bottomrule, got ${JSON.stringify(t2?.rect)}`);

	// Bottom-of-page plot keeps x-axis ticks and axis title inside botChromeY (>93% h) when above its caption,
	// while rejecting running footer page numbers below the caption.
	const botPlot = detectFigures({
		page: 0,
		w: 612,
		h: 792,
		images: [[90, 500, 518, 722]],
		paths: [],
		lines: [
			line("0", 100, 724, 10, 9),
			line("100", 500, 724, 18, 9),
			line("Training Step", 270, 738, 70, 10), // y=738 > 0.93 * 792 = 736.56, exercises capBelow guard
			line("Figure 3: Convergence over training steps.", 90, 754, 320, 10),
			line("12", 295, 770, 14, 10), // running footer below caption
		],
	});
	assert.equal(botPlot.length, 1);
	assert.ok(
		botPlot[0]!.rect.y + botPlot[0]!.rect.h >= 747 && botPlot[0]!.rect.y + botPlot[0]!.rect.h <= 754,
		`bottom plot must keep x-axis title above caption and exclude footer, got rect=${JSON.stringify(botPlot[0]!.rect)}`,
	);

	// Adversarial perf: 30,000 wide rules stay linear and fast (< 50ms locally, < 250ms CPU on CI).
	const advRules: Box[] = [
		...Array.from({ length: 15_000 }, (): Box => [42, 74, 550, 75]),
		...Array.from({ length: 15_000 }, (): Box => [50, 100, 560, 101]),
	];
	detectFigures({ page: 0, w: 612, h: 792, images: [], paths: advRules.slice(0, 20), lines: [] });
	const rulesCpuStart = process.cpuUsage();
	detectFigures({ page: 0, w: 612, h: 792, images: [], paths: advRules, lines: [] });
	const rulesCpu = process.cpuUsage(rulesCpuStart);
	const rulesCpuMs = (rulesCpu.user + rulesCpu.system) / 1000;
	assert.ok(rulesCpuMs < 250, `30k wide rules must stay under 250ms CPU, took ${rulesCpuMs.toFixed(1)}ms`);
});

test("multi-panel figures merge stacked sub-panel rows across axis labels and sub-captions without merging across body prose or section headings", () => {
	// 2x2 grid of panels separated by 78pt (x-axis ticks + "(a)"/"(b)" sub-captions + row-2 titles)
	const gridFigs = detectFigures({
		page: 0,
		w: 612,
		h: 792,
		images: [
			[108, 76, 277, 245],
			[374, 76, 543, 245],
			[124, 323, 278, 477],
			[390, 323, 544, 477],
		],
		paths: [],
		lines: [
			line("Predicted class", 168, 266, 60, 10),
			line("(a) Model A on validation set", 126, 285, 130, 9),
			line("(b) Model B on validation set", 377, 285, 130, 9),
			line("Figure 3. Confusion matrices across validation and test sets.", 50, 535, 512, 11),
		],
	});
	assert.equal(gridFigs.length, 1, `expected 1 merged 2x2 figure, got ${gridFigs.length}`);
	assert.equal(gridFigs[0]!.label, "Figure 3");
	assert.ok(gridFigs[0]!.rect.y <= 77 && gridFigs[0]!.rect.h >= 400, `expected all 4 panels merged, got ${JSON.stringify(gridFigs[0]!.rect)}`);

	// Two unrelated figures separated by body prose or a section heading (gap = 55pt) must stay separate
	const proseSplit = detectFigures({
		page: 0,
		w: 612,
		h: 792,
		images: [
			[100, 100, 500, 220],
			[100, 275, 500, 395],
		],
		paths: [],
		lines: [
			line("This body paragraph discusses the preceding diagram in detail before introducing the next result.", 100, 232, 400, 10),
			line("Figure 2: Lower standalone figure.", 100, 410, 400, 10),
		],
	});
	assert.equal(proseSplit.length, 2, `figures separated by body prose must not merge, got ${proseSplit.length}`);

	const headingSplit = detectFigures({
		page: 0,
		w: 612,
		h: 792,
		images: [
			[100, 100, 500, 220],
			[100, 275, 500, 395],
		],
		paths: [],
		lines: [
			line("3. Experimental Results", 100, 240, 160, 12),
			line("Figure 4: Results figure below section heading.", 100, 410, 400, 10),
		],
	});
	assert.equal(headingSplit.length, 2, `figures separated by a section heading must not merge, got ${headingSplit.length}`);

	// P1 #1: Full-width body prose separating narrow stacked figures (w=169 vs prose w=468) must block merge
	const narrowSplit = detectFigures({
		page: 0,
		w: 612,
		h: 792,
		images: [
			[108, 100, 277, 220],
			[108, 265, 277, 385],
		],
		paths: [],
		lines: [
			line("This full-width body prose paragraph runs across the entire page width between the two figures.", 72, 232, 468, 10),
			line("Second body prose line continues across the page width cleanly separating the two graphics.", 72, 245, 468, 10),
			line("Figure 5: Lower narrow figure.", 108, 396, 170, 10),
		],
	});
	assert.equal(narrowSplit.length, 2, `narrow figures separated by full-width body prose must stay separate, got ${narrowSplit.length}`);

	// P1 #2: SI-unit axis ticks ("100 K", "0.5 A", "10 GeV") and subplot titles ("Results on CIFAR-10") must NOT split panels
	const siLabelMerge = detectFigures({
		page: 0,
		w: 612,
		h: 792,
		images: [
			[100, 100, 500, 220],
			[100, 280, 500, 400],
		],
		paths: [],
		lines: [
			line("100 K", 120, 226, 30, 9),
			line("0.5 A", 260, 226, 28, 9),
			line("10 GeV", 400, 226, 36, 9),
			line("Results on CIFAR-10", 240, 256, 120, 10),
			line("Figure 6: Stacked spectra with SI ticks and subplot title.", 100, 412, 400, 10),
		],
	});
	assert.equal(siLabelMerge.length, 1, `SI ticks and subplot titles must not split stacked panels, got ${siLabelMerge.length}`);

	// P1 #3: Numbered body prose list "(1) ..." and body prose after narrow "(a) Baseline" must block merge
	const numberedListSplit = detectFigures({
		page: 0,
		w: 612,
		h: 792,
		images: [
			[100, 100, 500, 220],
			[100, 280, 500, 400],
		],
		paths: [],
		lines: [
			line("(1) We evaluate the baseline model across all five datasets and report median accuracy.", 100, 232, 400, 10),
			line("Figure 7: Lower figure after numbered list.", 100, 412, 400, 10),
		],
	});
	assert.equal(numberedListSplit.length, 2, `numbered body prose list must block merge, got ${numberedListSplit.length}`);

	const postSubcapSplit = detectFigures({
		page: 0,
		w: 612,
		h: 792,
		images: [
			[100, 100, 500, 220],
			[100, 280, 500, 400],
		],
		paths: [],
		lines: [
			line("(a) Baseline", 120, 226, 70, 10),
			line("We now describe the full experimental setup and dataset splits used in the next experiment.", 100, 247, 400, 10),
			line("Figure 8: Lower figure after sub-caption plus body prose.", 100, 412, 400, 10),
		],
	});
	assert.equal(postSubcapSplit.length, 2, `body prose after narrow sub-caption must block merge, got ${postSubcapSplit.length}`);

	// P1 #4: Two-pass claiming prevents caption-below Figure 2 from stealing caption-above Figure 1
	const twoPassFigs = detectFigures({
		page: 0,
		w: 612,
		h: 792,
		images: [
			[100, 100, 500, 220],
			[100, 260, 500, 380],
		],
		paths: [],
		lines: [
			line("Figure 1: Upper figure with caption above.", 100, 80, 400, 10),
			line("Figure 2: Lower figure with caption below.", 100, 388, 400, 10),
		],
	});
	assert.equal(twoPassFigs.length, 2, `caption-below Figure 2 must not steal caption-above Figure 1, got ${twoPassFigs.length}`);

	// Round-2 P1 #1a: Weak in-text "Figure 1 shows..." prose above/below a 2-panel figure must not steal sibling panel
	const weakRefFigs = detectFigures({
		page: 0,
		w: 612,
		h: 792,
		images: [
			[60, 120, 280, 280],
			[310, 120, 530, 280],
		],
		paths: [],
		lines: [
			line("Figure 1 shows the comparison across all training runs.", 60, 90, 470, 10),
			line("Figure 1: (a) Left panel. (b) Right panel.", 60, 292, 470, 10),
			line("Figure 1 demonstrates strong generalization on held-out data.", 60, 330, 470, 10),
		],
	});
	assert.equal(weakRefFigs.length, 1, `weak in-text reference must not steal sibling panel, got ${weakRefFigs.length}`);
	assert.ok(weakRefFigs[0]!.rect.w >= 465, `both side-by-side panels must remain merged, got w=${weakRefFigs[0]!.rect.w}`);

	// Round-2 P1 #1b: Strong borderless Table 1 below Figure 1's strong caption must not steal Figure 1's sibling panel
	const borderlessBelow = detectFigures({
		page: 0,
		w: 612,
		h: 792,
		images: [
			[60, 120, 280, 260],
			[310, 120, 530, 260],
		],
		paths: [],
		lines: [
			line("Figure 1: Two-panel ablation results.", 60, 272, 470, 10),
			line("Table 1: Borderless summary metrics.", 60, 310, 360, 10),
			line("Model Acc F1 AUC", 60, 328, 300, 9),
			line("Base 81.2 80.5 88.0", 60, 342, 300, 9),
			line("New 89.7 89.1 94.3", 60, 356, 300, 9),
		],
	});
	const bf1 = borderlessBelow.find((f) => f.label === "Figure 1");
	const bt1 = borderlessBelow.find((f) => f.label === "Table 1");
	assert.ok(bf1 && bf1.rect.w >= 465, `Figure 1 must keep both panels, got ${JSON.stringify(bf1?.rect)}`);
	assert.ok(bt1 && bt1.kind === "table" && bt1.rect.y >= 320, `Table 1 must keep its borderless rows, got ${JSON.stringify(bt1?.rect)}`);

	// Round-2 P1 #2: "C. Validation" / "4 Layers" panel labels must NOT trigger SECTION_HEADING
	const panelCLabels = detectFigures({
		page: 0,
		w: 612,
		h: 792,
		images: [
			[100, 100, 500, 220],
			[100, 280, 500, 400],
		],
		paths: [],
		lines: [
			line("C. Validation", 120, 250, 80, 10),
			line("4 Layers", 320, 250, 50, 10),
			line("Figure 10: Four-panel A/B/C/D layout.", 100, 412, 400, 10),
		],
	});
	assert.equal(panelCLabels.length, 1, `C. Validation / 4 Layers panel labels must not split panels, got ${panelCLabels.length}`);

	// Round-2 P2 #2: Non-vacuous adversarial perf — 50 distinct regions (> JOIN_GAP apart, area >= 0.002 * pageArea)
	// + 16k mixed lines (outside gap + prose/headings) stay well under 50ms CPU.
	const advRegions: Box[] = [
		[60, 290, 550, 410],
		...Array.from({ length: 50 }, (_, k): Box => {
			const col = k % 10;
			const row = Math.floor(k / 10);
			const x0 = 50 + col * 56;
			const y0 = 60 + row * 38;
			return [x0, y0, x0 + 44, y0 + 26]; // 44x26 = 1144 >= 969.4, 12pt horiz & vert spacing (> JOIN_GAP=8)
		}),
	];
	const advGapLines: FigureLine[] = [
		...Array.from({ length: 12_000 }, (_, k) =>
			line("Short tick label text", 65 + (k % 440), 430 + (k % 300), 60, 8),
		),
		...Array.from({ length: 3_500 }, (_, k) =>
			line("This prose line sits outside the gap region below the figure.", 65, 440 + (k % 300), 420, 8),
		),
		...Array.from({ length: 500 }, (_, k) =>
			line("val " + k, 65 + (k % 440), 245 + (k % 38), 24, 8),
		),
		line("Figure 9: Caption below.", 60, 418, 490, 10),
	];
	detectFigures({ page: 0, w: 612, h: 792, images: advRegions.slice(0, 4), paths: [], lines: advGapLines.slice(0, 64) });
	const cpu0 = process.cpuUsage();
	detectFigures({ page: 0, w: 612, h: 792, images: advRegions, paths: [], lines: advGapLines });
	const cpu = process.cpuUsage(cpu0);
	const gapElapsed = (cpu.user + cpu.system) / 1000;
	assert.ok(gapElapsed < 500, `50 distinct regions x 16k lines must stay under 500ms CPU, took ${gapElapsed.toFixed(1)}ms`);

	// Weak IEEE "TABLE I" above an image/shaded table must NOT be swallowed by strong "Fig. 3." 30pt below it.
	const ieeeTableAboveFig = detectFigures({
		page: 0,
		w: 612,
		h: 792,
		images: [
			[60, 120, 290, 220], // table T
			[60, 250, 290, 380], // figure F (30pt below T)
		],
		paths: [],
		lines: [
			line("TABLE I", 145, 102, 55, 10),
			line("Fig. 3. Accuracy across ablations.", 60, 390, 230, 10),
		],
	});
	assert.equal(ieeeTableAboveFig.length, 2, `weak TABLE I and Fig. 3 must remain separate, got ${ieeeTableAboveFig.length}`);
	assert.ok(
		ieeeTableAboveFig.some((f) => f.label === "TABLE I" && f.rect.y <= 125 && f.rect.h <= 115),
		`TABLE I must keep its own table box, got ${JSON.stringify(ieeeTableAboveFig.map((f) => ({ label: f.label, rect: f.rect })))}`,
	);
	assert.ok(
		ieeeTableAboveFig.some((f) => f.label === "Fig. 3" && f.rect.y >= 245),
		`Fig. 3 must not swallow TABLE I, got ${JSON.stringify(ieeeTableAboveFig.map((f) => ({ label: f.label, rect: f.rect })))}`,
	);

	// Two-column page: left Table 1 caption whose vertical candidate is blocked by strong Figure 1 caption
	// must NOT fall back to side-pairing and steal right-column Figure 2's image.
	const blockedVerticalNoSideSteal = detectFigures({
		page: 0,
		w: 612,
		h: 792,
		images: [
			[50, 100, 285, 220], // left col Figure 1 image
			[303, 180, 540, 320], // right col Figure 2 image (18pt beside Table 1 caption)
		],
		paths: [],
		lines: [
			line("Figure 1: Left column plot.", 50, 228, 235, 10),
			line("Table 1: Borderless left column summary.", 50, 250, 235, 10),
			line("Model Acc F1", 55, 270, 180, 9),
			line("Base 82.1 80.4", 55, 284, 180, 9),
			line("Ours 91.3 90.8", 55, 298, 180, 9),
			line("Figure 2: Right column diagram.", 303, 354, 235, 10),
		],
	});
	const rightFig = blockedVerticalNoSideSteal.find((f) => f.label === "Figure 2");
	const leftTab = blockedVerticalNoSideSteal.find((f) => f.label === "Table 1");
	assert.ok(rightFig && rightFig.rect.x >= 295, `Figure 2 must keep its right-column image, got ${JSON.stringify(rightFig?.rect)}`);
	assert.ok(leftTab && leftTab.rect.x < 100, `Table 1 must stay in left column, got ${JSON.stringify(leftTab?.rect)}`);
});

test("uncaptioned full-page vector frames (>= 85% page area) and post-absorb oversized boxes are dropped without hiding captioned or off-page-bleeding figures", () => {
	// 1) Clustered multi-path cover/slide background covering 90.3% of the page (each individual tile < 85%) must be dropped.
	const tiles: Box[] = [];
	for (let r = 0; r < 4; r++) {
		for (let c = 0; c < 3; c++) {
			tiles.push([15 + c * 194, 20 + r * 188, 15 + (c + 1) * 194, 20 + (r + 1) * 188]);
		}
	}
	const cover = detectFigures({
		page: 0,
		w: 612,
		h: 792,
		images: [],
		paths: tiles,
		lines: [line("Annual Report 2024", 120, 120, 260, 24)],
	});
	assert.equal(cover.length, 0, "clustered full-page uncaptioned vector background is dropped");

	// 2a) Uncaptioned image just under 70% whose absorbText expansion pushes it past SCAN_AREA_FRACTION (70%) is dropped.
	const scanExpanded = detectFigures({
		page: 0,
		w: 600,
		h: 800,
		images: [[40, 50, 560, 680]], // 520 x 630 = 327,600 (68.25% < 70%)
		paths: [],
		lines: [
			line("10", 280, 684, 30, 12), // ring 1 -> y1=696
			line("Axis", 280, 700, 40, 12), // ring 2 -> y1=712, area = 520 x 662 = 344,240 (71.7% >= 70%)
		],
	});
	assert.equal(scanExpanded.length, 0, "uncaptioned image expanded past 70% by absorbText is dropped");

	// 2b) Uncaptioned vector cluster just under 85% whose horizontal absorbText expansion pushes it past MAX_AREA_FRACTION (85%) is dropped.
	const vecHPaths: Box[] = Array.from({ length: 8 }, (_, k): Box => [
		30,
		40 + k * 90,
		580,
		130 + k * 90,
	]); // union [30, 40, 580, 760] = 550 x 720 = 396,000 (82.5% < 85%)
	const vecHExpanded = detectFigures({
		page: 0,
		w: 600,
		h: 800,
		images: [],
		paths: vecHPaths,
		lines: [
			line("y1", 16, 400, 12, 10), // ring 1 -> x0=16
			line("L", 2, 400, 10, 10), // ring 2 -> x0=2, width=578 -> 578 x 720 = 416,160 (86.7% >= 85%)
		],
	});
	assert.equal(vecHExpanded.length, 0, "uncaptioned vector region expanded past 85% by absorbText is dropped");

	// 3a) Off-page bleed (vector): raw union is 1420x400 = 568,000 (118.3% >= 85%), clipped visible area is 420x400 = 168,000 (35.0%) -> kept!
	const bleedPaths: Box[] = Array.from({ length: 8 }, (_, k): Box => [
		-1000 + k * 2,
		150 + k * 50,
		420,
		200 + k * 50,
	]);
	const bleed = detectFigures({
		page: 0,
		w: 600,
		h: 800,
		images: [],
		paths: bleedPaths,
		lines: [],
	});
	assert.equal(bleed.length, 1, "visible 35% vector figure with 118% raw off-page bleed is preserved");

	// 3b) Off-page bleed (image): raw image is 760x480 = 364,800 (76.0% >= 70%, < 85%), clipped visible area is 360x480 = 172,800 (36.0%) -> kept!
	const bleedImg = detectFigures({
		page: 0,
		w: 600,
		h: 800,
		images: [[-400, 150, 360, 630]],
		paths: [],
		lines: [],
	});
	assert.equal(bleedImg.length, 1, "visible 36% image with 76% raw off-page bleed is preserved");

	// 4) Full-page captioned figure (>= 85% page area) stays preserved!
	const fullCap = detectFigures({
		page: 0,
		w: 600,
		h: 800,
		images: [
			[20, 20, 580, 380],
			[20, 382, 580, 750],
		],
		paths: [],
		lines: [line("Figure 1: Full-page multi-panel architecture overview.", 20, 760, 480, 12)],
	});
	assert.equal(fullCap.length, 1, "full-page captioned figure is preserved");
	assert.equal(fullCap[0]!.label, "Figure 1");
});
