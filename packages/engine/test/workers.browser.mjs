// Worker start failures in real browsers against dist/ (pnpm build first); BROWSERS=chromium,webkit,firefox.
import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { chromium, webkit, firefox } from "playwright-core";

const dist = new URL("../dist/", import.meta.url).pathname;
const root = await mkdtemp(join(tmpdir(), "lector-worker-start-"));
await mkdir(join(root, "assets"));
await mkdir(join(root, "app"));
for (const file of ["raster-worker.js", "core-worker.js", "pdfium.wasm", "pdfium.asm.js"]) await copyFile(join(dist, file), join(root, "assets", file));
for (const file of await readdir(dist)) if (file.endsWith(".js") && !file.includes("worker")) await copyFile(join(dist, file), join(root, "app", file));
const { PDFDocument, StandardFonts } = createRequire(import.meta.url)("pdf-lib");
const pdf = await PDFDocument.create();
const font = await pdf.embedFont(StandardFonts.Helvetica);
for (let i = 1; i <= 4; i++) pdf.addPage([612, 792]).drawText(`Worker start, page ${i}`, { x: 72, y: 700, size: 18, font });
const docBytes = await pdf.save();
await writeFile(join(root, "doc.pdf"), docBytes);
// stored cut off: a fresh download is the same bytes
await writeFile(join(root, "cut.pdf"), docBytes.subarray(0, Math.floor(docBytes.length * 0.6)));

