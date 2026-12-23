import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { makePaper } from "../bench/fixtures/make-paper.mjs";
import { init } from "../src/pdfium/pdfium.js";
import { instantiateMaybeSplit, isSplitPrimaryModule } from "../src/wasm-split.ts";
import { capWasmMemory, trapKind } from "../src/wasm-trap.ts";

const dir = new URL("../src/pdfium/", import.meta.url);
const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

const monoBytes = new Uint8Array(readFileSync(new URL("pdfium.wasm", dir)));
const primaryBytes = new Uint8Array(readFileSync(new URL("pdfium-primary.wasm", dir)));
const coldBytes = new Uint8Array(readFileSync(new URL("pdfium-cold.wasm", dir)));
const splitManifest = JSON.parse(readFileSync(new URL("pdfium-split.json", dir), "utf8"));

test("pdfium-split manifest matches pdfium.wasm and both split halves", () => {
	assert.equal(sha256(monoBytes), splitManifest.sourceSha256, "pdfium.wasm changed; re-run `node scripts/pdfium-split.mjs`");
	assert.equal(sha256(primaryBytes), splitManifest.primarySha256, "pdfium-primary.wasm hash mismatch");
	assert.equal(sha256(coldBytes), splitManifest.coldSha256, "pdfium-cold.wasm hash mismatch");
	assert.ok(primaryBytes.length < monoBytes.length * 0.6, `expected primary (${primaryBytes.length}) < 60% of monolithic (${monoBytes.length})`);
});

test("isSplitPrimaryModule detects split primary vs monolithic module", async () => {
	const [monoMod, primMod] = await Promise.all([WebAssembly.compile(monoBytes), WebAssembly.compile(primaryBytes)]);
	assert.equal(isSplitPrimaryModule(monoMod), false);
	assert.equal(isSplitPrimaryModule(primMod), true);
	await assert.rejects(instantiateMaybeSplit(primMod, {}), /requires a cold-module loader/);
});

async function renderAndSave(pdfBytes: Uint8Array, mode: "mono" | "split" | "split-capped") {
	let coldLoads = 0;
	let splitHandle: { readonly coldLoaded: boolean } | undefined;
	const coldMod = mode === "mono" ? undefined : new WebAssembly.Module(coldBytes);
	const P = await init({
		instantiateWasm(imports: WebAssembly.Imports, receive: (instance: WebAssembly.Instance, module: WebAssembly.Module) => void) {
			(async () => {
				const raw = mode === "mono" ? monoBytes : mode === "split-capped" ? capWasmMemory(primaryBytes, 2048) : primaryBytes;
				const mod = await WebAssembly.compile(raw);
				const out = await instantiateMaybeSplit(
					mod,
					imports,
					coldMod
						? () => {
								coldLoads++;
								return coldMod;
							}
						: undefined,
				);
				splitHandle = out;
				receive(out.instance, out.module);
			})();
			return {};
		},
	});
	P.PDFiumExt_Init();
	const em = P.pdfium as unknown as {
		HEAPU8: Uint8Array;
		addFunction: (fn: (...a: number[]) => number, sig: string) => number;
		removeFunction: (ptr: number) => void;
	};
	const heap = () => em.HEAPU8;
	const { malloc, free } = P.pdfium.wasmExports;
	const fa = malloc(12);
	const cb = em.addFunction((_, pos, pb, sz) => {
		heap().set(pdfBytes.subarray(pos, pos + sz), pb);
		return 1;
	}, "iiiii");
	new Uint32Array(heap().buffer, fa, 3).set([pdfBytes.length, cb, 0]);
	const doc = P.FPDF_LoadCustomDocument(fa, "");
	assert.ok(doc, "document must open");

	// Hot path: render page 0 with a real version-1 IFSDK_PAUSE struct + read text
	const page = P.FPDF_LoadPage(doc, 0);
	const bmp = P.FPDFBitmap_Create(256, 256, 1);
	P.FPDFBitmap_FillRect(bmp, 0, 0, 256, 256, 0xffffffff);
	const pauseCb = em.addFunction(() => 0, "ii");
	const pause = malloc(12);
	new Uint32Array(heap().buffer, pause, 3).set([1, pauseCb, 0]);
	let st = P.FPDF_RenderPageBitmap_Start(bmp, page, 0, 0, 256, 256, 0, 0x11, pause);
	while (st === 1) st = P.FPDF_RenderPage_Continue(page, pause);
	assert.equal(st, 2, "FPDF_RenderPageBitmap_Start must complete with FPDF_RENDER_DONE (2)");
	P.FPDF_RenderPage_Close(page);
	em.removeFunction(pauseCb);
	free(pause);
	const ptr = P.FPDFBitmap_GetBuffer(bmp);
	const stride = P.FPDFBitmap_GetStride(bmp);
	const rawPixels = heap().subarray(ptr, ptr + stride * 256);
	let nonWhitePixels = 0;
	for (let i = 0; i < rawPixels.length; i += 4) {
		if (rawPixels[i] !== 255 || rawPixels[i + 1] !== 255 || rawPixels[i + 2] !== 255) nonWhitePixels++;
	}
	assert.ok(nonWhitePixels > 100, `expected real rendered non-white pixels, got ${nonWhitePixels}`);
	const pixelsSha = sha256(rawPixels);
	P.FPDFBitmap_Destroy(bmp);
	const tp = P.FPDFText_LoadPage(page);
	const charCount = P.FPDFText_CountChars(tp);
	P.FPDFText_ClosePage(tp);
	const coldAfterHotPath = splitHandle?.coldLoaded ?? false;

	// Cold path: PDFiumExt_SaveAsCopy (intentionally outside the reading trace)
	const writer = P.PDFiumExt_OpenFileWriter();
	assert.ok(P.PDFiumExt_SaveAsCopy(doc, writer, 0), "SaveAsCopy must succeed via cold module");
	const savedSize = P.PDFiumExt_GetFileWriterSize(writer);
	const savedBuf = malloc(savedSize);
	P.PDFiumExt_GetFileWriterData(writer, savedBuf, savedSize);
	const savedSha = sha256(heap().subarray(savedBuf, savedBuf + savedSize));
	free(savedBuf);
	P.PDFiumExt_CloseFileWriter(writer);

	P.FPDF_ClosePage(page);
	P.FPDF_CloseDocument(doc);
	em.removeFunction(cb);
	free(fa);
	return { pixelsSha, charCount, savedSize, savedSha, coldAfterHotPath, coldAfterSave: splitHandle?.coldLoaded ?? false, coldLoads };
}

