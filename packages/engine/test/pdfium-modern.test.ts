import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { applyFormOp, type FormContext, readWidgets, saveDocument } from "../src/form-fill.ts";
// @ts-expect-error plain .mjs script, no types
import { sha256, usedApi } from "../scripts/pdfium.mjs";
// @ts-expect-error plain .mjs script, no types
import { ANARA_EXT_API, PDFIUM_MODERN_ASSETS } from "../scripts/pdfium-modern.mjs";
import { init as initModern, type ModernPdfium } from "../src/pdfium/pdfium-modern.js";
import { getEngineSupport, supportsModernWasm } from "../src/support.ts";
import { capWasmMemory } from "../src/wasm-trap.ts";
import { sameStandbyKey, type StandbyKey } from "../src/worker-pool.ts";
// @ts-expect-error plain .mjs script, no types
import { fillable } from "../bench/fixtures/make-form.mjs";

const dir = new URL("../src/pdfium/", import.meta.url);
const manifest = JSON.parse(readFileSync(new URL("pdfium-modern.json", dir), "utf8"));
const wasm = readFileSync(new URL("pdfium-modern.wasm", dir));
const glue = readFileSync(new URL("pdfium-modern.js", dir), "utf8");

function buildCjkAndLazyFontPdf(): Uint8Array {
	const objects = [
		"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj",
		"2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj",
		"3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R /F2 6 0 R /F3 8 0 R /F4 10 0 R /F5 12 0 R /F6 13 0 R >> >> /Contents 14 0 R >>\nendobj",
		// GB1 (Simplified Chinese)
		"4 0 obj\n<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /UniGB-UCS2-H /DescendantFonts [5 0 R] >>\nendobj",
		"5 0 obj\n<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 4 >> /DW 1000 >>\nendobj",
		// CNS1 (Traditional Chinese)
		"6 0 obj\n<< /Type /Font /Subtype /Type0 /BaseFont /MSung-Light /Encoding /UniCNS-UCS2-H /DescendantFonts [7 0 R] >>\nendobj",
		"7 0 obj\n<< /Type /Font /Subtype /CIDFontType0 /BaseFont /MSung-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (CNS1) /Supplement 4 >> /DW 1000 >>\nendobj",
		// Japan1 (Japanese)
		"8 0 obj\n<< /Type /Font /Subtype /Type0 /BaseFont /HeiseiMin-W3 /Encoding /UniJIS-UCS2-H /DescendantFonts [9 0 R] >>\nendobj",
		"9 0 obj\n<< /Type /Font /Subtype /CIDFontType0 /BaseFont /HeiseiMin-W3 /CIDSystemInfo << /Registry (Adobe) /Ordering (Japan1) /Supplement 4 >> /DW 1000 >>\nendobj",
		// Korea1 (Korean)
		"10 0 obj\n<< /Type /Font /Subtype /Type0 /BaseFont /HYSMyeongJo-Medium /Encoding /UniKS-UCS2-H /DescendantFonts [11 0 R] >>\nendobj",
		"11 0 obj\n<< /Type /Font /Subtype /CIDFontType0 /BaseFont /HYSMyeongJo-Medium /CIDSystemInfo << /Registry (Adobe) /Ordering (Korea1) /Supplement 2 >> /DW 1000 >>\nendobj",
		// Lazy secondary Foxit fonts: ZapfDingbats (font-13) + Times-Bold (font-9)
		"12 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /ZapfDingbats >>\nendobj",
		"13 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Times-Bold >>\nendobj",
	];
	// UTF-16BE hex strings: 中文 (4E2D 6587), 繁體 (7E41 9AD4), 日本語 (65E5 672C 8A9E), 한국어 (D55C AD6D C5B4)
	const stream = [
		"BT",
		"/F1 18 Tf 50 720 Td <4E2D6587> Tj",
		"/F2 18 Tf 0 -30 Td <7E419AD4> Tj",
		"/F3 18 Tf 0 -30 Td <65E5672C8A9E> Tj",
		"/F4 18 Tf 0 -30 Td <D55CAD6DC5B4> Tj",
		"/F5 18 Tf 0 -30 Td (abc) Tj",
		"/F6 18 Tf 0 -30 Td (Bold Heading) Tj",
		"ET",
	].join("\n");
	objects.push(`14 0 obj\n<< /Length ${stream.length} >>\nstream\n${stream}\nendstream\nendobj`);

	let out = "%PDF-1.4\n";
	const offsets = [0];
	for (const obj of objects) {
		offsets.push(out.length);
		out += `${obj}\n`;
	}
	const xrefPos = out.length;
	out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
	for (let i = 1; i < offsets.length; i++) out += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
	out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
	return new TextEncoder().encode(out);
}

