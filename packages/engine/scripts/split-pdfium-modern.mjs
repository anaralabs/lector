// After build-pdfium-modern.sh, with wasmshake on PATH (or set WASMSHAKE):
// WASMSHAKE_VERSION=0.10.0 node --experimental-strip-types scripts/split-pdfium-modern.mjs [--input unsplit.wasm]
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { init } from "../src/pdfium/pdfium-modern.js";
import { WARMUP_PDF } from "../src/warmup-pdf.ts";
import { instantiateMaybeSplit, isSplitPrimaryModule } from "../src/wasm-split.ts";
import { sha256 } from "./pdfium.mjs";
import { crc32 } from "./pdfium-modern.mjs";

const wasmshake = process.env.WASMSHAKE_VERSION?.trim();
if (!wasmshake) throw new Error("Set WASMSHAKE_VERSION to the installed wasmshake version");
const { values } = parseArgs({ options: { input: { type: "string" } } });
const root = join(import.meta.dirname, "..");
const out = join(root, "src/pdfium");
const target = join(out, "pdfium-modern.wasm");
const source = readFileSync(values.input ?? target);
if (isSplitPrimaryModule(new WebAssembly.Module(source))) throw new Error("Already split. Pass --input <unsplit-wasm> or rebuild PDFium first.");

async function fixtures() {
	const latin = await PDFDocument.create({ updateMetadata: false });
	const font = await latin.embedFont(StandardFonts.Helvetica);
	latin.addPage([612, 792]).drawText("The quick brown fox jumps over the lazy dog. 1234567890", { x: 72, y: 700, size: 16, font });
	const inputs = [WARMUP_PDF, await latin.save()];
	for (const file of ["sample.pdf", "attention-is-all-you-need.pdf", "links.pdf", "2506.13188v1.pdf"]) {
		const path = ["bench/fixtures", "demo/public", "../../examples/basic/public", "../docs/public/pdf"].map((dir) => join(root, dir, file)).find(existsSync);
		if (path) inputs.push(readFileSync(path));
	}
	return inputs;
}

function readNavigation(P, doc, mem, page) {
	function visit(dest, action) {
		if (action && P.FPDFAction_GetType(action) === 3) P.FPDFAction_GetURIPath(doc, action, mem, 1024);
		if (!dest && action) dest = P.FPDFAction_GetDest(doc, action);
		if (dest) {
			P.FPDFDest_GetDestPageIndex(doc, dest);
			P.FPDFDest_GetLocationInPage(dest, mem, mem + 4, mem + 8, mem + 12, mem + 16, mem + 20);
		}
	}
	if (!page) {
		for (let bm = P.FPDFBookmark_GetFirstChild(doc, 0); bm; bm = P.FPDFBookmark_GetNextSibling(doc, bm)) {
			P.FPDFBookmark_GetTitle(bm, mem, 1024);
			visit(P.FPDFBookmark_GetDest(doc, bm), P.FPDFBookmark_GetAction(bm));
		}
		return;
	}
	for (let i = 0; i < P.FPDFPage_GetAnnotCount(page); i++) {
		const annot = P.FPDFPage_GetAnnot(page, i);
		P.FPDFAnnot_GetSubtype(annot);
		P.FPDFPage_CloseAnnot(annot);
	}
	const cursor = mem + 1024;
	P.pdfium.HEAPU32[cursor / 4] = 0;
	while (P.FPDFLink_Enumerate(page, cursor, cursor + 4)) {
		const link = P.pdfium.HEAPU32[cursor / 4 + 1];
		P.FPDFLink_GetAnnotRect(link, mem + 8);
		visit(P.FPDFLink_GetDest(doc, link), P.FPDFLink_GetAction(link));
	}
}

