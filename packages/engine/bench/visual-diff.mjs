// Render real PDFium pages with before/after figure & table bounding-box overlays
// for visual-first PRs. Supports dumping detections from any engine checkout and
// rendering crisp 2x side-by-side comparison PNGs (main vs branch).
//
// Usage:
//   node packages/engine/bench/visual-diff.mjs dump --pdf doc.pdf --pages 0,10 [--engine path/to/figures.ts] --out figs.json
//   node packages/engine/bench/visual-diff.mjs compare --pdf doc.pdf --page 0 --before main.json --after branch.json \
//     [--before-label "main"] [--after-label "this branch"] [--scale 2] --out compare.png

import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createRequire, register } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

const ENGINE_ROOT = path.resolve(import.meta.dirname, "..");
const pkgReq = createRequire(path.join(ENGINE_ROOT, "package.json"));

const PRIVATE_SEGMENTS = new Set(["private", "prod_failure", "prod_failures"]);

function isPrivatePdfPath(pdfPath) {
	const resolved = path.resolve(pdfPath);
	const parts = resolved.split(path.sep).filter(Boolean);
	const checkParts =
		process.platform === "darwin" && parts[0] === "private" && ["var", "tmp", "etc"].includes(parts[1])
			? parts.slice(2)
			: parts;
	if (checkParts.some((p) => PRIVATE_SEGMENTS.has(p))) return true;
	try {
		const mode = statSync(resolved).mode & 0o777;
		// Refuse owner-only (0600) private replay PDFs unless explicitly allowed for local inspection.
		return (mode & 0o044) === 0;
	} catch {
		return false;
	}
}

function parseArgs(argv) {
	const [cmd, ...rest] = argv;
	const opts = {};
	for (let i = 0; i < rest.length; i++) {
		const a = rest[i];
		if (!a.startsWith("--")) continue;
		const key = a.slice(2);
		const next = rest[i + 1];
		if (!next || next.startsWith("--")) opts[key] = true;
		else {
			opts[key] = next;
			i++;
		}
	}
	return { cmd, opts };
}

let tsRegistered = false;
function ensureTsLoader() {
	if (tsRegistered) return;
	tsRegistered = true;
	const tsUrl = pathToFileURL(pkgReq.resolve("typescript")).href;
	const loader = `
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import ts from ${JSON.stringify(tsUrl)};
export async function resolve(s, c, n) {
  try { return await n(s, c); }
  catch (e) {
    if (s.startsWith(".") && !s.endsWith(".ts") && !s.endsWith(".js")) return n(s + ".ts", c);
    throw e;
  }
}
export async function load(url, c, n) {
  if (url.endsWith(".ts") && !url.includes("node_modules")) {
    const src = await readFile(fileURLToPath(url), "utf8");
    const out = ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } });
    return { format: "module", source: out.outputText, shortCircuit: true };
  }
  return n(url, c);
}
`;
	register(`data:text/javascript,${encodeURIComponent(loader)}`);
}

async function initPdfium() {
	const { init } = pkgReq("@embedpdf/pdfium");
	const P = await init();
	P.PDFiumExt_Init();
	return P;
}

