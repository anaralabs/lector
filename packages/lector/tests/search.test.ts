import { expect, test, vi } from "vitest";
import {
	createBoundedDistance,
	searchDocument,
	searchDocumentAsync,
} from "../src/lib/search";

function referenceDistance(a: string, b: string): number {
	const matrix = Array.from({ length: b.length + 1 }, (_, i) =>
		Array.from({ length: a.length + 1 }, (_, j) =>
			i === 0 ? j : j === 0 ? i : 0,
		),
	);
	for (let i = 1; i <= b.length; i++)
		for (let j = 1; j <= a.length; j++)
			matrix[i]![j] = Math.min(
				matrix[i - 1]![j]! + 1,
				matrix[i]![j - 1]! + 1,
				matrix[i - 1]![j - 1]! + (a[j - 1] === b[i - 1] ? 0 : 1),
			);
	return matrix[b.length]![a.length]!;
}

test("bounded distance agrees with full Levenshtein across 20,000 seeded windows", () => {
	let seed = 17;
	const random = () => {
		seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
		return seed;
	};
	const word = (size: number) =>
		Array.from({ length: size }, () => "abcé😀"[random() % 6]).join("");
	for (let i = 0; i < 200; i++) {
		const query = word(1 + (random() % 30));
		const max = random() % (query.length + 1);
		const distance = createBoundedDistance(query, max);
		for (let j = 0; j < 100; j++) {
			const text = word(random() % 50);
			const offset = random() % (text.length + 1);
			const expected = referenceDistance(
				query,
				text.slice(offset, offset + query.length),
			);
			const actual = distance(text, offset);
			expect(actual <= max ? actual : max + 1).toBe(
				Math.min(expected, max + 1),
			);
		}
	}
});

test("fuzzy ranking retains best matches and stable ties with bounded results", () => {
	const pages = ["documant", "documxxx", "documant", "documant"].map(
		(text, i) => ({ pageNumber: i + 1, text }),
	);
	const result = searchDocument(pages, "document", { limit: 2 });
	expect(result.fuzzyMatches.map((x) => x.pageNumber)).toEqual([1, 3]);
	expect(result.hasMoreResults).toBe(true);
});

test("zero limits, thresholds, shorter tail windows and replaced text are safe", () => {
	const pages = [{ pageNumber: 1, text: "documen" }];
	expect(searchDocument(pages, "document").fuzzyMatches[0]?.score).toBe(0.875);
	expect(searchDocument(pages, "document", { limit: 0 })).toEqual({
		exactMatches: [],
		fuzzyMatches: [],
		hasMoreResults: true,
	});
	pages[0]!.text = "document";
	expect(
		searchDocument(pages, "document", { threshold: 1 }).exactMatches,
	).toHaveLength(1);
});

test("Unicode case expansion preserves original offsets, snippets and match lengths", () => {
	for (const [text, query, index, length] of [
		["İ document", "document", 2, 8],
		["İ documant", "document", 2, 8],
		["İİ", "i\u0307", 0, 1],
		["i\u0307!", "İ", 0, 2],
		["😀 İ document", "document", 5, 8],
	] as const) {
		const results = searchDocument([{ pageNumber: 1, text }], query);
		const match = [...results.exactMatches, ...results.fuzzyMatches][0]!;
		expect(match.matchIndex).toBe(index);
		expect(match.text).toBe(text.slice(index));
		expect(match.matchLength ?? query.length).toBe(length);
	}
	const matches = searchDocument([{ pageNumber: 1, text: "İİ" }], "i\u0307", {
		threshold: 1,
	});
	expect(matches.exactMatches.map((match) => match.matchIndex)).toEqual([0, 1]);
	// Preserve whole-string lowercasing, including context-sensitive Greek sigma.
	expect(
		searchDocument([{ pageNumber: 1, text: "İ ΟΣ" }], "ος", { threshold: 1 })
			.exactMatches[0]?.matchIndex,
	).toBe(2);
});

test("exact search stops after proving the result budget is exceeded", () => {
	const pages = [
		{ pageNumber: 1, text: "ofﬁce ".repeat(11) },
		{
			pageNumber: 2,
			get text(): string {
				throw new Error("Unneeded page was indexed");
			},
		},
	];
	const result = searchDocument(pages, "office", { threshold: 1 });
	expect(result.exactMatches.map((match) => match.matchIndex)).toEqual([
		0, 6, 12, 18, 24, 30, 36, 42, 48, 54,
	]);
	expect(result.hasMoreResults).toBe(true);
});

test("exact result budgets distinguish exhausted results and deduplicated glyphs", () => {
	for (const limit of [0, 1, 2, 3]) {
		const result = searchDocument([{ pageNumber: 1, text: "ﬀ ﬀ" }], "f", {
			threshold: 1,
			limit,
		});
		expect(result.exactMatches.map((match) => match.matchIndex)).toEqual(
			[0, 2].slice(0, limit),
		);
		expect(result.hasMoreResults).toBe(2 > limit);
	}
});

