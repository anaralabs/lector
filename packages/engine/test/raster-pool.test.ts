import assert from "node:assert/strict";
import { test } from "node:test";
import type { FromRaster, ToRaster } from "../src/protocol.ts";
import { budgetedWorkerCount, defaultTextureBudgetMB, defaultTilePoolMax, HEAVY_PAGE_WASM_DELTA, OOM_REDUCE, PAGE_CACHE, PAGE_PDFIUM_BUDGET, pageCacheLimit, RasterPool, rasterWorkerCount, WASM_CACHE_HARD_BYTES, WASM_CACHE_LOW_BYTES, WASM_CACHE_SOFT_BYTES, WORKER_RESTARTS } from "../src/raster-pool.ts";

class FakePort {
	sent: ToRaster[] = [];
	onmessage: ((ev: { data: FromRaster }) => void) | null = null;
	postMessage(msg: ToRaster) {
		this.sent.push(msg);
	}
	close() {}
	reply(msg: FromRaster) {
		this.onmessage?.({ data: msg });
	}
	get busy() {
		return this.sent.filter((m) => m.t === "tile" || m.t === "text").at(-1) as Extract<ToRaster, { t: "tile" }> | undefined;
	}
}

function setup(n: number) {
	const ports = Array.from({ length: n }, () => new FakePort());
	const pool = new RasterPool(ports as unknown as MessagePort[]);
	let now = 0;
	pool.now = () => now;
	for (const p of ports) p.reply({ t: "opened", pages: [], info: { pageCount: 10, encrypted: false, hasForm: false } });
	const finish = (port: FakePort, ms: number) => {
		const job = port.busy!;
		now += ms;
		port.reply({ t: "tile", id: job.id, buf: new ArrayBuffer(0), w: job.w, h: job.h, ms, heap: 0 });
	};
	/** frac: share of the page the tile covers (1 = the whole-page base) */
	const tile = (key: string, page: number, priority: number, frac = 0.1) =>
		pool.request(key, priority, { t: "tile", page, scale: 1, x: 0, y: 0, w: 512, h: 512 }, () => {}, frac);
	return { pool, ports, finish, tile, advance: (ms: number) => (now += ms) };
}

test("worker count follows cores and memory, capped on touch devices", () => {
	assert.equal(rasterWorkerCount({ cores: 4, touch: false }), 2);
	assert.equal(rasterWorkerCount({ cores: 8, touch: false }), 4);
	assert.equal(rasterWorkerCount({ cores: 16, touch: false }), 4);
	assert.equal(rasterWorkerCount({ cores: 16, memoryGB: 4, touch: false }), 2);
	assert.equal(rasterWorkerCount({ cores: 16, memoryGB: 8, touch: false }), 4);
	assert.equal(rasterWorkerCount({ touch: false }), 2);
	assert.equal(rasterWorkerCount({ cores: 8, touch: true }), 2);
	assert.equal(rasterWorkerCount({ cores: 8, memoryGB: 2, touch: true }), 1);
	assert.equal(rasterWorkerCount({ cores: 16, memoryGB: 2, touch: false }), 1);
	assert.equal(rasterWorkerCount({ cores: 16, memoryGB: 1, touch: false, software: true }), 1);
});

test("without a GPU the workers leave cores for drawing", () => {
	assert.equal(rasterWorkerCount({ cores: 2, touch: false, software: true }), 1);
	assert.equal(rasterWorkerCount({ cores: 4, touch: false, software: true }), 1);
	assert.equal(rasterWorkerCount({ cores: 8, touch: false, software: true }), 2);
	assert.equal(rasterWorkerCount({ cores: 32, memoryGB: 16, touch: false, software: true }), 2);
	assert.equal(rasterWorkerCount({ touch: false, software: true }), 1);
});

test("defaultTextureBudgetMB and defaultTilePoolMax tighten VRAM budgets on mobile and low-memory devices", () => {
	assert.equal(defaultTextureBudgetMB({ touch: true, memoryGB: 1 }), 64);
	assert.equal(defaultTextureBudgetMB({ touch: true, memoryGB: 2 }), 64);
	assert.equal(defaultTextureBudgetMB({ touch: true, memoryGB: 4 }), 64);
	assert.equal(defaultTextureBudgetMB({ touch: true, memoryGB: 8 }), 96);
	assert.equal(defaultTextureBudgetMB({ touch: true }), 96);
	assert.equal(defaultTextureBudgetMB({ touch: false, memoryGB: 2 }), 96);
	assert.equal(defaultTextureBudgetMB({ touch: false, memoryGB: 4 }), 128);
	assert.equal(defaultTextureBudgetMB({ touch: false, memoryGB: 8 }), 384);
	assert.equal(defaultTextureBudgetMB({ touch: false }), 384);
	// Invalid or non-positive deviceMemory values fall back cleanly.
	assert.equal(defaultTextureBudgetMB({ touch: true, memoryGB: Number.NaN }), 96);
	assert.equal(defaultTextureBudgetMB({ touch: false, memoryGB: 0 }), 384);
	assert.equal(defaultTilePoolMax(64), 8);
	assert.equal(defaultTilePoolMax(128), 8);
	assert.equal(defaultTilePoolMax(384), 32);
});

test("unknown pages spread across idle workers", () => {
	const { pool, ports, tile } = setup(3);
	for (let i = 0; i < 3; i++) tile(`t${i}`, 0, 10 + i);
	pool.pump();
	assert.deepEqual(
		ports.map((p) => p.sent.length),
		[1, 1, 1],
	);
});

test("tiles of a decode-heavy page wait for the worker that has it loaded", () => {
	const { pool, ports, finish, tile } = setup(2);
	// Page 0's base: 60ms cold (decode), then its tiles (a tenth of the page each) take 1ms on that worker.
	tile("base", 0, 0, 1);
	pool.pump();
	const [a, b] = ports;
	assert.equal(a!.sent.length, 1);
	finish(a!, 60);
	tile("t1", 0, 10);
	pool.pump();
	finish(a!, 1);
	// Now three more tiles of page 0 and a tile of an unseen page: the unseen page gets the cold worker.
	tile("t2", 0, 10);
	tile("t3", 0, 10.1);
	tile("other", 5, 30);
	pool.pump();
	assert.equal(a!.busy?.page, 0);
	assert.equal(b!.busy?.page, 5);
});

test("a cheap page (no decode overhead) still uses every worker", () => {
	const { pool, ports, finish, tile } = setup(2);
	tile("base", 0, 0, 1);
	pool.pump();
	finish(ports[0]!, 10);
	tile("t1", 0, 10);
	pool.pump();
	finish(ports[0]!, 9);
	tile("t2", 0, 10);
	tile("t3", 0, 10.1);
	pool.pump();
	assert.equal(ports[0]!.busy?.page, 0);
	assert.ok(ports[1]!.sent.some((m) => m.t === "tile" && m.page === 0), "the second worker takes a tile of the same page");
});

test("visible work cancels running tiles the plan dropped, and a cancelled tile is forgotten", () => {
	const { pool, ports, tile, finish } = setup(1);
	let done = 0;
	pool.request("old", 30, { t: "tile", page: 3, scale: 1, x: 0, y: 0, w: 512, h: 512 }, () => done++);
	pool.pump();
	const old = ports[0]!.busy!;
	pool.retain(new Set(["new"]));
	tile("new", 1, 10);
	pool.pump();
	assert.deepEqual(ports[0]!.sent.at(-1), { t: "cancel", id: old.id });
	ports[0]!.reply({ t: "cancelled", id: old.id, heap: 0 });
	assert.equal(done, 0);
	assert.equal(pool.has("old"), false);
	assert.equal(ports[0]!.busy?.page, 1);
	finish(ports[0]!, 5);
	assert.equal(pool.pending, 0);
});

test("a dropped tile that is wanted again is not cancelled", () => {
	const { pool, ports, tile } = setup(1);
	tile("a", 3, 30);
	pool.pump();
	pool.retain(new Set());
	tile("a", 3, 10);
	tile("b", 1, 10);
	pool.pump();
	assert.ok(!ports[0]!.sent.some((m) => m.t === "cancel"));
});

test("predictions split decode overhead from content once a warm render is seen", () => {
	const { pool, ports, finish, tile } = setup(1);
	tile("base", 2, 0, 1);
	pool.pump();
	finish(ports[0]!, 80);
	assert.equal(pool.predict(2).overhead, 0, "one cold render cannot tell decode from content");
	tile("t", 2, 10, 0.1);
	pool.pump();
	finish(ports[0]!, 2);
	assert.ok(pool.predict(2).overhead > 50, "scan-like: the cold render was mostly decode");
	// Another page of the same document starts from what page 2 cost.
	assert.ok(pool.predict(7).overhead > 50);
});

test("a vector-like page (cost follows content) keeps no overhead", () => {
	const { pool, ports, finish, tile } = setup(1);
	tile("base", 4, 0, 1);
	pool.pump();
	finish(ports[0]!, 85);
	tile("t", 4, 10, 0.08);
	pool.pump();
	finish(ports[0]!, 7);
	assert.ok(pool.predict(4).overhead < 5);
	assert.ok(pool.predict(4).ms > 70);
});

test("a waiting visible job cancels an unwanted render even when another worker just took work", () => {
	const { pool, ports, tile } = setup(2);
	tile("old", 3, 30);
	pool.pump();
	assert.equal(ports[0]!.busy?.page, 3);
	pool.retain(new Set(["v1", "v2"]));
	tile("v1", 1, 10);
	tile("v2", 2, 10.1);
	pool.pump();
	assert.equal(ports[1]!.busy?.page, 1);
	assert.ok(ports[0]!.sent.some((m) => m.t === "cancel"));
});

test("page text never waits behind a busy worker while another is idle", () => {
	const { pool, ports, finish, tile, advance } = setup(2);
	// A scan: 60ms cold, 1ms per tile once loaded, so its tiles stay on the worker that has it.
	tile("base", 0, 0, 1);
	pool.pump();
	const [a, b] = ports;
	finish(a!, 60);
	tile("t1", 0, 10);
	pool.pump();
	finish(a!, 1);
	tile("t2", 0, 10);
	pool.pump();
	assert.equal(a!.busy?.page, 0);
	advance(0.5);
	pool.request("text:0", 20, { t: "text", page: 0 }, () => {});
	pool.pump();
	assert.equal(b!.sent.at(-1)?.t, "text", "the idle worker extracts the text instead of queueing behind the tile");
});

