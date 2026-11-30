// Real-Chromium Playwright benchmark & reliability runner over any corpus split.
// Measures RAM-hit TTFP, throttled Range-load TTFP, dark-mode/scroll/zoom/search
// interaction stability, WASM/texture peak memory, and error/trap rates per PDF archetype.
//
// Usage:
//   pnpm --filter @anaralabs/lector-engine build
//   node bench/corpus/run.mjs --split smoke [--mode ram|range|both] [--dir ~/.cache/lector-corpus] [--limit 25] [--mbit 25] [--rtt 50] [--out results.jsonl] [--allow-fail]

import { spawn } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { chromium } from "playwright-core";

const args = process.argv.slice(2);
const arg = (flag, fallback) => {
	const i = args.indexOf(flag);
	return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const SPLIT = arg("--split", "smoke");
const MODE = arg("--mode", "ram"); // ram | range | both
if (!["ram", "range", "both"].includes(MODE)) {
	console.error(`Invalid --mode "${MODE}" (expected ram, range, or both).`);
	process.exit(1);
}
const CORPUS_DIR = resolve(arg("--dir", join(homedir(), ".cache", "lector-corpus")));
const LIMIT = Number(arg("--limit", "0"));
const MBIT = Number(arg("--mbit", "25"));
const RTT = Number(arg("--rtt", "50"));
const PORT = Number(arg("--port", "5311"));
const OUT_PATH = resolve(arg("--out", join(CORPUS_DIR, `results-${SPLIT}-${MODE}.jsonl`)));
const ALLOW_FAIL = args.includes("--allow-fail");

const ENGINE_ROOT = resolve(import.meta.dirname, "../..");
const DIST_DIR = join(ENGINE_ROOT, "dist");
if (!existsSync(join(DIST_DIR, "index.js"))) {
	console.error("Missing packages/engine/dist/index.js — run `pnpm --filter @anaralabs/lector-engine build` first.");
	process.exit(1);
}

const splitPath = join(CORPUS_DIR, "splits", `${SPLIT}.jsonl`);
if (!existsSync(splitPath)) {
	console.error(`Missing ${splitPath}. Run index.mjs or sync.mjs first.`);
	process.exit(1);
}

const allRecords = readFileSync(splitPath, "utf8")
	.split("\n")
	.filter(Boolean)
	.map((l) => JSON.parse(l));
const records = LIMIT > 0 ? allRecords.slice(0, LIMIT) : allRecords;

const percentile = (arr, p) => {
	const s = arr.filter(Number.isFinite).sort((a, b) => a - b);
	if (!s.length) return Number.NaN;
	return s[Math.min(s.length - 1, Math.floor(s.length * p))];
};

const harnessDir = join(tmpdir(), `lector-corpus-harness-${process.pid}`);
let server = null;
let outStream = null;
let browser = null;
const results = [];

try {
	mkdirSync(harnessDir, { recursive: true });
	mkdirSync(dirname(OUT_PATH), { recursive: true });
	writeFileSync(
		join(harnessDir, "harness.html"),
		`<!doctype html><html><body style="margin:0;overflow:hidden"><div id="v" style="width:1280px;height:860px"></div>
<script type="module">
import { createViewer, preloadPdfium } from "/index.js";
const workerUrls = { raster: "/raster-worker.js", core: "/core-worker.js" };
const withTimeout = (promise, ms, label) => {
  let timer;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(label)), ms); }),
  ]);
};
window.__preload = () => preloadPdfium("/pdfium.wasm");
window.__runPdf = async ({ pdfUrl, mode, dark, interact }) => {
  const el = document.getElementById("v");
  el.innerHTML = "";
  let source = pdfUrl;
  if (mode === "ram") {
    const res = await fetch(pdfUrl, { cache: "no-store" });
    if (!res.ok) throw new Error("HTTP " + res.status + " fetching " + pdfUrl);
    source = await res.arrayBuffer();
  }
  const errors = [];
  const pageFailed = [];
  let loadTimings = null;
  let worstFrame = 0;
  let maxWorkerMB = 0;
  let maxTextureMB = 0;
  let paintedResolve;
  let paintedReject;
  const painted = new Promise((res, rej) => { paintedResolve = res; paintedReject = rej; });
  painted.catch(() => {});
  const t0 = performance.now();
  let viewer = null;
  let settled = false;
  const pendingViewer = createViewer(el, source, {
    wasmUrl: "/pdfium.wasm",
    workerUrls,
    rangeLoading: mode === "range",
    dark,
    onEvent: (e) => {
      if (e.type === "error") {
        errors.push({ code: e.code, phase: e.phase, message: e.message });
        if (e.phase === "engine-load" || e.phase === "document-load") paintedReject(new Error(e.code + ": " + e.message));
      }
      if (e.type === "page-failed") pageFailed.push({ page: e.page, code: e.code, phase: e.phase });
      if (e.type === "load") { loadTimings = e.timings; paintedResolve(); }
      if (e.type === "stats") {
        if (e.stats.worstFrameMs > worstFrame) worstFrame = e.stats.worstFrameMs;
        if (e.stats.workerMB > maxWorkerMB) maxWorkerMB = e.stats.workerMB;
        if (e.stats.textureMB > maxTextureMB) maxTextureMB = e.stats.textureMB;
      }
    },
  });
  pendingViewer.then((v) => { if (settled) v.destroy(); }, () => {});
  try {
    viewer = await withTimeout(pendingViewer, 30000, "createViewer timeout");
    viewer.loaded.catch((err) => paintedReject(err));
    await withTimeout(painted, 30000, "paint timeout");
    const hostFirstPaintMs = performance.now() - t0;
    const loaded = await withTimeout(viewer.loaded, 15000, "loaded timeout");
    let page0Chars = 0;
    let searchHits = 0;
    let pageTextError = null;
    let searchError = null;
    if (interact) {
      try { page0Chars = (await withTimeout(viewer.pageText(0), 10000, "pageText timeout")).length; }
      catch (err) { pageTextError = String(err?.message ?? err); }
      for (let i = 0; i < 15; i++) {
        el.dispatchEvent(new WheelEvent("wheel", { deltaY: 120, clientX: 640, clientY: 430, bubbles: true, cancelable: true }));
        await new Promise((r) => requestAnimationFrame(r));
      }
      viewer.zoomTo(2.0);
      await new Promise((r) => setTimeout(r, 250));
      viewer.setOptions({ dark: !dark });
      await new Promise((r) => setTimeout(r, 150));
      try { searchHits = (await withTimeout(viewer.search("the", 20), 10000, "search timeout")).length; }
      catch (err) { searchError = String(err?.message ?? err); }
    }
    return {
      hostFirstPaintMs: Number(hostFirstPaintMs.toFixed(1)),
      pages: loaded.info.pageCount,
      compositor: viewer.compositor,
      loadTimings,
      page0Chars,
      searchHits,
      ...(pageTextError ? { pageTextError } : {}),
      ...(searchError ? { searchError } : {}),
      worstFrameMs: Number(worstFrame.toFixed(1)),
      maxWorkerMB: Number(maxWorkerMB.toFixed(1)),
      maxTextureMB: Number(maxTextureMB.toFixed(1)),
      errors,
      pageFailed,
    };
  } finally {
    settled = true;
    viewer?.destroy();
    el.innerHTML = "";
  }
};
</script></body></html>`,
	);

	// Start existing bench/serve.mjs serving harness + dist + corpus PDFs over HTTP/2.
	server = spawn(process.execPath, [join(ENGINE_ROOT, "bench/serve.mjs"), harnessDir, String(PORT)], {
		env: { ...process.env, EXTRA_ROOTS: `${DIST_DIR},${CORPUS_DIR}`, ASSETS: "0" },
		stdio: ["ignore", "pipe", "pipe"],
	});
	let serverErr = "";
	server.stderr.on("data", (d) => {
		serverErr += String(d);
	});
	await new Promise((resolveReady, rejectReady) => {
		server.stdout.once("data", () => resolveReady());
		server.once("exit", (code) => rejectReady(new Error(`serve.mjs exited ${code}: ${serverErr.trim()}`)));
	});

	process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
	const base = `https://127.0.0.1:${PORT}`;
	const setNet = (mbit, rtt) => fetch(`${base}/__config?mbit=${mbit}&rtt=${rtt}`).then((r) => r.text());
	async function waitIdle(timeoutMs = 5000) {
		const deadline = Date.now() + timeoutMs;
		let lastActive = -1;
		while (Date.now() < deadline) {
			const res = await fetch(`${base}/__active`);
			if (!res.ok) throw new Error(`/__active returned HTTP ${res.status}`);
			lastActive = Number(await res.text());
			if (lastActive === 0) return;
			await new Promise((r) => setTimeout(r, 25));
		}
		throw new Error(`serve.mjs still had ${lastActive} active response(s) after ${timeoutMs}ms`);
	}

	outStream = createWriteStream(OUT_PATH);

	const gpuArgs = process.platform === "darwin" ? ["--enable-gpu", "--use-angle=metal", "--ignore-certificate-errors"] : ["--enable-gpu", "--ignore-certificate-errors"];
	browser = await chromium
		.launch({ channel: "chrome", headless: true, args: gpuArgs })
		.catch(() => chromium.launch({ headless: true, args: ["--enable-unsafe-swiftshader", "--use-angle=swiftshader", "--ignore-certificate-errors"] }));

	const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2, ignoreHTTPSErrors: true });
	let pageCrashed = false;
	const openFreshPage = async () => {
		const p = await ctx.newPage();
		pageCrashed = false;
		p.on("crash", () => {
			pageCrashed = true;
		});
		await setNet(0, 0);
		await p.goto(`${base}/harness.html`);
		await p.evaluate(() => window.__preload());
		return p;
	};
	let page = await openFreshPage();

	const modes = MODE === "both" ? ["ram", "range"] : [MODE];
	let nonce = 1;
	for (let i = 0; i < records.length; i++) {
		const rec = records[i];
		if (!rec.openOk || rec.encrypted) continue;
		for (const mode of modes) {
			await waitIdle();
			await setNet(mode === "range" ? MBIT : 0, mode === "range" ? RTT : 0);
			await fetch(`${base}/__reset`);
			let row;
			try {
				const r = await page.evaluate(
					(opts) => window.__runPdf(opts),
					{ pdfUrl: `/${rec.r2Key}?n=${nonce++}`, mode, dark: i % 4 === 0, interact: true },
				);
				row = {
					id: rec.id,
					sha256: rec.sha256,
					split: rec.split,
					bucket: rec.bucket,
					sizeBucket: rec.sizeBucket,
					xrefKind: rec.xrefKind,
					isScan: rec.isScan,
					hasOcrText: rec.hasOcrText,
					bytes: rec.bytes,
					mode,
					ok: r.errors.length === 0 && r.pageFailed.length === 0 && !r.pageTextError && !r.searchError,
					...r,
				};
				if (pageCrashed || page.isClosed() || /timeout/i.test(r.pageTextError ?? "") || /timeout/i.test(r.searchError ?? "")) {
					await page.close().catch(() => {});
					page = await openFreshPage();
				}
			} catch (err) {
				const msg = String(err?.message ?? err);
				row = {
					id: rec.id,
					sha256: rec.sha256,
					split: rec.split,
					bucket: rec.bucket,
					sizeBucket: rec.sizeBucket,
					xrefKind: rec.xrefKind,
					isScan: rec.isScan,
					hasOcrText: rec.hasOcrText,
					bytes: rec.bytes,
					mode,
					ok: false,
					fatal: msg,
				};
				// Recover from renderer crash, closed target, or timeout (closing the page drops any dangling workers/sockets before waitIdle).
				if (pageCrashed || page.isClosed() || /timeout|Page crashed|Target crashed|Target closed|Target page.*closed|Session closed/i.test(msg)) {
					await page.close().catch(() => {});
					page = await openFreshPage();
				}
			}
			results.push(row);
			outStream.write(`${JSON.stringify(row)}\n`);
			const fp = row.loadTimings?.firstPaintMs !== undefined ? `${row.loadTimings.firstPaintMs.toFixed(0)}ms` : (row.fatal ?? "err");
			const errCount = (row.errors?.length ?? (row.ok ? 0 : 1)) + (row.pageTextError ? 1 : 0) + (row.searchError ? 1 : 0);
			console.log(
				`[${i + 1}/${records.length}] ${mode.padEnd(5)} ${rec.bucket.padEnd(15)} ${rec.sizeBucket.padEnd(7)} ${String(rec.pages).padStart(4)}pg scan=${rec.isScan ? "Y" : "N"} ocr=${rec.hasOcrText ? "Y" : "N"}  ok=${row.ok ? "Y" : "N"}  fp=${fp}  worker=${row.maxWorkerMB ?? "-"}MB  err=${errCount}  pfail=${row.pageFailed?.length ?? 0}`,
			);
		}
	}
	await ctx.close();
} finally {
	if (outStream) await new Promise((r) => outStream.end(r));
	await browser?.close();
	server?.kill();
	rmSync(harnessDir, { recursive: true, force: true });
}

