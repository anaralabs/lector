// Generates src/pdfium/pdfium-primary.wasm + src/pdfium/pdfium-cold.wasm from
// src/pdfium/pdfium.wasm using wasmshake profile-guided splitting (--on-cold=split).
//
//   node scripts/pdfium-split.mjs
//
// Requires `wasmshake` on PATH (or WASMSHAKE_BIN=/path/to/wasmshake).
// Primary holds the hot PDF open/render/text/link/annotation paths; cold holds
// form-fill editing, save-as-copy, and uncommon decoders loaded lazily on demand.
// Because the pair is lossless (--on-cold=split, no trap pruning, no data pruning),
// any PDF feature not in the training trace transparently loads pdfium-cold.wasm.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = join(root, "src/pdfium");
const sha256 = (data) => createHash("sha256").update(data).digest("hex");

/** Extract executed_funcs bitmask from a wasmshake-instrumented WebAssembly.Instance. */
function extractTrace(instance) {
	const exp = instance.exports;
	const numFuncs = Number(exp.__wasmshake_num_funcs());
	const words = Math.ceil(numFuncs / 64);
	const executed = [];
	for (let w = 0; w < words; w++) {
		const bits = BigInt.asUintN(64, BigInt(exp.__wasmshake_get_mask(w)));
		if (bits === 0n) continue;
		for (let b = 0; b < 64; b++) {
			if ((bits >> BigInt(b)) & 1n) {
				const idx = w * 64 + b;
				if (idx < numFuncs) executed.push(idx);
			}
		}
	}
	return { definedFuncs: numFuncs, executed_funcs: executed };
}

/** Generate deterministic training PDFs covering standard reading, scans, links, annotations, RTL, and rotated pages. */
async function buildTrainingPdfs(tmp) {
	const [{ makePaper }, { annotated }, { makeRotated }] = await Promise.all([
		import(pathToFileURL(join(root, "bench/fixtures/make-paper.mjs")).href),
		import(pathToFileURL(join(root, "bench/fixtures/make-annotations.mjs")).href),
		import(pathToFileURL(join(root, "test/fixtures/make-rotated.mjs")).href),
	]);
	const raw = await Promise.all([makePaper(), annotated(), makeRotated()]);
	// Script-only fixture generators write into demo/public; generate them into tmp without mutating demo/public.
	for (const [script, outName] of [
		["bench/fixtures/make-scan.mjs", "scan.pdf"],
		["bench/fixtures/make-links.mjs", "links.pdf"],
		["bench/fixtures/make-rtl.mjs", "rtl.pdf"],
	]) {
		const outPath = join(tmp, outName);
		execFileSync(process.execPath, [join(root, script), outPath], { stdio: "ignore", cwd: root });
		raw.push(readFileSync(outPath));
	}
	// Include checked-in real PDFs in the repo (docs/examples) so real fonts, images, forms, and XRef streams stay hot.
	for (const rel of [
		"../../packages/docs/public/pdf/attention-is-all-you-need.pdf",
		"../../packages/docs/public/pdf/anora.pdf",
		"../../packages/docs/public/pdf/brochure.pdf",
		"../../packages/docs/public/pdf/large.pdf",
		"../../packages/docs/public/pdf/links.pdf",
		"../../packages/docs/public/pdf/form.pdf",
	]) {
		try {
			raw.push(readFileSync(join(root, rel)));
		} catch {
			// optional when running outside the full monorepo
		}
	}
	return raw.map((b) => (b instanceof Uint8Array ? b : new Uint8Array(b)));
}

