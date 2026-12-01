import assert from "node:assert/strict";
import { test } from "node:test";
import { performance } from "node:perf_hooks";
import { boundedDistance, buildHaystack, extendMatchPage, matchPage, type RawMatch } from "../src/search.ts";

/** Reference brute-force matcher (pre-prefilter algorithm) for exact-equivalence testing. */
function bruteMatchPage(text: string, pageEnd: number, query: string, maxDistance: number) {
	const exact: RawMatch[] = [];
	const fuzzy: RawMatch[] = [];
	const starts: number[] = [];
	for (let at = text.indexOf(query); at !== -1 && at < pageEnd; at = text.indexOf(query, at + query.length)) {
		exact.push({ start: at, end: at + query.length, score: 1 });
		starts.push(at);
	}
	if (maxDistance <= 0) return { exact, fuzzy };
	const distance = boundedDistance(query, maxDistance);
	let index = 0;
	let k = 0;
	while (index < pageEnd) {
		while (k < starts.length && starts[k]! + query.length <= index) k++;
		const s = starts[k];
		if (s !== undefined && index >= s) {
			index = s + query.length;
			continue;
		}
		if (text.charCodeAt(index) === 0x20) {
			index++;
			continue;
		}
		const edits = distance(text, index);
		if (edits > 0 && edits <= maxDistance) {
			fuzzy.push({ start: index, end: Math.min(text.length, index + query.length), score: 1 - edits / query.length });
			index += query.length;
		} else index++;
	}
	return { exact, fuzzy };
}

function makeRng(seed: number) {
	let s = seed >>> 0;
	return () => {
		s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
		return s / 0x100000000;
	};
}

test("buildHaystack ASCII fast path matches edge cases: 0x02+combining mark, backtick, hyphenation across Unicode whitespace, and surrogate pairs across 8192 chunk boundary", () => {
	// 0x02 sets prevBase="\x02" so a combining mark after 0x02 is NOT stripped as diacritic on the preceding ASCII letter.
	const withMark = Uint32Array.from([0x7a, 0x02, 0x0a, 0x301]);
	const hMark = buildHaystack(withMark, { matchDiacritics: false });
	assert.equal(hMark.text, "z \u0301");

	// Backtick maps to apostrophe; combining accent immediately after ASCII 'e' is stripped when matchDiacritics: false.
	const accented = Uint32Array.from([0x60, 0x65, 0x301]);
	assert.equal(buildHaystack(accented, { matchDiacritics: false }).text, "'e");
	assert.equal(buildHaystack(accented, { matchDiacritics: true }).text, "'e\u0301");

	// Hyphenation across \r\n + NBSP into non-ASCII lowercase letter.
	const hyph = Uint32Array.from([..."pro-\r\n\u00a0é".split("").map((ch) => ch.codePointAt(0)!)]);
	assert.equal(buildHaystack(hyph, { ignoreHyphenation: true }).text, "proé");

	// Surrogate pair straddling 8192 code-unit chunk boundary.
	const longCodes = new Uint32Array(8194);
	longCodes.fill(0x61); // 'a'
	longCodes[8191] = 0x1d400; // mathematical bold capital A (surrogate pair)
	const hLong = buildHaystack(longCodes);
	assert.equal(hLong.text.length, 8195);
	assert.equal(hLong.text.codePointAt(8191), 0x1d400);
});

test("matchPage pigeonhole prefilter is bit-identical to brute-force scan across random strings, self-overlapping queries, Unicode, and page boundaries", () => {
	const rand = makeRng(0x5eed1234);
	const alphabets = ["abcd ", "ab ", "abcdefgh ", "αβγδεζηθ ", "的一是在不了有和 "];
	for (let trial = 0; trial < 400; trial++) {
		const alpha = alphabets[trial % alphabets.length]!;
		const pageLen = 30 + Math.floor(rand() * 220);
		const tailLen = Math.floor(rand() * 25);
		let text = "";
		for (let i = 0; i < pageLen + tailLen; i++) text += alpha[Math.floor(rand() * alpha.length)]!;
		const qLen = 4 + Math.floor(rand() * 14);
		let query = "";
		if (rand() < 0.6 && text.length > qLen) {
			// Mutate an existing substring so fuzzy hits, insertions, deletions, and exact hits all occur.
			const off = Math.floor(rand() * (text.length - qLen));
			const chars = [...text.slice(off, off + qLen)];
			const edits = Math.floor(rand() * 4);
			for (let e = 0; e < edits; e++) {
				const pos = Math.floor(rand() * chars.length);
				const op = Math.floor(rand() * 3);
				if (op === 0) chars[pos] = alpha[Math.floor(rand() * alpha.length)]!;
				else if (op === 1 && chars.length > 4) chars.splice(pos, 1);
				else chars.splice(pos, 0, alpha[Math.floor(rand() * alpha.length)]!);
			}
			query = chars.join("").trim() || "abcd";
		} else {
			for (let i = 0; i < qLen; i++) query += alpha[Math.floor(rand() * alpha.length)]!;
			query = query.trim() || "abcd";
		}
		const maxDistance = Math.min(4, Math.max(1, Math.floor(query.length * (0.2 + rand() * 0.25))));
		const dist = boundedDistance(query, maxDistance);
		const got = matchPage(text, pageLen, query, maxDistance, dist);
		const want = bruteMatchPage(text, pageLen, query, maxDistance);
		assert.deepEqual(got, want, `mismatch on trial ${trial}: q=${JSON.stringify(query)} k=${maxDistance} pageLen=${pageLen}`);
	}
});