async function runDump(opts) {
	const pdfPath = path.resolve(String(opts.pdf || ""));
	const outPath = path.resolve(String(opts.out || ""));
	if (!opts.pdf || !opts.out) throw new Error("dump requires --pdf <path> and --out <json>");
	if (!opts["allow-private-local-only"] && isPrivatePdfPath(pdfPath)) {
		throw new Error(`Refusing private/restricted PDF ${pdfPath} (pass --allow-private-local-only for local-only use)`);
	}
	ensureTsLoader();
	const figuresPath = path.resolve(String(opts.engine || path.join(ENGINE_ROOT, "src/figures.ts")));
	const charBoxesPath = path.join(path.dirname(figuresPath), "char-boxes.ts");
	const { detectFigures, readFigureLines, readFigureObjects } = await import(pathToFileURL(figuresPath).href);
	const { pageTransform } = await import(pathToFileURL(charBoxesPath).href);

	const P = await initPdfium();
	const heap = () => P.pdfium.HEAPU8;
	const buf = readFileSync(pdfPath);
	const ptr = P.pdfium.wasmExports.malloc(buf.length);
	heap().set(buf, ptr);
	const doc = P.FPDF_LoadMemDocument(ptr, buf.length, "");
	if (!doc) {
		P.pdfium.wasmExports.free(ptr);
		throw new Error(`PDFium failed to open ${pdfPath}`);
	}
	try {
		const count = P.FPDF_GetPageCount(doc);
		const pageIndices = opts.pages
			? String(opts.pages)
					.split(",")
					.map((s) => Number(s.trim()))
					.filter((n) => Number.isInteger(n) && n >= 0 && n < count)
			: Array.from({ length: count }, (_, i) => i);
		const pages = [];
		for (const idx of pageIndices) {
			const page = P.FPDF_LoadPage(doc, idx);
			if (!page) continue;
			try {
				const w = P.FPDF_GetPageWidthF(page);
				const h = P.FPDF_GetPageHeightF(page);
				const { xf } = pageTransform(P, heap, page, w, h);
				const ctx = { P, heap, toPage: xf };
				const t0 = performance.now();
				const objs = readFigureObjects(ctx, page);
				const lines = readFigureLines(ctx, page);
				const t1 = performance.now();
				const figures = detectFigures({ page: idx, w, h, ...objs, lines });
				const t2 = performance.now();
				pages.push({
					page: idx,
					w: Number(w.toFixed(2)),
					h: Number(h.toFixed(2)),
					readMs: Number((t1 - t0).toFixed(2)),
					detectMs: Number((t2 - t1).toFixed(2)),
					figures,
				});
			} finally {
				P.FPDF_ClosePage(page);
			}
		}
		mkdirSync(path.dirname(outPath), { recursive: true });
		writeFileSync(outPath, JSON.stringify({ pdf: path.basename(pdfPath), pageCount: count, pages }, null, 2));
		console.log(`dumped ${pages.length} page(s) -> ${outPath}`);
	} finally {
		P.FPDF_CloseDocument(doc);
		P.pdfium.wasmExports.free(ptr);
	}
}

function renderPdfPageRgba(P, pdfPath, pageIndex, scale) {
	const heap = () => P.pdfium.HEAPU8;
	const buf = readFileSync(pdfPath);
	const ptr = P.pdfium.wasmExports.malloc(buf.length);
	heap().set(buf, ptr);
	const doc = P.FPDF_LoadMemDocument(ptr, buf.length, "");
	if (!doc) {
		P.pdfium.wasmExports.free(ptr);
		throw new Error(`PDFium failed to open ${pdfPath}`);
	}
	try {
		const page = P.FPDF_LoadPage(doc, pageIndex);
		if (!page) throw new Error(`PDFium failed to load page ${pageIndex}`);
		try {
			const w = P.FPDF_GetPageWidthF(page);
			const h = P.FPDF_GetPageHeightF(page);
			const pw = Math.max(1, Math.round(w * scale));
			const ph = Math.max(1, Math.round(h * scale));
			const bmp = P.FPDFBitmap_Create(pw, ph, 1);
			try {
				P.FPDFBitmap_FillRect(bmp, 0, 0, pw, ph, 0xffffffff);
				// 0x11 = FPDF_ANNOT (0x01) | FPDF_REVERSE_BYTE_ORDER (0x10 -> RGBA)
				P.FPDF_RenderPageBitmap(bmp, page, 0, 0, pw, ph, 0, 0x11);
				const stride = P.FPDFBitmap_GetStride(bmp);
				const bufPtr = P.FPDFBitmap_GetBuffer(bmp);
				const mem = heap();
				const rgba = new Uint8Array(pw * ph * 4);
				for (let y = 0; y < ph; y++) {
					rgba.set(mem.subarray(bufPtr + y * stride, bufPtr + y * stride + pw * 4), y * pw * 4);
				}
				return { w, h, pw, ph, rgba };
			} finally {
				P.FPDFBitmap_Destroy(bmp);
			}
		} finally {
			P.FPDF_ClosePage(page);
		}
	} finally {
		P.FPDF_CloseDocument(doc);
		P.pdfium.wasmExports.free(ptr);
	}
}