test("text cost is learned from what extraction took", () => {
	const { pool, ports } = setup(1);
	pool.request("text:3", 20, { t: "text", page: 3 }, () => {});
	pool.pump();
	const job = ports[0]!.busy!;
	ports[0]!.reply({ t: "text", id: job.id, page: 3, codes: new Uint32Array(0), boxes: new Float32Array(0), links: [], images: new Float32Array(0), scans: 1, size: { w: 1, h: 1 }, ms: 120, heap: 0 });
	assert.ok((pool as unknown as { textMs: number }).textMs > 30);
});

function trap(port: FakePort, recovered = true, kind: "trap" | "oom" = "trap") {
	const job = port.busy!;
	port.reply({ t: "error", message: "lector-engine: PDFium trap", code: "wasm-trap", phase: job.t === "text" ? "text" : "render", id: job.id, page: job.page, op: "FPDF_RenderPageBitmap", recovered, trap: kind });
	return job;
}

function trapSetup(n = 1, restartable = true) {
	const s = setup(n);
	const failed: { page: number; phase: string }[] = [];
	const errors: string[] = [];
	const restarts: { index: number; lowMemory: boolean }[] = [];
	const retired: number[] = [];
	const results = new Map<string, FromRaster["t"]>();
	s.pool.onPageFailed = (page, f) => failed.push({ page, phase: f.phase });
	s.pool.onError = (_m, code) => errors.push(code);
	if (restartable) s.pool.onRestart = (index, lowMemory) => restarts.push({ index, lowMemory });
	s.pool.onRetire = (index) => retired.push(index);
	const tile = (key: string, page: number, priority = 10) => s.pool.request(key, priority, { t: "tile", page, scale: 1, x: 0, y: 0, w: 512, h: 512 }, (res) => results.set(key, res.t), 1);
	/** the fresh worker the host starts for a restart, opened */
	const respawn = (index: number) => {
		const port = new FakePort();
		s.pool.replace(index, port as unknown as MessagePort);
		port.reply({ t: "opened", pageCount: 10, sizes: [], info: { pageCount: 10, encrypted: false, hasForm: false } });
		return port;
	};
	return { ...s, failed, errors, restarts, retired, results, tile, respawn };
}

const flush = () => new Promise<void>((r) => queueMicrotask(r));

test("a job that crashed PDFium is retried once on the restarted worker", () => {
	const { pool, ports, finish, failed, errors, results, tile } = trapSetup();
	tile("a", 3);
	pool.pump();
	const first = trap(ports[0]!);
	assert.equal(ports[0]!.busy?.id, first.id, "the same job goes out again");
	finish(ports[0]!, 5);
	assert.equal(results.get("a"), "tile");
	assert.deepEqual(failed, []);
	assert.deepEqual(errors, []);
});

test("a page that crashes PDFium twice is skipped and its later jobs fail at once", async () => {
	const { pool, ports, failed, errors, results, tile } = trapSetup();
	tile("a", 3);
	tile("b", 3, 11);
	pool.pump();
	trap(ports[0]!);
	trap(ports[0]!);
	assert.deepEqual(failed, [{ page: 3, phase: "render" }]);
	assert.equal(results.get("a"), "error");
	assert.equal(results.get("b"), "error", "queued jobs of the page fail with it");
	assert.equal(pool.pending, 0);
	tile("c", 3);
	pool.request("text:3", 5, { t: "text", page: 3 }, (res) => results.set("text", res.t));
	assert.equal(pool.pending, 0, "never sent to a worker, text included");
	await flush();
	assert.equal(results.get("c"), "error");
	assert.equal(results.get("text"), "error");
	assert.deepEqual(errors, [], "the document keeps working");
	tile("d", 4);
	pool.pump();
	assert.equal(ports[0]!.busy?.page, 4);
});

test("crashes on many pages fail only those pages", () => {
	const { pool, ports, finish, failed, errors, results, tile } = trapSetup();
	for (let p = 0; p < 8; p++) {
		tile(`p${p}`, p);
		pool.pump();
		trap(ports[0]!);
		trap(ports[0]!);
	}
	assert.equal(failed.length, 8);
	assert.deepEqual(errors, []);
	tile("ok", 9);
	pool.pump();
	finish(ports[0]!, 5);
	assert.equal(results.get("ok"), "tile");
});

test("a page that renders after a retry gets a retry again next time", () => {
	const { pool, ports, finish, failed, tile } = trapSetup();
	tile("a", 3);
	pool.pump();
	trap(ports[0]!);
	finish(ports[0]!, 5);
	tile("b", 3);
	pool.pump();
	trap(ports[0]!);
	assert.equal(ports[0]!.busy?.page, 3, "retried, not skipped");
	assert.deepEqual(failed, []);
});

test("a tile that ran out of memory is retried at reduced resolution, and so are the page's later tiles", () => {
	const { pool, ports, finish, results, tile } = trapSetup();
	tile("a", 2);
	pool.pump();
	assert.equal(ports[0]!.busy?.reduce, undefined);
	trap(ports[0]!, true, "oom");
	assert.equal(ports[0]!.busy?.reduce, OOM_REDUCE);
	finish(ports[0]!, 5);
	assert.equal(results.get("a"), "tile");
	tile("b", 2);
	tile("c", 4, 11);
	pool.pump();
	assert.equal(ports[0]!.busy?.reduce, OOM_REDUCE);
	finish(ports[0]!, 5);
	assert.equal(ports[0]!.busy?.page, 4);
	assert.equal(ports[0]!.busy?.reduce, undefined, "other pages keep full resolution");
});

test("an ordinary render error (a refused bitmap, a pixel copy out of memory) fails the page, never the document", () => {
	const { pool, ports, failed, errors, tile } = trapSetup();
	tile("a", 5);
	pool.pump();
	const job = ports[0]!.busy!;
	ports[0]!.reply({ t: "error", message: "RangeError: Array buffer allocation failed", code: "unknown", phase: "render", id: job.id, page: 5, trap: "oom" });
	assert.equal(ports[0]!.busy?.reduce, OOM_REDUCE, "retried smaller on the same worker");
	const again = ports[0]!.busy!;
	ports[0]!.reply({ t: "error", message: "InvalidStateError: The ImageBitmap could not be allocated.", code: "unknown", phase: "render", id: again.id, page: 5 });
	assert.deepEqual(failed, [{ page: 5, phase: "render" }]);
	assert.deepEqual(errors, []);
});

test("a page whose text cannot be extracted still renders; its text is skipped from then on", async () => {
	const { pool, ports, finish, failed, errors, results, tile } = trapSetup();
	const text = (key: string) => pool.request("text:6", 5, { t: "text", page: 6 }, (res) => results.set(key, res.t));
	text("t1");
	pool.pump();
	trap(ports[0]!);
	trap(ports[0]!);
	assert.deepEqual(failed, [{ page: 6, phase: "text" }]);
	assert.equal(results.get("t1"), "error");
	text("t2");
	await flush();
	assert.equal(results.get("t2"), "error");
	tile("a", 6);
	pool.pump();
	finish(ports[0]!, 5);
	assert.equal(results.get("a"), "tile");
	assert.deepEqual(errors, []);
});

test("an outline that crashes PDFium answers empty without failing the document", () => {
	const { pool, ports, errors } = trapSetup();
	let got = "";
	pool.request("outline", 400, { t: "outline", page: -1 }, (res) => {
		got = res.t;
	});
	pool.pump();
	const job = ports[0]!.sent.at(-1) as Extract<ToRaster, { t: "outline" }>;
	ports[0]!.reply({ t: "error", message: "trap", code: "wasm-trap", phase: "render", id: job.id, recovered: true, trap: "trap" });
	assert.equal(got, "error");
	assert.deepEqual(errors, []);
});

test("a worker that could not restart PDFium is replaced by a fresh one, which gets the form edits and the page retry", () => {
	const { pool, ports, finish, errors, restarts, results, tile, respawn } = trapSetup(1);
	void pool.form({ page: 0, kind: "text", name: "f", value: "x" } as never);
	let opened = 0;
	pool.onOpened = () => opened++;
	tile("a", 1);
	pool.pump();
	trap(ports[0]!, false);
	assert.deepEqual(restarts, [{ index: 0, lowMemory: false }]);
	assert.deepEqual(errors, [], "not fatal");
	assert.equal(pool.workers, 1);
	const fresh = respawn(0);
	assert.equal(fresh.sent[0]?.t, "form", "edits replayed first");
	assert.equal((fresh.sent[0] as Extract<ToRaster, { t: "form" }>).report, false);
	assert.equal(fresh.busy?.page, 1, "the crashed page is retried there");
	finish(fresh, 5);
	assert.equal(results.get("a"), "tile");
	assert.equal(opened, 0, "the document is not reported open again");
});

test("a pending form report from a worker that is replaced settles empty", async () => {
	const { pool, ports, tile } = trapSetup(1);
	tile("a", 1);
	pool.pump();
	const edit = pool.form({ page: 0, kind: "text", name: "f", value: "x" } as never);
	trap(ports[0]!, false);
	assert.deepEqual(await edit, { changed: [], reset: false });
});

test("a form edit made while a worker restarts settles once the fresh worker replaces it", async () => {
	const { pool, ports, tile, respawn } = trapSetup(1);
	tile("a", 1);
	pool.pump();
	trap(ports[0]!, false);
	const edit = pool.form({ page: 0, kind: "text", name: "f", value: "x" } as never);
	const fresh = respawn(0);
	assert.deepEqual(await edit, { changed: [], reset: false });
	assert.equal(fresh.sent.filter((m) => m.t === "form").length, 1, "the edit reaches the fresh worker once");
});

test("a slot that keeps crashing retires after its restarts; with no worker left the document fails", () => {
	const { pool, ports, failed, errors, restarts, retired, tile, respawn } = trapSetup(1);
	tile("a", 1);
	pool.pump();
	trap(ports[0]!, false);
	let port = respawn(0);
	trap(port, false);
	assert.deepEqual(failed, [{ page: 1, phase: "render" }]);
	assert.equal(restarts.length, WORKER_RESTARTS);
	assert.deepEqual(errors, []);
	port = respawn(0);
	tile("b", 2);
	pool.pump();
	trap(port, false);
	assert.deepEqual(retired, [0]);
	assert.equal(pool.workers, 0);
	assert.deepEqual(errors, ["wasm-trap"]);
});

test("without a host that can restart workers, a broken worker retires and the rest carry on", () => {
	const { pool, ports, finish, errors, retired, results, tile } = trapSetup(2, false);
	let opened = 0;
	pool.onOpened = () => opened++;
	tile("a", 1);
	tile("b", 2, 11);
	pool.pump();
	const [first, second] = ports as [FakePort, FakePort];
	const crashed = trap(first, false);
	assert.deepEqual(retired, [0]);
	assert.deepEqual(errors, [], "even the first worker is not fatal");
	finish(second, 5);
	assert.equal(second.busy?.page, crashed.page);
	finish(second, 5);
	assert.equal(results.get(crashed.page === 1 ? "a" : "b"), "tile");
	assert.equal(opened, 0);
});