async function openWithModern(bytes: Uint8Array, loadAsset?: (kind: number, id: number) => Uint8Array | null, useInstantiateCallback = false) {
	const P: ModernPdfium = await initModern(
		useInstantiateCallback
			? {
					instantiateWasm(imports: WebAssembly.Imports, receive: (instance: WebAssembly.Instance, module: WebAssembly.Module) => void) {
						WebAssembly.instantiate(wasm, imports).then(({ instance, module }) => receive(instance, module));
						return {};
					},
				}
			: { wasmBinary: wasm },
	);
	const em = P.pdfium as unknown as {
		HEAPU8: Uint8Array;
		addFunction: (f: (...a: number[]) => number, sig: string) => number;
		wasmExports: { malloc: (n: number) => number; free: (p: number) => void };
	};
	const requests: [number, number][] = [];
	const loader = em.addFunction((kind: number, id: number) => {
		requests.push([kind, id]);
		if (!loadAsset) return 0;
		const data = loadAsset(kind, id);
		if (!data) return 0;
		const ptr = em.wasmExports.malloc(data.length);
		if (!ptr) return 0;
		try {
			em.HEAPU8.set(data, ptr);
			if (kind === 1) {
				P.AnaraExt_RegisterFont(id, ptr, data.length);
				return 1;
			}
			return P.AnaraExt_RegisterCMapPack(id, ptr, data.length);
		} finally {
			em.wasmExports.free(ptr);
		}
	}, "iii");
	P.AnaraExt_SetAssetLoader(loader);
	P.PDFiumExt_Init();

	const getBlock = em.addFunction((_param: number, pos: number, buf: number, size: number) => {
		const start = pos >>> 0;
		const end = start + (size >>> 0);
		if (end > bytes.length) return 0;
		em.HEAPU8.set(bytes.subarray(start, end), buf);
		return 1;
	}, "iiiii");
	const access = em.wasmExports.malloc(12);
	new Uint32Array(em.HEAPU8.buffer, access, 3).set([bytes.length, getBlock, 0]);
	const doc = P.FPDF_LoadCustomDocument(access, "");
	return { P, em, doc, access, requests };
}

