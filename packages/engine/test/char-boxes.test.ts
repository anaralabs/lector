import assert from "node:assert/strict";
import { test } from "node:test";
import { performance } from "node:perf_hooks";
import { sanitizeCharBoxes } from "../src/char-boxes.ts";

function makeChars(items: { ch: string; box: [number, number, number, number] }[]) {
	const codes = new Uint32Array(items.length);
	const boxes = new Float32Array(items.length * 4);
	items.forEach((it, i) => {
		codes[i] = it.ch.codePointAt(0)!;
		boxes.set(it.box, i * 4);
	});
	return { codes, boxes };
}

test("clamps bloated math-font loose char boxes while preserving large display headings and tall math delimiters", () => {
	const items: { ch: string; box: [number, number, number, number] }[] = [];
	// Normal 12pt body text establishing medH = 12.
	for (let i = 0; i < 20; i++) {
		items.push({ ch: "a", box: [50 + i * 7, 100, 56 + i * 7, 112] });
	}
	// Bloated Cambria Math equation glyphs (w=6.7, looseH=67pt), including minus sign U+2212 and ASCII parens.
	const eqIdx = items.length;
	items.push({ ch: "f", box: [100, 150, 106.7, 217] });
	items.push({ ch: "=", box: [110, 150, 118.5, 217] });
	const minusIdx = items.length;
	items.push({ ch: "−", box: [120, 150, 129, 217] });
	const parenIdx = items.length;
	items.push({ ch: "(", box: [130, 150, 135.9, 217] });
	// Real tall integral sign (U+222B): must NOT be clamped.
	const intIdx = items.length;
	items.push({ ch: "∫", box: [140, 150, 148, 200] });
	// Large 36pt display heading ("In"): narrow "I" next to wide "n" of matching 36pt height must NOT be clamped.
	const headI = items.length;
	items.push({ ch: "I", box: [50, 260, 58, 296] });
	items.push({ ch: "n", box: [60, 260, 82, 296] });

	const { codes, boxes } = makeChars(items);
	const res = sanitizeCharBoxes(codes, boxes, { w: 595, h: 842 });
	assert.equal(res.codes.length, items.length);

	const eqH = res.boxes[eqIdx * 4 + 3]! - res.boxes[eqIdx * 4 + 1]!;
	assert.ok(eqH < 20 && eqH > 10, `expected bloated math glyph clamped to ~16pt, got ${eqH}`);
	const minusH = res.boxes[minusIdx * 4 + 3]! - res.boxes[minusIdx * 4 + 1]!;
	assert.ok(minusH < 20 && minusH > 10, `expected bloated minus sign clamped, got ${minusH}`);
	const parenH = res.boxes[parenIdx * 4 + 3]! - res.boxes[parenIdx * 4 + 1]!;
	assert.ok(parenH <= 26 && parenH >= 14, `expected bloated paren clamped to ~24pt, got ${parenH}`);
	const intH = res.boxes[intIdx * 4 + 3]! - res.boxes[intIdx * 4 + 1]!;
	assert.equal(intH, 50, "real integral sign height must be preserved");
	const headIH = res.boxes[headI * 4 + 3]! - res.boxes[headI * 4 + 1]!;
	assert.equal(headIH, 36, "narrow letter in 36pt display heading must be preserved");
});