test("the document fails when the last worker could not restart PDFium", () => {
	const { pool, ports, errors, tile } = trapSetup(1, false);
	tile("a", 1);
	pool.pump();
	trap(ports[0]!, false);
	assert.deepEqual(errors, ["wasm-trap"]);
});

function bootSetup(n: number) {
	const ports = Array.from({ length: n }, () => new FakePort());
	const pool = new RasterPool(ports as unknown as MessagePort[]);
	const errors: string[] = [];
	const restarts: { index: number; lowMemory: boolean }[] = [];
	const retired: number[] = [];
	const opened: number[] = [];
	pool.onError = (_m, code) => errors.push(code);
	pool.onRestart = (index, lowMemory) => restarts.push({ index, lowMemory });
	pool.onRetire = (index) => retired.push(index);
	pool.onOpened = (pageCount) => opened.push(pageCount);
	const oom = (port: FakePort) => port.reply({ t: "error", message: "lector-engine: pdfium.wasm failed to load: WebAssembly.instantiate(): Out of memory", code: "wasm", phase: "engine-load", trap: "oom" });
	const open = (port: FakePort, pageCount = 10) => port.reply({ t: "opened", pageCount, sizes: [], info: { pageCount, encrypted: false, hasForm: false } });
	return { pool, ports, errors, restarts, retired, opened, oom, open };
}

test("PDFium memory that cannot be reserved at boot leaves fewer workers, never an error", () => {
	const { pool, ports, errors, retired, opened, oom, open } = bootSetup(3);
	oom(ports[2]!);
	assert.deepEqual(retired, [2]);
	oom(ports[0]!);
	assert.deepEqual(retired, [2, 0]);
	assert.deepEqual(opened, []);
	open(ports[1]!, 7);
	assert.deepEqual(opened, [7], "the first remaining worker reports the document");
	assert.deepEqual(errors, []);
	assert.equal(pool.workers, 1);
});

test("a worker that opened before the first retired reports the document then", () => {
	const { ports, retired, opened, oom, open } = bootSetup(2);
	open(ports[1]!, 4);
	assert.deepEqual(opened, []);
	oom(ports[0]!);
	assert.deepEqual(retired, [0]);
	assert.deepEqual(opened, [4]);
});

test("the last worker out of memory at boot retries with a smaller heap once, then the document fails", () => {
	const { pool, ports, errors, restarts, opened, oom, open } = bootSetup(1);
	oom(ports[0]!);
	assert.deepEqual(restarts, [{ index: 0, lowMemory: true }]);
	assert.deepEqual(errors, []);
	const fresh = new FakePort();
	pool.replace(0, fresh as unknown as MessagePort);
	open(fresh, 3);
	assert.deepEqual(opened, [3]);

	const other = bootSetup(1);
	other.oom(other.ports[0]!);
	const again = new FakePort();
	other.pool.replace(0, again as unknown as MessagePort);
	other.oom(again);
	assert.deepEqual(other.errors, ["wasm"], "the original code, as before");
});

test("onRestart only sets lastLane when no sibling lane remains live", () => {
	const ports = [new FakePort(), new FakePort()];
	const pool = new RasterPool(ports as unknown as MessagePort[]);
	const restarts: { index: number; lowMemory: boolean; lastLane: boolean }[] = [];
	const retired: number[] = [];
	const errors: string[] = [];
	pool.onRestart = (index, lowMemory, lastLane) => restarts.push({ index, lowMemory, lastLane });
	pool.onRetire = (index) => retired.push(index);
	pool.onError = (_m, code) => errors.push(code);

	for (const p of ports) p.reply({ t: "opened", pageCount: 4, sizes: [], info: { pageCount: 4, encrypted: false, hasForm: false } });

	// Lane 1 hits an unrecoverable OOM trap while lane 0 is still live: replacement must NOT get lastLane=true.
	ports[1]!.reply({ t: "error", message: "oom", code: "wasm-trap", phase: "render", page: 0, recovered: false, trap: "oom" });
	assert.deepEqual(restarts, [{ index: 1, lowMemory: true, lastLane: false }]);
	assert.deepEqual(retired, []);

	// If replacement lane 1 then OOMs on load while lane 0 is still live, lane 1 retires (healthy WASM lane 0 keeps going).
	const repl1 = new FakePort();
	pool.replace(1, repl1 as unknown as MessagePort);
	repl1.reply({ t: "error", message: "oom", code: "wasm", phase: "engine-load", trap: "oom" });
	assert.deepEqual(retired, [1]);
	assert.deepEqual(errors, []);

	// Now lane 0 is the last live lane: an OOM trap on lane 0 restarts with lastLane=true.
	ports[0]!.reply({ t: "error", message: "oom", code: "wasm-trap", phase: "render", page: 0, recovered: false, trap: "oom" });
	assert.deepEqual(restarts, [
		{ index: 1, lowMemory: true, lastLane: false },
		{ index: 0, lowMemory: true, lastLane: true },
	]);
});

test("a lowMemory replacement whose sibling retires before its load OOMs gets one lastLane fallback restart", () => {
	const ports = [new FakePort(), new FakePort()];
	const pool = new RasterPool(ports as unknown as MessagePort[]);
	const restarts: { index: number; lowMemory: boolean; lastLane: boolean }[] = [];
	const retired: number[] = [];
	const errors: string[] = [];
	pool.onRestart = (index, lowMemory, lastLane) => restarts.push({ index, lowMemory, lastLane });
	pool.onRetire = (index) => retired.push(index);
	pool.onError = (_m, code) => errors.push(code);

	for (const p of ports) p.reply({ t: "opened", pageCount: 4, sizes: [], info: { pageCount: 4, encrypted: false, hasForm: false } });

	// Lane 1 restarts lowMemory while lane 0 is still live (lastLane=false, fallbackTried=false).
	ports[1]!.reply({ t: "error", message: "oom", code: "wasm-trap", phase: "render", page: 0, recovered: false, trap: "oom" });
	const repl1 = new FakePort();
	pool.replace(1, repl1 as unknown as MessagePort);

	// Sibling lane 0 retires before lane 1's load OOM arrives.
	ports[0]!.reply({ t: "error", message: "oom", code: "wasm", phase: "engine-load", trap: "oom" });
	assert.deepEqual(retired, [0]);

	// Lane 1 is now the last live lane and has not yet tried lastLane fallback -> gets one restart with lastLane=true.
	repl1.reply({ t: "error", message: "oom", code: "wasm", phase: "engine-load", trap: "oom" });
	assert.deepEqual(restarts, [
		{ index: 1, lowMemory: true, lastLane: false },
		{ index: 1, lowMemory: true, lastLane: true },
	]);
	assert.deepEqual(errors, []);

	// If that lastLane fallback attempt also OOMs, the pool gives up (no infinite loop).
	const repl1Fallback = new FakePort();
	pool.replace(1, repl1Fallback as unknown as MessagePort);
	repl1Fallback.reply({ t: "error", message: "oom", code: "wasm", phase: "engine-load", trap: "oom" });
	assert.deepEqual(errors, ["wasm"]);
});

test("last-lane startOver() wasm-trap OOM gets a bounded fresh-worker retry and then gives up", () => {
	const ports = [new FakePort()];
	const pool = new RasterPool(ports as unknown as MessagePort[]);
	const restarts: { index: number; lowMemory: boolean; lastLane: boolean }[] = [];
	const errors: string[] = [];
	pool.onRestart = (index, lowMemory, lastLane) => restarts.push({ index, lowMemory, lastLane });
	pool.onError = (_m, code) => errors.push(code);

	// Boot OOM -> lowMemory restart #1 (fallbackTried=true, restarts=1).
	ports[0]!.reply({ t: "error", message: "oom", code: "wasm", phase: "engine-load", trap: "oom" });
	const r1 = new FakePort();
	pool.replace(0, r1 as unknown as MessagePort);

	// Capped WASM boots, tryOpen traps, startOver() OOMs -> bounded fresh-worker restart #2 (restarts=2).
	r1.reply({ t: "error", message: "oom", code: "wasm-trap", phase: "document-load", trap: "oom" });
	assert.deepEqual(restarts, [
		{ index: 0, lowMemory: true, lastLane: true },
		{ index: 0, lowMemory: true, lastLane: true },
	]);
	assert.deepEqual(errors, []);

	// If restart #2 also fails document-load wasm-trap OOM, pool gives up (restarts === WORKER_RESTARTS).
	const r2 = new FakePort();
	pool.replace(0, r2 as unknown as MessagePort);
	r2.reply({ t: "error", message: "oom", code: "wasm-trap", phase: "document-load", trap: "oom" });
	assert.deepEqual(errors, ["wasm-trap"]);
});

test("a document that cannot be opened is still reported once, by the first worker", () => {
	const { ports, errors, retired } = bootSetup(2);
	const fail = (port: FakePort) => port.reply({ t: "error", message: "PDFium could not open the document (format)", code: "parse", phase: "document-load" });
	fail(ports[1]!);
	fail(ports[0]!);
	assert.deepEqual(errors, ["parse"]);
	assert.deepEqual(retired, []);
});

test("viewers share a page-wide PDFium budget and each keeps at least one worker", () => {
	assert.equal(budgetedWorkerCount(4, 0), 4);
	assert.equal(budgetedWorkerCount(4, PAGE_PDFIUM_BUDGET - 2), 2);
	assert.equal(budgetedWorkerCount(4, PAGE_PDFIUM_BUDGET), 1);
	let live = 0;
	for (let i = 0; i < 32; i++) live += budgetedWorkerCount(4, live);
	assert.equal(live, PAGE_PDFIUM_BUDGET + 32 - PAGE_PDFIUM_BUDGET / 4);
});

test("form() picks a ready worker to report changes while lane 0 is recycling", async () => {
	const { pool, ports, restarts, respawn } = trapSetup(2);
	// Give lane 0 a bloated WASM heap so recycleBloated detaches lane 0 while lane 1 stays ready.
	pool.request("t0", 10, { t: "tile", page: 5, scale: 1, x: 0, y: 0, w: 64, h: 64 }, () => {});
	pool.pump();
	const j0 = ports[0]!.busy!;
	ports[0]!.reply({ t: "tile", id: j0.id, buf: new ArrayBuffer(0), w: 64, h: 64, ms: 5, heap: 300e6, wasmBytes: 300e6, cacheBytes: 0 });
	pool.recycleBloated(200e6, new Set([0]));
	assert.deepEqual(restarts, [{ index: 0, lowMemory: false }]);

	const edit = pool.form({ page: 0, kind: "text", name: "fieldA", value: "hello" } as never);
	const sentTo1 = ports[1]!.sent.filter((m) => m.t === "form") as Extract<ToRaster, { t: "form" }>[];
	assert.equal(sentTo1.length, 1);
	assert.equal(sentTo1[0]!.report, true, "ready lane 1 reports while lane 0 is restarting");

	// Lane 0 respawns before lane 1 answers: must not drop lane 1's pending form report.
	const fresh0 = respawn(0);
	const sentTo0 = fresh0.sent.filter((m) => m.t === "form") as Extract<ToRaster, { t: "form" }>[];
	assert.equal(sentTo0.length, 1);
	assert.equal(sentTo0[0]!.report, false);

	ports[1]!.reply({ t: "form", seq: sentTo1[0]!.seq, changed: [{ name: "fieldA", value: "hello" }], reset: false });
	const res = await edit;
	assert.deepEqual(res.changed, [{ name: "fieldA", value: "hello" }]);
	assert.equal(res.reset, false);
});

