// Dark-mode photo flip on the WebGL2 path: counts the frames that draw a page's tiles before its photo boxes are
// known (photos show tone-mapped, then flip to their original colours once the boxes land).
// Usage: node bench/dark-flip.mjs [url]   (vite demo on :5199; FILE=/x.pdf PAGE=2 WORKERS=1,2 RUNS=10 ZOOM=fit-page COMP=webgl2 DARK=1)
// Reports per worker count: dark frames and ms between the page's first drawn frame and its boxes, plus first paint.
import { chromium } from "playwright-core";

const exe = process.env.CHROME ?? `${process.env.HOME}/.cache/ms-playwright/chromium-1243/chrome-linux64/chrome`;
const url = process.argv[2] ?? "http://127.0.0.1:5199/";
const file = process.env.FILE ?? "/paper.pdf";
const target = Number(process.env.PAGE ?? 2);
const runs = Number(process.env.RUNS ?? 10);
const workerCounts = (process.env.WORKERS ?? "1,2").split(",").map(Number);
const args = ["--ignore-gpu-blocklist", "--enable-unsafe-swiftshader", "--use-angle=swiftshader", "--enable-gpu-rasterization"];

/** Wraps the core's frame() as soon as the demo publishes it, before its first frame. */
const probe = (page) => {
	const log = [];
	globalThis.__flipLog = log;
	let core;
	Object.defineProperty(globalThis, "__core", {
		configurable: true,
		get: () => core,
		set: (c) => {
			core = c;
			if (!c) return;
			const frame = c.frame.bind(c);
			c.frame = (now) => {
				const id = c.frameId;
				frame(now);
				if (c.frameId === id) return;
				let drew = false;
				for (const t of c.tilesByPage.get(page) ?? []) if (t.tex) drew = true;
				if (drew) log.push({ t: performance.now(), loaded: c.imagesLoaded.has(page), boxes: (c.images.get(page)?.length ?? 0) / 4 });
			};
		},
	});
};

const median = (a) => {
	const s = [...a].sort((x, y) => x - y);
	return s.length ? s[Math.floor((s.length - 1) / 2)] : NaN;
};
const p95 = (a) => {
	const s = [...a].sort((x, y) => x - y);
	return s.length ? s[Math.min(s.length - 1, Math.ceil(s.length * 0.95) - 1)] : NaN;
};

const browser = await chromium.launch({ executablePath: exe, headless: true, args });
const out = [];
for (const workers of workerCounts) {
	const rows = [];
	for (let i = 0; i < runs; i++) {
		const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
		const page = await ctx.newPage();
		await page.addInitScript(probe, target);
		await page.goto(`${url}?file=${file}&compositor=${process.env.COMP ?? "webgl2"}&dark=${process.env.DARK ?? 1}&offscreen=0&workers=${workers}&page=${target}&zoom=${process.env.ZOOM ?? "fit-page"}`);
		await page.waitForFunction(() => window.__paintedMs !== undefined, null, { timeout: 60000 });
		await page.waitForFunction(() => window.__flipLog.some((f) => f.loaded), null, { timeout: 20000 }).catch(() => {});
		const r = await page.evaluate(() => {
			const log = window.__flipLog;
			const first = log[0];
			const settle = log.find((f) => f.loaded);
			const dark = log.filter((f) => !f.loaded);
			return {
				paintedMs: Math.round(window.__paintedMs),
				firstDrawMs: first ? Math.round(first.t) : null,
				darkFrames: dark.length,
				darkMs: first && settle ? Math.round(settle.t - first.t) : null,
				boxes: settle?.boxes ?? 0,
				compositor: document.getElementById("viewer").dataset.compositor,
			};
		});
		rows.push(r);
		await ctx.close();
	}
	const ok = rows.filter((r) => r.compositor === "webgl2" && r.darkMs !== null);
	const summary = {
		workers,
		runs: rows.length,
		valid: ok.length,
		boxes: ok[0]?.boxes,
		darkFrames: { median: median(ok.map((r) => r.darkFrames)), p95: p95(ok.map((r) => r.darkFrames)), max: Math.max(...ok.map((r) => r.darkFrames)) },
		darkMs: { median: median(ok.map((r) => r.darkMs)), p95: p95(ok.map((r) => r.darkMs)) },
		firstDrawMs: { median: median(ok.map((r) => r.firstDrawMs)), p95: p95(ok.map((r) => r.firstDrawMs)) },
		paintedMs: { median: median(ok.map((r) => r.paintedMs)), p95: p95(ok.map((r) => r.paintedMs)) },
	};
	out.push(summary);
	console.log(JSON.stringify(summary));
	if (process.env.VERBOSE) for (const r of rows) console.log("  ", JSON.stringify(r));
}
await browser.close();
