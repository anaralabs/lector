import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";
import type { FromRaster, ToRaster } from "../src/protocol.ts";

register(
	`data:text/javascript,${encodeURIComponent(
		"export async function resolve(s, c, n) { try { return await n(s, c); } catch (e) { if (s.startsWith('.') && !s.endsWith('.ts')) return n(s + '.ts', c); throw e; } }",
	)}`,
);

const { ViewerCore } = await import("../src/core.ts");
const { PageText } = await import("../src/text.ts");
const { extendMatchPage, matchPage, boundedDistance } = await import("../src/search.ts");
const { PageLayout } = await import("../src/structure.ts");
const { detectFigures } = await import("../src/figures.ts");
const { selectToneMappedImages } = await import("../src/scan-paper.ts");

function makeCoreForPerf(pageCount: number) {
	const canvas = {
		width: 800,
		height: 600,
		addEventListener() {},
		getContext: () => ({
			isContextLost: () => false,
			save() {},
			restore() {},
			beginPath() {},
			rect() {},
			clip() {},
			fillRect() {},
			drawImage() {},
			arc() {},
			fill() {},
			globalCompositeOperation: "source-over",
			imageSmoothingEnabled: true,
			imageSmoothingQuality: "low",
			fillStyle: "",
		}),
	};
	const port = {
		sent: [] as ToRaster[],
		onmessage: null as ((ev: { data: FromRaster }) => void) | null,
		postMessage(msg: ToRaster) {
			this.sent.push(msg);
		},
		close() {},
	};
	const core = new ViewerCore(
		canvas as unknown as HTMLCanvasElement,
		[port as unknown as MessagePort],
		() => {},
		() => {},
		{ compositor: "canvas2d" },
	);
	core.handle({ type: "resize", width: 800, height: 600, dpr: 1 });
	port.onmessage?.({
		data: {
			t: "opened",
			pageCount,
			sizes: Array.from({ length: pageCount }, (_, i) => [i, 612, 792] as [number, number, number]),
			info: { pageCount, encrypted: false, hasForm: false },
		},
	});
	return core;
}

test("PageText.rects binary-search and chunked text/textWithMap stay fast on 30k chars & 3k lines with exact output", () => {
	const n = 30_000;
	const codes = new Uint32Array(n);
	const boxes = new Float32Array(n * 4);
	for (let i = 0; i < n; i++) {
		if (i % 10 === 9) {
			codes[i] = 0x0a;
		} else {
			codes[i] = i % 100 === 0 ? 0x1d400 : 0x61 + (i % 26); // include surrogate pairs
			const row = Math.floor(i / 10);
			const col = i % 10;
			boxes[i * 4] = 20 + col * 8;
			boxes[i * 4 + 1] = 20 + row * 12;
			boxes[i * 4 + 2] = 27 + col * 8;
			boxes[i * 4 + 3] = 30 + row * 12;
		}
	}
	const pt = new PageText(codes, boxes, 40_000);
	assert.equal(pt.lines.length, 3000);
	const full = pt.text(0, n);
	const wm = pt.textWithMap();
	assert.equal(wm.text, full);
	assert.equal(wm.chars.length, wm.text.length);
	// Surrogate pair at char 0 occupies two UTF-16 code units mapped to char index 0.
	assert.equal(wm.text.codePointAt(0), 0x1d400);
	assert.equal(wm.chars[0], 0);
	assert.equal(wm.chars[1], 0);
	assert.equal(wm.chars[2], 1);

	// 80,000 scattered rects() queries over 3,000 lines: O(Q log L) (~15ms) vs O(Q * L) linear scan (~220ms+ on main).
	pt.rects(0, 10);
	const cpu0 = process.cpuUsage();
	let count = 0;
	for (let q = 0; q < 80_000; q++) {
		const s = (q * 19) % (n - 15);
		count += pt.rects(s, s + 8).length;
	}
	const d = process.cpuUsage(cpu0);
	const ms = (d.user + d.system) / 1000;
	assert.ok(count >= 80_000);
	assert.ok(ms < 100, `80k rects() queries over 3k lines took ${ms.toFixed(1)}ms CPU (expected < 100ms)`);
});