async function collectHotTrace(instWasmBytes, pdfs) {
	const { init } = await import(pathToFileURL(join(outDir, "pdfium.js")).href);
	let inst;
	const P = await init({
		instantiateWasm(imports, receive) {
			WebAssembly.instantiate(instWasmBytes, imports).then((res) => {
				inst = res.instance;
				receive(res.instance, res.module);
			});
			return {};
		},
	});
	P.PDFiumExt_Init();
	const heap = () => P.pdfium.HEAPU8;
	const malloc = (n) => P.pdfium.wasmExports.malloc(n);
	const free = (p) => P.pdfium.wasmExports.free(p);

	for (const pdfBytes of pdfs) {
		const fa = malloc(12);
		const cb = P.pdfium.addFunction((_, pos, pb, sz) => {
			heap().set(pdfBytes.subarray(pos, pos + sz), pb);
			return 1;
		}, "iiiii");
		new Uint32Array(heap().buffer, fa, 3).set([pdfBytes.length, cb, 0]);
		const doc = P.FPDF_LoadCustomDocument(fa, "");
		if (!doc) {
			P.pdfium.removeFunction(cb);
			free(fa);
			continue;
		}
		const count = P.FPDF_GetPageCount(doc);
		P.FPDF_GetMetaText(doc, "Title", 0, 0);
		P.FPDF_GetSecurityHandlerRevision(doc);
		const formType = P.FPDF_GetFormType(doc);
		const form = formType > 0 ? P.PDFiumExt_InitFormFillEnvironment(doc, 0) : 0;
		const pauseCb = P.pdfium.addFunction(() => 0, "ii");
		const pause = malloc(12);
		new Uint32Array(heap().buffer, pause, 3).set([1, pauseCb, 0]);
		const ver = malloc(4);
		P.FPDF_GetFileVersion(doc, ver);
		free(ver);
		const bm = P.FPDFBookmark_GetFirstChild(doc, 0);
		if (bm) {
			P.FPDFBookmark_GetTitle(bm, 0, 0);
			P.FPDFBookmark_GetDest(doc, bm);
			P.FPDFBookmark_GetNextSibling(doc, bm);
		}
		const szBuf = malloc(8);
		for (let i = 0; i < Math.min(count, 4); i++) {
			P.FPDF_GetPageSizeByIndexF(doc, i, szBuf);
			const page = P.FPDF_LoadPage(doc, i);
			if (!page) continue;
			P.FPDFPage_GetRotation(page);
			const bmp = P.FPDFBitmap_Create(512, 512, 1);
			P.FPDFBitmap_FillRect(bmp, 0, 0, 512, 512, 0xffffffff);
			let st = P.FPDF_RenderPageBitmap_Start(bmp, page, 0, 0, 512, 512, 0, 0x01 | 0x10, pause);
			while (st === 1) st = P.FPDF_RenderPage_Continue(page, pause);
			P.FPDF_RenderPage_Close(page);
			if (form) P.FPDF_FFLDraw(form, bmp, page, 0, 0, 512, 512, 0, 0x01);
			P.FPDFBitmap_GetBuffer(bmp);
			P.FPDFBitmap_GetStride(bmp);
			P.FPDFBitmap_Destroy(bmp);
			const tp = P.FPDFText_LoadPage(page);
			if (tp) {
				const n = P.FPDFText_CountChars(tp);
				const box = malloc(32);
				for (let c = 0; c < Math.min(n, 80); c++) {
					P.FPDFText_GetUnicode(tp, c);
					P.FPDFText_IsGenerated(tp, c);
					P.FPDFText_GetLooseCharBox(tp, c, box);
				}
				free(box);
				P.FPDFText_ClosePage(tp);
			}
			const rect = malloc(16);
			const ac = P.FPDFPage_GetAnnotCount(page);
			for (let a = 0; a < Math.min(ac, 16); a++) {
				const ann = P.FPDFPage_GetAnnot(page, a);
				P.FPDFAnnot_GetSubtype(ann);
				P.FPDFAnnot_GetRect(ann, rect);
				P.FPDFAnnot_GetFlags(ann);
				P.FPDFPage_CloseAnnot(ann);
			}
			const oc = P.FPDFPage_CountObjects(page);
			for (let o = 0; o < Math.min(oc, 40); o++) {
				const obj = P.FPDFPage_GetObject(page, o);
				const t = P.FPDFPageObj_GetType(obj);
				P.FPDFPageObj_GetBounds(obj, rect, rect + 4, rect + 8, rect + 12);
				if (t === 3) {
					const meta = malloc(32);
					P.FPDFImageObj_GetImageMetadata(obj, page, meta);
					free(meta);
				}
			}
			free(rect);
			const linkMem = malloc(24);
			new Int32Array(heap().buffer, linkMem, 1)[0] = 0;
			while (P.FPDFLink_Enumerate(page, linkMem, linkMem + 4)) {
				const lk = new Int32Array(heap().buffer, linkMem + 4, 1)[0];
				P.FPDFLink_GetAnnotRect(lk, linkMem + 8);
				const d = P.FPDFLink_GetDest(doc, lk);
				if (d) P.FPDFDest_GetDestPageIndex(doc, d);
				const act = P.FPDFLink_GetAction(lk);
				if (act) P.FPDFAction_GetType(act);
			}
			free(linkMem);
			P.FPDF_ClosePage(page);
		}
		free(szBuf);
		P.pdfium.removeFunction(pauseCb);
		free(pause);
		if (form) P.PDFiumExt_ExitFormFillEnvironment(form);
		P.FPDF_CloseDocument(doc);
		P.pdfium.removeFunction(cb);
		free(fa);
	}
	return extractTrace(inst);
}