test("trim() clears tracked loaded pages even on a busy lane because worker trim runs after the job", () => {
	const { pool, ports, finish, tile } = setup(2);
	// Make page 0 look decode-heavy on lane 0, then start another job on lane 0 and call trim().
	tile("base", 0, 0, 1);
	pool.pump();
	finish(ports[0]!, 80);
	tile("t1", 0, 10, 0.1);
	pool.pump();
	finish(ports[0]!, 1);
	tile("t2", 0, 10, 0.1);
	pool.pump();
	assert.equal(ports[0]!.busy?.page, 0);

	pool.trim();
	assert.equal(ports[0]!.sent.at(-1)?.t, "trim");
	finish(ports[0]!, 1);

	// Dispatch page 5 onto lane 0, then request page 0 with affinity enabled:
	// if trim() had kept page 0 in lane 0's cache, page 0 would queue behind lane 0 instead of running on idle lane 1.
	pool.affinity = true;
	tile("p5", 5, 1, 1);
	tile("p0", 0, 2, 0.1);
	pool.pump();
	assert.equal(ports[0]!.busy?.page, 5);
	assert.equal(ports[1]!.busy?.page, 0, "lane 1 takes page 0 because trim cleared lane 0's cached pages");
});

test("eager tile occupies its lane until completion and settles failed on an unrecovered trap without blaming queued jobs", () => {
	const ports = [new FakePort(), new FakePort()];
	const pool = new RasterPool(ports as unknown as MessagePort[]);
	const eagerEvents: { page: number; failed?: boolean }[] = [];
	const restarts: number[] = [];
	const results = new Map<string, FromRaster["t"]>();
	pool.onEagerTile = (res) => eagerEvents.push({ page: res.page, failed: res.failed });
	pool.onRestart = (idx) => restarts.push(idx);

	const eager = { page: 0, scale: 1, w: 612, h: 792, baked: false, bakeTag: "" };
	ports[0]!.reply({ t: "opened", pageCount: 5, sizes: [[0, 612, 792]], info: { pageCount: 5, encrypted: false, hasForm: false }, eager });
	ports[1]!.reply({ t: "opened", pageCount: 5, sizes: [], info: { pageCount: 5, encrypted: false, hasForm: false } });

	// Request two tiles while lane 0 is still rendering the eager tile: lane 1 takes one, lane 0 stays untouched.
	pool.request("a", 10, { t: "tile", page: 1, scale: 1, x: 0, y: 0, w: 512, h: 512 }, (r) => results.set("a", r.t));
	pool.request("b", 11, { t: "tile", page: 2, scale: 1, x: 0, y: 0, w: 512, h: 512 }, (r) => results.set("b", r.t));
	pool.pump();
	assert.equal(ports[0]!.sent.length, 0, "lane 0 is reserved while eager tile is rendering");
	assert.equal(ports[1]!.busy?.page, 1);

	// Unrecovered trap during eager tile on lane 0: restarts lane 0, reports eager failed, and does not blame queued job 'b'.
	ports[0]!.reply({ t: "error", message: "trap in eager", code: "wasm-trap", phase: "render", page: 0, op: "FPDF_RenderPageBitmap", recovered: false, trap: "trap" });
	assert.deepEqual(restarts, [0]);
	assert.deepEqual(eagerEvents, [{ page: 0, failed: true }]);
	assert.equal(results.has("b"), false, "queued job 'b' was not blamed for the eager trap");

	// When lane 1 finishes 'a', it picks up 'b' cleanly.
	const j1 = ports[1]!.busy!;
	ports[1]!.reply({ t: "tile", id: j1.id, buf: new ArrayBuffer(0), w: 512, h: 512, ms: 5, heap: 0 });
	assert.equal(ports[1]!.busy?.page, 2);
	const j2 = ports[1]!.busy!;
	ports[1]!.reply({ t: "tile", id: j2.id, buf: new ArrayBuffer(0), w: 512, h: 512, ms: 5, heap: 0 });
	assert.equal(results.get("a"), "tile");
	assert.equal(results.get("b"), "tile");
});

test("completing an eager tile releases its lane and dispatches waiting jobs", () => {
	const ports = [new FakePort()];
	const pool = new RasterPool(ports as unknown as MessagePort[]);
	const eager = { page: 0, scale: 1, w: 612, h: 792, baked: false, bakeTag: "" };
	ports[0]!.reply({ t: "opened", pageCount: 5, sizes: [[0, 612, 792]], info: { pageCount: 5, encrypted: false, hasForm: false }, eager });
	pool.request("next", 10, { t: "tile", page: 1, scale: 1, x: 0, y: 0, w: 512, h: 512 }, () => {});
	pool.pump();
	assert.equal(ports[0]!.sent.length, 0, "waiting behind eager tile");

	ports[0]!.reply({ t: "eager-tile", page: 0, scale: 1, w: 612, h: 792, buf: new ArrayBuffer(0), ms: 12, heap: 1000, wasmBytes: 1000, cacheBytes: 0 });
	assert.equal(ports[0]!.busy?.page, 1, "queued job dispatched immediately after eager-tile arrives");
});

test("non-job error without msg.id (e.g. trim failure) never blames or fails an unrelated running tile", () => {
	const { pool, ports, finish, failed, results, tile, respawn } = trapSetup(1);
	pool.trim();
	tile("t1", 3);
	pool.pump();
	const running = ports[0]!.busy!;
	// Unrecovered non-job trap (id undefined) while tile t1 is in flight: restarts lane and re-queues t1 without consuming its retry budget.
	ports[0]!.reply({ t: "error", message: "trim trap", code: "wasm-trap", phase: "render", op: "trim", recovered: false, trap: "trap" });
	assert.deepEqual(failed, [], "page 3 was not blamed for the non-job error");
	const fresh = respawn(0);
	assert.equal(fresh.busy?.id, running.id, "t1 re-dispatched cleanly on respawned worker");
	finish(fresh, 5);
	assert.equal(results.get("t1"), "tile");
});

test("single-lane recycleBloated(allowLast=true) preserves form() and save() queued while respawning", async () => {
	const { pool, ports, restarts, respawn } = trapSetup(1);
	pool.request("t0", 10, { t: "tile", page: 2, scale: 1, x: 0, y: 0, w: 64, h: 64 }, () => {});
	pool.pump();
	const j0 = ports[0]!.busy!;
	ports[0]!.reply({ t: "tile", id: j0.id, buf: new ArrayBuffer(0), w: 64, h: 64, ms: 5, heap: 300e6, wasmBytes: 300e6, cacheBytes: 0 });
	pool.recycleBloated(200e6, new Set([0]), true);
	assert.deepEqual(restarts, [{ index: 0, lowMemory: false }]);

	// Queue both a form edit and a save while the sole lane is respawning.
	const edit = pool.form({ page: 0, kind: "text", name: "a", value: "v" } as never);
	const saved = pool.save();

	const fresh = respawn(0);
	const formMsg = fresh.sent.find((m) => m.t === "form") as Extract<ToRaster, { t: "form" }> | undefined;
	const saveMsg = fresh.sent.find((m) => m.t === "save") as Extract<ToRaster, { t: "save" }> | undefined;
	assert.ok(formMsg && formMsg.report === true, "form edit preserved with report: true");
	assert.ok(saveMsg, "save request preserved across voluntary recycle");

	fresh.reply({ t: "form", seq: formMsg.seq, changed: [{ name: "a", value: "v" }], reset: false });
	fresh.reply({ t: "saved", id: saveMsg.id, buf: new ArrayBuffer(16) });
	assert.deepEqual((await edit).changed, [{ name: "a", value: "v" }]);
	assert.equal((await saved).byteLength, 16);
});

test("unrecovered save trap carrying save.id still requeues an unrelated running tile instead of leaking inflight", async () => {
	const { pool, ports, finish, failed, results, tile, respawn } = trapSetup(1);
	const savePromise = pool.save();
	const saveMsg = ports[0]!.sent.find((m) => m.t === "save") as Extract<ToRaster, { t: "save" }>;
	tile("t1", 4);
	pool.pump();
	const running = ports[0]!.busy!;
	// Worker emits saved error + unrecovered wasm-trap carrying saveMsg.id while tile t1 is busy on the same lane.
	ports[0]!.reply({ t: "saved", id: saveMsg.id, error: "save trap" });
	ports[0]!.reply({ t: "error", message: "save trap", code: "wasm-trap", phase: "render", id: saveMsg.id, op: "save", recovered: false, trap: "trap" });
	await assert.rejects(savePromise, /save trap/);
	assert.deepEqual(failed, [], "page 4 was not blamed for the save trap");
	const fresh = respawn(0);
	assert.equal(fresh.busy?.id, running.id, "t1 was requeued and dispatched to the respawned worker");
	finish(fresh, 5);
	assert.equal(results.get("t1"), "tile");
	assert.equal(pool.pending, 0);
	assert.equal(pool.has("t1"), false);
});