test("extendMatchPage matches full matchPage(combined) across 1,000 random page-break boundaries including overlapping exact/fuzzy hits", () => {
	const rand = makeRng(0xbeefcafe);
	const alpha = "abcd ";
	for (let trial = 0; trial < 1000; trial++) {
		const pageLen = Math.floor(rand() * 45);
		const nextLen = Math.floor(rand() * 25);
		let p1 = "";
		let p2 = "";
		for (let i = 0; i < pageLen; i++) p1 += alpha[Math.floor(rand() * alpha.length)]!;
		for (let i = 0; i < nextLen; i++) p2 += alpha[Math.floor(rand() * alpha.length)]!;
		const qLen = 2 + Math.floor(rand() * 10);
		let query = "";
		for (let i = 0; i < qLen; i++) query += alpha[Math.floor(rand() * alpha.length)]!;
		query = query.trim() || "ab";
		const sep = p1.endsWith(" ") || !p1 ? 0 : 1;
		const combined = p1 + (sep ? " " : "") + p2.slice(0, query.length * 2);
		const maxDistance = trial % 5 === 0 ? 0 : Math.floor(query.length * 0.35);
		const dist = maxDistance > 0 ? boundedDistance(query, maxDistance) : null;
		const local = matchPage(p1, p1.length, query, maxDistance, dist);
		const got = extendMatchPage(local, combined, p1.length, query, maxDistance, dist);
		const want = matchPage(combined, p1.length, query, maxDistance, dist);
		assert.deepEqual(got, want, `extendMatchPage mismatch on trial ${trial}: p1=${JSON.stringify(p1)} p2=${JSON.stringify(p2)} q=${JSON.stringify(query)} k=${maxDistance}`);
	}
});

test("matchPage adversarial micro-fuzz: 16k repeated chars and alternating patterns stay under 50ms", () => {
	const cases = [
		{ text: "a".repeat(16_384), query: "aaaaaaaaaaaa", maxDistance: 3 },
		{ text: "a".repeat(16_384), query: "aaaaabbbbbbb", maxDistance: 3 },
		{ text: "ab".repeat(8_192), query: "abababababab", maxDistance: 3 },
		{ text: "abc ".repeat(4_096), query: "xyzxyzxyzxyz", maxDistance: 3 },
	];
	for (const c of cases) {
		const dist = boundedDistance(c.query, c.maxDistance);
		const t0 = performance.now();
		const got = matchPage(c.text, c.text.length, c.query, c.maxDistance, dist);
		const ms = performance.now() - t0;
		assert.ok(ms < 50, `adversarial fuzzy scan took ${ms.toFixed(1)}ms (> 50ms) for query=${c.query}`);
		const want = bruteMatchPage(c.text, c.text.length, c.query, c.maxDistance);
		assert.deepEqual(got, want);
	}
});

test("ASCII bidi/numeric classification matches Unicode regexes across all 0..127 code points", () => {
	const RTL = /[\p{Script=Hebrew}\p{Script=Arabic}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}\p{Script=Samaritan}\p{Script=Mandaic}\p{Script=Adlam}]/u;
	const STRONG_LTR = /(?![\p{Script=Hebrew}\p{Script=Arabic}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}\p{Script=Samaritan}\p{Script=Mandaic}\p{Script=Adlam}])\p{L}/u;
	const NUM = /\p{N}/u;
	for (let code = 0; code < 128; code++) {
		const ch = String.fromCodePoint(code);
		const expected = RTL.test(ch) ? "rtl" : STRONG_LTR.test(ch) ? "ltr" : NUM.test(ch) ? "num" : "neutral";
		const fast = (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a) ? "ltr" : code >= 0x30 && code <= 0x39 ? "num" : "neutral";
		assert.equal(fast, expected, `ASCII classification mismatch at code ${code}`);
	}
});