test("ViewerCore.runSearch preserves fuzzy boundary hits when the following page is blank", async () => {
	const core = makeCoreForPerf(2);
	try {
		const internal = core as unknown as {
			storeText: (page: number, text: InstanceType<typeof PageText>) => void;
			runSearch: (
				id: number,
				query: string,
				opts: { threshold?: number; limit?: number },
				fuzzy: boolean,
				onProgress: null,
			) => Promise<{ exactMatches: { page: number }[]; fuzzyMatches: { page: number }[] }>;
		};
		const makePage = (str: string) => {
			const codes = new Uint32Array(str.length);
			const boxes = new Float32Array(str.length * 4);
			for (let i = 0; i < str.length; i++) {
				codes[i] = str.charCodeAt(i);
				boxes[i * 4] = 20 + i * 8;
				boxes[i * 4 + 1] = 20;
				boxes[i * 4 + 2] = 27 + i * 8;
				boxes[i * 4 + 3] = 32;
			}
			return new PageText(codes, boxes, 792);
		};
		internal.storeText(0, makePage("ab"));
		internal.storeText(1, makePage(""));
		const res = await internal.runSearch(1, "ab c", { threshold: 0.75, limit: 10 }, true, null);
		assert.equal(res.fuzzyMatches.length, 1, "trailing boundary separator before blank page matches main");
		assert.equal(res.fuzzyMatches[0]?.page, 0);
	} finally {
		core.dispose();
	}
});

test("extendMatchPage with boundary baseOffset matches full-string concatenation across random boundaries", () => {
	const p1 = "alpha beta gamma delta epsilon zeta eta theta ".repeat(40);
	const p2 = "theta iota kappa lambda mu nu xi omicron";
	const queries = ["theta iota", "epsilon zeta", "ta io", "theta", "zeta eta theta iota"];
	for (const q of queries) {
		const sep = p1.endsWith(" ") ? 0 : 1;
		const fullCombined = p1 + (sep ? " " : "") + p2.slice(0, q.length * 2);
		const maxDist = Math.floor(q.length * 0.3);
		const dist = maxDist > 0 ? boundedDistance(q, maxDist) : null;
		const local = matchPage(p1, p1.length, q, maxDist, dist);
		const want = matchPage(fullCombined, p1.length, q, maxDist, dist);
		const tailStart = Math.max(0, p1.length - q.length + 1);
		const boundary = p1.slice(tailStart) + (sep ? " " : "") + p2.slice(0, q.length * 2);
		const got = extendMatchPage(local, boundary, p1.length, q, maxDist, dist, tailStart);
		assert.deepEqual(got, want, `boundary baseOffset mismatch for query=${q}`);
	}
});

test("storeText/trimTexts incremental byte accounting avoids O(P^2) over 6,000 pages while preserving eviction", () => {
	const core = makeCoreForPerf(6000);
	let byteSizeCalls = 0;
	const origByteSize = PageText.prototype.byteSize;
	PageText.prototype.byteSize = function () {
		byteSizeCalls++;
		return origByteSize.call(this);
	};
	try {
		const internal = core as unknown as {
			storeText: (page: number, text: InstanceType<typeof PageText>) => void;
			texts: Map<number, InstanceType<typeof PageText>>;
		};
		const codes = new Uint32Array(120).fill(0x61);
		const boxes = new Float32Array(120 * 4);
		// Warmup
		internal.storeText(0, new PageText(codes, boxes, 792));
		byteSizeCalls = 0;
		const cpu0 = process.cpuUsage();
		for (let p = 1; p < 6000; p++) {
			internal.storeText(p, new PageText(codes, boxes, 792));
		}
		const d = process.cpuUsage(cpu0);
		const ms = (d.user + d.system) / 1000;
		assert.equal(internal.texts.size, 6000);
		assert.ok(byteSizeCalls <= 12_000, `expected O(P) byteSize() calls (<= 12,000, vs ~18M on main), got ${byteSizeCalls}`);
		assert.ok(ms < 100, `6,000 storeText/trimTexts calls took ${ms.toFixed(1)}ms CPU (expected < 100ms, O(P))`);
	} finally {
		PageText.prototype.byteSize = origByteSize;
		core.dispose();
	}
});

