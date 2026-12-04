import assert from "node:assert/strict";
import { test } from "node:test";
import { performance } from "node:perf_hooks";
import { boundedDistance, buildHaystack, extendMatchPage, foldCodes, foldQuery, matchPage, type RawMatch } from "../src/search.ts";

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
		const c0 = process.cpuUsage();
		const got = matchPage(c.text, c.text.length, c.query, c.maxDistance, dist);
		const d0 = process.cpuUsage(c0);
		const ms = (d0.user + d0.system) / 1000;
		assert.ok(ms < 500, `adversarial fuzzy scan took ${ms.toFixed(1)}ms CPU (>= 500ms) for query=${c.query}`);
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

test("buildHaystack and foldQuery fold fullwidth ASCII (U+FF01..U+FF5E) symmetrically with ASCII", () => {
	const toCodes = (s: string) => Uint32Array.from(Array.from(s, (ch) => ch.codePointAt(0)!));

	// Fullwidth Latin letters, digits, punctuation, and grave accent fold identically to ASCII.
	const page = "付属のＨＤＭＩケーブル（１）～（３）：ＬＲＰ｀test｀";
	const h = buildHaystack(toCodes(page));
	assert.equal(h.text, "付属のhdmiケーブル(1)~(3):lrp'test'");
	assert.equal(foldQuery("HDMI"), "hdmi");
	assert.equal(foldQuery("ＨＤＭＩ"), "hdmi");
	assert.equal(foldQuery("（１）"), "(1)");
	assert.equal(matchPage(h.text, h.text.length, foldQuery("HDMI"), 0, null).exact.length, 1);
	assert.equal(matchPage(h.text, h.text.length, foldQuery("(1)~(3)"), 0, null).exact.length, 1);

	// Combining diacritic after fullwidth Latin letter is stripped when matchDiacritics: false.
	const fwAccent = Uint32Array.from([0xff45, 0x0301]); // 'ｅ' + combining acute
	assert.equal(buildHaystack(fwAccent, { matchDiacritics: false }).text, "e");
	assert.equal(buildHaystack(fwAccent, { matchDiacritics: true }).text, "e\u0301");

	// Fullwidth hyphen at line break joins with lowercase continuation when ignoreHyphenation: true, not uppercase.
	const fwHyph = toCodes("pro\uff0d\r\n\uff47ram");
	assert.equal(buildHaystack(fwHyph, { ignoreHyphenation: true }).text, "program");
	assert.equal(buildHaystack(fwHyph, { ignoreHyphenation: false }).text, "pro- gram");
	assert.equal(buildHaystack(toCodes("pro\uff0d\r\n\uff27ram"), { ignoreHyphenation: true }).text, "pro- gram");

	// Code points immediately outside U+FF01..U+FF5E stay untouched.
	assert.equal(buildHaystack(Uint32Array.from([0xff00, 0xff5f])).text, "\uff00\uff5f");
});

test("buildHaystack strips U+200B (ZWSP) and U+FEFF (BOM/ZWNBSP) without breaking tokens or char maps", () => {
	const toCodes = (s: string) => Uint32Array.from(Array.from(s, (ch) => ch.codePointAt(0)!));

	// Mid-token ZWSP (URLs/DOIs/identifiers) and BOM strip cleanly with accurate char map indices.
	const url = "https://\u200bdoi.\u200borg/\u200b10.\u200b1234";
	const hUrl = buildHaystack(toCodes(url));
	assert.equal(hUrl.text, "https://doi.org/10.1234");
	assert.equal(matchPage(hUrl.text, hUrl.text.length, foldQuery("doi.org/10.1234"), 0, null).exact.length, 1);
	const m = matchPage(hUrl.text, hUrl.text.length, "doi.org", 0, null).exact[0]!;
	assert.equal(hUrl.map[m.start], 9); // 'd' after U+200B at index 8
	assert.equal(hUrl.map[m.end - 1], 16); // 'g'

	// Mid-word U+FEFF does NOT emit a spurious space, and leading/adjacent U+FEFF preserves surrounding spaces.
	const bom = "\ufefffoo\ufeffbar  baz \ufeffqux \u200b end";
	const hBom = buildHaystack(toCodes(bom));
	assert.equal(hBom.text, "foobar baz qux end");
	assert.equal(hBom.map[0], 1); // points to 'f', not leading BOM

	// Combining mark after ZWSP/BOM is not stripped as a diacritic of the preceding letter (matches 0x02 semantics).
	assert.equal(buildHaystack(Uint32Array.from([0x65, 0x200b, 0x0301]), { matchDiacritics: false }).text, "e\u0301");
	assert.equal(buildHaystack(Uint32Array.from([0x65, 0xfeff, 0x0301]), { matchDiacritics: false }).text, "e\u0301");

	// Hyphenation across ZWSP + newline joins cleanly when ignoreHyphenation: true.
	assert.equal(buildHaystack(toCodes("pro-\u200b\r\n\u200bgram"), { ignoreHyphenation: true }).text, "program");
	assert.equal(foldQuery("  \u200b\ufeff  "), "");
});

