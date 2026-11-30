import assert from "node:assert/strict";
import { test } from "node:test";
import { buildHaystack } from "../src/search.ts";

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