function exercise(P, bytes, pause) {
	const em = P.pdfium;
	const { malloc, free } = em.wasmExports;
	const read = em.addFunction((_, pos, buf, size) => {
		if (pos + size > bytes.length) return 0;
		em.HEAPU8.set(bytes.subarray(pos, pos + size), buf);
		return 1;
	}, "iiiii");
	const access = malloc(12);
	new Uint32Array(em.HEAPU8.buffer, access, 3).set([bytes.length, read, 0]);
	const doc = P.FPDF_LoadCustomDocument(access, "");
	assert.ok(doc);
	const mem = malloc(1032);
	// Even read-only papers can have an empty AcroForm dictionary.
	const form = P.FPDF_GetFormType(doc) ? P.PDFiumExt_InitFormFillEnvironment(doc, P.PDFiumExt_OpenFormFillInfo()) : 0;
	if (form) P.FPDF_SetFormFieldHighlightAlpha(form, 0);
	P.FPDF_GetFileVersion(doc, mem);
	P.FPDF_GetSecurityHandlerRevision(doc);
	for (const key of ["Title", "Author", "Subject", "Keywords", "Creator", "Producer", "CreationDate", "ModDate"]) {
		P.FPDF_GetMetaText(doc, key, mem, 1024);
	}
	readNavigation(P, doc, mem);
	const hashes = [];
	for (let i = 0; i < P.FPDF_GetPageCount(doc); i++) {
		assert.ok(P.FPDF_GetPageSizeByIndexF(doc, i, mem));
		const [w, h] = new Float32Array(em.HEAPU8.buffer, mem, 2).map(Math.ceil);
		const page = P.FPDF_LoadPage(doc, i);
		assert.ok(page);
		if (form) P.FORM_OnAfterLoadPage(page, form);
		P.FPDFPage_GetRotation(page);
		P.FPDF_PageToDevice(page, 0, 0, w, h, 0, 0, 0, mem, mem + 4);
		readNavigation(P, doc, mem, page);
		const text = P.FPDFText_LoadPage(page);
		const codes = new Uint32Array(P.FPDFText_CountChars(text));
		for (let j = 0; j < codes.length; j++) {
			codes[j] = P.FPDFText_GetUnicode(text, j);
			P.FPDFText_GetLooseCharBox(text, j, mem);
			P.FPDFText_IsGenerated(text, j);
		}
		P.FPDFText_GetBoundedText(text, 0, h, w, 0, mem, 512);
		P.FPDFText_ClosePage(text);
		const bmp = P.FPDFBitmap_Create(w, h, 1);
		assert.ok(bmp);
		P.FPDFBitmap_FillRect(bmp, 0, 0, w, h, 0xffffffff);
		let status = P.FPDF_RenderPageBitmap_Start(bmp, page, 0, 0, w, h, 0, 0x11, pause);
		while (status === 1) status = P.FPDF_RenderPage_Continue(page, pause);
		P.FPDF_RenderPage_Close(page);
		assert.equal(status, 2);
		if (form) P.FPDF_FFLDraw(form, bmp, page, 0, 0, w, h, 0, 0x11);
		assert.equal(P.FPDFBitmap_GetWidth(bmp), w);
		assert.equal(P.FPDFBitmap_GetHeight(bmp), h);
		P.FPDFBitmap_GetFormat(bmp);
		const ptr = P.FPDFBitmap_GetBuffer(bmp);
		hashes.push([sha256(codes), sha256(em.HEAPU8.subarray(ptr, ptr + h * P.FPDFBitmap_GetStride(bmp)))]);
		P.FPDFBitmap_Destroy(bmp);
		if (form) P.FORM_OnBeforeClosePage(page, form);
		P.FPDF_ClosePage(page);
	}
	P.FPDF_CloseDocument(doc);
	free(mem);
	free(access);
	em.removeFunction(read);
	return hashes;
}