test("split PDFium matches monolithic pixels/text/save byte-for-byte, keeps cold unloaded on hot read, and works with capWasmMemory", async () => {
	const paper = new Uint8Array(await makePaper());
	const mono = await renderAndSave(paper, "mono");
	const split = await renderAndSave(paper, "split");
	const capped = await renderAndSave(paper, "split-capped");

	assert.equal(split.coldAfterHotPath, false, "standard paper read/render must not load pdfium-cold.wasm");
	assert.equal(split.coldAfterSave, true, "cold SaveAsCopy must lazily load pdfium-cold.wasm");
	assert.equal(split.coldLoads, 1, "cold module must load at most once");
	assert.equal(split.pixelsSha, mono.pixelsSha, "rendered pixels must be byte-identical");
	assert.equal(split.charCount, mono.charCount, "extracted char count must match");
	assert.equal(split.savedSize, mono.savedSize, "saved PDF byte length must match");
	assert.equal(split.savedSha, mono.savedSha, "saved PDF bytes must be identical");

	assert.equal(capped.coldAfterHotPath, false);
	assert.equal(capped.coldAfterSave, true);
	assert.equal(capped.pixelsSha, mono.pixelsSha, "capWasmMemory + split must match monolithic pixels");
	assert.equal(capped.savedSha, mono.savedSha, "capWasmMemory + split must match monolithic saved PDF");
});

test("cold load failure throws WebAssembly.RuntimeError so trapKind triggers instance rebuild", async () => {
	const paper = new Uint8Array(await makePaper());
	const mod = await WebAssembly.compile(primaryBytes);
	const P = await init({
		instantiateWasm(imports: WebAssembly.Imports, receive: (i: WebAssembly.Instance, m?: WebAssembly.Module) => void) {
			void instantiateMaybeSplit(mod, imports, () => {
				throw new Error("HTTP 503 loading cold PDFium module");
			}).then(({ instance }) => receive(instance, mod));
			return {};
		},
	});
	P.PDFiumExt_Init();
	const em = P.pdfium as unknown as EmLike;
	const malloc = (n: number) => em.wasmExports.malloc(n);
	const free = (p: number) => em.wasmExports.free(p);
	const fa = malloc(12);
	const cb = em.addFunction((_: number, pos: number, pb: number, sz: number) => {
		em.HEAPU8.set(paper.subarray(pos, pos + sz), pb);
		return 1;
	}, "iiiii");
	new Uint32Array(em.HEAPU8.buffer, fa, 3).set([paper.length, cb, 0]);
	const doc = P.FPDF_LoadCustomDocument(fa, "");
	assert.ok(doc, "open document");
	let caught: unknown = null;
	const fw = malloc(12);
	const wcb = em.addFunction(() => 1, "iiii");
	new Uint32Array(em.HEAPU8.buffer, fw, 3).set([1, wcb, 0]);
	try {
		P.PDFiumExt_SaveAsCopy(doc, fw, 0);
	} catch (err) {
		caught = err;
	}
	assert.ok(caught instanceof WebAssembly.RuntimeError, `expected WebAssembly.RuntimeError, got ${String(caught)}`);
	assert.equal(trapKind(caught), "trap", "trapKind must classify cold load failure as trap so worker discards instance");
});