test("pdfium-modern manifest, binary, glue, and 16 lazy assets are consistent", () => {
	assert.deepEqual(usedApi(), manifest.api, "pdfium-modern.json api must match usedApi()");
	assert.deepEqual(ANARA_EXT_API, manifest.extApi);
	assert.equal(sha256(wasm), manifest.sha256, "pdfium-modern.wasm sha256 mismatch");
	assert.equal(sha256(Buffer.from(glue)), manifest.glueSha256, "pdfium-modern.js sha256 mismatch");
	assert.doesNotMatch(glue, /\bimport\s*\(/, "pdfium-modern.js must not contain dynamic import()");
	assert.doesNotMatch(glue, /\bcreateRequire\b/, "pdfium-modern.js must not reference createRequire");
	assert.doesNotMatch(glue, /new URL\(/, "pdfium-modern.js must not embed new URL() for wasm");
	for (const key of PDFIUM_MODERN_ASSETS) {
		const entry = manifest.assets[key];
		assert.ok(entry, `missing manifest entry for ${key}`);
		const bytes = readFileSync(new URL(`assets/${key}.bin`, dir));
		assert.equal(bytes.length, entry.bytes, `${key}.bin size mismatch`);
		assert.equal(sha256(bytes), entry.sha256, `${key}.bin sha256 mismatch`);
	}
});

test("supportsModernWasm validates modern feature probe and capWasmMemory rewrites pdfium-modern.wasm cleanly", () => {
	assert.equal(supportsModernWasm(), true, "Node 20+ V8 supports all features required by pdfium-modern.wasm");
	assert.equal(getEngineSupport().modernWasm, true);
	const raw = new Uint8Array(wasm);
	const capped = capWasmMemory(raw, 2048);
	assert.notEqual(capped, raw, "pdfium-modern.wasm must declare a memory max > 2048 pages so lowMemory caps apply");
	assert.equal(WebAssembly.validate(capped), true, "capped pdfium-modern.wasm must stay valid WebAssembly");
});

test("StandbyKey distinguishes modern vs legacy wasm and asset configs", () => {
	const base: StandbyKey = { kind: "raster", url: null, workerType: "module", wasmUrl: "https://a/pdfium.wasm" };
	assert.equal(sameStandbyKey(base, { ...base, modernWasm: false }), true);
	assert.equal(sameStandbyKey(base, { ...base, modernWasm: true }), false);
	assert.equal(sameStandbyKey({ ...base, modernWasm: true, pdfiumAssetsKey: "/a/" }, { ...base, modernWasm: true, pdfiumAssetsKey: "/b/" }), false);
	assert.equal(sameStandbyKey({ ...base, modernWasm: true, pdfiumAssetsKey: "/a/" }, { ...base, modernWasm: true, pdfiumAssetsKey: "/a/" }), true);
});

test("pdfium-modern handles interactive AcroForm fill, save, and reload without lazy fetches", async () => {
	const bytes: Uint8Array = await fillable();
	const { P, em, doc, requests } = await openWithModern(bytes);
	assert.ok(doc !== 0, "form PDF should open");
	const form = P.PDFiumExt_InitFormFillEnvironment(doc, P.PDFiumExt_OpenFormFillInfo());
	assert.ok(form !== 0, "form fill environment should initialize");
	const pages = new Map<number, number>();
	const H = 792;
	const ctx: FormContext = {
		P,
		doc,
		form,
		heap: () => em.HEAPU8,
		withPage: (index, fn) => {
			let page = pages.get(index);
			if (!page) {
				page = P.FPDF_LoadPage(doc, index);
				P.FORM_OnAfterLoadPage(page, form);
				pages.set(index, page);
			}
			return fn(page);
		},
		toPage: (_, x, y) => [x, H - y],
		toUser: (_, x, y) => [x, H - y],
	};
	const widgets = ctx.withPage(0, (p) => readWidgets(ctx, 0, p));
	const name = widgets.find((w) => w.name === "name")!;
	assert.deepEqual(applyFormOp(ctx, { k: "text", page: 0, index: name.index, value: "Grace Hopper" }, true).changed, [{ name: "name", value: "Grace Hopper" }]);
	const saved = saveDocument(ctx);
	assert.ok(saved.length > bytes.length / 2, "saved PDF must be non-empty");
	assert.deepEqual(requests, [], "standard Helvetica form PDF should trigger zero lazy asset loads");

	// Reload saved bytes through the async `instantiateWasm` callback path (matching raster-worker.ts)
	const reloaded = await openWithModern(saved, undefined, true);
	const form2 = reloaded.P.PDFiumExt_InitFormFillEnvironment(reloaded.doc, reloaded.P.PDFiumExt_OpenFormFillInfo());
	const ctx2: FormContext = {
		P: reloaded.P,
		doc: reloaded.doc,
		form: form2,
		heap: () => reloaded.em.HEAPU8,
		withPage: (index, fn) => {
			const page = reloaded.P.FPDF_LoadPage(reloaded.doc, index);
			reloaded.P.FORM_OnAfterLoadPage(page, form2);
			try {
				return fn(page);
			} finally {
				reloaded.P.FORM_OnBeforeClosePage(page, form2);
				reloaded.P.FPDF_ClosePage(page);
			}
		},
		toPage: (_, x, y) => [x, H - y],
		toUser: (_, x, y) => [x, H - y],
	};
	const w2 = ctx2.withPage(0, (p) => readWidgets(ctx2, 0, p)).find((w) => w.name === "name")!;
	assert.equal(w2.value, "Grace Hopper");
});

test("pdfium-modern lazy-loads all 4 CJK CMap families and secondary Foxit fonts, and survives missing assets cleanly", async () => {
	const pdf = buildCjkAndLazyFontPdf();
	const cmapNames: Record<number, string> = { 1: "cmap-gb1", 2: "cmap-cns1", 3: "cmap-japan1", 4: "cmap-korea1" };
	const loader = (kind: number, id: number): Uint8Array | null => {
		const key = kind === 1 ? `font-${id}` : kind === 2 ? cmapNames[id] : undefined;
		if (!key) return null;
		return readFileSync(new URL(`assets/${key}.bin`, dir));
	};

	const { P, em, doc, requests } = await openWithModern(pdf, loader);
	assert.ok(doc !== 0);
	const page = P.FPDF_LoadPage(doc, 0);
	assert.ok(page !== 0);

	// Extract Unicode text (triggers all 4 CJK CMaps)
	const textPage = P.FPDFText_LoadPage(page);
	const n = P.FPDFText_CountChars(textPage);
	let extracted = "";
	for (let i = 0; i < n; i++) extracted += String.fromCodePoint(P.FPDFText_GetUnicode(textPage, i));
	P.FPDFText_ClosePage(textPage);

	assert.match(extracted, /中文/);
	assert.match(extracted, /繁體/);
	assert.match(extracted, /日本語/);
	assert.match(extracted, /한국어/);
	assert.match(extracted, /Bold Heading/);

	// Render page (triggers lazy Times-Bold font-9 and ZapfDingbats font-13)
	const pauseFn = em.addFunction(() => 0, "ii");
	const pause = em.wasmExports.malloc(12);
	new Uint32Array(em.HEAPU8.buffer, pause, 3).set([1, pauseFn, 0]);
	const bmp = P.FPDFBitmap_Create(400, 520, 1);
	P.FPDFBitmap_FillRect(bmp, 0, 0, 400, 520, 0xffffffff);
	const status = P.FPDF_RenderPageBitmap_Start(bmp, page, 0, 0, 400, 520, 0, 0x11, pause);
	assert.equal(status, 2, "render should complete");
	P.FPDF_RenderPage_Close(page);
	em.wasmExports.free(pause);
	const ptr = P.FPDFBitmap_GetBuffer(bmp);
	const stride = P.FPDFBitmap_GetStride(bmp);
	let nonWhite = 0;
	for (let y = 0; y < 520; y++) {
		for (let x = 0; x < 400; x++) {
			const off = ptr + y * stride + x * 4;
			if (em.HEAPU8[off]! < 250 || em.HEAPU8[off + 1]! < 250 || em.HEAPU8[off + 2]! < 250) nonWhite++;
		}
	}
	P.FPDFBitmap_Destroy(bmp);
	P.FPDF_ClosePage(page);
	P.FPDF_CloseDocument(doc);
	assert.ok(nonWhite > 400, `expected rendered glyphs from lazy fonts, saw ${nonWhite} non-white pixels`);
	for (const cidset of [1, 2, 3, 4]) {
		assert.ok(requests.some(([k, id]) => k === 2 && id === cidset), `expected lazy CMap fetch for cidset ${cidset}`);
	}
	assert.ok(requests.some(([k, id]) => k === 1 && id === 9), "expected lazy font-9 (Times-Bold) fetch");
	assert.ok(requests.some(([k, id]) => k === 1 && id === 13), "expected lazy font-13 (ZapfDingbats) fetch");

	// Failure tolerance: when asset loader returns null (missing/404), rendering & text extraction must not trap.
	const degraded = await openWithModern(pdf, () => null);
	const p2 = degraded.P.FPDF_LoadPage(degraded.doc, 0);
	const tp2 = degraded.P.FPDFText_LoadPage(p2);
	assert.ok(degraded.P.FPDFText_CountChars(tp2) >= 0);
	degraded.P.FPDFText_ClosePage(tp2);
	const pauseFn2 = degraded.em.addFunction(() => 0, "ii");
	const pause2 = degraded.em.wasmExports.malloc(12);
	new Uint32Array(degraded.em.HEAPU8.buffer, pause2, 3).set([1, pauseFn2, 0]);
	const b2 = degraded.P.FPDFBitmap_Create(400, 520, 1);
	degraded.P.FPDFBitmap_FillRect(b2, 0, 0, 400, 520, 0xffffffff);
	const st2 = degraded.P.FPDF_RenderPageBitmap_Start(b2, p2, 0, 0, 400, 520, 0, 0x11, pause2);
	assert.equal(st2, 2, "degraded render without lazy assets should still finish without trapping");
	degraded.P.FPDF_RenderPage_Close(p2);
	const ptr2 = degraded.P.FPDFBitmap_GetBuffer(b2);
	const stride2 = degraded.P.FPDFBitmap_GetStride(b2);
	let degradedNonWhite = 0;
	for (let y = 0; y < 520; y++) {
		for (let x = 0; x < 400; x++) {
			const off = ptr2 + y * stride2 + x * 4;
			if (degraded.em.HEAPU8[off]! < 250 || degraded.em.HEAPU8[off + 1]! < 250 || degraded.em.HEAPU8[off + 2]! < 250) degradedNonWhite++;
		}
	}
	assert.ok(nonWhite > degradedNonWhite, `lazy fonts should draw more ink (${nonWhite}) than missing-asset fallback (${degradedNonWhite})`);
	degraded.em.wasmExports.free(pause2);
	degraded.P.FPDFBitmap_Destroy(b2);
	degraded.P.FPDF_ClosePage(p2);
	degraded.P.FPDF_CloseDocument(degraded.doc);
});