test("recycleBloated preserves form/save order and never duplicates or drops mixed report:true/false edits", async () => {
	const { pool, ports, respawn } = trapSetup(2);
	// Record an initial form edit before recycle, then crash lane 1 so only lane 0 is ready.
	const preEdit = pool.form({ page: 0, kind: "text", name: "init", value: "0" } as never);
	const preMsg = ports[0]!.sent.find((m) => m.t === "form") as Extract<ToRaster, { t: "form" }>;
	ports[0]!.reply({ t: "form", seq: preMsg.seq, changed: [], reset: false });
	await preEdit;

	// Crash lane 1 so it is temporarily offline, then let lane 0 finish the retried tile with bloated heap.
	pool.request("c1", 10, { t: "tile", page: 1, scale: 1, x: 0, y: 0, w: 64, h: 64 }, () => {});
	pool.request("c2", 10, { t: "tile", page: 2, scale: 1, x: 0, y: 0, w: 64, h: 64 }, () => {});
	pool.pump();
	const j0 = ports[0]!.busy!;
	const j1 = ports[1]!.busy!;
	ports[1]!.reply({ t: "error", message: "boom", code: "wasm-trap", phase: "render", id: j1.id, page: 2, recovered: false, trap: "trap" });
	ports[0]!.reply({ t: "tile", id: j0.id, buf: new ArrayBuffer(0), w: 64, h: 64, ms: 5, heap: 300e6, wasmBytes: 300e6, cacheBytes: 0 });
	// Finish retried c2 on lane 0 so lane 0 is idle and bloated while lane 1 is still restarting.
	const retryC2 = ports[0]!.busy!;
	ports[0]!.reply({ t: "tile", id: retryC2.id, buf: new ArrayBuffer(0), w: 64, h: 64, ms: 5, heap: 300e6, wasmBytes: 300e6, cacheBytes: 0 });

	// Now lane 1 is restarting (not ready) and lane 0 is idle + bloated; recycle lane 0 with allowLast=true.
	pool.recycleBloated(200e6, new Set([0]), true);

	// Queue form(a) [report:true on lane 0], save() [on lane 0], then bring lane 1 online so form(b) reports on lane 1 [report:false on lane 0].
	const editA = pool.form({ page: 0, kind: "text", name: "a", value: "1" } as never);
	const saved = pool.save();
	const fresh1 = respawn(1);
	const editB = pool.form({ page: 0, kind: "text", name: "b", value: "2" } as never);

	const fresh0 = respawn(0);
	const replay = fresh0.sent.filter((m) => m.t === "form" || m.t === "save");
	assert.deepEqual(
		replay.map((m) => (m.t === "form" ? `form:${(m.op as unknown as { name: string }).name}:${m.report}` : "save")),
		["form:init:false", "form:a:true", "save", "form:b:false"],
		"replay preserves pre-detach formOps followed by exact backlog order without duplicating or dropping edits",
	);

	// Settle waiters cleanly.
	const aMsg = replay[1] as Extract<ToRaster, { t: "form" }>;
	const sMsg = replay[2] as Extract<ToRaster, { t: "save" }>;
	const bMsg = fresh1.sent.find((m) => m.t === "form" && m.report) as Extract<ToRaster, { t: "form" }>;
	fresh0.reply({ t: "form", seq: aMsg.seq, changed: [{ name: "a", value: "1" }], reset: false });
	fresh0.reply({ t: "saved", id: sMsg.id, buf: new ArrayBuffer(8) });
	fresh1.reply({ t: "form", seq: bMsg.seq, changed: [{ name: "b", value: "2" }], reset: false });
	assert.deepEqual((await editA).changed, [{ name: "a", value: "1" }]);
	assert.equal((await saved).byteLength, 8);
	assert.deepEqual((await editB).changed, [{ name: "b", value: "2" }]);
});

test("pageCacheLimit shrinks open-page cache under high WASM linear memory pressure and page -1 jobs never evict loaded pages", () => {
	assert.equal(pageCacheLimit(0), PAGE_CACHE);
	assert.equal(pageCacheLimit(WASM_CACHE_LOW_BYTES - 1), PAGE_CACHE);
	assert.equal(pageCacheLimit(WASM_CACHE_LOW_BYTES), 3);
	assert.equal(pageCacheLimit(WASM_CACHE_SOFT_BYTES - 1), 3);
	assert.equal(pageCacheLimit(WASM_CACHE_SOFT_BYTES), 2);
	assert.equal(pageCacheLimit(WASM_CACHE_HARD_BYTES - 1), 2);
	assert.equal(pageCacheLimit(WASM_CACHE_HARD_BYTES), 1);
	assert.equal(pageCacheLimit(512 * 1024 * 1024), 1);

	// Real RasterPool check: soft-WASM lane trims its mirrored page list to 2 and non-page jobs (page: -1)
	// must NOT pollute or evict a warm loaded page from lane.pages.
	// Warm pages 0 & 1 on lane 1 (while lane 0 is busy) so equal-cost cold ties pick lane 0 and lane 1 only wins if page 0 stays warm!
	const { pool, ports, tile } = setup(2);
	tile("p9", 9, 0);
	tile("p0", 0, 1);
	pool.pump();
	const j0 = ports[1]!.busy!;
	ports[1]!.reply({ t: "tile", id: j0.id, buf: new ArrayBuffer(0), w: 64, h: 64, ms: 5, heap: WASM_CACHE_SOFT_BYTES, wasmBytes: WASM_CACHE_SOFT_BYTES, cacheBytes: 0 });
	tile("p1", 1, 1);
	pool.pump();
	const j1 = ports[1]!.busy!;
	ports[1]!.reply({ t: "tile", id: j1.id, buf: new ArrayBuffer(0), w: 64, h: 64, ms: 5, heap: WASM_CACHE_SOFT_BYTES, wasmBytes: WASM_CACHE_SOFT_BYTES, cacheBytes: 0 });
	// Dispatch two non-page jobs (outline / sizes with page: -1) to lane 1.
	pool.request("outline", 0, { t: "outline", page: -1 }, () => {});
	pool.pump();
	const jo = ports[1]!.sent.at(-1) as Extract<ToRaster, { t: "outline" }>;
	ports[1]!.reply({ t: "outline", id: jo.id, items: [] });
	pool.request("sizes:1", 0, { t: "sizes", page: -1, pages: [2, 3] }, () => {});
	pool.pump();
	const js = ports[1]!.sent.at(-1) as Extract<ToRaster, { t: "sizes" }>;
	ports[1]!.reply({ t: "sizes", id: js.id, sizes: [[2, 600, 800]], heap: WASM_CACHE_SOFT_BYTES, wasmBytes: WASM_CACHE_SOFT_BYTES, cacheBytes: 0 });
	// Finish lane 0 so both lanes are idle, enable remote affinity, and verify page 0 is STILL warm on lane 1!
	const j9 = ports[0]!.busy!;
	ports[0]!.reply({ t: "tile", id: j9.id, buf: new ArrayBuffer(0), w: 64, h: 64, ms: 5, heap: 0, wasmBytes: 0, cacheBytes: 0 });
	pool.affinity = true;
	const sent1Before = ports[1]!.sent.length;
	tile("p0-again", 0, 1);
	pool.pump();
	assert.equal(ports[1]!.sent.length, sent1Before + 1, "page 0 stayed warm on lane 1 after page: -1 outline/sizes jobs");
});

test("remote affinity keeps cold unseen page on a single lane even past REMOTE_PAGE_MS until first tile finishes and shares blocks", () => {
	const { pool, ports, tile, finish, advance } = setup(4);
	pool.affinity = true;
	// Queue 4 tiles for cold Page 5 + 1 tile for cold Page 6.
	tile("p5-0", 5, 10, 0.25);
	tile("p5-1", 5, 11, 0.25);
	tile("p5-2", 5, 12, 0.25);
	tile("p5-3", 5, 13, 0.25);
	tile("p6-0", 6, 14, 0.25);
	pool.pump();
	// Only lane 0 takes cold Page 5; lane 1 takes Page 6; lanes 2 & 3 stay idle rather than duplicating Page 5 downloads!
	assert.equal(ports[0]!.busy?.page, 5);
	assert.equal(ports[1]!.busy?.page, 6);
	assert.equal(ports[2]!.busy, undefined);
	assert.equal(ports[3]!.busy, undefined);

	// Even after 5 seconds (> REMOTE_PAGE_MS = 400ms) while lane 0 is still downloading Page 5, lanes 2 & 3 must NOT touch Page 5.
	advance(5000);
	pool.pump();
	assert.equal(ports[2]!.busy, undefined, "idle lane 2 does not duplicate cold Page 5 downloads while lane 0 is fetching it");
	assert.equal(ports[3]!.busy, undefined, "idle lane 3 does not duplicate cold Page 5 downloads while lane 0 is fetching it");

	// Once lane 0 finishes Page 5's first tile (sharing its blocks via relay), remaining tiles of Page 5 can now proceed.
	finish(ports[0]!, 5000);
	pool.pump();
	assert.equal(ports[0]!.busy?.page, 5);
});