test.each([true, false])(
	"absent async queries yield and cancel with MessageChannel %s",
	async (channelAvailable) => {
		if (!channelAvailable) vi.stubGlobal("MessageChannel", undefined);
		let clock = 0;
		const inspected = new Set<number>();
		const now = vi.spyOn(performance, "now").mockImplementation(() => clock);
		const pages = Array.from({ length: 64 }, (_, index) => ({
			pageNumber: index + 1,
			get text() {
				clock += 3;
				inspected.add(index);
				return "Text without the target";
			},
		}));
		const controller = new AbortController();
		try {
			const pending = searchDocumentAsync(pages, "missing", {
				threshold: 1,
				signal: controller.signal,
			});
			const caught = pending.catch((error) => error);
			controller.abort();
			expect(inspected.size).toBeLessThan(pages.length);
			expect(await caught).toMatchObject({ name: "AbortError" });
		} finally {
			now.mockRestore();
			vi.unstubAllGlobals();
		}
	},
);

test("fuzzy search stops early once exact and best-possible fuzzy slots are saturated", () => {
	const pages = [
		{
			pageNumber: 1,
			text: `${"document ".repeat(6)}${"documant ".repeat(6)}`,
		},
		{
			pageNumber: 2,
			get text(): string {
				throw new Error("Unneeded page was indexed");
			},
		},
	];
	const result = searchDocument(pages, "document", {
		threshold: 0.7,
		limit: 10,
	});
	expect(result.exactMatches).toHaveLength(5);
	expect(result.fuzzyMatches).toHaveLength(5);
	expect(result.fuzzyMatches.every((m) => m.score === 1 - 1 / 8)).toBe(true);
	expect(result.hasMoreResults).toBe(true);
});

test("searchDocumentAsync reuses a single MessageChannel across yields", async () => {
	const OriginalMC = globalThis.MessageChannel;
	let created = 0;
	class CountingMessageChannel extends OriginalMC {
		constructor() {
			super();
			created++;
		}
	}
	vi.stubGlobal("MessageChannel", CountingMessageChannel);
	let clock = 0;
	const now = vi.spyOn(performance, "now").mockImplementation(() => clock);
	const pages = Array.from({ length: 24 }, (_, index) => ({
		pageNumber: index + 1,
		get text() {
			clock += 3;
			return "ordinary academic text without target phrase";
		},
	}));
	try {
		const res = await searchDocumentAsync(pages, "missing", {
			threshold: 1,
			timeSliceMs: 4,
		});
		expect(res.exactMatches).toEqual([]);
		expect(created).toBe(1);
	} finally {
		now.mockRestore();
		vi.unstubAllGlobals();
	}
});

test("prefiltered fuzzy search matches full Levenshtein across >32-char and Unicode queries", () => {
	const longQuery =
		"efficient page navigation through scholarly documents with unicode é";
	const nearLong =
		"efficient page navigatoin through scholary documents with unicode é";
	const padding = "z".repeat(40);
	const pages = [
		{ pageNumber: 1, text: `${padding}${nearLong}${padding}` },
		{ pageNumber: 2, text: `${padding}${longQuery}${padding}` },
		{ pageNumber: 3, text: "a".repeat(16_384) },
	];
	const result = searchDocument(pages, longQuery, { threshold: 0.7 });
	expect(result.exactMatches).toHaveLength(1);
	expect(result.exactMatches[0]?.pageNumber).toBe(2);
	expect(result.fuzzyMatches.some((m) => m.pageNumber === 1)).toBe(true);
	const expectedDist = referenceDistance(longQuery, nearLong);
	expect(expectedDist).toBe(3);
	expect(createBoundedDistance(longQuery, 20)(nearLong, 0)).toBe(expectedDist);

	// Adversarial 16k repeated-char input stays well under budget and exact.
	const t0 = performance.now();
	const repeated = searchDocument(
		[{ pageNumber: 1, text: "a".repeat(16_384) }],
		"b".repeat(40),
		{ threshold: 0.7 },
	);
	expect(repeated.exactMatches).toEqual([]);
	expect(repeated.fuzzyMatches).toEqual([]);
	expect(performance.now() - t0).toBeLessThan(250);

	// >255 distinct non-ASCII code units before ASCII characters must not wrap
	// the ASCII id lookup table (Uint16Array vs Uint8Array).
	const distinctWide = Array.from({ length: 300 }, (_, i) =>
		String.fromCharCode(0x4e00 + i),
	).join("");
	const wideQuery = `${distinctWide}ab`;
	const mutated = [...wideQuery];
	for (let i = 0; i < 29; i++) mutated[100 + i * 3] = "\u3042";
	const wideRes = searchDocument(
		[{ pageNumber: 1, text: `lead ${mutated.join("")} tail` }],
		wideQuery,
		{ threshold: 0.9, limit: 10 },
	);
	expect(wideRes.fuzzyMatches).toHaveLength(1);
	expect(wideRes.fuzzyMatches[0]?.pageNumber).toBe(1);
});