test("PageLayout adversarial multi-column + long abbreviation paragraph stay linear (< 450ms)", () => {
	// 1. 2,048 balanced columns arriving right-to-left (breaks open.splice O(C^2) and buildParagraphs O(C*R) on main).
	// Hierarchy of gutter widths (wider at powers of 2) keeps XY-cut balanced (depth 11 << 64) so all 2,048 columns form.
	const colCount = 2048;
	const colCodes = new Uint32Array(colCount * 4);
	const colBoxes = new Float32Array(colCount * 4 * 4);
	const colLines = [];
	const xs = new Float64Array(colCount);
	let curX = 10;
	for (let k = 0; k < colCount; k++) {
		xs[k] = curX;
		let tz = 0;
		let v = k + 1;
		while ((v & 1) === 0) {
			tz++;
			v >>= 1;
		}
		curX += 12 + 10 + tz * 4;
	}
	for (let c = 0; c < colCount; c++) {
		// Decreasing x as y increases slightly so yOrder inserts at index 0 of open!
		const x = xs[colCount - 1 - c]!;
		const y = 100 + c * 0.01;
		const start = c * 4;
		for (let k = 0; k < 4; k++) {
			const idx = start + k;
			colCodes[idx] = 0x41 + ((c + k) % 26);
			colBoxes[idx * 4] = x + k * 3;
			colBoxes[idx * 4 + 1] = y;
			colBoxes[idx * 4 + 2] = x + k * 3 + 2.5;
			colBoxes[idx * 4 + 3] = y + 10;
		}
		colLines.push({ start, end: start + 4, l: x, t: y, r: x + 11.5, b: y + 10 });
	}

	// 2. 3,000 chained abbreviations merging in fixSentences (breaks O(S^2) prefix slicing + split on main).
	const sentStr = "See Fig. et al. ".repeat(1500) + "Done.";
	const sentCodes = new Uint32Array(sentStr.length);
	const sentBoxes = new Float32Array(sentStr.length * 4);
	const sentLines = [];
	const lw = 80;
	for (let i = 0; i < sentStr.length; i++) {
		sentCodes[i] = sentStr.charCodeAt(i);
		const row = Math.floor(i / lw);
		const col = i % lw;
		sentBoxes[i * 4] = 50 + col * 6;
		sentBoxes[i * 4 + 1] = 50 + row * 12;
		sentBoxes[i * 4 + 2] = 55 + col * 6;
		sentBoxes[i * 4 + 3] = 60 + row * 12;
	}
	for (let start = 0; start < sentStr.length; start += lw) {
		const end = Math.min(sentStr.length, start + lw);
		const row = Math.floor(start / lw);
		sentLines.push({ start, end, l: 50, t: 50 + row * 12, r: 50 + (end - start) * 6, b: 60 + row * 12 });
	}

	// Warmup
	new PageLayout(colCodes.subarray(0, 40), colBoxes.subarray(0, 160), colLines.slice(0, 10), 800);
	let maxSpliceLen = 0;
	let splitCalls = 0;
	const origSplice = Array.prototype.splice;
	const origSplit = String.prototype.split;
	Array.prototype.splice = function (...args: unknown[]) {
		if (this.length > maxSpliceLen) maxSpliceLen = this.length;
		return (origSplice as (...a: unknown[]) => unknown[]).apply(this, args);
	} as typeof Array.prototype.splice;
	String.prototype.split = function (...args: unknown[]) {
		splitCalls++;
		return (origSplit as (...a: unknown[]) => string[]).apply(this, args);
	} as typeof String.prototype.split;
	try {
		const cpu0 = process.cpuUsage();
		const layoutCols = new PageLayout(colCodes, colBoxes, colLines, 800);
		const layoutSent = new PageLayout(sentCodes, sentBoxes, sentLines, 10_000);
		const s0 = layoutSent.sentence(0);
		const d = process.cpuUsage(cpu0);
		const ms = (d.user + d.system) / 1000;

		assert.equal(layoutCols.columns.length, colCount);
		assert.equal(s0.start, 0);
		assert.equal(s0.end, sentStr.length);
		assert.ok(maxSpliceLen <= 4, `expected no O(C) open.splice shifts (max spliced array len <= 4, vs 2,047 on main), got ${maxSpliceLen}`);
		assert.equal(splitCalls, 0, `expected 0 String.prototype.split calls (joinsSentenceRange vs 6,000+ splits on main), got ${splitCalls}`);
		assert.ok(ms < 450, `adversarial PageLayout (2k cols + 3k abbrev merges) took ${ms.toFixed(1)}ms CPU (expected < 450ms)`);
	} finally {
		Array.prototype.splice = origSplice;
		String.prototype.split = origSplit;
	}
});