async function main() {
	const bin = process.env.WASMSHAKE_BIN || "wasmshake";
	const sourcePath = join(outDir, "pdfium.wasm");
	const sourceBytes = readFileSync(sourcePath);
	const tmp = mkdtempSync(join(tmpdir(), "lector-pdfium-split-"));
	try {
		const instPath = join(tmp, "pdfium.inst.wasm");
		const tracePath = join(tmp, "pdfium.trace.json");
		execFileSync(bin, ["instrument", sourcePath, "-o", instPath, "--quiet"], { stdio: "inherit" });
		const pdfs = await buildTrainingPdfs(tmp);
		for (const extra of process.argv.slice(2)) pdfs.push(readFileSync(extra));
		const trace = await collectHotTrace(readFileSync(instPath), pdfs);
		writeFileSync(tracePath, JSON.stringify(trace));

		const primaryPath = join(outDir, "pdfium-primary.wasm");
		const coldPath = join(outDir, "pdfium-cold.wasm");
		const reportRaw = execFileSync(
			bin,
			[
				"shake",
				sourcePath,
				"-o",
				primaryPath,
				`--profile=${tracePath}`,
				"--on-cold=split",
				`--split-out=${coldPath}`,
				"--trim-data-zeros",
				"--strip-custom",
				"--report-json",
			],
			{ encoding: "utf8" },
		);
		const report = JSON.parse(reportRaw.trim());
		execFileSync(bin, ["check", primaryPath], { stdio: "inherit" });
		execFileSync(bin, ["check", coldPath], { stdio: "inherit" });

		const primary = readFileSync(primaryPath);
		const cold = readFileSync(coldPath);
		const manifest = {
			sourceSha256: sha256(sourceBytes),
			primarySha256: sha256(primary),
			coldSha256: sha256(cold),
			origBytes: sourceBytes.length,
			primaryBytes: primary.length,
			coldBytes: cold.length,
			hotFuncs: report.hotFuncs,
			coldFuncs: report.secColdFuncs,
		};
		writeFileSync(join(outDir, "pdfium-split.json"), `${JSON.stringify(manifest, null, "\t")}\n`);
		console.info(
			`pdfium-split: ${sourceBytes.length} -> primary ${primary.length} B (-${(((sourceBytes.length - primary.length) * 100) / sourceBytes.length).toFixed(1)}%) + cold ${cold.length} B (${report.hotFuncs} hot / ${report.secColdFuncs} cold funcs)`,
		);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
