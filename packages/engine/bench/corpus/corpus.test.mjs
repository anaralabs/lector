import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { assignSplits, inspectRawBytes, sizeBucket } from "./index.mjs";

const BUCKETS = [
	"arxiv-stem",
	"pmc-biomed",
	"scanned-ocr",
	"textbook-long",
	"vector-heavy",
	"slides-reports",
	"multilingual",
	"forms-links",
	"edge-regression",
];
const SIZES = ["<1MiB", "1-8MiB", "8-25MiB", ">=25MiB"];

function makeRecords(n = 1000) {
	const out = [];
	for (let i = 0; i < n; i++) {
		const bucket = BUCKETS[i % BUCKETS.length];
		const size = SIZES[(Math.floor(i / BUCKETS.length) + i) % SIZES.length];
		out.push({
			sha256: String(i).padStart(64, "0"),
			bucket,
			sizeBucket: size,
		});
	}
	return out;
}

test("assignSplits guarantees all 9 buckets in smoke, proportional stratification, exact sizes, and determinism", () => {
	const a = assignSplits(makeRecords(1000));
	const b = assignSplits(makeRecords(1000).reverse());

	assert.equal(a.length, 1000);
	assert.equal(new Set(a.map((r) => r.sha256)).size, 1000, "zero duplicates");

	const bySplit = (recs, name) => recs.filter((r) => r.split === name);
	assert.equal(bySplit(a, "smoke").length, 25);
	assert.equal(bySplit(a, "dev-bench").length, 175);
	assert.equal(bySplit(a, "holdout-eval").length, 200);
	assert.equal(bySplit(a, "nightly-extra").length, 600);

	// Smoke must cover ALL 9 buckets (including vector-heavy) and ALL 4 size classes.
	const smokeBuckets = new Set(bySplit(a, "smoke").map((r) => r.bucket));
	assert.equal(smokeBuckets.size, 9, `smoke covered ${smokeBuckets.size}/9 buckets`);
	assert.ok(smokeBuckets.has("vector-heavy"), "smoke includes vector-heavy");
	assert.equal(new Set(bySplit(a, "smoke").map((r) => r.sizeBucket)).size, 4, "smoke spans all 4 size classes");

	// dev-bench and holdout-eval also span all 9 buckets and all 4 size classes.
	for (const split of ["dev-bench", "holdout-eval", "nightly-extra"]) {
		assert.equal(new Set(bySplit(a, split).map((r) => r.bucket)).size, 9, `${split} spans all 9 buckets`);
		assert.equal(new Set(bySplit(a, split).map((r) => r.sizeBucket)).size, 4, `${split} spans all 4 size classes`);
	}

	// Deterministic regardless of input order.
	const mapA = new Map(a.map((r) => [r.sha256, r.split]));
	const mapB = new Map(b.map((r) => [r.sha256, r.split]));
	assert.deepEqual([...mapA.entries()].sort(), [...mapB.entries()].sort());
});

test("assignSplits allocates smoke slots proportionally on skewed corpora while keeping all 9 buckets present", () => {
	const skewed = [];
	let id = 0;
	for (let i = 0; i < 840; i++) skewed.push({ sha256: String(id++).padStart(64, "0"), bucket: "arxiv-stem", sizeBucket: "1-8MiB" });
	for (const b of BUCKETS.slice(1)) {
		for (let i = 0; i < 20; i++) skewed.push({ sha256: String(id++).padStart(64, "0"), bucket: b, sizeBucket: "1-8MiB" });
	}
	const out = assignSplits(skewed);
	const smoke = out.filter((r) => r.split === "smoke");
	assert.equal(smoke.length, 25);
	assert.equal(new Set(smoke.map((r) => r.bucket)).size, 9, "all 9 buckets present in smoke");
	const dominantSmoke = smoke.filter((r) => r.bucket === "arxiv-stem").length;
	assert.ok(dominantSmoke >= 15, `84%-share bucket should receive proportional smoke slots (>=15/25), got ${dominantSmoke}`);
});

test("inspectRawBytes detects classic xref tables > 64 KiB before EOF, xref streams, and hybrid xrefs", () => {
	const dir = mkdtempSync(join(tmpdir(), "lector-corpus-test-"));
	try {
		// 1. Classic xref table located > 70 KiB before EOF (e.g. a 3,500-entry xref table).
		const head = "%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n";
		const xrefOffset = Buffer.byteLength(head, "latin1");
		const entries = ["xref\n0 4000\n", "0000000000 65535 f \n"];
		for (let i = 1; i < 4000; i++) entries.push("0000000010 00000 n \n");
		const classicPdf = `${head}${entries.join("")}trailer\n<< /Size 4000 /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
		const classicPath = join(dir, "classic.pdf");
		writeFileSync(classicPath, classicPdf, "latin1");
		const classicMeta = inspectRawBytes(classicPath, Buffer.byteLength(classicPdf, "latin1"));
		assert.equal(classicMeta.xrefKind, "table", "classic xref > 64 KiB from EOF still classifies as table");
		assert.equal(classicMeta.truncated, false);

		// 2. XRef stream at startxref.
		const streamHead = "%PDF-1.5\n1 0 obj\n<< /Type /Catalog >>\nendobj\n";
		const streamOff = Buffer.byteLength(streamHead, "latin1");
		const streamPdf = `${streamHead}2 0 obj\n<< /Type /XRef /Size 3 /W [1 2 1] /Length 0 >>\nstream\n\nendstream\nendobj\nstartxref\n${streamOff}\n%%EOF\n`;
		const streamPath = join(dir, "stream.pdf");
		writeFileSync(streamPath, streamPdf, "latin1");
		assert.equal(inspectRawBytes(streamPath, Buffer.byteLength(streamPdf, "latin1")).xrefKind, "stream");

		// 3. Hybrid xref with /XRefStm in trailer + indirect /Prev 12 0 R (must not set hasPrev).
		const hybridPdf = `${head}xref\n0 2\n0000000000 65535 f \n0000000009 00000 n \ntrailer\n<< /Size 2 /Root 1 0 R /Prev 12 0 R /XRefStm 1234 >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
		const hybridPath = join(dir, "hybrid.pdf");
		writeFileSync(hybridPath, hybridPdf, "latin1");
		const hybridMeta = inspectRawBytes(hybridPath, Buffer.byteLength(hybridPdf, "latin1"));
		assert.equal(hybridMeta.xrefKind, "hybrid");
		assert.equal(hybridMeta.hasPrev, false, "indirect /Prev 12 0 R must not set hasPrev");

		// 4. Incremental trailer with real integer /Prev offset.
		const prevPdf = `${head}xref\n0 2\n0000000000 65535 f \n0000000009 00000 n \ntrailer\n<< /Size 2 /Root 1 0 R /Prev 12345 >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
		const prevPath = join(dir, "prev.pdf");
		writeFileSync(prevPath, prevPdf, "latin1");
		assert.equal(inspectRawBytes(prevPath, Buffer.byteLength(prevPdf, "latin1")).hasPrev, true);

		assert.equal(sizeBucket(100), "<1MiB");
		assert.equal(sizeBucket(2 * 1024 * 1024), "1-8MiB");
		assert.equal(sizeBucket(10 * 1024 * 1024), "8-25MiB");
		assert.equal(sizeBucket(30 * 1024 * 1024), ">=25MiB");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