test("heavy page affinity keeps zoomed tiles on the warm worker, ephemeral text does not evict warm pages, and recycleBloated enforces total budget with per-worker floor", () => {
	// 1. Heavy page (WASM growth >= HEAVY_PAGE_WASM_DELTA) keeps zoomed tiles on lane 0 instead of duplicating across 4 workers.
	const { pool, ports, tile } = setup(4);
	tile("p3-base", 3, 10, 1);
	pool.pump();
	const base = ports[0]!.busy!;
	ports[0]!.reply({
		t: "tile",
		id: base.id,
		buf: new ArrayBuffer(0),
		w: 64,
		h: 64,
		ms: 120,
		heap: 140 * 1024 * 1024,
		wasmBytes: 140 * 1024 * 1024,
		cacheBytes: 0,
	});
	// Queue 4 zoomed sharp tiles for heavy page 3: lane 0 takes the first, lanes 1-3 must stay idle instead of replicating the 140MB heap!
	for (let i = 0; i < 4; i++) tile(`p3-z${i}`, 3, 10 + i, 0.25);
	pool.pump();
	assert.equal(ports[0]!.busy?.page, 3);
	assert.equal(ports[1]!.busy, undefined, "cold lane 1 must not replicate heavy page 3");
	assert.equal(ports[2]!.busy, undefined, "cold lane 2 must not replicate heavy page 3");
	assert.equal(ports[3]!.busy, undefined, "cold lane 3 must not replicate heavy page 3");

	// 2. Ephemeral offscreen text jobs do not evict warm pages from lane.pages even at pageCacheLimit=1.
	const { pool: epPool, ports: epPorts, tile: epTile } = setup(2);
	epTile("p9", 9, 0);
	epTile("p0", 0, 1);
	epPool.pump();
	const ej0 = epPorts[1]!.busy!;
	epPorts[1]!.reply({
		t: "tile",
		id: ej0.id,
		buf: new ArrayBuffer(0),
		w: 64,
		h: 64,
		ms: 10,
		heap: WASM_CACHE_HARD_BYTES,
		wasmBytes: WASM_CACHE_HARD_BYTES,
		cacheBytes: 0,
	});
	// Send ephemeral offscreen text for page 42 to lane 1 (lane 0 is still busy with page 9).
	epPool.request("text:42", 500, { t: "text", page: 42, images: false, ephemeral: true }, () => {});
	epPool.pump();
	const et = epPorts[1]!.busy!;
	assert.equal(et.t, "text");
	assert.equal(et.ephemeral, true);
	epPorts[1]!.reply({
		t: "text",
		id: et.id,
		page: 42,
		codes: new Uint32Array(0),
		boxes: new Float32Array(0),
		links: [],
		images: new Float32Array(0),
		scans: 0,
		size: { w: 612, h: 792 },
		widgets: [],
		ms: 2,
		heap: WASM_CACHE_HARD_BYTES,
		wasmBytes: WASM_CACHE_HARD_BYTES,
		cacheBytes: 0,
	});
	// Release lane 0, enable affinity, and verify page 0 is STILL warm on lane 1 (ephemeral text didn't evict it).
	const ej9 = epPorts[0]!.busy!;
	epPorts[0]!.reply({ t: "tile", id: ej9.id, buf: new ArrayBuffer(0), w: 64, h: 64, ms: 5, heap: 0, wasmBytes: 0, cacheBytes: 0 });
	epPool.affinity = true;
	const before1 = epPorts[1]!.sent.length;
	epTile("p0-check", 0, 1);
	epPool.pump();
	assert.equal(epPorts[1]!.sent.length, before1 + 1, "ephemeral text job must not evict warm page 0 from lane 1");

	// 3. recycleBloated enforces total pool threshold (256 MiB) using perWorkerFloorBytes (96 MiB):
	// 4 workers at 150 MiB each (600 MiB total, each < 256 MiB) must recycle the most bloated non-visible worker!
	const { pool: recPool, ports: recPorts, restarts } = trapSetup(4);
	for (let i = 0; i < 4; i++) {
		recPool.request(`r${i}`, 10, { t: "tile", page: i + 10, scale: 1, x: 0, y: 0, w: 64, h: 64 }, () => {});
	}
	recPool.pump();
	const heaps = [140, 180, 150, 130].map((mb) => mb * 1024 * 1024);
	for (let i = 0; i < 4; i++) {
		const j = recPorts[i]!.busy!;
		recPorts[i]!.reply({ t: "tile", id: j.id, buf: new ArrayBuffer(0), w: 64, h: 64, ms: 5, heap: heaps[i]!, wasmBytes: heaps[i]!, cacheBytes: 0 });
	}
	assert.ok(HEAVY_PAGE_WASM_DELTA === 16 * 1024 * 1024);
	const didRecycle = recPool.recycleBloated(256 * 1024 * 1024, new Set([10]), false, 96 * 1024 * 1024);
	assert.equal(didRecycle, true, "pool at 600 MiB total (>256 MiB) with workers >96 MiB must recycle a bloated worker");
	assert.deepEqual(restarts, [{ index: 1, lowMemory: false }], "must pick most bloated non-visible lane (lane 1 at 180 MiB)");

	// 4. Baseline WASM boot heap (~18 MiB) reported in `opened` must NOT false-fire heavyPages on normal first tiles,
	// whereas a real +16 MiB growth (18 -> 36 MiB) marks the page heavy and keeps ephemeral text + Range zoomed tiles on lane 0.
	const bootPorts = Array.from({ length: 4 }, () => new FakePort());
	const bootPool = new RasterPool(bootPorts as unknown as MessagePort[]);
	const baseWasm = 18 * 1024 * 1024;
	for (const p of bootPorts) {
		p.reply({ t: "opened", pageCount: 20, sizes: [[0, 612, 792]], info: { pageCount: 20, encrypted: false, hasForm: false }, heap: baseWasm, wasmBytes: baseWasm, cacheBytes: 0 });
	}
	bootPool.request("p0-base", 10, { t: "tile", page: 0, scale: 1, x: 0, y: 0, w: 64, h: 64 }, () => {}, 1);
	bootPool.pump();
	const b0 = bootPorts[0]!.busy!;
	bootPorts[0]!.reply({ t: "tile", id: b0.id, buf: new ArrayBuffer(0), w: 64, h: 64, ms: 8, heap: baseWasm, wasmBytes: baseWasm, cacheBytes: 0 });
	for (let i = 0; i < 4; i++) bootPool.request(`p0-z${i}`, 10 + i, { t: "tile", page: 0, scale: 2, x: i * 64, y: 0, w: 64, h: 64 }, () => {}, 0.25);
	bootPool.pump();
	assert.equal(bootPorts.filter((p) => p.busy?.page === 0).length, 4, "normal 18 MiB baseline tile must NOT mark page 0 heavy; zoomed tiles spread across all 4 workers");
	for (const p of bootPorts) {
		const j = p.busy!;
		p.reply({ t: "tile", id: j.id, buf: new ArrayBuffer(0), w: 64, h: 64, ms: 4, heap: baseWasm, wasmBytes: baseWasm, cacheBytes: 0 });
	}
	// Real +18 MiB growth on page 1 (18 -> 36 MiB) marks page 1 heavy; ephemeral text must NOT steal onto cold lane 1 while lane 0 is busy!
	const lane1Before = bootPorts[1]!.sent.length;
	bootPool.request("p1-base", 10, { t: "tile", page: 1, scale: 1, x: 0, y: 0, w: 64, h: 64 }, () => {}, 1);
	bootPool.pump();
	const b1 = bootPorts[0]!.busy!;
	bootPorts[0]!.reply({ t: "tile", id: b1.id, buf: new ArrayBuffer(0), w: 64, h: 64, ms: 20, heap: 36 * 1024 * 1024, wasmBytes: 36 * 1024 * 1024, cacheBytes: 0 });
	bootPool.request("p1-z0", 10, { t: "tile", page: 1, scale: 2, x: 0, y: 0, w: 64, h: 64 }, () => {}, 0.25);
	bootPool.request("text:1", 500, { t: "text", page: 1, images: false, ephemeral: true }, () => {}, 0);
	bootPool.pump();
	assert.equal(bootPorts[0]!.busy?.page, 1);
	assert.equal(bootPorts[1]!.sent.length, lane1Before, "ephemeral text for heavy page 1 must not steal onto cold lane 1");
});

test("cold-page probe holds sibling tiles and text in RAM/Range mode without starving LOOKAHEAD or first-paint", () => {
	// 1. Base tile (frac=1) + sharp tiles + non-ephemeral text:0 queued together for cold page 0:
	// only 1 worker probes page 0 (text:0 must NOT steal onto idle lane 1 and break heavy-page isolation),
	// while idle workers still render other pages (page 1 base).
	const ports = Array.from({ length: 4 }, () => new FakePort());
	const pool = new RasterPool(ports as unknown as MessagePort[]);
	const baseWasm = 18 * 1024 * 1024;
	for (const p of ports) {
		p.reply({ t: "opened", pageCount: 10, sizes: [[0, 612, 792]], info: { pageCount: 10, encrypted: false, hasForm: false }, heap: baseWasm, wasmBytes: baseWasm, cacheBytes: 0 });
	}
	pool.request("p0-base", 0, { t: "tile", page: 0, scale: 1, x: 0, y: 0, w: 256, h: 256 }, () => {}, 1);
	pool.request("p1-base", 1, { t: "tile", page: 1, scale: 1, x: 0, y: 0, w: 256, h: 256 }, () => {}, 1);
	for (let i = 0; i < 4; i++) {
		pool.request(`p0-s${i}`, 10 + i, { t: "tile", page: 0, scale: 2, x: i * 64, y: 0, w: 64, h: 64 }, () => {}, 0.25);
	}
	pool.request("text:0", 20, { t: "text", page: 0, images: false }, () => {}, 0);
	pool.pump();
	assert.equal(ports.filter((p) => p.busy?.page === 0).length, 1, "cold page 0 must probe on 1 worker (neither sharp tiles nor text:0 may replicate it)");
	assert.equal(ports.filter((p) => p.busy?.page === 1).length, 1, "idle worker still probes cold page 1 in parallel");

	// When page 0 base completes with heavy +40 MiB WASM growth, sharp tiles stay affine to lane 0 instead of replicating to lanes 2 & 3.
	const p0Job = ports[0]!.busy!;
	ports[0]!.reply({ t: "tile", id: p0Job.id, buf: new ArrayBuffer(0), w: 256, h: 256, ms: 40, heap: 58 * 1024 * 1024, wasmBytes: 58 * 1024 * 1024, cacheBytes: 0 });
	assert.equal(ports[0]!.busy?.page, 0, "lane 0 continues with page 0 sharp tile");
	assert.equal(ports.filter((p) => p.busy?.page === 0).length, 1, "heavy page 0 must not replicate to cold lanes 2 & 3 after base probe");

	// When page 1 base completes light (+0 MiB growth), sharp tiles for page 1 fan out immediately across idle workers.
	const p1Job = ports[1]!.busy!;
	ports[1]!.reply({ t: "tile", id: p1Job.id, buf: new ArrayBuffer(0), w: 256, h: 256, ms: 4, heap: baseWasm, wasmBytes: baseWasm, cacheBytes: 0 });
	for (let i = 0; i < 3; i++) {
		pool.request(`p1-s${i}`, 10 + i, { t: "tile", page: 1, scale: 2, x: i * 64, y: 0, w: 64, h: 64 }, () => {}, 0.25);
	}
	pool.pump();
	assert.equal(ports.filter((p) => p.busy?.page === 1).length, 3, "light page 1 sharp tiles fan out across all 3 available workers after base probe");

	// 2. Eager base tile on lane 0 in RAM mode allows at most 1 fast visible sharp helper (priority < 20)
	// so first-paint never stalls, while holding remaining sharp tiles + text:0 and never starving LOOKAHEAD (>64 tiles).
	const ePorts = Array.from({ length: 4 }, () => new FakePort());
	const ePool = new RasterPool(ePorts as unknown as MessagePort[]);
	ePorts[0]!.reply({
		t: "opened",
		pageCount: 10,
		sizes: [[0, 612, 792]],
		info: { pageCount: 10, encrypted: false, hasForm: false },
		eager: { page: 0, scale: 1, w: 256, h: 256, baked: false, bakeTag: "" },
		heap: baseWasm,
		wasmBytes: baseWasm,
		cacheBytes: 0,
	});
	for (let i = 1; i < 4; i++) {
		ePorts[i]!.reply({ t: "opened", pageCount: 10, sizes: [[0, 612, 792]], info: { pageCount: 10, encrypted: false, hasForm: false }, heap: baseWasm, wasmBytes: baseWasm, cacheBytes: 0 });
	}
	// Queue 70 sharp tiles for page 0 (> LOOKAHEAD=64) + text:0 + lower-priority page 1 base & outline.
	for (let i = 0; i < 70; i++) {
		ePool.request(`e0-s${i}`, 10 + i * 0.01, { t: "tile", page: 0, scale: 2, x: i * 64, y: 0, w: 64, h: 64 }, () => {}, 0.25);
	}
	ePool.request("text:0", 20, { t: "text", page: 0, images: false }, () => {}, 0);
	ePool.request("p1-base", 25, { t: "tile", page: 1, scale: 1, x: 0, y: 0, w: 256, h: 256 }, () => {}, 1);
	ePool.request("outline", 400, { t: "outline", page: -1 }, () => {}, 0);
	ePool.pump();
	assert.equal(ePorts.filter((p) => p.busy?.page === 0).length, 1, "RAM eager allows at most 1 fast-paint visible helper on cold page 0");
	assert.equal(ePorts.some((p) => p.busy?.page === 1), true, "70 held page-0 tiles must not consume LOOKAHEAD and starve page 1 base");
	assert.equal(ePorts.some((p) => p.sent.some((m) => m.t === "outline")), true, "70 held page-0 tiles must not starve outline job");
	assert.equal(ePorts.some((p) => p.sent.some((m) => m.t === "text" && m.page === 0)), false, "text:0 waits for eager/probe completion");

	// 3. Remote mode during eager holds ALL page-0 jobs (including text:0 and visible tiles) to avoid duplicate Range XHRs;
	// if eager fails, held jobs dispatch immediately on pump.
	const rPorts = Array.from({ length: 2 }, () => new FakePort());
	const rPool = new RasterPool(rPorts as unknown as MessagePort[]);
	rPool.affinity = true;
	rPorts[0]!.reply({
		t: "opened",
		pageCount: 10,
		sizes: [[0, 612, 792]],
		info: { pageCount: 10, encrypted: false, hasForm: false },
		eager: { page: 0, scale: 1, w: 256, h: 256, baked: false, bakeTag: "" },
		heap: baseWasm,
		wasmBytes: baseWasm,
		cacheBytes: 0,
	});
	rPorts[1]!.reply({ t: "opened", pageCount: 10, sizes: [[0, 612, 792]], info: { pageCount: 10, encrypted: false, hasForm: false }, heap: baseWasm, wasmBytes: baseWasm, cacheBytes: 0 });
	rPool.request("r0-s0", 10, { t: "tile", page: 0, scale: 2, x: 0, y: 0, w: 64, h: 64 }, () => {}, 0.25);
	rPool.request("text:0", 20, { t: "text", page: 0, images: false }, () => {}, 0);
	rPool.pump();
	assert.equal(rPorts[1]!.sent.length, 0, "remote eager must hold both tiles and text:0 off lane 1");
	// Eager fails -> lane 0 clears eager and held jobs dispatch immediately (no stall).
	rPorts[0]!.reply({ t: "eager-tile", page: 0, scale: 1, w: 256, h: 256, baked: false, bakeTag: "", failed: true, ms: 5, heap: baseWasm, wasmBytes: baseWasm, cacheBytes: 0 });
	assert.ok(rPorts[0]!.sent.length > 0, "failed eager-tile releases held page-0 jobs without stalling");

	// 4. Full-page (frac>=1) eager helper stays capped at 1 helper across repeated pump() calls,
	// and dropping/replacing an unwanted eager helper sends a cancel signal promptly.
	const hPorts = Array.from({ length: 4 }, () => new FakePort());
	const hPool = new RasterPool(hPorts as unknown as MessagePort[]);
	hPorts[0]!.reply({
		t: "opened",
		pageCount: 10,
		sizes: [[0, 612, 792]],
		info: { pageCount: 10, encrypted: false, hasForm: false },
		eager: { page: 0, scale: 1, w: 256, h: 256, baked: false, bakeTag: "light" },
		heap: baseWasm,
		wasmBytes: baseWasm,
		cacheBytes: 0,
	});
	for (let i = 1; i < 4; i++) {
		hPorts[i]!.reply({ t: "opened", pageCount: 10, sizes: [[0, 612, 792]], info: { pageCount: 10, encrypted: false, hasForm: false }, heap: baseWasm, wasmBytes: baseWasm, cacheBytes: 0 });
	}
	hPool.request("h0-full", 0, { t: "tile", page: 0, scale: 1, x: 0, y: 0, w: 256, h: 256 }, () => {}, 1);
	hPool.request("h0-s0", 10, { t: "tile", page: 0, scale: 2, x: 0, y: 0, w: 64, h: 64 }, () => {}, 0.25);
	hPool.pump();
	hPool.pump();
	assert.equal(hPorts.filter((p) => p.busy?.page === 0).length, 1, "frac>=1 eager helper must not leak a second helper on subsequent pump()");
	const helperPort = hPorts.find((p) => p.busy?.page === 0)!;
	hPool.retain(new Set(["h0-z2"]));
	hPool.request("h0-z2", 10, { t: "tile", page: 0, scale: 2, x: 64, y: 0, w: 64, h: 64 }, () => {}, 0.25);
	hPool.pump();
	assert.equal(helperPort.sent.some((m) => m.t === "cancel"), true, "unwanted eager helper tile must be cancelled when replaced by a new urgent tile");
});