// Print stratified summary table.
console.log(`\n=== Corpus Benchmark Summary (${SPLIT}, mode=${MODE}, n=${results.length}) ===`);
const groups = new Map();
for (const r of results) {
	const k = `${r.mode} | ${r.sizeBucket}`;
	if (!groups.has(k)) groups.set(k, []);
	groups.get(k).push(r);
}
for (const [k, rows] of [...groups.entries()].sort()) {
	const okRows = rows.filter((r) => r.ok && r.loadTimings);
	const fp50 = percentile(okRows.map((r) => r.loadTimings.firstPaintMs), 0.5);
	const fp90 = percentile(okRows.map((r) => r.loadTimings.firstPaintMs), 0.9);
	const w90 = percentile(okRows.map((r) => r.maxWorkerMB), 0.9);
	console.log(`${k.padEnd(18)} n=${String(rows.length).padStart(3)} ok=${String(okRows.length).padStart(3)}  fp_p50=${fp50.toFixed(0).padStart(5)}ms  fp_p90=${fp90.toFixed(0).padStart(5)}ms  workerMB_p90=${w90.toFixed(0).padStart(4)}MB`);
}
const scanRows = results.filter((r) => r.isScan && r.ok && r.loadTimings);
if (scanRows.length) {
	console.log(
		`scanned/OCR slice  n=${String(scanRows.length).padStart(3)}  fp_p50=${percentile(scanRows.map((r) => r.loadTimings.firstPaintMs), 0.5).toFixed(0)}ms  fp_p90=${percentile(scanRows.map((r) => r.loadTimings.firstPaintMs), 0.9).toFixed(0)}ms  workerMB_p90=${percentile(scanRows.map((r) => r.maxWorkerMB), 0.9).toFixed(0)}MB`,
	);
}
console.log(`Saved full JSONL results -> ${OUT_PATH}`);

const failedCount = results.filter((r) => !r.ok).length;
if (results.length === 0 || (!ALLOW_FAIL && failedCount > 0)) {
	console.error(`Corpus run failed: ${failedCount}/${results.length} failed rows.`);
	process.exitCode = 1;
}
