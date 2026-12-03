import assert from "node:assert/strict";
import { test } from "node:test";
import { findLineMatches, groupPageLines, joinLineObjects, nextRightNeighborX, wrapText } from "../src/edit-lines.ts";
import type { PageObject } from "../src/edit-types.ts";

function textObj(index: number, text: string, box: [number, number, number, number], extra: Partial<PageObject> = {}): PageObject {
	return {
		index,
		type: "text",
		text,
		box,
		font: "Helvetica",
		size: 12,
		embedded: true,
		flags: 32,
		invisible: false,
		color: [0, 0, 0],
		...extra,
	};
}

test("groupPageLines merges kerning splits and 1-char runs with accurate word spacing", () => {
	const objs: PageObject[] = [
		// "Hello" split into 1-char objects (0.5pt kerning gaps) + 4pt word space + "World" split in two
		textObj(0, "H", [72, 100, 80, 112]),
		textObj(1, "e", [80.4, 100, 86, 112]),
		textObj(2, "l", [86.3, 100, 89, 112]),
		textObj(3, "l", [89.3, 100, 92, 112]),
		textObj(4, "o", [92.4, 100, 99, 112]),
		textObj(5, "Wo", [103.5, 100, 120, 112]),
		textObj(6, "rld", [120.3, 100, 136, 112]),
	];
	const lines = groupPageLines(objs);
	assert.equal(lines.length, 1);
	assert.equal(lines[0]!.text, "Hello World");
	assert.deepEqual(lines[0]!.objects, [0, 1, 2, 3, 4, 5, 6]);
	assert.deepEqual(lines[0]!.box, [72, 100, 136, 112]);
});

test("groupPageLines splits columns and style changes without merging across gutters", () => {
	const objs: PageObject[] = [
		// Left column: bold heading prefix + regular body on same baseline
		textObj(0, "Note:", [50, 100, 82, 112], { font: "Helvetica-Bold" }),
		textObj(1, "Left column", [86, 100, 150, 112], { font: "Helvetica" }),
		// Right column separated by 60pt gutter
		textObj(2, "Right column", [210, 100, 290, 112], { font: "Helvetica" }),
		// Second line below
		textObj(3, "Second line", [50, 124, 130, 136], { font: "Helvetica" }),
	];
	const lines = groupPageLines(objs);
	assert.equal(lines.length, 4);
	assert.deepEqual(
		lines.map((l) => l.text),
		["Note:", "Left column", "Right column", "Second line"],
	);
	assert.equal(lines[0]!.font, "Helvetica-Bold");
	assert.equal(lines[1]!.font, "Helvetica");
});

test("findLineMatches supports case sensitivity, rect filtering, and multiple matches per line", () => {
	const lines = groupPageLines([
		textObj(0, "Alpha beta ALPHA", [50, 100, 180, 112]),
		textObj(1, "alpha second row", [50, 140, 180, 152]),
	]);
	assert.equal(findLineMatches(lines, "Alpha", { caseSensitive: true }).length, 1);
	assert.equal(findLineMatches(lines, "alpha", { caseSensitive: false }).length, 3);
	const inTop = findLineMatches(lines, "alpha", { caseSensitive: false, rect: [0, 90, 300, 120] });
	assert.equal(inTop.length, 2);
	assert.equal(inTop[0]!.line.index, 0);

	// Case folding that expands UTF-16 length (İ U+0130 -> i + U+0307): match after it keeps exact original offsets.
	const turkish = groupPageLines([textObj(0, "İstanbul Target End", [50, 100, 220, 112])]);
	const tm = findLineMatches(turkish, "target", { caseSensitive: false });
	assert.equal(tm.length, 1);
	assert.equal(turkish[0]!.text.slice(tm[0]!.start, tm[0]!.end), "Target");
});

test("wrapText preserves explicit newlines, wraps words, and breaks overlong tokens", () => {
	const measure = (s: string) => s.length * 10;
	assert.deepEqual(wrapText("hello world foo bar", 110, measure), ["hello world", "foo bar"]);
	assert.deepEqual(wrapText("line one\nline two", 500, measure), ["line one", "line two"]);
	assert.deepEqual(wrapText("abcdefghij", 40, measure), ["abcd", "efgh", "ij"]);
});

test("nextRightNeighborX detects same-baseline neighbor while ignoring excluded indices and other rows", () => {
	const objs = [
		textObj(0, "Label", [50, 100, 100, 112]),
		textObj(1, "Value", [130, 100, 180, 112]),
		textObj(2, "Below", [110, 130, 160, 142]),
	];
	assert.equal(nextRightNeighborX(objs, objs[0]!.box, new Set([0])), 130);
	assert.equal(nextRightNeighborX(objs, objs[0]!.box, new Set([0, 1])), undefined);
});

test("adversarial micro-fuzz: 30k scattered objects and 16k repeated delimiters finish under 50 ms", () => {
	const scattered: PageObject[] = [];
	for (let i = 0; i < 30_000; i++) {
		const row = i % 500;
		const col = Math.floor(i / 500);
		scattered.push(textObj(i, "x", [col * 10, row * 14, col * 10 + 6, row * 14 + 10]));
	}
	// Warm up V8 JIT on a small slice so process.cpuUsage() measures the algorithm,
	// not one-time background Maglev/TurboFan compilation on slower CI runners.
	const repeated = "a,".repeat(8000);
	groupPageLines(scattered.slice(0, 500));
	wrapText(repeated.slice(0, 200), 120, (s) => s.length * 6);
	findLineMatches(groupPageLines([textObj(0, repeated.slice(0, 200), [0, 0, 1000, 12])]), "a,a,", { caseSensitive: false });

	// Measure process CPU time (immune to OS scheduler preemption during parallel test runs).
	const c0 = process.cpuUsage();
	const lines = groupPageLines(scattered);
	const u0 = process.cpuUsage(c0);
	const groupMs = (u0.user + u0.system) / 1000;
	assert.ok(lines.length > 0);
	assert.ok(groupMs < 50, `groupPageLines took ${groupMs.toFixed(1)} ms CPU (budget < 50 ms)`);

	const c1 = process.cpuUsage();
	const wrapped = wrapText(repeated, 120, (s) => s.length * 6);
	const u1 = process.cpuUsage(c1);
	const wrapMs = (u1.user + u1.system) / 1000;
	assert.ok(wrapped.length > 10);
	assert.ok(wrapMs < 50, `wrapText took ${wrapMs.toFixed(1)} ms CPU (budget < 50 ms)`);

	const bigLine = groupPageLines([textObj(0, repeated, [0, 0, 1000, 12])]);
	const c2 = process.cpuUsage();
	const hits = findLineMatches(bigLine, "a,a,", { caseSensitive: false });
	const u2 = process.cpuUsage(c2);
	const matchMs = (u2.user + u2.system) / 1000;
	assert.ok(hits.length > 1000);
	assert.ok(matchMs < 50, `findLineMatches took ${matchMs.toFixed(1)} ms CPU (budget < 50 ms)`);
	assert.equal(joinLineObjects([], 12), "");
});