async function runCompare(opts) {
	const pdfPath = path.resolve(String(opts.pdf || ""));
	const outPath = path.resolve(String(opts.out || ""));
	const pageIndex = Number(opts.page ?? 0);
	const scale = Number(opts.scale ?? 1.5);
	if (!opts.pdf || !opts.before || !opts.after || !opts.out) {
		throw new Error("compare requires --pdf, --page, --before, --after, and --out");
	}
	const isPrivate = isPrivatePdfPath(pdfPath);
	if (isPrivate && !opts["allow-private-local-only"]) {
		throw new Error(`Refusing to render private/restricted PDF ${pdfPath} (pass --allow-private-local-only for local-only use)`);
	}
	const beforeDump = JSON.parse(readFileSync(path.resolve(String(opts.before)), "utf8"));
	const afterDump = JSON.parse(readFileSync(path.resolve(String(opts.after)), "utf8"));
	const beforePage = beforeDump.pages.find((p) => p.page === pageIndex);
	const afterPage = afterDump.pages.find((p) => p.page === pageIndex);
	if (!beforePage || !afterPage) {
		throw new Error(`Page ${pageIndex} missing in before/after dumps`);
	}
	const P = await initPdfium();
	const rendered = renderPdfPageRgba(P, pdfPath, pageIndex, scale);

	const { chromium } = pkgReq("playwright-core");
	const browser = await chromium.launch({ channel: "chrome", headless: true }).catch(() => chromium.launch({ headless: true }));
	try {
		const barH = 44;
		const gap = 16;
		const pad = 16;
		const totalW = pad * 2 + rendered.pw * 2 + gap;
		const totalH = pad * 2 + barH + rendered.ph + (isPrivate ? 36 : 0);
		const page = await browser.newPage({ viewport: { width: Math.min(totalW, 2400), height: Math.min(totalH, 2400) } });
		const beforeLabel = String(opts["before-label"] || "main");
		const afterLabel = String(opts["after-label"] || "this branch");
		const payload = {
			w: rendered.w,
			h: rendered.h,
			pw: rendered.pw,
			ph: rendered.ph,
			scale,
			barH,
			gap,
			pad,
			isPrivate,
			rgbaBase64: Buffer.from(rendered.rgba).toString("base64"),
			panels: [
				{ label: `${beforeLabel} — ${beforePage.figures.length} figure${beforePage.figures.length === 1 ? "" : "s"}`, accent: "#64748b", figures: beforePage.figures },
				{ label: `${afterLabel} — ${afterPage.figures.length} figure${afterPage.figures.length === 1 ? "" : "s"}`, accent: "#16a34a", figures: afterPage.figures },
			],
		};
		const dataUrl = await page.evaluate(async (d) => {
			const raw = Uint8Array.from(atob(d.rgbaBase64), (c) => c.charCodeAt(0));
			const imgCanvas = document.createElement("canvas");
			imgCanvas.width = d.pw;
			imgCanvas.height = d.ph;
			imgCanvas.getContext("2d").putImageData(new ImageData(new Uint8ClampedArray(raw.buffer), d.pw, d.ph), 0, 0);

			const totalW = d.pad * 2 + d.pw * 2 + d.gap;
			const bannerH = d.isPrivate ? 36 : 0;
			const totalH = d.pad * 2 + bannerH + d.barH + d.ph;
			const canvas = document.createElement("canvas");
			canvas.width = totalW;
			canvas.height = totalH;
			const ctx = canvas.getContext("2d");

			ctx.fillStyle = "#f1f5f9";
			ctx.fillRect(0, 0, totalW, totalH);

			if (d.isPrivate) {
				ctx.fillStyle = "#dc2626";
				ctx.fillRect(0, 0, totalW, bannerH);
				ctx.fillStyle = "#ffffff";
				ctx.font = 'bold 16px -apple-system, BlinkMacSystemFont, "SF Pro Text", sans-serif';
				ctx.fillText("LOCAL ONLY — PRIVATE PDF — DO NOT ATTACH TO PUBLIC PR", 16, 24);
			}

			const kindColor = {
				image: { stroke: "#2563eb", fill: "rgba(37, 99, 235, 0.14)", badge: "#1d4ed8" },
				vector: { stroke: "#7c3aed", fill: "rgba(124, 58, 237, 0.14)", badge: "#6d28d9" },
				table: { stroke: "#059669", fill: "rgba(5, 150, 105, 0.14)", badge: "#047857" },
			};

			d.panels.forEach((panel, idx) => {
				const ox = d.pad + idx * (d.pw + d.gap);
				const oy = d.pad + bannerH;

				// Header bar
				ctx.fillStyle = "#0f172a";
				ctx.fillRect(ox, oy, d.pw, d.barH);
				ctx.fillStyle = panel.accent;
				ctx.fillRect(ox, oy, 6, d.barH);
				ctx.fillStyle = "#f8fafc";
				ctx.font = '600 18px -apple-system, BlinkMacSystemFont, "SF Pro Text", sans-serif';
				ctx.fillText(panel.label, ox + 18, oy + 28);

				// PDF page bitmap
				const py = oy + d.barH;
				ctx.drawImage(imgCanvas, ox, py);
				ctx.strokeStyle = "#cbd5e1";
				ctx.lineWidth = 1;
				ctx.strokeRect(ox + 0.5, py + 0.5, d.pw - 1, d.ph - 1);

				// Figure & caption overlays
				for (const fig of panel.figures) {
					const palette = kindColor[fig.kind] || kindColor.vector;
					const x = ox + fig.rect.x * d.scale;
					const y = py + fig.rect.y * d.scale;
					const w = fig.rect.w * d.scale;
					const h = fig.rect.h * d.scale;

					ctx.save();
					ctx.fillStyle = palette.fill;
					ctx.fillRect(x, y, w, h);
					ctx.strokeStyle = palette.stroke;
					ctx.lineWidth = 3;
					ctx.strokeRect(x, y, w, h);

					if (fig.caption?.rect) {
						const cx = ox + fig.caption.rect.x * d.scale;
						const cy = py + fig.caption.rect.y * d.scale;
						const cw = fig.caption.rect.w * d.scale;
						const ch = fig.caption.rect.h * d.scale;
						ctx.setLineDash([6, 4]);
						ctx.lineWidth = 2;
						ctx.strokeStyle = "#d97706";
						ctx.strokeRect(cx, cy, cw, ch);
						ctx.setLineDash([]);
					}

					// Pill label badge
					const tag = fig.label ? `${fig.label} (${fig.kind})` : fig.kind;
					ctx.font = 'bold 14px -apple-system, BlinkMacSystemFont, "SF Pro Text", sans-serif';
					const tw = ctx.measureText(tag).width + 14;
					const th = 22;
					const bx = Math.max(ox + 2, Math.min(ox + d.pw - tw - 2, x));
					const by = y - th - 2 >= py + 2 ? y - th - 2 : y + 2;
					ctx.fillStyle = palette.badge;
					ctx.fillRect(bx, by, tw, th);
					ctx.fillStyle = "#ffffff";
					ctx.fillText(tag, bx + 7, by + 16);
					ctx.restore();
				}
			});
			return canvas.toDataURL("image/png");
		}, payload);

		const png = Buffer.from(dataUrl.replace(/^data:image\/png;base64,/, ""), "base64");
		mkdirSync(path.dirname(outPath), { recursive: true });
		writeFileSync(outPath, png);
		console.log(`rendered ${outPath} (${png.length} bytes)`);
	} finally {
		await browser.close();
	}
}

const { cmd, opts } = parseArgs(process.argv.slice(2));
if (cmd === "dump") await runDump(opts);
else if (cmd === "compare") await runCompare(opts);
else {
	console.error("Usage: node packages/engine/bench/visual-diff.mjs <dump|compare> ...");
	process.exit(1);
}