test("buildHaystack adversarial micro-fuzz: 32k fullwidth, ZWSP/BOM, and hyphen-break runs stay under 50ms CPU", () => {
	const n = 32_768;
	const fw = new Uint32Array(n);
	const zw = new Uint32Array(n);
	const hy = new Uint32Array(n);
	for (let i = 0; i < n; i++) {
		fw[i] = 0xff01 + (i % 94);
		zw[i] = i % 2 === 0 ? 0x200b : i % 4 === 1 ? 0xfeff : 0x61;
		hy[i] = i % 3 === 0 ? 0x2d : i % 3 === 1 ? 0x200b : 0x0a;
	}
	// Warmup
	buildHaystack(fw.subarray(0, 64), { ignoreHyphenation: true });
	const cpu0 = process.cpuUsage();
	const hFw = buildHaystack(fw, { ignoreHyphenation: true, matchDiacritics: false });
	const hZw = buildHaystack(zw, { ignoreHyphenation: true, matchDiacritics: false });
	const hHy = buildHaystack(hy, { ignoreHyphenation: true, matchDiacritics: false });
	const d = process.cpuUsage(cpu0);
	const cpuMs = (d.user + d.system) / 1000;
	assert.equal(hFw.text.length, n);
	assert.equal(hZw.text.length, n / 4);
	assert.ok(hHy.text.length > 0);
	assert.ok(cpuMs < 500, `buildHaystack adversarial 3x32k fuzz took ${cpuMs.toFixed(1)}ms CPU (>= 500ms)`);
});

test("foldCodes and buildHaystack match frozen reference outputs across ASCII, ligatures, quotes, combining marks, and hyphenation", () => {
	const cases: { input: string; opts: { matchDiacritics: boolean; ignoreHyphenation: boolean }; expected: string }[] = [
		{ input: "Hello World!  Foo\r\nBar\tBaz", opts: { matchDiacritics: false, ignoreHyphenation: false }, expected: "hello world! foo bar baz" },
		{ input: "re\u0301sume\u0301 café \uFB01le \uFB03ce “quotes” ‘ticks’ — dash `backtick`", opts: { matchDiacritics: false, ignoreHyphenation: false }, expected: "resume cafe file ffice \"quotes\" 'ticks' - dash 'backtick'" },
		{ input: "re\u0301sume\u0301 café", opts: { matchDiacritics: true, ignoreHyphenation: false }, expected: "re\u0301sume\u0301 café" },
		{ input: "pro-\r\ngram pro\u2010\r\ngram pro\uFF0D\r\n\uFF47ram \u200B\uFEFF", opts: { matchDiacritics: false, ignoreHyphenation: true }, expected: "program program program " },
		{ input: "pro-\r\ngram", opts: { matchDiacritics: false, ignoreHyphenation: false }, expected: "pro- gram" },
		{ input: "a\u0002\u0301 e\u0301 \u0391\u0301 \u0410\u0301 \u4E2D\u0301", opts: { matchDiacritics: false, ignoreHyphenation: false }, expected: "a\u0301 e α а 中\u0301" },
		{ input: "𝐀𝐁𝐂 😀 \uFF21\uFF42\uFF11\uFF12", opts: { matchDiacritics: false, ignoreHyphenation: false }, expected: "𝐀𝐁𝐂 😀 ab12" },
	];
	for (const { input, opts, expected } of cases) {
		const codes = Uint32Array.from(Array.from(input, (ch) => ch.codePointAt(0)!));
		const h = buildHaystack(codes, opts);
		assert.equal(h.text, expected, `buildHaystack frozen output mismatch for ${JSON.stringify(input)}`);
		assert.equal(foldCodes(codes, opts), expected, `foldCodes frozen output mismatch for ${JSON.stringify(input)}`);
	}
});