await writeFile(
	join(root, "index.html"),
	`<!doctype html><body style="margin:0"><div id="v" style="width:800px;height:600px"></div><script type="module">
import { createViewer, disposeWarmWorkers, warmupWorkers } from "/app/index.js";
const q = new URLSearchParams(location.search);
const deadRaster = new Set((q.get("deadRaster") ?? "").split(",").filter(Boolean));
const loader = q.get("loader");
const classicLoader = (url) => URL.createObjectURL(new Blob(["importScripts(" + JSON.stringify(url) + ");"], { type: "text/javascript" }));
const moduleLoader = (url) => URL.createObjectURL(new Blob(["import(" + JSON.stringify(url) + ").catch(function (e) { setTimeout(function () { throw e; }); });"], { type: "text/javascript" }));
const types = [];
const spawned = [];
const createWorker = (url, name, options) => {
	types.push(options?.type);
	if (deadRaster.has(name)) url = new URL("/assets/missing-" + name + ".js", location.href);
	const w = loader
		? new Worker((options?.type === "classic" ? classicLoader : moduleLoader)(url.href), { name })
		: new Worker(url, { type: options?.type ?? "module", name });
	spawned.push({ name, worker: w });
	return w;
};
window.result = (async () => {
	const errors = [];
	const mode = q.get("mode");
	if (mode === "warm") {
		const workerUrls = { raster: "/assets/raster-worker.js", core: "/assets/core-worker.js" };
		warmupWorkers({ wasmUrl: "/assets/pdfium.wasm", workerUrls, createWorker });
		// Give the standby pair time to boot and pre-instantiate PDFium WASM.
		await new Promise((r) => setTimeout(r, 800));
		const afterWarmup = spawned.length;
		const bytes = new Uint8Array(await (await fetch("/doc.pdf")).arrayBuffer());
		const openOnce = async () => {
			let loadTimings = null;
			let spawnedAtLoad = -1;
			const painted = new Promise((resolve) => {
				const onEvent = (e) => {
					if (e.type === "error") errors.push(e.code + ": " + e.message);
					if (e.type === "load") {
						loadTimings = e.timings;
						spawnedAtLoad = spawned.length;
						resolve();
					}
				};
				createViewer(document.getElementById("v"), bytes, {
					wasmUrl: "/assets/pdfium.wasm",
					workerUrls,
					workers: 1,
					createWorker,
					onEvent,
				}).then((viewer) => {
					v = viewer;
				});
			});
			let v = null;
			await painted;
			const { info } = await v.loaded;
			const text = await v.pageText(0);
			v.destroy();
			return { pages: info.pageCount, text, loadTimings, spawnedAtLoad };
		};
		const first = await openOnce();
		const afterFirst = first.spawnedAtLoad;
		// Wait for automatic background replenishment after paint.
		await new Promise((r) => setTimeout(r, 900));
		const afterReplenish = spawned.length;
		const second = await openOnce();
		const afterSecond = second.spawnedAtLoad;
		disposeWarmWorkers();
		return { first, second, afterWarmup, afterFirst, afterReplenish, afterSecond, errors };
	}
	if (mode === "recycle") {
		const workerUrls = { raster: "/assets/raster-worker.js", core: "/assets/core-worker.js" };
		const bytes = new Uint8Array(await (await fetch("/doc.pdf")).arrayBuffer());
		const openOnce = async (initialCamera) => {
			let loadTimings = null;
			let spawnedAtLoad = -1;
			let v = null;
			const painted = new Promise((resolve) => {
				createViewer(document.getElementById("v"), bytes, {
					wasmUrl: "/assets/pdfium.wasm",
					workerUrls,
					workers: 1,
					createWorker,
					...(initialCamera ? { initialCamera } : {}),
					onEvent: (e) => {
						if (e.type === "error") errors.push(e.code + ": " + e.message);
						if (e.type === "load") {
							loadTimings = e.timings;
							spawnedAtLoad = spawned.length;
							resolve();
						}
					},
				}).then((viewer) => {
					v = viewer;
				});
			});
			await painted;
			const { info } = await v.loaded;
			const text = await v.pageText(info.pageCount - 1);
			v.destroy();
			return { pages: info.pageCount, text, loadTimings, spawnedAtLoad };
		};
		const first = await openOnce(null);
		// Immediate back-to-back switch (same tick after destroy, no warmupWorkers called) + resumed initialCamera!
		const second = await openOnce({ x: -306, y: 12 + 2 * 804, zoom: 1.2 });
		// Rapid open/destroy cancellation followed by a clean third open.
		const rapid = await createViewer(document.getElementById("v"), bytes, { wasmUrl: "/assets/pdfium.wasm", workerUrls, workers: 1, createWorker });
		rapid.destroy();
		const third = await openOnce(null);
		disposeWarmWorkers();
		return { first, second, third, errors };
	}
	if (mode === "highzoom") {
		const el = document.getElementById("v");
		el.style.width = "600px";
		el.style.height = "240px";
		let paintedPage = null;
		let loadFired = false;
		const viewPages = [];
		const v = await createViewer(el, "/doc.pdf", {
			wasmUrl: "/assets/pdfium.wasm",
			workerUrls: { raster: "/assets/raster-worker.js", core: "/assets/core-worker.js" },
			workers: 2,
			initialPage: 3,
			initialZoom: 24,
			onEvent: (e) => {
				if (e.type === "error") errors.push(e.code + ": " + e.message);
				if (e.type === "painted") paintedPage = e.page;
				if (e.type === "load") loadFired = true;
				if (e.type === "view") viewPages.push(e.page);
			},
		});
		const { info } = await v.loaded;
		const deadline = performance.now() + 5000;
		while ((!loadFired || paintedPage === null) && performance.now() < deadline) await new Promise((r) => setTimeout(r, 15));
		v.destroy();
		return { pages: info.pageCount, paintedPage, loadFired, viewPages, errors };
	}
	if (mode === "warm-fail") {
		const workerUrls = { raster: "/assets/raster-worker.js", core: "/assets/core-worker.js" };
		warmupWorkers({ wasmUrl: "/assets/pdfium.wasm", workerUrls, createWorker });
		await new Promise((r) => setTimeout(r, 300));
		const v = await createViewer(document.getElementById("v"), "/doc.pdf", {
			wasmUrl: "/assets/pdfium.wasm",
			workerUrls,
			workers: 1,
			createWorker,
			onEvent: (e) => e.type === "error" && errors.push(e.code + ": " + e.message),
		});
		const { info } = await v.loaded;
		const text = await v.pageText(0);
		v.destroy();
		disposeWarmWorkers();
		return { pages: info.pageCount, text, errors };
	}
	// bytes the host downloaded that stop short of the file, as a dropped or short cached download leaves them
	const cut = Number(q.get("cut") ?? 0);
	let source = "/doc.pdf";
	if (cut) {
		const bytes = new Uint8Array(await (await fetch(q.get("src") ?? "/doc.pdf")).arrayBuffer());
		source = bytes.slice(0, Math.floor(bytes.length * cut));
	}
	const v = await createViewer(document.getElementById("v"), source, {
		sourceUrl: q.get("sourceUrl") ?? undefined,
		wasmUrl: "/assets/pdfium.wasm",
		pdfiumJsUrl: "/assets/pdfium.asm.js",
		workerUrls: { raster: "/assets/raster-worker.js", core: "/assets/core-worker.js" },
		workers: Number(q.get("workers") ?? 2),
		createWorker: q.get("factory") === "0" ? undefined : createWorker,
		onEvent: (e) => e.type === "error" && errors.push(e.code + ": " + e.message),
	});
	const { info } = await v.loaded;
	window.stray?.();
	const text = await v.pageText(info.pageCount - 1);
	const offscreen = v.offscreen;
	v.destroy();
	return { pages: info.pageCount, text, offscreen, errors, types };
})().catch((e) => ({ failed: String((e && e.message) || e), code: e && e.code }));
</script>`,
);