test("onMemoryCheck fires before pump() so a bloated offscreen lane is recycled before receiving the next job, guards concurrent/baseline/dead-boot recycling, and handles redundant visible pages", () => {
	const ports = Array.from({ length: 4 }, () => new FakePort());
	const pool = new RasterPool(ports as unknown as MessagePort[]);
	const restarts: number[] = [];
	pool.onRestart = (idx) => restarts.push(idx);
	const MB = 1024 * 1024;
	// Open lanes 0..2 at realistic 20 MiB baseline; leave lane 3 permanently unbooted (ready: false, retired: false) to verify it never deadlocks recycling.
	for (let i = 0; i < 3; i++) {
		ports[i]!.reply({ t: "opened", pageCount: 20, sizes: [[0, 612, 792]], info: { pageCount: 20, encrypted: false, hasForm: false }, heap: 20 * MB, wasmBytes: 20 * MB, cacheBytes: 0 });
	}
	// Seed lanes 0..2 with real post-open WASM growth (110 MiB each -> 330 MiB total).
	pool.request("p5-base", 10, { t: "tile", page: 5, scale: 1, x: 0, y: 0, w: 256, h: 256 }, () => {}, 1);
	pool.request("p6-base", 15, { t: "tile", page: 6, scale: 1, x: 0, y: 0, w: 256, h: 256 }, () => {}, 1);
	pool.request("p7-base", 16, { t: "tile", page: 7, scale: 1, x: 0, y: 0, w: 256, h: 256 }, () => {}, 1);
	pool.pump();
	ports[0]!.reply({ t: "tile", id: ports[0]!.busy!.id, buf: new ArrayBuffer(0), w: 256, h: 256, ms: 10, heap: 110 * MB, wasmBytes: 110 * MB, cacheBytes: 0 });
	ports[1]!.reply({ t: "tile", id: ports[1]!.busy!.id, buf: new ArrayBuffer(0), w: 256, h: 256, ms: 10, heap: 110 * MB, wasmBytes: 110 * MB, cacheBytes: 0 });
	ports[2]!.reply({ t: "tile", id: ports[2]!.busy!.id, buf: new ArrayBuffer(0), w: 256, h: 256, ms: 10, heap: 110 * MB, wasmBytes: 110 * MB, cacheBytes: 0 });

	// Now queue 4 jobs across the 3 ready lanes so p8 waits in queue; enable onMemoryCheck.
	pool.request("p5-t2", 10, { t: "tile", page: 5, scale: 1, x: 0, y: 0, w: 256, h: 256 }, () => {}, 1);
	pool.request("p6-t2", 15, { t: "tile", page: 6, scale: 1, x: 0, y: 0, w: 256, h: 256 }, () => {}, 1);
	pool.request("p7-t2", 16, { t: "tile", page: 7, scale: 1, x: 0, y: 0, w: 256, h: 256 }, () => {}, 1);
	pool.request("p8-base", 17, { t: "tile", page: 8, scale: 1, x: 0, y: 0, w: 256, h: 256 }, () => {}, 1);
	pool.pump();
	const p5Job = ports[0]!.busy!;
	pool.onMemoryCheck = () => {
		pool.recycleBloated(320 * MB, new Set([0]), false, 96 * MB);
	};
	// Lane 0 finishes p5 at 140 MiB (total 360 MiB > 320 MiB): onMemoryCheck runs BEFORE pump() so lane 0 is recycled instead of taking p8,
	// even though lane 3 never booted.
	ports[0]!.reply({ t: "tile", id: p5Job.id, buf: new ArrayBuffer(0), w: 256, h: 256, ms: 30, heap: 140 * MB, wasmBytes: 140 * MB, cacheBytes: 0 });
	assert.deepEqual(restarts, [0], "bloated idle lane 0 recycled before pump() dispatched queued p8 to it");
	assert.equal(ports[0]!.sent.some((m) => m.t === "tile" && m.page === 8), false, "recycled lane 0 must not receive p8");

	// Replace lane 0 (still unready/restarting): foreground recycleBloated must NOT recycle lane 1 concurrently.
	const fresh0 = new FakePort();
	pool.replace(0, fresh0 as unknown as MessagePort);
	const p6Job = ports[1]!.busy!;
	ports[1]!.reply({ t: "tile", id: p6Job.id, buf: new ArrayBuffer(0), w: 256, h: 256, ms: 30, heap: 230 * MB, wasmBytes: 230 * MB, cacheBytes: 0 });
	assert.deepEqual(restarts, [0], "must not recycle lane 1 concurrently while recycled lane 0 is still restarting");
	assert.equal(ports[1]!.sent.some((m) => m.t === "tile" && m.page === 8), true, "remaining ready lane 1 takes queued p8");

	// Once replacement lane 0 opens (even with a high 120 MiB openWasmBytes baseline!) and pool goes idle, onIdle fires,
	// lane 0 is skipped (0 growth above openWasmBytes), and lane 1 can be recycled.
	let idles = 0;
	pool.onIdle = () => idles++;
	const p7Job = ports[2]!.busy!;
	const p8Job = ports[1]!.busy!;
	ports[2]!.reply({ t: "tile", id: p7Job.id, buf: new ArrayBuffer(0), w: 256, h: 256, ms: 5, heap: 110 * MB, wasmBytes: 110 * MB, cacheBytes: 0 });
	ports[1]!.reply({ t: "tile", id: p8Job.id, buf: new ArrayBuffer(0), w: 256, h: 256, ms: 5, heap: 230 * MB, wasmBytes: 230 * MB, cacheBytes: 0 });
	const beforeOpenIdles = idles;
	fresh0.reply({ t: "opened", pageCount: 20, sizes: [[0, 612, 792]], info: { pageCount: 20, encrypted: false, hasForm: false }, heap: 120 * MB, wasmBytes: 120 * MB, cacheBytes: 0 });
	assert.equal(idles, beforeOpenIdles + 1, "replacement lane opening when pool is idle triggers onIdle");
	assert.equal(pool.recycleBloated(320 * MB, new Set([0]), false, 96 * MB), true, "once replacement lane 0 is ready, bloated lane 1 recycles");
	assert.deepEqual(restarts, [0, 1]);

	// Baseline guard: when all ready lanes are at their openWasmBytes baseline, recycleBloated must return false (no infinite respawn loop).
	const fresh1 = new FakePort();
	pool.replace(1, fresh1 as unknown as MessagePort);
	fresh1.reply({ t: "opened", pageCount: 20, sizes: [[0, 612, 792]], info: { pageCount: 20, encrypted: false, hasForm: false }, heap: 120 * MB, wasmBytes: 120 * MB, cacheBytes: 0 });
	// Sole holder of visible page 7 (lane 2, +90 MiB growth) must NOT be recycled with allowIdleVisible=false even when pool is idle (pending === 0).
	pool.onMemoryCheck = () => {};
	assert.equal(pool.pending, 0);
	assert.equal(pool.recycleBloated(200 * MB, new Set([7]), false, 96 * MB, false), false, "sole visible-page holder must not be recycled on transient pending===0 when allowIdleVisible=false");
	// Redundant warm copy check WHILE pending > 0: load light visible page 3 onto both ports[2] (already bloated at 110 MiB, +5 MiB < HEAVY_PAGE_WASM_DELTA)
	// and fresh0 so both hold visible page 3, then keep fresh1 busy on page 9 (pending > 0) and prove Pass 2 recycles bloated lane 2 via redundant-copy branch.
	pool.request("p3-a", 10, { t: "tile", page: 3, scale: 1, x: 0, y: 0, w: 256, h: 256 }, () => {}, 1);
	pool.pump();
	const p3Base = [fresh0, fresh1, ports[2]!].find((p) => p.busy?.page === 3)!;
	p3Base.reply({ t: "tile", id: p3Base.busy!.id, buf: new ArrayBuffer(0), w: 256, h: 256, ms: 5, heap: (p3Base === ports[2] ? 112 : 122) * MB, wasmBytes: (p3Base === ports[2] ? 112 : 122) * MB, cacheBytes: 0 });
	// Now page 3 is known light (0 overhead): queue 3 concurrent sharp tiles so ALL 3 ready lanes (including bloated lane 2) load page 3.
	pool.request("p3-s0", 10, { t: "tile", page: 3, scale: 2, x: 0, y: 0, w: 64, h: 64 }, () => {}, 0.25);
	pool.request("p3-s1", 10, { t: "tile", page: 3, scale: 2, x: 64, y: 0, w: 64, h: 64 }, () => {}, 0.25);
	pool.request("p3-s2", 10, { t: "tile", page: 3, scale: 2, x: 128, y: 0, w: 64, h: 64 }, () => {}, 0.25);
	pool.pump();
	const p3Lanes = [fresh0, fresh1, ports[2]!].filter((p) => p.busy?.page === 3);
	assert.equal(p3Lanes.length, 3, "all 3 ready lanes must load light visible page 3 to create redundant warm copies");
	// Complete page 3 on lane 2 and one other lane while leaving the 3rd lane busy (pending > 0).
	ports[2]!.reply({ t: "tile", id: ports[2]!.busy!.id, buf: new ArrayBuffer(0), w: 64, h: 64, ms: 5, heap: 115 * MB, wasmBytes: 115 * MB, cacheBytes: 0 });
	fresh0.reply({ t: "tile", id: fresh0.busy!.id, buf: new ArrayBuffer(0), w: 64, h: 64, ms: 5, heap: 122 * MB, wasmBytes: 122 * MB, cacheBytes: 0 });
	assert.ok(pool.pending > 0, "pool must remain active (pending > 0) to prove redundant-copy branch independently of idle");
	// Note: lane 2 holds visible page 3 (redundant with fresh0) and page 7 (not in visible set [3]), and grew +95 MiB over open baseline.
	assert.equal(pool.recycleBloated(200 * MB, new Set([3]), false, 96 * MB, false), true, "Pass 2 recycles bloated lane 2 while pending > 0 because fresh0 redundantly holds visible page 3");
	assert.deepEqual(restarts, [0, 1, 2]);

	// Failed voluntary recycle: loadFailed retires the restarting lane, clears restarting, and fires onIdle when pending===0
	// so future recycles are never deadlocked.
	for (const p of [fresh0, fresh1]) {
		if (p.busy) p.reply({ t: "tile", id: p.busy.id, buf: new ArrayBuffer(0), w: 64, h: 64, ms: 5, heap: 160 * MB, wasmBytes: 160 * MB, cacheBytes: 0 });
	}
	const doomed2 = new FakePort();
	pool.replace(2, doomed2 as unknown as MessagePort);
	assert.equal(pool.recycleBloated(200 * MB, new Set([99]), false, 96 * MB, false), false, "restarting lane 2 blocks concurrent recycle before loadFailed");
	const beforeFailIdles = idles;
	doomed2.reply({ t: "error", message: "worker load failed", code: "wasm", phase: "engine-load" });
	assert.equal(idles, beforeFailIdles + 1, "loadFailed retiring a restarting lane triggers onIdle when pending === 0");
	// Put page 11 exclusively on one lane (while the other holds page 3) so both ready lanes are sole holders of visible pages [3, 11]:
	// allowIdleVisible=false must refuse, and allowIdleVisible=true must recycle the heavier bloated one when truly idle.
	pool.request("p11-sole", 10, { t: "tile", page: 11, scale: 1, x: 0, y: 0, w: 256, h: 256 }, () => {}, 1);
	pool.pump();
	const p11Lane = [fresh0, fresh1].find((p) => p.busy?.page === 11)!;
	// 200 MiB >= WASM_CACHE_HARD_BYTES (192 MiB) shrinks p11Lane's LRU to [11] only, making [11] and [3] strictly disjoint sole holders.
	p11Lane.reply({ t: "tile", id: p11Lane.busy!.id, buf: new ArrayBuffer(0), w: 256, h: 256, ms: 5, heap: 200 * MB, wasmBytes: 200 * MB, cacheBytes: 0 });
	assert.equal(pool.recycleBloated(200 * MB, new Set([3, 11]), false, 96 * MB, false), false, "sole visible-page holders must not recycle when allowIdleVisible=false");
	assert.equal(pool.recycleBloated(200 * MB, new Set([3, 11]), false, 96 * MB, true), true, "after failed recycle retires, truly-idle allowIdleVisible=true recycles sole visible-page holder");
	assert.equal(restarts.length, 4);
});

