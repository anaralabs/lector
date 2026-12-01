import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { destTopFromHeight } from "../src/char-boxes.ts";
import { init } from "../src/pdfium/pdfium.js";

const WASM_BINARY = readFileSync(new URL("../src/pdfium/pdfium.wasm", import.meta.url));

/**
 * Builds a synthetic multi-page PDF whose page dictionaries, /Outlines tree,
 * and page-0 /Link annotations live in the front section while all pages'
 * heavy /Contents streams live in a separate trailing block (separated by
 * padding so PDFium's parser read-ahead on page dicts never spills into
 * distant /Contents streams).
 */
function buildOutlineAndLinksPdf(pageCount: number, contentPaddingBytes: number) {
	const objs: string[] = [];
	const add = (body: string) => {
		objs.push(body);
		return objs.length;
	};
	// 1: Catalog, 2: Pages
	add("");
	add("");
	const pageIds: number[] = [];
	for (let i = 0; i < pageCount; i++) pageIds.push(add(""));

	// Page-0 /Link annotations pointing to pages 1..pageCount-1 at y=700 (top=92 on 792pt page)
	const linkIds: number[] = [];
	for (let i = 1; i < pageCount; i++) {
		linkIds.push(add(`<< /Type /Annot /Subtype /Link /Rect [50 ${700 - i * 15} 200 ${712 - i * 15}] /Dest [${pageIds[i]} 0 R /XYZ 0 700 0] >>`));
	}

	// Outline root + bookmark items for pages 1..pageCount-1
	const outlinesRoot = add("");
	const bmIds: number[] = [];
	for (let i = 1; i < pageCount; i++) bmIds.push(add(""));
	for (let idx = 0; idx < bmIds.length; idx++) {
		const pIdx = idx + 1;
		const prev = idx > 0 ? ` /Prev ${bmIds[idx - 1]} 0 R` : "";
		const next = idx + 1 < bmIds.length ? ` /Next ${bmIds[idx + 1]} 0 R` : "";
		objs[bmIds[idx]! - 1] = `<< /Title (Chapter ${pIdx}) /Parent ${outlinesRoot} 0 R${prev}${next} /Dest [${pageIds[pIdx]} 0 R /XYZ 0 700 0] >>`;
	}
	objs[outlinesRoot - 1] = `<< /Type /Outlines /First ${bmIds[0]} 0 R /Last ${bmIds[bmIds.length - 1]} 0 R /Count ${bmIds.length} >>`;

	// Page 0 /Contents lives in the front section; pages 1..pageCount-1 /Contents live between two 64 KiB guard pads
	// so neither page-0 loading nor tail xref reading spills into distant pages' /Contents streams.
	const contentIds: number[] = [];
	const padding = `% ${"x".repeat(contentPaddingBytes)}\n`;
	const p0Content = `${padding}BT /F1 12 Tf 72 700 Td (Page 1) Tj ET\n`;
	contentIds.push(add(`<< /Length ${p0Content.length} >>\nstream\n${p0Content}endstream`));

	const padStream = " ".repeat(64 * 1024);
	add(`<< /Length ${padStream.length} >>\nstream\n${padStream}\nendstream`);

	for (let i = 1; i < pageCount; i++) {
		const content = `${padding}BT /F1 12 Tf 72 700 Td (Page ${i + 1}) Tj ET\n`;
		contentIds.push(add(`<< /Length ${content.length} >>\nstream\n${content}endstream`));
	}

	add(`<< /Length ${padStream.length} >>\nstream\n${padStream}\nendstream`);

	// Patch page dicts, Pages, and Catalog
	for (let i = 0; i < pageCount; i++) {
		const annots = i === 0 ? ` /Annots [${linkIds.map((id) => `${id} 0 R`).join(" ")}]` : "";
		objs[pageIds[i]! - 1] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${contentIds[i]} 0 R${annots} >>`;
	}
	objs[1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageCount} >>`;
	objs[0] = `<< /Type /Catalog /Pages 2 0 R /Outlines ${outlinesRoot} 0 R >>`;

	const chunks: string[] = ["%PDF-1.4\n"];
	const offsets: number[] = [0];
	const contentSpans: [number, number][] = [];
	const contentIdSet = new Set(contentIds);
	let cursor = chunks[0]!.length;
	for (let i = 0; i < objs.length; i++) {
		offsets.push(cursor);
		const block = `${i + 1} 0 obj\n${objs[i]}\nendobj\n`;
		if (contentIdSet.has(i + 1)) contentSpans.push([cursor, cursor + block.length]);
		chunks.push(block);
		cursor += block.length;
	}
	const xrefPos = cursor;
	chunks.push(`xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`);
	for (let i = 1; i <= objs.length; i++) {
		chunks.push(`${String(offsets[i]!).padStart(10, "0")} 00000 n \n`);
	}
	chunks.push(`trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`);
	return { bytes: new TextEncoder().encode(chunks.join("")), contentSpans };
}

test("destTopFromHeight maps standard, headroom, out-of-range, and non-finite coordinates cleanly", () => {
	assert.equal(destTopFromHeight(792, 700), 92);
	assert.equal(destTopFromHeight(792, 792), 0);
	assert.equal(destTopFromHeight(792, 804), 0);
	assert.equal(destTopFromHeight(792, 0), 792);
	assert.equal(destTopFromHeight(612, -86), undefined);
	assert.equal(destTopFromHeight(0, 100), undefined);
	assert.equal(destTopFromHeight(-792, 100), undefined);
	assert.equal(destTopFromHeight(792, Number.NaN), undefined);
	assert.equal(destTopFromHeight(792, Number.POSITIVE_INFINITY), undefined);
});

test("outline and link destination resolution via FPDF_GetPageSizeByIndexF avoids loading destination /Contents streams while FPDF_LoadPage reads all of them", async () => {
	const { bytes, contentSpans } = buildOutlineAndLinksPdf(12, 32 * 1024);
	const P = await init({ wasmBinary: WASM_BINARY });
	P.PDFiumExt_Init();

	const touchedSpans: [number, number][] = [];
	const getBlock = (_param: number, pos: number, dst: number, size: number) => {
		const start = pos >>> 0;
		const len = size >>> 0;
		touchedSpans.push([start, start + len]);
		(P.pdfium as unknown as { HEAPU8: Uint8Array }).HEAPU8.set(bytes.subarray(start, start + len), dst);
		return 1;
	};
	const fn = (P.pdfium as unknown as { addFunction: (f: (...a: number[]) => number, sig: string) => number }).addFunction(getBlock, "iiiii");
	const fa = P.pdfium.wasmExports.malloc(12);
	const heap = () => (P.pdfium as unknown as { HEAPU8: Uint8Array }).HEAPU8;
	new Uint32Array(heap().buffer, fa, 3).set([bytes.length, fn, 0]);
	const doc = P.FPDF_LoadCustomDocument(fa, "");
	assert.ok(doc, "synthetic PDF opened");

	const destBuf = P.pdfium.wasmExports.malloc(24);
	const sizeBuf = P.pdfium.wasmExports.malloc(8);
	const resolveTop = (dest: number) => {
		const pg = P.FPDFDest_GetDestPageIndex(doc, dest);
		const found = P.FPDFDest_GetLocationInPage(dest, destBuf, destBuf + 4, destBuf + 8, destBuf + 12, destBuf + 16, destBuf + 20);
		const ints = new Int32Array(heap().buffer, destBuf, 3);
		const floats = new Float32Array(heap().buffer, destBuf + 12, 3);
		assert.ok(found && ints[1], "destination has Y coordinate");
		assert.ok(P.FPDF_GetPageSizeByIndexF(doc, pg, sizeBuf));
		const h = new Float32Array(heap().buffer, sizeBuf, 2)[1]!;
		return { pg, top: destTopFromHeight(h, floats[1]!) };
	};

	// 1. Walk /Outlines without FPDF_LoadPage
	const bmTops: number[] = [];
	for (let bm = P.FPDFBookmark_GetFirstChild(doc, 0); bm; bm = P.FPDFBookmark_GetNextSibling(doc, bm)) {
		const res = resolveTop(P.FPDFBookmark_GetDest(doc, bm));
		assert.equal(res.top, 92);
		bmTops.push(res.top!);
	}
	assert.equal(bmTops.length, 11);

	// 2. Enumerate page-0 /Link annotations pointing to pages 1..11 without loading destination pages
	const page0 = P.FPDF_LoadPage(doc, 0);
	assert.ok(page0, "page 0 loaded");
	const linkMem = P.pdfium.wasmExports.malloc(8);
	new Int32Array(heap().buffer, linkMem, 1)[0] = 0;
	const linkTops: number[] = [];
	while (P.FPDFLink_Enumerate(page0, linkMem, linkMem + 4)) {
		const lk = new Int32Array(heap().buffer, linkMem + 4, 1)[0]!;
		const res = resolveTop(P.FPDFLink_GetDest(doc, lk));
		assert.equal(res.top, 92);
		linkTops.push(res.top!);
	}
	assert.equal(linkTops.length, 11);
	P.pdfium.wasmExports.free(linkMem);
	P.FPDF_ClosePage(page0);

	// Verify ZERO bytes inside pages 1..11 /Contents streams were requested
	const overlaps = (a: [number, number], b: [number, number]) => a[0] < b[1] && b[0] < a[1];
	const countDestContentReads = () => contentSpans.slice(1).filter((span) => touchedSpans.some((t) => overlaps(t, span))).length;
	assert.equal(countDestContentReads(), 0, "outline and link resolution must not read distant /Contents streams");

	// 3. Negative control: prove the old FPDF_LoadPage path DOES read all 11 destination /Contents streams
	for (let pg = 1; pg < 12; pg++) {
		const p = P.FPDF_LoadPage(doc, pg);
		assert.ok(p);
		P.FPDF_ClosePage(p);
	}
	assert.equal(countDestContentReads(), 11, "negative control: FPDF_LoadPage reads every destination /Contents stream");

	P.pdfium.wasmExports.free(destBuf);
	P.pdfium.wasmExports.free(sizeBuf);
	P.FPDF_CloseDocument(doc);
	P.pdfium.wasmExports.free(fa);
	(P.pdfium as unknown as { removeFunction: (p: number) => void }).removeFunction(fn);
});