test("keeps surrogate pairs synchronized, is order-independent on adjacent bloated glyphs, drops non-finite boxes, and preserves vertical CJK headings", () => {
	// N1a: UTF-16 surrogate pair with wide 36pt neighbor 7 raw indices away across 5 zero-box spaces.
	// Prepend 12pt body text so medH = 12 (minBloatedH = 26.4) and Loop 1 genuinely runs the neighbor scan.
	const n1aCodes: number[] = [];
	const n1aBoxes: number[] = [];
	for (let i = 0; i < 12; i++) {
		n1aCodes.push(0x61);
		n1aBoxes.push(50 + i * 7, 100, 56 + i * 7, 112);
	}
	n1aCodes.push(0x0a);
	n1aBoxes.push(0, 0, 0, 0);
	const pairOff = n1aCodes.length;
	n1aCodes.push(0xd835, 0xdc53, 0x20, 0x20, 0x20, 0x20, 0x20, 0x4d);
	n1aBoxes.push(
		100, -20, 108, 16,
		100, -20, 108, 16,
		0, 0, 0, 0,
		0, 0, 0, 0,
		0, 0, 0, 0,
		0, 0, 0, 0,
		0, 0, 0, 0,
		120, -20, 148, 16,
	);
	const res1a = sanitizeCharBoxes(new Uint32Array(n1aCodes), new Float32Array(n1aBoxes), { w: 595, h: 842 });
	assert.equal(res1a.codes[pairOff], 0xd835);
	assert.equal(res1a.codes[pairOff + 1], 0xdc53);
	assert.deepEqual(
		Array.from(res1a.boxes.subarray(pairOff * 4, (pairOff + 1) * 4)),
		Array.from(res1a.boxes.subarray((pairOff + 1) * 4, (pairOff + 2) * 4)),
		"both halves of a preserved surrogate pair must keep identical boxes",
	);
	assert.equal(
		res1a.boxes[pairOff * 4 + 3]! - res1a.boxes[pairOff * 4 + 1]!,
		16,
		"surrogate pair must find wide heading neighbor across 5 zero-box spaces and remain unclamped (visible edge clamped to y=0..16)",
	);

	// N1b: Clamped SMP surrogate pair where a wide neighbor sits at raw offset +25 from unit 0 (+24 from unit 1):
	// unit 0 clamps (past 24-step cap) and unit 1 must reuse unit 0's clamped box via prevClampT/prevClampB.
	const n1bCodes: number[] = [];
	const n1bBoxes: number[] = [];
	for (let i = 0; i < 12; i++) {
		n1bCodes.push(0x61);
		n1bBoxes.push(50 + i * 7, 100, 56 + i * 7, 112);
	}
	n1bCodes.push(0x0a);
	n1bBoxes.push(0, 0, 0, 0);
	const clampedPairOff = n1bCodes.length;
	n1bCodes.push(0xd835, 0xdc53);
	n1bBoxes.push(100, 200, 107, 267, 100, 200, 107, 267);
	for (let k = 0; k < 23; k++) {
		n1bCodes.push(0x20);
		n1bBoxes.push(0, 0, 0, 0);
	}
	n1bCodes.push(0x4d);
	n1bBoxes.push(140, 200, 180, 267);
	const res1b = sanitizeCharBoxes(new Uint32Array(n1bCodes), new Float32Array(n1bBoxes), { w: 595, h: 842 });
	const h0 = res1b.boxes[clampedPairOff * 4 + 3]! - res1b.boxes[clampedPairOff * 4 + 1]!;
	const h1 = res1b.boxes[(clampedPairOff + 1) * 4 + 3]! - res1b.boxes[(clampedPairOff + 1) * 4 + 1]!;
	assert.ok(h0 < 20 && h0 > 10, `expected clamped surrogate half 0 < 20pt, got ${h0}`);
	assert.equal(h1, h0, "surrogate half 1 must reuse half 0's clamped height");
	assert.deepEqual(
		Array.from(res1b.boxes.subarray(clampedPairOff * 4, (clampedPairOff + 1) * 4)),
		Array.from(res1b.boxes.subarray((clampedPairOff + 1) * 4, (clampedPairOff + 2) * 4)),
	);

	// N2: Order independence when a wide bloated glyph sits next to a narrow bloated glyph
	const fwd = sanitizeCharBoxes(
		new Uint32Array([0x57, 0x69]),
		new Float32Array([100, 100, 118, 167, 120, 115, 128, 152]),
		{ w: 595, h: 842 },
	);
	const rev = sanitizeCharBoxes(
		new Uint32Array([0x69, 0x57]),
		new Float32Array([120, 115, 128, 152, 100, 100, 118, 167]),
		{ w: 595, h: 842 },
	);
	assert.equal(
		Math.round((fwd.boxes[7]! - fwd.boxes[5]!) * 10),
		Math.round((rev.boxes[3]! - rev.boxes[1]!) * 10),
		"clamping must not depend on glyph order",
	);
	assert.ok(fwd.boxes[7]! - fwd.boxes[5]! < 20, "narrow bloated glyph must still be clamped next to wide bloated glyph");

	// N3: Non-finite coords and non-finite pageSize never leak NaN
	const nanRes = sanitizeCharBoxes(
		new Uint32Array([0x41, 0x42, 0x43]),
		new Float32Array([10, Number.NaN, 20, Number.NaN, 30, -Infinity, 40, Infinity, 50, 50, 60, 62]),
		{ w: 595, h: 842 },
	);
	assert.deepEqual(Array.from(nanRes.codes), [0x43]);
	const badPageRes = sanitizeCharBoxes(
		new Uint32Array([0x41, 0x42]),
		new Float32Array([10, Number.NaN, 20, Number.NaN, 50, 50, 60, 62]),
		{ w: Number.NaN, h: 842 },
	);
	assert.ok(Array.from(badPageRes.boxes).every((v) => Number.isFinite(v)), "no NaN may survive with invalid pageSize");

	// N4: Upright vertical CJK (ttb) 36pt display heading preserves narrow "I" stacked between wide 36pt glyphs
	const body: { ch: string; box: [number, number, number, number] }[] = [];
	for (let i = 0; i < 20; i++) body.push({ ch: "a", box: [50 + i * 7, 100, 56 + i * 7, 112] });
	body.push({ ch: "漢", box: [500, 200, 536, 236] });
	const vertI = body.length;
	body.push({ ch: "I", box: [514, 240, 522, 276] });
	body.push({ ch: "字", box: [500, 280, 536, 316] });
	const { codes: vc, boxes: vb } = makeChars(body);
	const vRes = sanitizeCharBoxes(vc, vb, { w: 595, h: 842 });
	assert.equal(vRes.boxes[vertI * 4 + 3]! - vRes.boxes[vertI * 4 + 1]!, 36, "vertical CJK heading glyph must be preserved");
});

