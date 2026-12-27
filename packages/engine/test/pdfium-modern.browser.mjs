// Real-browser verification of pdfium-modern.wasm + lazy CJK/font asset loading
// against dist/ (pnpm build first); BROWSERS=chromium,webkit.
import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { chromium, webkit } from "playwright-core";

function buildCjkAndLazyFontPdf() {
	const objects = [
		"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj",
		"2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj",
		"3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R /F2 6 0 R /F3 8 0 R /F4 10 0 R /F5 12 0 R /F6 13 0 R >> >> /Contents 14 0 R >>\nendobj",
		"4 0 obj\n<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /GB-EUC-H /DescendantFonts [5 0 R] >>\nendobj",
		"5 0 obj\n<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 4 >> /DW 1000 >>\nendobj",
		"6 0 obj\n<< /Type /Font /Subtype /Type0 /BaseFont /MSung-Light /Encoding /UniCNS-UCS2-H /DescendantFonts [7 0 R] >>\nendobj",
		"7 0 obj\n<< /Type /Font /Subtype /CIDFontType0 /BaseFont /MSung-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (CNS1) /Supplement 4 >> /DW 1000 >>\nendobj",
		"8 0 obj\n<< /Type /Font /Subtype /Type0 /BaseFont /HeiseiMin-W3 /Encoding /UniJIS-UCS2-H /DescendantFonts [9 0 R] >>\nendobj",
		"9 0 obj\n<< /Type /Font /Subtype /CIDFontType0 /BaseFont /HeiseiMin-W3 /CIDSystemInfo << /Registry (Adobe) /Ordering (Japan1) /Supplement 4 >> /DW 1000 >>\nendobj",
		"10 0 obj\n<< /Type /Font /Subtype /Type0 /BaseFont /HYSMyeongJo-Medium /Encoding /UniKS-UCS2-H /DescendantFonts [11 0 R] >>\nendobj",
		"11 0 obj\n<< /Type /Font /Subtype /CIDFontType0 /BaseFont /HYSMyeongJo-Medium /CIDSystemInfo << /Registry (Adobe) /Ordering (Korea1) /Supplement 2 >> /DW 1000 >>\nendobj",
		"12 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /ZapfDingbats >>\nendobj",
		"13 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Times-Bold >>\nendobj",
	];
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

const dist = new URL("../dist/", import.meta.url).pathname;
const root = await mkdtemp(join(tmpdir(), "lector-pdfium-modern-browser-"));
try {
	await mkdir(join(root, "assets", "pdfium-assets"), { recursive: true });
	await mkdir(join(root, "app"), { recursive: true });
	for (const file of ["raster-worker.js", "core-worker.js", "pdfium.wasm", "pdfium-modern.wasm"]) {
		await copyFile(join(dist, file), join(root, "assets", file));
	}
	for (const file of await readdir(join(dist, "pdfium-assets"))) {
		await copyFile(join(dist, "pdfium-assets", file), join(root, "assets", "pdfium-assets", file));
	}
	for (const file of await readdir(dist)) {
		if (file.endsWith(".js") && !file.includes("worker")) await copyFile(join(dist, file), join(root, "app", file));
	}

	const { PDFDocument, StandardFonts } = createRequire(import.meta.url)("pdf-lib");
	const latinPdf = await PDFDocument.create();
	const helv = await latinPdf.embedFont(StandardFonts.Helvetica);
	latinPdf.addPage([612, 792]).drawText("Modern WASM Latin zero-lazy check", { x: 72, y: 700, size: 18, font: helv });
	await writeFile(join(root, "latin.pdf"), await latinPdf.save());
	await writeFile(join(root, "cjk.pdf"), buildCjkAndLazyFontPdf());

	await writeFile(
		join(root, "index.html"),
		`<!doctype html><body style="margin:0"><div id="v" style="width:800px;height:600px"></div><script type="module">
import { createViewer, disposeWarmWorkers, getEngineSupport, warmupWorkers } from "/app/index.js";
window.runCheck = async (mode) => {
	const support = getEngineSupport();
	const errors = [];
	const workerUrls = { raster: "/assets/raster-worker.js", core: "/assets/core-worker.js" };
	const pdfiumAssets = mode === "default"
		? undefined
		: mode === "map"
		? {
			"cmap-gb1": "/assets/pdfium-assets/cmap-gb1.bin",
			"cmap-cns1": "/assets/pdfium-assets/cmap-cns1.bin",
			"cmap-japan1": "/assets/pdfium-assets/cmap-japan1.bin",
			"cmap-korea1": "/assets/pdfium-assets/cmap-korea1.bin",
			"font-9": "/assets/pdfium-assets/font-9.bin",
			"font-13": "/assets/pdfium-assets/font-13.bin",
		}
		: "/assets/pdfium-assets/";
	if (mode === "warm") {
		warmupWorkers({ wasmUrl: "/assets/pdfium.wasm", modernWasmUrl: "/assets/pdfium-modern.wasm", pdfiumAssets, workerUrls });
		await new Promise((r) => setTimeout(r, 400));
	}
	const src = mode === "latin" ? "/latin.pdf" : "/cjk.pdf";
	let painted = false;
	let loadTimings = null;
	let v;
	const ready = new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("timed out waiting for load; errors=" + JSON.stringify(errors))), 15000);
		createViewer(document.getElementById("v"), src, {
			wasmUrl: "/assets/pdfium.wasm",
			modernWasmUrl: "/assets/pdfium-modern.wasm",
			...(pdfiumAssets !== undefined ? { pdfiumAssets } : {}),
			...(mode === "cache404" || mode === "cacheOk" ? { tileCache: { key: "cjk-recovery" } } : {}),
			workerUrls,
			workers: 1,
			onEvent: (e) => {
				if (e.type === "error") errors.push(e.code + ": " + e.message);
				if (e.type === "load") {
					painted = true;
					loadTimings = e.timings;
					clearTimeout(timer);
					resolve();
				}
			},
		}).then((viewer) => {
			v = viewer;
		}, (err) => {
			clearTimeout(timer);
			reject(err);
		});
	});
	await ready;
	while (!v) await new Promise((r) => setTimeout(r, 10));
	const { info } = await v.loaded;
	const text = await v.pageText(0);
	const thumb = await v.thumbnail(0, 300);
	const thumbSize = thumb ? [thumb.width, thumb.height] : null;
	thumb?.close();
	v.destroy();
	if (mode === "warm") disposeWarmWorkers();
	return { modernWasm: support.modernWasm, painted, pages: info.pageCount, text, thumbSize, tileCacheHits: loadTimings?.tileCacheHits ?? 0, errors };
};
window.runStalledAssetDestroyCheck = async () => {
	const workerUrls = { raster: "/assets/raster-worker.js", core: "/assets/core-worker.js" };
	const pdfBytes = await (await fetch("/cjk.pdf")).arrayBuffer();
	const latinBytes = await (await fetch("/latin.pdf")).arrayBuffer();
	const v1 = await createViewer(document.getElementById("v"), pdfBytes, {
		wasmUrl: "/assets/pdfium.wasm",
		modernWasmUrl: "/assets/pdfium-modern.wasm",
		workerUrls,
		workers: 1,
	});
	// Wait for the server to confirm the worker entered its stalled sync lazy-asset XHR.
	await fetch("/wait-stall-hit");
	v1.destroy();

	const t0 = performance.now();
	let painted = false;
	const errors = [];
	const v2 = await new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("second viewer stalled behind parked worker; errors=" + JSON.stringify(errors))), 5000);
		let inst;
		createViewer(document.getElementById("v"), latinBytes, {
			wasmUrl: "/assets/pdfium.wasm",
			modernWasmUrl: "/assets/pdfium-modern.wasm",
			workerUrls,
			workers: 1,
			onEvent: (e) => {
				if (e.type === "error") errors.push(e.code + ": " + e.message);
				if (e.type === "load") {
					painted = true;
					clearTimeout(timer);
					const done = () => (inst ? resolve(inst) : setTimeout(done, 5));
					done();
				}
			},
		}).then((v) => {
			inst = v;
		}, (err) => {
			clearTimeout(timer);
			reject(err);
		});
	});
	const elapsedMs = Math.round(performance.now() - t0);
	const text = await v2.pageText(0);
	v2.destroy();
	disposeWarmWorkers();
	return { painted, elapsedMs, text, errors };
};
</script>`,
	);

	const types = {
		".html": "text/html",
		".js": "text/javascript",
		".wasm": "application/wasm",
		".pdf": "application/pdf",
		".bin": "application/octet-stream",
	};
	let requested = [];
	let assetFault = null;
	let stallWaiters = [];
	let stalledResponses = [];
	let stallHit = false;
	const server = createServer(async (req, res) => {
		const p = new URL(req.url, "http://x").pathname.replace(/^\/+/, "");
		if (p === "favicon.ico") {
			res.writeHead(204).end();
			return;
		}
		if (p === "wait-stall-hit") {
			if (stallHit) {
				res.writeHead(200).end("ok");
			} else {
				stallWaiters.push(res);
			}
			return;
		}
		requested.push(p);
		if (assetFault === "stall" && p.endsWith(".bin")) {
			stallHit = true;
			for (const w of stallWaiters.splice(0)) w.writeHead(200).end("ok");
			stalledResponses.push(res);
			return;
		}
		if (assetFault === "404" && p.endsWith(".bin")) {
			res.writeHead(404).end();
			return;
		}
		try {
			const file = p || "index.html";
			let body = await readFile(join(root, file));
			if (assetFault === "corrupt" && p.endsWith("font-9.bin")) {
				// Valid CFF 01 00 04 header, truncated mid-stream
				body = body.subarray(0, Math.floor(body.length / 2));
			} else if (assetFault === "corrupt" && p.endsWith("cmap-gb1.bin")) {
				// Valid length, zeroed header counts
				body = Buffer.from(body);
				body.fill(0, 0, 8);
			}
			res.writeHead(200, { "content-type": types[extname(file)] ?? "application/octet-stream" });
			res.end(body);
		} catch {
			res.writeHead(404).end();
		}
	});
	await new Promise((r) => server.listen(0, "127.0.0.1", r));
	const url = `http://127.0.0.1:${server.address().port}/`;

	const browsers = (process.env.BROWSERS ?? "chromium,webkit").split(",").filter(Boolean);
	const launchers = {
		chromium: () =>
			chromium
				.launch({ channel: "chrome", headless: true })
				.catch(() => chromium.launch({ headless: true, args: ["--enable-unsafe-swiftshader", "--use-angle=swiftshader"] })),
		webkit: () => webkit.launch({ headless: true }),
	};

	for (const name of browsers) {
		const browser = await launchers[name]();
		try {
			const page = await browser.newPage();
			page.on("pageerror", (err) => console.error(`[${name} pageerror]`, err));
			page.on("console", (msg) => {
				if (msg.type() === "error") console.error(`[${name} console.error]`, msg.text());
			});
			await page.goto(url);

			// 1. Latin PDF: modern wasm used, zero legacy wasm, zero lazy assets
			requested = [];
			const latin = await page.evaluate(() => window.runCheck("latin"));
			assert.equal(latin.modernWasm, true, `${name}: supportsModernWasm should be true`);
			assert.equal(latin.painted, true, `${name}: latin painted`);
			assert.equal(latin.pages, 1);
			assert.match(latin.text, /Modern WASM Latin zero-lazy check/);
			assert.deepEqual(latin.errors, [], `${name}: latin errors`);
			assert.ok(requested.includes("assets/pdfium-modern.wasm"), `${name}: should fetch pdfium-modern.wasm`);
			assert.ok(!requested.includes("assets/pdfium.wasm"), `${name}: should not fetch legacy pdfium.wasm`);
			assert.deepEqual(
				requested.filter((p) => p.endsWith(".bin")),
				[],
				`${name}: Latin PDF should trigger zero lazy asset requests`,
			);

			// 2. CJK + lazy font PDF with directory URL
			requested = [];
			const cjk = await page.evaluate(() => window.runCheck("cjk"));
			assert.equal(cjk.painted, true, `${name}: cjk painted`);
			assert.match(cjk.text, /中文/);
			assert.match(cjk.text, /繁體/);
			assert.match(cjk.text, /日本語/);
			assert.match(cjk.text, /한국어/);
			assert.match(cjk.text, /Bold Heading/);
			assert.ok(cjk.thumbSize && cjk.thumbSize[0] > 0 && cjk.thumbSize[1] > 0);
			assert.deepEqual(cjk.errors, [], `${name}: cjk errors`);
			for (const asset of ["cmap-gb1.bin", "cmap-cns1.bin", "cmap-japan1.bin", "cmap-korea1.bin", "font-9.bin", "font-13.bin"]) {
				assert.ok(requested.includes(`assets/pdfium-assets/${asset}`), `${name}: expected lazy fetch ${asset}, got ${requested.filter((r) => r.endsWith(".bin")).join(", ")}`);
			}

			// 3. Omitted pdfiumAssets defaults to sibling /assets/pdfium-assets/
			requested = [];
			const defRes = await page.evaluate(() => window.runCheck("default"));
			assert.equal(defRes.painted, true, `${name}: default assets painted`);
			assert.match(defRes.text, /中文/);
			assert.match(defRes.text, /日本語/);
			assert.deepEqual(defRes.errors, [], `${name}: default assets errors`);

			// 4. Temporary 404 or corrupted 200-OK asset (truncated font-9 / zero-header cmap-gb1) ->
			//    destroy/recycle -> restored 200 recovers cleanly without poisoning worker or TileCache.
			for (const faultMode of ["404", "corrupt"]) {
				const recoveryPage = await browser.newPage();
				recoveryPage.on("pageerror", (err) => console.error(`[${name} pageerror]`, err));
				await recoveryPage.goto(url);
				assetFault = faultMode;
				const degradedRes = await recoveryPage.evaluate(() => window.runCheck("cache404"));
				assert.equal(degradedRes.painted, true, `${name}: degraded ${faultMode} painted`);
				assert.doesNotMatch(degradedRes.text, /中文/, `${name}: ${faultMode} should degrade Chinese text`);
				assetFault = null;
				const recoveredRes = await recoveryPage.evaluate(() => window.runCheck("cacheOk"));
				assert.equal(recoveredRes.painted, true, `${name}: recovered after ${faultMode} painted`);
				assert.equal(recoveredRes.tileCacheHits, 0, `${name}: degraded ${faultMode} render must not poison persistent tileCache`);
				assert.match(recoveredRes.text, /中文/, `${name}: recovered after ${faultMode} should restore Chinese`);
				assert.match(recoveredRes.text, /Bold Heading/, `${name}: recovered after ${faultMode} should restore Times-Bold`);
				assert.match(recoveredRes.text, /한국어/);
				assert.deepEqual(recoveredRes.errors, [], `${name}: recovered ${faultMode} errors`);
				await recoveryPage.close();
			}

			// 5. CJK PDF with explicit Record<string, string> map + warmupWorkers
			const mapRes = await page.evaluate(() => window.runCheck("map"));
			assert.equal(mapRes.painted, true, `${name}: map painted`);
			assert.match(mapRes.text, /日本語/);
			assert.deepEqual(mapRes.errors, [], `${name}: map errors`);

			const warmRes = await page.evaluate(() => window.runCheck("warm"));
			assert.equal(warmRes.painted, true, `${name}: warm painted`);
			assert.match(warmRes.text, /한국어/);
			assert.deepEqual(warmRes.errors, [], `${name}: warm errors`);

			// 6. Destroying a blob viewer while a worker is blocked in a stalled sync lazy-asset XHR
			//    must terminate that worker (never park it) so the next viewer paints immediately.
			const stallPage = await browser.newPage();
			stallPage.on("pageerror", (err) => console.error(`[${name} pageerror]`, err));
			await stallPage.goto(url);
			assetFault = "stall";
			stallHit = false;
			try {
				const stallRes = await stallPage.evaluate(() => window.runStalledAssetDestroyCheck());
				assert.equal(stallRes.painted, true, `${name}: viewer after stalled-asset destroy must paint`);
				assert.match(stallRes.text, /Modern WASM Latin zero-lazy check/);
				assert.deepEqual(stallRes.errors, [], `${name}: stalled-asset recovery errors`);
			} finally {
				assetFault = null;
				for (const r of stalledResponses.splice(0)) r.destroy();
				await stallPage.close();
			}

			console.info(`pdfium-modern browser OK [${name}]: latin (0 lazy), cjk (6 lazy), default-dir, 404-recovery+tileCache, map, warmup, stalled-asset-destroy`);
		} finally {
			await browser.close();
		}
	}
	server.close();
} finally {
	await rm(root, { recursive: true, force: true });
}