test("detectFigures sparse pages avoid 2.25MB grid sweeps and dense rule/overlap pages stay linear (< 100ms)", () => {
	// 500 sparse standard pages (612x792 with 1 image + 2 lines): fast-path avoids 500 x 2.25MB allocations (~300ms+ on main).
	detectFigures({ page: 0, w: 612, h: 792, images: [[100, 100, 400, 300]], paths: [], lines: [{ text: "Figure 1: Test.", box: [100, 310, 300, 320] }] });
	const cpu0 = process.cpuUsage();
	let figs = 0;
	for (let p = 0; p < 500; p++) {
		figs += detectFigures({
			page: p,
			w: 612,
			h: 792,
			images: [[100, 100, 400, 300]],
			paths: [[100, 100, 400, 300]],
			lines: [{ text: "Figure 1: Sample plot.", box: [100, 312, 320, 322] }],
		}).length;
	}
	const d0 = process.cpuUsage(cpu0);
	const sparseMs = (d0.user + d0.system) / 1000;
	assert.equal(figs, 500);
	assert.ok(sparseMs < 100, `500 sparse detectFigures calls took ${sparseMs.toFixed(1)}ms CPU (expected < 100ms)`);

	// Adversarial overlapping nested frames + 400 inner clusters + 2,000 lines.
	const nestedPaths: [number, number, number, number][] = [];
	for (let k = 0; k < 40; k++) {
		const m = 20 + k * 14;
		nestedPaths.push([m, m, 2400 - m, m + 2], [m, 2400 - m - 2, 2400 - m, 2400 - m], [m, m, m + 2, 2400 - m], [2400 - m - 2, m, 2400 - m, 2400 - m]);
	}
	for (let r = 0; r < 20; r++) {
		for (let c = 0; c < 20; c++) {
			nestedPaths.push([700 + c * 36, 700 + r * 36, 716 + c * 36, 716 + r * 36]);
		}
	}
	const lines = Array.from({ length: 2000 }, (_, k) => ({
		text: k % 3 === 0 ? "This is a full body prose sentence with many words here." : `tick ${k}`,
		box: [20 + Math.floor(k / 200) * 180, 20 + (k % 200) * 12, 180 + Math.floor(k / 200) * 180, 29 + (k % 200) * 12] as [number, number, number, number],
	}));
	const cpu1 = process.cpuUsage();
	const res = detectFigures({ page: 0, w: 2400, h: 2400, images: [], paths: nestedPaths, lines });
	const d1 = process.cpuUsage(cpu1);
	const denseMs = (d1.user + d1.system) / 1000;
	assert.ok(Array.isArray(res));
	assert.ok(denseMs < 100, `adversarial nested detectFigures took ${denseMs.toFixed(1)}ms CPU (expected < 100ms)`);
});

test("selectToneMappedImages adversarial stacked strips & 1k inset photos stay under 50ms with exact result", () => {
	// Case 1: 1 big scan + 80 abutting strips + 1,500 inset photos inside big (breaks O(N^3) fixed-point loop on main).
	const cands1: { box: [number, number, number, number]; kind: "paper-inked" | "photo" }[] = [
		{ box: [0, 0, 600, 580], kind: "paper-inked" },
	];
	for (let k = 0; k < 80; k++) cands1.push({ box: [0, 580 + k * 5, 600, 585 + k * 5], kind: "paper-inked" });
	for (let k = 0; k < 1500; k++) {
		const y = 10 + (k % 50) * 10;
		const x = 10 + Math.floor(k / 50) * 16;
		cands1.push({ box: [x, y, x + 60, y + 60], kind: "photo" });
	}
	// Case 2: 8,000 same-Y-band strips at distinct X (breaks linkAxis O(N^2) on main: ~150ms+ vs ~8ms).
	const cands2: { box: [number, number, number, number]; kind: "diagram" }[] = [];
	for (let k = 0; k < 8000; k++) cands2.push({ box: [k * 12, 0, k * 12 + 8, 100], kind: "diagram" });

	selectToneMappedImages(cands1.slice(0, 10), 600, 1000, (i) => cands1[i]!.kind);
	const cpu0 = process.cpuUsage();
	const s1 = selectToneMappedImages(cands1, 600, 1000, (i) => cands1[i]!.kind);
	const s2 = selectToneMappedImages(cands2, 100_000, 1000, (i) => cands2[i]!.kind);
	const d = process.cpuUsage(cpu0);
	const ms = (d.user + d.system) / 1000;

	assert.equal(s1.size, 81);
	assert.equal(s2.size, 8000);
	assert.ok(ms < 50, `adversarial selectToneMappedImages took ${ms.toFixed(1)}ms CPU (expected < 50ms)`);
});