async function run(bytes, inputs) {
	const module = new WebAssembly.Module(bytes);
	let instance;
	const P = await init({
		async instantiateWasm(imports, receive) {
			instance = await instantiateMaybeSplit(module, imports, () => {
				throw new Error("Unexpected cold load during hot-path verification");
			});
			receive(instance, module);
		},
	});
	const em = P.pdfium;
	P.AnaraExt_SetAssetLoader(em.addFunction(() => 0, "iii"));
	P.PDFiumExt_Init();
	const pause = em.wasmExports.malloc(12);
	const pauseFn = em.addFunction(() => 1, "ii");
	new Uint32Array(em.HEAPU8.buffer, pause, 3).set([1, pauseFn, 0]);
	const hashes = inputs.flatMap((bytes) => exercise(P, bytes, pause));
	return { hashes, exports: instance.exports };
}

const tmp = mkdtempSync(join(root, ".split-"));
try {
	const input = join(tmp, "input.wasm");
	const instrumented = join(tmp, "instrumented.wasm");
	const trace = join(tmp, "trace.json");
	const primary = join(tmp, "primary.wasm");
	const cold = join(tmp, "pdfium-modern-cold.bin");
	const tool = (...args) => execFileSync(process.env.WASMSHAKE || "wasmshake", args, { encoding: "utf8" });
	writeFileSync(input, source);
	tool("instrument", input, "-o", instrumented);
	const inputs = await fixtures();
	const { exports } = await run(readFileSync(instrumented), inputs);
	const executed = [];
	for (let i = 0; i < exports.__wasmshake_num_funcs(); i++) {
		if (exports.__wasmshake_get_mask(i >> 6) & (1n << BigInt(i % 64))) executed.push(i);
	}
	writeFileSync(trace, JSON.stringify({ executed_funcs: executed }));
	const report = JSON.parse(
		tool("shake", input, "-o", primary, `--profile=${trace}`, "--on-cold=split", `--split-out=${cold}`, "--trim-data-zeros", "--strip-custom", "--report-json"),
	);
	tool("check", primary);
	tool("check", cold);
	const hot = readFileSync(primary);
	const secondary = readFileSync(cold);
	assert.ok(isSplitPrimaryModule(new WebAssembly.Module(hot)) && WebAssembly.validate(secondary));
	const reference = await run(source, inputs);
	assert.deepEqual((await run(hot, inputs)).hashes, reference.hashes);
	console.info(`Verified ${reference.hashes.length} pages with identical RGBA and Unicode, zero cold loads`, report);

	const file = "pdfium-modern-cold.bin";
	const json = join(out, "pdfium-modern.json");
	const js = join(out, "pdfium-modern.js");
	const manifest = JSON.parse(readFileSync(json, "utf8"));
	manifest.assets["pdfium-modern-cold"] = { file, bytes: secondary.length, crc32: crc32(secondary), sha256: sha256(secondary) };
	const integrity = Object.fromEntries(Object.entries(manifest.assets).map(([key, asset]) => [key, [asset.bytes, asset.crc32]]));
	const glue = readFileSync(js, "utf8");
	const line = /^export const ASSET_INTEGRITY = .*;$/m;
	assert.match(glue, line);
	const updated = glue.replace(line, `export const ASSET_INTEGRITY = ${JSON.stringify(integrity)};`);
	manifest.wasmBytes = hot.length;
	manifest.sha256 = sha256(hot);
	manifest.glueSha256 = sha256(updated);
	manifest.split = {
		wasmshake,
		sourceSha256: sha256(source),
		origBytes: source.length,
		primaryBytes: hot.length,
		coldBytes: secondary.length,
		hotFuncs: report.hotFuncs,
		coldFuncs: report.secColdFuncs,
	};
	writeFileSync(target, hot);
	writeFileSync(join(out, "assets", file), secondary);
	writeFileSync(js, updated);
	writeFileSync(json, `${JSON.stringify(manifest, null, "\t")}\n`);
} finally {
	rmSync(tmp, { recursive: true, force: true });
}