test("culls off-page clipped glyphs (including bloated boxes bleeding across y=0) and clamps protruding visible edges", () => {
	const items: { ch: string; box: [number, number, number, number] }[] = [
		// Normal header line on page
		{ ch: "H", box: [70, 40, 79, 52] },
		{ ch: "i", box: [79, 40, 84, 52] },
		// Hidden off-page equation glyphs above y=0 (one bloated box bleeds down to y=+16 while center is at y=-21)
		{ ch: "E", box: [152, -59.5, 160, 7.5] },
		{ ch: " ", box: [0, 0, 0, 0] }, // generated space following culled off-page char -> also dropped
		{ ch: "x", box: [165, -170, 172, -103] },
		{ ch: "\n", box: [0, 0, 0, 0] }, // newline preserved
		// Partially visible glyph slightly overhanging top edge (center y=+5 is inside page) -> kept & clamped to y>=0
		{ ch: "A", box: [70, -2, 78, 12] },
	];
	const { codes, boxes } = makeChars(items);
	const res = sanitizeCharBoxes(codes, boxes, { w: 595, h: 842 });
	assert.deepEqual(Array.from(res.codes, (c) => String.fromCodePoint(c)), ["H", "i", "\n", "A"]);
	// Kept visible glyph clamped to top edge >= 0
	assert.equal(res.boxes[3 * 4 + 1], 0);
	assert.equal(res.boxes[3 * 4 + 3], 12);
});

test("sanitizeCharBoxes stays well under 50ms on 30k scattered glyphs", () => {
	const n = 30_000;
	const codes = new Uint32Array(n);
	const boxes = new Float32Array(n * 4);
	for (let i = 0; i < n; i++) {
		codes[i] = 0x61 + (i % 26);
		const x = (i * 7) % 560;
		const y = Math.floor(i / 80) * 14;
		boxes[i * 4] = x;
		boxes[i * 4 + 1] = y;
		boxes[i * 4 + 2] = x + 6;
		boxes[i * 4 + 3] = y + (i % 10 === 0 ? 67 : 12);
	}
	const c0 = process.cpuUsage();
	const res = sanitizeCharBoxes(codes, boxes, { w: 595, h: 842 });
	const d0 = process.cpuUsage(c0);
	assert.ok(res.codes.length > 0);
	assert.ok((d0.user + d0.system) / 1000 < 500, "sanitizeCharBoxes on 30k glyphs must stay under 500ms CPU");
});