const mime = { ".html": "text/html", ".js": "text/javascript", ".wasm": "application/wasm", ".pdf": "application/pdf" };
let requested = [];
/** path -> how many more requests to drop (Infinity: always) */
let drop = new Map();
const server = createServer(async (req, res) => {
	const url = new URL(req.url, "http://x");
	const path = url.pathname.replace(/^\/+/, "") || "index.html";
	requested.push(path + url.search);
	const left = drop.get(path) ?? 0;
	if (left > 0) {
		drop.set(path, left - 1);
		// an error status: a reset socket is retried by the browser itself
		res.writeHead(503).end();
		return;
	}
	try {
		const body = await readFile(join(root, path));
		res.writeHead(200, { "content-type": mime[extname(path)] ?? "application/octet-stream" });
		res.end(body);
	} catch {
		res.writeHead(404).end();
	}
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}/`;

// Firefox before 114 and some managed Chrome builds: `type: "module"` is refused, the option is never read by the probe.
const noModuleWorkers = () => {
	const Native = Worker;
	globalThis.Worker = class extends Native {
		constructor(url, options = {}) {
			const d = Object.getOwnPropertyDescriptor(options, "type");
			if (d && "value" in d && d.value === "module") throw new TypeError("Module scripts are not supported on DedicatedWorker yet.");
			super(url, { name: options.name });
		}
	};
};

// Safari's Lockdown Mode and JIT-less policies: no WebAssembly at all.
const noWebAssembly = () => {
	delete globalThis.WebAssembly;
};

// What some extensions do: wrap Worker and post their own non-object messages to every worker.
const strayMessages = () => {
	const Native = Worker;
	const workers = [];
	const stray = (w) => {
		for (const m of [null, undefined, 0, "ping", true]) w.postMessage(m);
	};
	window.stray = () => workers.forEach(stray);
	globalThis.Worker = class extends Native {
		constructor(url, options) {
			super(url, options);
			workers.push(this);
			stray(this);
		}
	};
	const nativePost = MessagePort.prototype.postMessage;
	MessagePort.prototype.postMessage = function (...args) {
		nativePost.call(this, null);
		return nativePost.apply(this, args);
	};
};

const cases = [
	{
		name: "a dropped worker fetch is retried from a fresh URL",
		query: "workers=1",
		drop: { "assets/raster-worker.js": 2, "assets/core-worker.js": 1 },
		check: (r) => {
			assert.equal(r.pages, 4);
			assert.deepEqual(r.errors, []);
			const raster = requested.filter((p) => p.startsWith("assets/raster-worker.js"));
			// after the first paint, a standby worker for the next viewer asks for the original URL
			assert.equal(raster.length, 4, raster.join(", "));
			assert.equal(raster[3], "assets/raster-worker.js");
			assert.match(raster[1], /lector-retry=1-/);
			assert.match(raster[2], /lector-retry=2-/);
		},
	},
	{
		name: "a raster worker that never loads leaves the others to open the document",
		query: "workers=3&deadRaster=lector-raster-0",
		check: (r) => {
			assert.equal(r.pages, 4);
			assert.match(r.text, /page 4/);
			assert.deepEqual(r.errors, []);
		},
	},
	{
		name: "no raster worker loads: the document fails with `worker`",
		query: "workers=2&deadRaster=lector-raster-0,lector-raster-1",
		check: (r) => {
			assert.equal(r.code, "worker", JSON.stringify(r));
			assert.equal(requested.filter((p) => p.startsWith("assets/missing-lector-raster-0")).length, 3);
		},
	},
	{
		name: "the compositor worker never loads: it composites on the main thread",
		query: "workers=2",
		drop: { "assets/core-worker.js": Infinity },
		check: (r, { offscreenCapable }) => {
			assert.equal(r.pages, 4, JSON.stringify(r));
			assert.match(r.text, /page 4/);
			assert.deepEqual(r.errors, []);
			assert.equal(r.offscreen, false);
			if (offscreenCapable) assert.equal(requested.filter((p) => p.startsWith("assets/core-worker.js")).length, 3);
		},
	},
	{
		name: "without module workers the engine starts classic workers (direct URLs)",
		query: "workers=2&factory=0",
		init: noModuleWorkers,
		check: (r) => {
			assert.equal(r.pages, 4, JSON.stringify(r));
			assert.match(r.text, /page 4/);
			assert.deepEqual(r.errors, []);
		},
	},
	{
		name: "without module workers a host factory gets type classic (importScripts loader)",
		query: "workers=2&loader=1",
		init: noModuleWorkers,
		check: (r) => {
			assert.equal(r.pages, 4, JSON.stringify(r));
			assert.deepEqual(r.errors, []);
			assert.ok(r.types.length >= 2 && r.types.every((t) => t === "classic"), r.types.join());
		},
	},
	{
		name: "non-object messages from an extension do not fail a worker",
		query: "workers=2&factory=0",
		init: strayMessages,
		check: (r) => {
			assert.equal(r.pages, 4, JSON.stringify(r));
			assert.match(r.text, /page 4/);
			assert.deepEqual(r.errors, []);
		},
	},
	{
		name: "without WebAssembly PDFium runs as JS on one worker",
		query: "workers=2&factory=0",
		init: noWebAssembly,
		check: (r) => {
			assert.equal(r.pages, 4, JSON.stringify(r));
			assert.match(r.text, /page 4/);
			assert.deepEqual(r.errors, []);
			assert.equal(requested.filter((p) => p === "assets/pdfium.asm.js").length, 1, requested.join(", "));
			assert.ok(!requested.includes("assets/pdfium.wasm"), requested.join(", "));
		},
	},
	{
		name: "bytes that stop short of the file open from one fresh download of sourceUrl",
		query: "workers=3&factory=0&cut=0.6&sourceUrl=/doc.pdf",
		check: (r) => {
			assert.equal(r.pages, 4, JSON.stringify(r));
			assert.match(r.text, /page 4/);
			assert.deepEqual(r.errors, []);
			// the host's download, then exactly one more from the first lane
			assert.equal(requested.filter((p) => p === "doc.pdf").length, 2, requested.join(", "));
		},
	},
	{
		name: "cut-off bytes without sourceUrl still fail with parse",
		query: "workers=2&factory=0&cut=0.6",
		check: (r) => {
			assert.equal(r.code, "parse", JSON.stringify(r));
			assert.equal(requested.filter((p) => p === "doc.pdf").length, 1, requested.join(", "));
		},
	},
	{
		name: "a file stored cut off is downloaded once more, then fails with parse",
		query: "workers=2&factory=0&cut=1&src=/cut.pdf&sourceUrl=/cut.pdf",
		check: (r) => {
			assert.equal(r.code, "parse", JSON.stringify(r));
			assert.equal(requested.filter((p) => p === "cut.pdf").length, 2, requested.join(", "));
		},
	},
	{
		name: "module workers through a blob loader still work",
		query: "workers=2&loader=1",
		check: (r) => {
			assert.equal(r.pages, 4, JSON.stringify(r));
			assert.deepEqual(r.errors, []);
			assert.ok(r.types.every((t) => t === "module"), r.types.join());
		},
	},
	{
		name: "warm standby workers cut boot to ~0ms and auto-replenish for the next viewer",
		query: "mode=warm",
		check: (r) => {
			assert.equal(r.first.pages, 4, JSON.stringify(r));
			assert.equal(r.second.pages, 4, JSON.stringify(r));
			assert.match(r.first.text, /page 1/);
			assert.match(r.second.text, /page 1/);
			assert.deepEqual(r.errors, []);
			// First viewer claimed the warmed standby pair without spawning extra workers.
			assert.equal(r.afterFirst, r.afterWarmup, JSON.stringify(r));
			assert.ok(r.first.loadTimings.workerBootMs >= 0 && r.first.loadTimings.workerBootMs < 20, JSON.stringify(r.first.loadTimings));
			assert.ok(r.first.loadTimings.wasmMs >= 0 && r.first.loadTimings.wasmMs < 20, JSON.stringify(r.first.loadTimings));
			// Background replenishment spawned a fresh standby pair, claimed by the second viewer.
			assert.ok(r.afterReplenish > r.afterFirst, JSON.stringify(r));
			assert.equal(r.afterSecond, r.afterReplenish, JSON.stringify(r));
			assert.ok(r.second.loadTimings.workerBootMs >= 0 && r.second.loadTimings.workerBootMs < 20, JSON.stringify(r.second.loadTimings));
			assert.ok(r.second.loadTimings.wasmMs >= 0 && r.second.loadTimings.wasmMs < 20, JSON.stringify(r.second.loadTimings));
		},
	},
	{
		name: "switching PDFs without warmupWorkers recycles clean raster and core workers with ~0ms boot and survives rapid destroy/reopen",
		query: "mode=recycle",
		check: (r) => {
			assert.equal(r.first.pages, 4, JSON.stringify(r));
			assert.equal(r.second.pages, 4, JSON.stringify(r));
			assert.equal(r.third.pages, 4, JSON.stringify(r));
			assert.match(r.second.text, /page 4/);
			assert.match(r.third.text, /page 4/);
			assert.deepEqual(r.errors, []);
			// The second viewer opened on waiting workers: nothing was spawned but the one standby pair the first paint asked for.
			assert.ok(r.second.spawnedAtLoad <= r.first.spawnedAtLoad + 2, JSON.stringify(r));
			assert.ok(r.second.loadTimings.workerBootMs >= 0 && r.second.loadTimings.workerBootMs < 20, JSON.stringify(r.second.loadTimings));
			assert.ok(r.second.loadTimings.wasmMs >= 0 && r.second.loadTimings.wasmMs < 15, JSON.stringify(r.second.loadTimings));
		},
	},
	{
		name: "failed standby workers are discarded silently and createViewer falls back to cold spawn",
		query: "mode=warm-fail",
		drop: { "assets/raster-worker.js": 1, "assets/core-worker.js": 1 },
		check: (r) => {
			assert.equal(r.pages, 4, JSON.stringify(r));
			assert.match(r.text, /page 1/);
			assert.deepEqual(r.errors, []);
		},
	},
	{
		name: "resumed initialPage at max zoom in a short viewport paints the requested page without stalling",
		query: "mode=highzoom",
		check: (r) => {
			assert.equal(r.pages, 4, JSON.stringify(r));
			assert.equal(r.paintedPage, 3, JSON.stringify(r));
			assert.equal(r.loadFired, true, JSON.stringify(r));
			assert.equal(r.viewPages.includes(0), false, JSON.stringify(r));
			assert.deepEqual(r.errors, []);
		},
	},
];

const launchers = { chromium, webkit, firefox };
const names = (process.env.BROWSERS ?? "chromium,webkit").split(",");
let failed = 0;
try {
	for (const name of names) {
		const browser = await launchers[name]
			.launch({ headless: true, args: name === "chromium" ? ["--enable-unsafe-swiftshader", "--use-angle=swiftshader"] : [] })
			.catch((err) => (name === "chromium" ? chromium.launch({ channel: "chrome", headless: true }) : Promise.reject(err)));
		try {
			for (const c of cases) {
				const page = await browser.newPage();
				if (c.init) await page.addInitScript(c.init);
				requested = [];
				drop = new Map(Object.entries(c.drop ?? {}));
				const t0 = Date.now();
				try {
					await page.goto(`${base}?${c.query}`);
					const r = await page.waitForFunction(() => window.result, null, { timeout: 30000 }).then((h) => h.jsonValue());
					const offscreenCapable = await page.evaluate(() => typeof OffscreenCanvas !== "undefined" && typeof HTMLCanvasElement.prototype.transferControlToOffscreen === "function");
					c.check(r, { offscreenCapable });
					console.info(`ok   ${name}: ${c.name} (${Date.now() - t0} ms)`);
				} catch (err) {
					failed++;
					console.error(`FAIL ${name}: ${c.name}\n     ${String(err?.message ?? err).split("\n").join("\n     ")}`);
				} finally {
					await page.close();
				}
			}
		} finally {
			await browser.close();
		}
	}
} finally {
	server.close();
	await rm(root, { recursive: true, force: true });
}
if (failed) process.exit(1);