test("rangeCacheLimit bounds per-worker range cache by worker count and steps down under WASM heap pressure", async () => {
	const mod = (await import("../src/raster-pool.ts")) as Record<string, unknown>;
	const rangeCacheLimit = mod.rangeCacheLimit as ((wasmBytes: number, workerCount?: number, baseMax?: number) => number) | undefined;
	assert.equal(typeof rangeCacheLimit, "function", "rangeCacheLimit must be exported");
	const MB = 1024 * 1024;
	// Pool-aware base caps: 1 worker keeps 24 MiB, 2 workers 16 MiB each, 4 workers 12 MiB each (48 MiB total vs 96 MiB).
	assert.equal(rangeCacheLimit!(16 * MB, 1), 24 * MB);
	assert.equal(rangeCacheLimit!(16 * MB, 2), 16 * MB);
	assert.equal(rangeCacheLimit!(16 * MB, 4), 12 * MB);
	// Monotonic step-down as WASM linear memory crosses LOW/SOFT/HARD thresholds.
	assert.equal(rangeCacheLimit!(WASM_CACHE_LOW_BYTES, 4), 8 * MB);
	assert.equal(rangeCacheLimit!(WASM_CACHE_SOFT_BYTES, 4), 6 * MB);
	assert.equal(rangeCacheLimit!(WASM_CACHE_HARD_BYTES, 4), 4 * MB);
	assert.equal(rangeCacheLimit!(WASM_CACHE_HARD_BYTES, 1), 4 * MB);
	// Explicit baseMax is honored and clamped under pressure.
	assert.equal(rangeCacheLimit!(16 * MB, 1, 12 * MB), 12 * MB);
	assert.equal(rangeCacheLimit!(WASM_CACHE_LOW_BYTES, 1, 12 * MB), 8 * MB);
});

test("remote eager tile holds sibling-page jobs off secondary lanes until first paint finishes to avoid pre-paint sync XHR contention", () => {
	const ports = Array.from({ length: 3 }, () => new FakePort());
	const pool = new RasterPool(ports as unknown as MessagePort[]);
	pool.affinity = true;
	const baseWasm = 20 * 1024 * 1024;
	ports[0]!.reply({
		t: "opened",
		pageCount: 10,
		sizes: [
			[0, 612, 792],
			[1, 612, 792],
		],
		info: { pageCount: 10, encrypted: false, hasForm: false },
		eager: { page: 0, scale: 1, w: 256, h: 256, baked: false, bakeTag: "" },
		heap: baseWasm,
		wasmBytes: baseWasm,
		cacheBytes: 0,
	});
	ports[1]!.reply({ t: "opened", pageCount: 10, sizes: [], info: { pageCount: 10, encrypted: false, hasForm: false }, heap: baseWasm, wasmBytes: baseWasm, cacheBytes: 0 });
	ports[2]!.reply({ t: "opened", pageCount: 10, sizes: [], info: { pageCount: 10, encrypted: false, hasForm: false }, heap: baseWasm, wasmBytes: baseWasm, cacheBytes: 0 });

	// Page 1 is partially visible in the initial viewport: in remote Range mode it must wait for lane 0's eager first paint.
	pool.request("p1-base", 10, { t: "tile", page: 1, scale: 1, x: 0, y: 0, w: 256, h: 256 }, () => {}, 1);
	pool.request("p2-base", 15, { t: "tile", page: 2, scale: 1, x: 0, y: 0, w: 256, h: 256 }, () => {}, 1);
	pool.pump();
	assert.equal(ports[1]!.sent.length, 0, "lane 1 must not fire competing Range XHRs for page 1 before eager first paint finishes");
	assert.equal(ports[2]!.sent.length, 0, "lane 2 must stay idle before eager first paint finishes");

	// Once eager finishes, waiting sibling pages dispatch immediately across secondary lanes.
	ports[0]!.reply({ t: "eager-tile", page: 0, scale: 1, w: 256, h: 256, buf: new ArrayBuffer(0), ms: 10, heap: baseWasm, wasmBytes: baseWasm, cacheBytes: 0 });
	assert.ok(
		ports.some((p) => p.busy?.page === 1),
		"page 1 dispatches immediately after eager-tile finishes",
	);
	assert.ok(
		ports.some((p) => p.busy?.page === 2),
		"page 2 dispatches immediately after eager-tile finishes",
	);
});
