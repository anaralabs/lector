import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { applyFormOp, type FormContext, readWidgets, saveDocument } from "../src/form-fill.ts";
// @ts-expect-error plain .mjs script, no types
import { sha256, usedApi } from "../scripts/pdfium.mjs";
// @ts-expect-error plain .mjs script, no types
import { ANARA_EXT_API, crc32, PDFIUM_MODERN_ASSETS } from "../scripts/pdfium-modern.mjs";
import { ASSET_INTEGRITY, init as initModern, type ModernPdfium } from "../src/pdfium/pdfium-modern.js";
import { getEngineSupport, supportsModernWasm } from "../src/support.ts";
import { ColdWasmModuleError, instantiateMaybeSplit, isSplitPrimaryModule } from "../src/wasm-split.ts";
import { capWasmMemory, trapKind } from "../src/wasm-trap.ts";
import { resolvePdfiumAssets, sameStandbyKey, type StandbyKey } from "../src/worker-pool.ts";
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
		// GB1 (Simplified Chinese via GB-EUC-H, which strictly requires cmap-gb1.bin to map EUC-CN bytes to Unicode)
		"4 0 obj\n<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /GB-EUC-H /DescendantFonts [5 0 R] >>\nendobj",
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
	// GB-EUC-H: 中文 (D6D0 CEC4); UTF-16BE: 繁體 (7E41 9AD4), 日本語 (65E5 672C 8A9E), 한국어 (D55C AD6D C5B4)
	const stream = [
		"BT",
		"/F1 18 Tf 50 720 Td <D6D0CEC4> Tj",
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

const cold = readFileSync(new URL("assets/pdfium-modern-cold.bin", dir));

async function openWithModern(bytes: Uint8Array, loadAsset?: (kind: number, id: number) => Uint8Array | null, capped = false) {
	let coldLoads = 0;
	const module = await WebAssembly.compile(capped ? capWasmMemory(new Uint8Array(wasm), 2048) : wasm);
	const P: ModernPdfium = await initModern({
		async instantiateWasm(imports, receive) {
			const instance = await instantiateMaybeSplit(module, imports, () => {
				coldLoads++;
				return new WebAssembly.Module(cold);
			});
			receive(instance, module);
			return instance.exports;
		},
	});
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
	return { P, em, doc, access, requests, coldLoads: () => coldLoads };
}

test("pdfium-modern split manifest, binary, glue, and lazy assets are consistent", () => {
	assert.deepEqual(usedApi(), manifest.api, "pdfium-modern.json api must match usedApi()");
	assert.deepEqual(ANARA_EXT_API, manifest.extApi);
	assert.ok(isSplitPrimaryModule(new WebAssembly.Module(wasm)));
	assert.deepEqual(Object.keys(manifest.assets), PDFIUM_MODERN_ASSETS);
	assert.equal(manifest.wasmBytes, wasm.length);
	assert.equal(manifest.split.primaryBytes, wasm.length);
	assert.equal(manifest.split.coldBytes, cold.length);
	assert.ok(manifest.split.wasmshake && manifest.split.hotFuncs > 0 && manifest.split.coldFuncs > 0);
	assert.ok(wasm.length < manifest.split.origBytes);
	assert.equal(manifest.split.sourceSha256, "c5f2f5fa6b4fbf113eccc041703d41aafc1c94893ff8a71f52ab3b9acc3bda20");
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
		assert.equal(crc32(bytes), entry.crc32, `${key}.bin crc32 mismatch`);
		assert.equal(sha256(bytes), entry.sha256, `${key}.bin sha256 mismatch`);
		assert.deepEqual(ASSET_INTEGRITY[key], [entry.bytes, entry.crc32], `${key} ASSET_INTEGRITY mismatch`);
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

test("StandbyKey distinguishes modern vs legacy wasm and asset configs, and resolvePdfiumAssets defaults to sibling pdfium-assets/", () => {
	const base: StandbyKey = { kind: "raster", url: null, workerType: "module", wasmUrl: "https://a/pdfium.wasm" };
	assert.equal(sameStandbyKey(base, { ...base, modernWasm: false }), true);
	assert.equal(sameStandbyKey(base, { ...base, modernWasm: true }), false);
	assert.equal(sameStandbyKey({ ...base, modernWasm: true, pdfiumAssetsKey: "/a/" }, { ...base, modernWasm: true, pdfiumAssetsKey: "/b/" }), false);
	assert.equal(sameStandbyKey({ ...base, modernWasm: true, pdfiumAssetsKey: "/a/" }, { ...base, modernWasm: true, pdfiumAssetsKey: "/a/" }), true);
	assert.equal(resolvePdfiumAssets(undefined, "https://cdn.example/v1/pdfium-modern.wasm", "https://app.example/"), "https://cdn.example/v1/pdfium-assets/");
	assert.equal(resolvePdfiumAssets("/custom/", "https://cdn.example/v1/pdfium-modern.wasm", "https://app.example/"), "https://app.example/custom/");
	assert.deepEqual(
		resolvePdfiumAssets({ "cmap-gb1": "/hashed/gb1.bin" }, "https://cdn.example/v1/pdfium-modern.wasm", "https://app.example/"),
		{ "cmap-gb1": "https://app.example/hashed/gb1.bin" },
	);
});

test("pdfium-modern handles interactive AcroForm fill, save, and capped reload with one cold load per instance", async () => {
	const bytes: Uint8Array = await fillable();
	const { P, em, doc, requests, coldLoads } = await openWithModern(bytes);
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
	assert.deepEqual(requests, [], "standard Helvetica form should need no extra fonts or CMaps");

	assert.equal(coldLoads(), 1);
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
	assert.equal(reloaded.coldLoads(), 1);
});

test("pdfium-modern lazy-loads all 4 CJK CMap families and secondary Foxit fonts, and survives missing assets cleanly", async () => {
	const pdf = buildCjkAndLazyFontPdf();
	const cmapNames: Record<number, string> = { 1: "cmap-gb1", 2: "cmap-cns1", 3: "cmap-japan1", 4: "cmap-korea1" };
	const loader = (kind: number, id: number): Uint8Array | null => {
		const key = kind === 1 ? `font-${id}` : kind === 2 ? cmapNames[id] : undefined;
		if (!key) return null;
		return readFileSync(new URL(`assets/${key}.bin`, dir));
	};

	const { P, em, doc, requests, coldLoads } = await openWithModern(pdf, loader);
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
	// Frozen RGBA and Unicode from the unsplit source recorded in the manifest.
	assert.equal(sha256(em.HEAPU8.subarray(ptr, ptr + stride * 520)), "dd39ef2637cc07c7b8e0f29be45cfa0b325f34913f7a70467ff30f33da8bf0d0");
	assert.equal(extracted, "中文\r\n繁體\r\n日本語\r\n한국어\r\n❁❂❃\r\nBold Heading");
	assert.equal(coldLoads(), 1);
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

async function latinPdf() {
	const latin = await PDFDocument.create();
	const helv = await latin.embedFont(StandardFonts.Helvetica);
	latin.addPage([612, 792]).drawText("Modern WASM Latin zero-lazy check", { x: 72, y: 700, size: 18, font: helv });
	return latin.save();
}

test("Latin text and RGBA match unsplit PDFium with zero cold loads", async () => {
	const { P, em, doc, requests, coldLoads } = await openWithModern(await latinPdf());
	const page = P.FPDF_LoadPage(doc, 0);
	const text = P.FPDFText_LoadPage(page);
	let extracted = "";
	for (let i = 0; i < P.FPDFText_CountChars(text); i++) extracted += String.fromCodePoint(P.FPDFText_GetUnicode(text, i));
	P.FPDFText_ClosePage(text);
	const pause = em.wasmExports.malloc(12);
	new Uint32Array(em.HEAPU8.buffer, pause, 3).set([1, em.addFunction(() => 0, "ii"), 0]);
	const bmp = P.FPDFBitmap_Create(400, 520, 1);
	P.FPDFBitmap_FillRect(bmp, 0, 0, 400, 520, 0xffffffff);
	assert.equal(P.FPDF_RenderPageBitmap_Start(bmp, page, 0, 0, 400, 520, 0, 0x11, pause), 2);
	P.FPDF_RenderPage_Close(page);
	const ptr = P.FPDFBitmap_GetBuffer(bmp);
	const stride = P.FPDFBitmap_GetStride(bmp);
	assert.equal(sha256(em.HEAPU8.subarray(ptr, ptr + stride * 520)), "db3ae555f40a52fc75412dec229339a18bfe67a6976404bec07ff9df2ead11d9");
	assert.equal(extracted, "Modern WASM Latin zero-lazy check");
	P.FPDFBitmap_Destroy(bmp);
	em.wasmExports.free(pause);
	P.FPDF_ClosePage(page);
	P.FPDF_CloseDocument(doc);
	assert.equal(coldLoads(), 0);
	assert.deepEqual(requests, []);
});

test("missing and corrupt cold modules surface as recoverable traps", async () => {
	const module = await WebAssembly.compile(wasm);
	await assert.rejects(instantiateMaybeSplit(module, {}), ColdWasmModuleError);
	const missing = () => {
		throw new Error("404");
	};
	for (const load of [missing, () => new WebAssembly.Module(cold.subarray(0, 12))]) {
		let failure: unknown;
		const P = await initModern({
			async instantiateWasm(imports, receive) {
				const instance = await instantiateMaybeSplit(module, imports, load, (err) => {
					failure = err;
				});
				receive(instance, module);
				return instance.exports;
			},
		});
		P.PDFiumExt_Init();
		assert.throws(() => P.PDFiumExt_OpenFileWriter(), (err) => {
			assert.ok(err instanceof ColdWasmModuleError);
			assert.equal(trapKind(err), "trap");
			assert.ok(failure instanceof Error);
			assert.equal(err.cause, failure);
			return true;
		});
	}

	// Preserve OOM classification (including Firefox bare-string OOM) when compiling or linking the cold module runs out of memory.
	for (const oomThrown of [new RangeError("WebAssembly.Module(): Out of memory"), "out of memory"]) {
		let oomCause: unknown;
		const oomP = await initModern({
			async instantiateWasm(imports, receive) {
				const instance = await instantiateMaybeSplit(
					module,
					imports,
					() => {
						throw oomThrown;
					},
					(err) => {
						oomCause = err;
					},
				);
				receive(instance, module);
				return instance.exports;
			},
		});
		oomP.PDFiumExt_Init();
		assert.throws(() => oomP.PDFiumExt_OpenFileWriter(), (err) => {
			assert.equal(oomCause, oomThrown);
			assert.ok(err instanceof RangeError);
			if (oomThrown instanceof RangeError) assert.equal(err, oomThrown);
			assert.equal(trapKind(err), "oom");
			return true;
		});
	}
});

const workerBundleUrl = new URL("../dist/raster-worker.js", import.meta.url);

function loadBuiltRasterWorker(opts: {
	onXhr: (url: string, headers: Record<string, string>) => { status: number; response: ArrayBuffer | null } | "throw";
	onFetch?: (url: string) => Promise<{ ok: boolean; status: number; headers: Headers; arrayBuffer: () => Promise<ArrayBuffer>; blob?: () => Promise<unknown> }>;
	onInstantiate?: (
		src: BufferSource | WebAssembly.Module,
		imports: WebAssembly.Imports,
		real: typeof WebAssembly.instantiate,
		count: number,
	) => Promise<WebAssembly.WebAssemblyInstantiatedSource | WebAssembly.Instance>;
}) {
	const code = readFileSync(workerBundleUrl, "utf8");
	let instances = 0;
	const trackedPorts: MessagePort[] = [];
	class TrackedMessageChannel extends MessageChannel {
		constructor() {
			super();
			trackedPorts.push(this.port1, this.port2);
		}
	}
	class SyncBlob {
		private readonly data: Uint8Array;
		readonly size: number;
		constructor(parts: (Uint8Array | ArrayBuffer)[]) {
			const chunks = parts.map((p) => (p instanceof Uint8Array ? p : new Uint8Array(p)));
			const total = chunks.reduce((s, c) => s + c.byteLength, 0);
			this.data = new Uint8Array(total);
			let off = 0;
			for (const c of chunks) {
				this.data.set(c, off);
				off += c.byteLength;
			}
			this.size = total;
		}
		slice(start = 0, end = this.size) {
			return new SyncBlob([this.data.slice(start, end)]);
		}
		async arrayBuffer() {
			return this.data.slice().buffer;
		}
		_bytes() {
			return this.data;
		}
	}
	class FakeFileReaderSync {
		readAsArrayBuffer(blob: SyncBlob) {
			return blob._bytes().slice().buffer;
		}
	}
	class FakeXHR {
		status = 0;
		response: ArrayBuffer | null = null;
		responseType = "";
		withCredentials = false;
		private url = "";
		private headers: Record<string, string> = {};
		private openResult: { status: number; response: ArrayBuffer | null } | null = null;
		open(_method: string, url: string) {
			this.url = url;
			if (opts.onXhr && !url.endsWith("/doc.pdf")) {
				const r = opts.onXhr(this.url, this.headers);
				if (r === "throw") throw new Error("simulated xhr open throw");
				this.openResult = r;
			}
		}
		setRequestHeader(k: string, v: string) {
			this.headers[k] = v;
		}
		send() {
			const r = this.openResult ?? opts.onXhr(this.url, this.headers);
			if (r === "throw") throw new Error("simulated xhr send throw");
			this.status = r.status;
			this.response = r.response;
		}
	}
	const fakeWebAssembly = {
		Module: WebAssembly.Module,
		Instance: WebAssembly.Instance,
		Memory: WebAssembly.Memory,
		Table: WebAssembly.Table,
		CompileError: WebAssembly.CompileError,
		LinkError: WebAssembly.LinkError,
		RuntimeError: WebAssembly.RuntimeError,
		validate: WebAssembly.validate.bind(WebAssembly),
		compile: WebAssembly.compile.bind(WebAssembly),
		instantiate: (src: BufferSource | WebAssembly.Module, imports: WebAssembly.Imports = {}) => {
			instances++;
			if (opts.onInstantiate) return opts.onInstantiate(src, imports, WebAssembly.instantiate.bind(WebAssembly), instances);
			return WebAssembly.instantiate(src, imports);
		},
	};
	const hostMsgs: unknown[] = [];
	const fakeTarget = new EventTarget();
	const fakeSelf: Record<string, unknown> = {
		postMessage: (m: unknown) => hostMsgs.push(m),
		onmessage: null as ((ev: MessageEvent) => void) | null,
		location: { href: "https://example.test/assets/raster-worker.js" },
		addEventListener: fakeTarget.addEventListener.bind(fakeTarget),
		removeEventListener: fakeTarget.removeEventListener.bind(fakeTarget),
	};
	fakeSelf.self = fakeSelf;
	const fakeFetch = async (url: string) => {
		if (opts.onFetch) return opts.onFetch(url);
		return {
			ok: true,
			status: 200,
			headers: new Headers({ "Content-Type": "application/wasm" }),
			arrayBuffer: async () => wasm.slice().buffer,
			blob: async () => new SyncBlob([wasm]),
		};
	};
	const fakeConsole = { ...console, error: () => {} };
	new Function(
		"globalThis",
		"self",
		"fetch",
		"WebAssembly",
		"MessageChannel",
		"Blob",
		"FileReaderSync",
		"XMLHttpRequest",
		"console",
		code,
	)(globalThis, fakeSelf, fakeFetch, fakeWebAssembly, TrackedMessageChannel, SyncBlob, FakeFileReaderSync, FakeXHR, fakeConsole);

	const sendToWorker = (msg: unknown) => (fakeSelf.onmessage as (ev: { data: unknown }) => void)({ data: msg });
	const waitForHost = (pred: (m: Record<string, unknown>) => boolean) =>
		new Promise<Record<string, unknown>>((resolve, reject) => {
			const deadline = Date.now() + 5000;
			const tick = () => {
				const found = hostMsgs.find((m) => m && typeof m === "object" && pred(m as Record<string, unknown>));
				if (found) return resolve(found as Record<string, unknown>);
				if (Date.now() > deadline) return reject(new Error(`timed out waiting for host message; saw ${JSON.stringify(hostMsgs)}`));
				setTimeout(tick, 5);
			};
			tick();
		});
	return {
		SyncBlob,
		sendToWorker,
		hostMsgs,
		waitForHost,
		getInstances: () => instances,
		close: () => {
			for (const p of trackedPorts) p.close();
		},
	};
}

function readWorkerAsset(url: string): ArrayBuffer | null {
	const m = url.match(/\/((?:pdfium-modern-cold|cmap-(?:gb1|cns1|japan1|korea1)|font-\d+)\.bin)$/);
	if (!m) return null;
	try {
		const b = readFileSync(new URL(`assets/${m[1]}`, dir));
		return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
	} catch {
		return null;
	}
}

test("built raster-worker re-registers lazy loader after open trap, drops poisoned instance after 404 on reset, and suppresses repeated asset throws", async () => {
	const cjkPdf = buildCjkAndLazyFontPdf();
	const rangeReply = (headers: Record<string, string>) => {
		const m = headers.Range?.match(/^bytes=(\d+)-(\d+)$/);
		if (!m) return { status: 200, response: cjkPdf.slice().buffer };
		const s = Number(m[1]);
		const e = Math.min(cjkPdf.length - 1, Number(m[2]));
		return { status: 206, response: cjkPdf.slice(s, e + 1).buffer };
	};

	// 1. Open-trap recovery (startOver): trap once on first FPDF_LoadCustomDocument (export "fb"), then succeed with full CJK lazy loading.
	{
		let trappedOnce = false;
		const w = loadBuiltRasterWorker({
			onFetch: async (url) => {
				if (url.endsWith("/doc.pdf")) {
					return {
						ok: true,
						status: 200,
						headers: new Headers({ "Content-Type": "application/pdf" }),
						arrayBuffer: async () => cjkPdf.slice().buffer,
						blob: async () => new w.SyncBlob([cjkPdf]),
					};
				}
				return {
					ok: true,
					status: 200,
					headers: new Headers({ "Content-Type": "application/wasm" }),
					arrayBuffer: async () => wasm.slice().buffer,
				};
			},
			onXhr: (url, headers) => {
				if (url.endsWith("/doc.pdf")) return rangeReply(headers);
				const body = readWorkerAsset(url);
				return body ? { status: 200, response: body } : { status: 404, response: null };
			},
			onInstantiate: async (src, imports, real, count) => {
				const res = await real(src as BufferSource, imports);
				const inst = "instance" in res ? res.instance : res;
				if (count === 1) {
					const origExports = inst.exports as Record<string, unknown>;
					const origOpen = origExports.fb as (...a: unknown[]) => unknown;
					const wrappedExports: Record<string, unknown> = {
						...origExports,
						fb: (...args: unknown[]) => {
							if (!trappedOnce) {
								trappedOnce = true;
								throw new WebAssembly.RuntimeError("unreachable");
							}
							return origOpen(...args);
						},
					};
					return "instance" in res
						? { module: res.module, instance: { exports: wrappedExports as WebAssembly.Exports } as WebAssembly.Instance }
						: ({ exports: wrappedExports as WebAssembly.Exports } as WebAssembly.Instance);
				}
				return res;
			},
		});
		const ch = new MessageChannel();
		const portMsgs: Record<string, unknown>[] = [];
		ch.port2.onmessage = (ev) => portMsgs.push(ev.data as Record<string, unknown>);
		const waitPort = (t: string) =>
			new Promise<Record<string, unknown>>((resolve, reject) => {
				const deadline = Date.now() + 5000;
				const tick = () => {
					const hit = portMsgs.find((m) => m.t === t);
					if (hit) return resolve(hit);
					if (Date.now() > deadline) return reject(new Error(`timed out waiting for ${t}; saw ${JSON.stringify(portMsgs)}`));
					setTimeout(tick, 5);
				};
				tick();
			});
		w.sendToWorker({
			t: "init",
			source: { kind: "url", url: "https://example.test/doc.pdf", length: cjkPdf.length, credentials: "same-origin" },
			port: ch.port1,
			wasmUrl: "https://example.test/assets/pdfium-modern.wasm",
			modernWasm: true,
			sizes: { all: true },
		});
		try {
			await waitPort("opened");
			assert.equal(trappedOnce, true, "simulated open trap must have fired");
			assert.equal(w.getInstances(), 2, "startOver must have spawned a second WASM instance");
			ch.port2.postMessage({ t: "text", id: 1, page: 0, images: false, meta: false });
			const textMsg = await waitPort("text");
			const decoded = Array.from(textMsg.codes as Uint32Array, (cp) => String.fromCodePoint(cp)).join("");
			assert.match(decoded, /中文/, "restarted modern worker after open trap must still lazy-load GB1 CMap");
			assert.match(decoded, /日本語/, "restarted modern worker after open trap must still lazy-load Japan1 CMap");
		} finally {
			ch.port2.close();
			w.close();
		}
	}

	// 2. Temporary 404 -> tile marked degraded -> reset drops poisoned instance -> restored 200 succeeds with full CJK text & non-degraded tile.
	//    Also verifies XHR throw is suppressed after 1 attempt per asset key.
	{
		let mode: "404" | "ok" | "throw" = "404";
		const assetHits: string[] = [];
		const w = loadBuiltRasterWorker({
			onXhr: (url) => {
				assetHits.push(url);
				if (url.endsWith("/pdfium-modern-cold.bin")) return { status: 200, response: readWorkerAsset(url) };
				if (mode === "throw") return "throw";
				if (mode === "404") return { status: 404, response: null };
				const body = readWorkerAsset(url);
				return body ? { status: 200, response: body } : { status: 404, response: null };
			},
		});
		const openSession = async () => {
			const ch = new MessageChannel();
			const portMsgs: Record<string, unknown>[] = [];
			ch.port2.onmessage = (ev) => portMsgs.push(ev.data as Record<string, unknown>);
			const waitPort = (t: string) =>
				new Promise<Record<string, unknown>>((resolve, reject) => {
					const deadline = Date.now() + 5000;
					const tick = () => {
						const hit = portMsgs.find((m) => m.t === t);
						if (hit) return resolve(hit);
						if (Date.now() > deadline) return reject(new Error(`timed out waiting for ${t}; saw ${JSON.stringify(portMsgs)}`));
						setTimeout(tick, 5);
					};
					tick();
				});
			w.sendToWorker({
				t: "init",
				source: { kind: "blob", blob: new w.SyncBlob([cjkPdf]) },
				port: ch.port1,
				wasmUrl: "https://example.test/assets/pdfium-modern.wasm",
				modernWasm: true,
				sizes: { all: true },
			});
			await waitPort("opened");
			ch.port2.postMessage({ t: "tile", id: 1, page: 0, scale: 0.5, x: 0, y: 0, w: 306, h: 396 });
			const tile = await waitPort("tile");
			ch.port2.postMessage({ t: "text", id: 2, page: 0, images: false, meta: false });
			const text = await waitPort("text");
			ch.port2.close();
			return {
				tile,
				decoded: Array.from(text.codes as Uint32Array, (cp) => String.fromCodePoint(cp)).join(""),
			};
		};

		try {
			const first = await openSession();
			assert.equal(first.tile.degraded, true, "tile rendered with missing lazy assets must be flagged degraded so TileCache skips it");
			assert.doesNotMatch(first.decoded, /中文/);

			w.sendToWorker({ t: "reset", token: 1 });
			await w.waitForHost((m) => m.t === "reset-done" && m.token === 1);

			mode = "ok";
			const second = await openSession();
			assert.equal(assetHits.filter((url) => url.endsWith("/pdfium-modern-cold.bin")).length, 1, "reuse the cold module across instances");
			assert.equal(w.getInstances(), 2, "reset after lazy asset failure must drop poisoned WASM instance rather than recycling it");
			assert.equal(second.tile.degraded, undefined, "recovered render must not be flagged degraded");
			assert.match(second.decoded, /中文/);
			assert.match(second.decoded, /繁體/);
			assert.match(second.decoded, /日本語/);
			assert.match(second.decoded, /한국어/);
		} finally {
			w.close();
		}

		// Verify XHR exception records terminal failure and does not loop on repeated lookups
		const throwHits: string[] = [];
		const w2 = loadBuiltRasterWorker({
			onXhr: (url) => {
				if (url.endsWith("/pdfium-modern-cold.bin")) return { status: 200, response: readWorkerAsset(url) };
				throwHits.push(url);
				return "throw";
			},
		});
		const ch3 = new MessageChannel();
		try {
			const msgs3: Record<string, unknown>[] = [];
			ch3.port2.onmessage = (ev) => msgs3.push(ev.data as Record<string, unknown>);
			w2.sendToWorker({
				t: "init",
				source: { kind: "blob", blob: new w2.SyncBlob([cjkPdf]) },
				port: ch3.port1,
				wasmUrl: "https://example.test/assets/pdfium-modern.wasm",
				modernWasm: true,
				sizes: { all: true },
			});
			await new Promise<void>((r) => {
				const tick = () => (msgs3.some((m) => m.t === "opened") ? r() : setTimeout(tick, 5));
				tick();
			});
			ch3.port2.postMessage({ t: "tile", id: 1, page: 0, scale: 0.5, x: 0, y: 0, w: 306, h: 396 });
			ch3.port2.postMessage({ t: "tile", id: 2, page: 0, scale: 0.5, x: 0, y: 0, w: 306, h: 396 });
			await new Promise<void>((r) => {
				const tick = () => (msgs3.filter((m) => m.t === "tile").length >= 2 ? r() : setTimeout(tick, 5));
				tick();
			});
		const font9Hits = throwHits.filter((u) => u.endsWith("/font-9.bin")).length;
		assert.equal(font9Hits, 1, `throwing XHR must be suppressed after 1 attempt per asset key, saw ${font9Hits}`);
		} finally {
			ch3.port2.close();
			w2.close();
		}

		// Verify 200-OK SPA HTML fallback for font-9.bin ONLY (all other assets valid!) is rejected and marks tiles degraded
		const htmlBytes = new TextEncoder().encode("<!doctype html><html><body>SPA fallback</body></html>");
		const wHtml = loadBuiltRasterWorker({
			onXhr: (url) => {
				if (url.endsWith("/font-9.bin")) return { status: 200, response: htmlBytes.slice().buffer };
				const body = readWorkerAsset(url);
				return body ? { status: 200, response: body } : { status: 404, response: null };
			},
		});
		const chHtml = new MessageChannel();
		try {
			const msgsHtml: Record<string, unknown>[] = [];
			chHtml.port2.onmessage = (ev) => msgsHtml.push(ev.data as Record<string, unknown>);
			wHtml.sendToWorker({
				t: "init",
				source: { kind: "blob", blob: new wHtml.SyncBlob([cjkPdf]) },
				port: chHtml.port1,
				wasmUrl: "https://example.test/assets/pdfium-modern.wasm",
				modernWasm: true,
				sizes: { all: true },
			});
			await new Promise<void>((r) => {
				const tick = () => (msgsHtml.some((m) => m.t === "opened") ? r() : setTimeout(tick, 5));
				tick();
			});
			chHtml.port2.postMessage({ t: "tile", id: 1, page: 0, scale: 0.5, x: 0, y: 0, w: 306, h: 396 });
			await new Promise<void>((r) => {
				const tick = () => (msgsHtml.some((m) => m.t === "tile") ? r() : setTimeout(tick, 5));
				tick();
			});
			const htmlTile = msgsHtml.find((m) => m.t === "tile")!;
			assert.equal(htmlTile.degraded, true, "200-OK HTML fallback returned for font-9.bin alone must be rejected and mark tile degraded");
		} finally {
			chHtml.port2.close();
			wHtml.close();
		}

		// Verify truncated font (with valid CFF header), bit-flipped font (exact length), and zero-header CMap are all rejected,
		// mark tiles degraded, drop the poisoned WASM instance on reset, and recover cleanly once healthy assets are restored.
		for (const fault of [
			{ name: "truncated-font-9", file: "/font-9.bin", corrupt: (b: Uint8Array) => b.slice(0, Math.floor(b.length / 2)) },
			{
				name: "bitflipped-font-9",
				file: "/font-9.bin",
				corrupt: (b: Uint8Array) => {
					const copy = b.slice();
					copy[copy.length >> 1]! ^= 0xff;
					return copy;
				},
			},
			{
				name: "zero-header-cmap-gb1",
				file: "/cmap-gb1.bin",
				corrupt: (b: Uint8Array) => {
					const copy = b.slice();
					copy.fill(0, 0, 8);
					return copy;
				},
			},
		]) {
			let corrupted = true;
			const wf = loadBuiltRasterWorker({
				onXhr: (url) => {
					const body = readWorkerAsset(url);
					if (!body) return { status: 404, response: null };
					if (corrupted && url.endsWith(fault.file)) {
						const bad = fault.corrupt(new Uint8Array(body));
						return { status: 200, response: bad.slice().buffer };
					}
					return { status: 200, response: body };
				},
			});
			const runOpen = async () => {
				const ch = new MessageChannel();
				const msgs: Record<string, unknown>[] = [];
				ch.port2.onmessage = (ev) => msgs.push(ev.data as Record<string, unknown>);
				const waitFor = (t: string) =>
					new Promise<Record<string, unknown>>((resolve, reject) => {
						const deadline = Date.now() + 5000;
						const tick = () => {
							const hit = msgs.find((m) => m.t === t);
							if (hit) return resolve(hit);
							if (Date.now() > deadline) return reject(new Error(`${fault.name}: timed out waiting for ${t}`));
							setTimeout(tick, 5);
						};
						tick();
					});
				wf.sendToWorker({
					t: "init",
					source: { kind: "blob", blob: new wf.SyncBlob([cjkPdf]) },
					port: ch.port1,
					wasmUrl: "https://example.test/assets/pdfium-modern.wasm",
					modernWasm: true,
					sizes: { all: true },
				});
				await waitFor("opened");
				ch.port2.postMessage({ t: "tile", id: 1, page: 0, scale: 0.5, x: 0, y: 0, w: 306, h: 396 });
				const tile = await waitFor("tile");
				ch.port2.postMessage({ t: "text", id: 2, page: 0, images: false, meta: false });
				const text = await waitFor("text");
				ch.port2.close();
				return { tile, decoded: Array.from(text.codes as Uint32Array, (cp) => String.fromCodePoint(cp)).join("") };
			};
			try {
				const badRes = await runOpen();
				assert.equal(badRes.tile.degraded, true, `${fault.name}: corrupted asset must mark tile degraded`);
				wf.sendToWorker({ t: "reset", token: 1 });
				await wf.waitForHost((m) => m.t === "reset-done" && m.token === 1);
				corrupted = false;
				const okRes = await runOpen();
				assert.equal(wf.getInstances(), 2, `${fault.name}: reset after corrupted asset must drop WASM instance`);
				assert.equal(okRes.tile.degraded, undefined, `${fault.name}: healthy reopen must not be degraded`);
				assert.match(okRes.decoded, /中文/, `${fault.name}: healthy reopen must extract Chinese`);
				assert.match(okRes.decoded, /Bold Heading/, `${fault.name}: healthy reopen must extract Times-Bold text`);
			} finally {
				wf.close();
			}
		}

		// Verify modernWasm lowMemory OOM fallback to legacy pdfium.asm.js opens cleanly and flags tiles degraded so `modern:` TileCache is never contaminated
		const asmJsUrl = new URL("../dist/pdfium.asm.js", import.meta.url).href;
		let oomAttempts = 0;
		const wOom = loadBuiltRasterWorker({
			onXhr: () => ({ status: 404, response: null }),
			onInstantiate: async () => {
				oomAttempts++;
				throw new RangeError("WebAssembly.instantiate(): Out of memory");
			},
		});
		const chOom = new MessageChannel();
		try {
			const msgsOom: Record<string, unknown>[] = [];
			chOom.port2.onmessage = (ev) => msgsOom.push(ev.data as Record<string, unknown>);
			wOom.sendToWorker({
				t: "init",
				source: { kind: "blob", blob: new wOom.SyncBlob([cjkPdf]) },
				port: chOom.port1,
				wasmUrl: "https://example.test/assets/pdfium-modern.wasm",
				modernWasm: true,
				lowMemory: true,
				pdfiumFallbackJsUrl: asmJsUrl,
				sizes: { all: true },
			});
			await new Promise<void>((resolve, reject) => {
				const deadline = Date.now() + 10000;
				const tick = () => {
					if (msgsOom.some((m) => m.t === "opened")) return resolve();
					const err = msgsOom.find((m) => m.t === "error");
					if (err) return reject(new Error(`OOM fallback failed: ${JSON.stringify(err)}`));
					if (Date.now() > deadline) return reject(new Error("timed out waiting for OOM fallback opened"));
					setTimeout(tick, 10);
				};
				tick();
			});
			assert.ok(oomAttempts >= 5, `expected all lowMemory caps to OOM before asm.js fallback, saw ${oomAttempts}`);
			chOom.port2.postMessage({ t: "tile", id: 1, page: 0, scale: 0.5, x: 0, y: 0, w: 306, h: 396 });
			await new Promise<void>((resolve, reject) => {
				const deadline = Date.now() + 10000;
				const tick = () => {
					if (msgsOom.some((m) => m.t === "tile")) return resolve();
					if (Date.now() > deadline) return reject(new Error("timed out waiting for asm.js fallback tile"));
					setTimeout(tick, 10);
				};
				tick();
			});
			const oomTile = msgsOom.find((m) => m.t === "tile")!;
			assert.equal(oomTile.degraded, true, "tiles rendered after modern->asm.js OOM fallback must be marked degraded so modern TileCache skips them");
		} finally {
			chOom.port2.close();
			wOom.close();
		}

		// Verify a transient cold-module 404 during form open recovers via startOver() and renders non-degraded tiles.
		const formBytes: Uint8Array = await fillable();
		let coldAttempts = 0;
		const wColdRetry = loadBuiltRasterWorker({
			onXhr: (url) => {
				if (url.endsWith("/pdfium-modern-cold.bin")) {
					coldAttempts++;
					if (coldAttempts === 1) return { status: 404, response: null };
				}
				const body = readWorkerAsset(url);
				return body ? { status: 200, response: body } : { status: 404, response: null };
			},
		});
		const chColdRetry = new MessageChannel();
		try {
			const msgsColdRetry: Record<string, unknown>[] = [];
			chColdRetry.port2.onmessage = (ev) => msgsColdRetry.push(ev.data as Record<string, unknown>);
			wColdRetry.sendToWorker({
				t: "init",
				source: { kind: "blob", blob: new wColdRetry.SyncBlob([formBytes]) },
				port: chColdRetry.port1,
				wasmUrl: "https://example.test/assets/pdfium-modern.wasm",
				modernWasm: true,
				sizes: { all: true },
			});
			await new Promise<void>((resolve, reject) => {
				const deadline = Date.now() + 5000;
				const tick = () => {
					if (msgsColdRetry.some((m) => m.t === "opened")) return resolve();
					const err = msgsColdRetry.find((m) => m.t === "error");
					if (err) return reject(new Error(`cold retry open failed: ${JSON.stringify(err)}`));
					if (Date.now() > deadline) return reject(new Error("timed out waiting for cold retry opened"));
					setTimeout(tick, 5);
				};
				tick();
			});
			assert.equal(coldAttempts, 2, "form open must retry cold module on startOver");
			assert.equal(wColdRetry.getInstances(), 2, "startOver must spawn a fresh WASM instance");
			chColdRetry.port2.postMessage({ t: "tile", id: 1, page: 0, scale: 0.5, x: 0, y: 0, w: 306, h: 396 });
			await new Promise<void>((resolve, reject) => {
				const deadline = Date.now() + 5000;
				const tick = () => {
					if (msgsColdRetry.some((m) => m.t === "tile")) return resolve();
					if (Date.now() > deadline) return reject(new Error("timed out waiting for cold retry tile"));
					setTimeout(tick, 5);
				};
				tick();
			});
			const recoveredTile = msgsColdRetry.find((m) => m.t === "tile")!;
			assert.equal(recoveredTile.degraded, undefined, "tiles rendered after startOver cold-module recovery must not stay marked degraded");
		} finally {
			chColdRetry.port2.close();
			wColdRetry.close();
		}
	}
});
