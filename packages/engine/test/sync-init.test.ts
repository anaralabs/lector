// What `createViewer` posts to its workers before it returns, i.e. before the host's running task (a React commit) ends.
import assert from "node:assert/strict";
import { createRequire, register } from "node:module";
import { afterEach, test } from "node:test";
import { pathToFileURL } from "node:url";

// viewer.ts and its DOM helpers use extensionless imports and TS parameter properties;
// transpile them via the installed TypeScript compiler so this test exercises the real createViewer().
const tsUrl = pathToFileURL(createRequire(import.meta.url).resolve("typescript")).href;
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
	if (url.split("?")[0].endsWith(".ts") && !url.includes("node_modules")) {
		const src = await readFile(fileURLToPath(url), "utf8");
		const out = ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } });
		return { format: "module", source: out.outputText, shortCircuit: true };
	}
	return n(url, c);
}
`;
register(`data:text/javascript,${encodeURIComponent(loader)}`);

type Message = { t?: string; [key: string]: unknown };

class FakeWorker extends EventTarget {
	posted: Message[] = [];
	terminated = false;
	onmessage: ((ev: MessageEvent) => void) | null = null;
	name: string;
	constructor(name: string) {
		super();
		this.name = name;
		this.addEventListener("message", (ev) => this.onmessage?.(ev as MessageEvent));
	}
	postMessage(msg: Message) {
		this.posted.push(msg);
	}
	terminate() {
		this.terminated = true;
	}
	emit(data: unknown) {
		this.dispatchEvent(new MessageEvent("message", { data }));
	}
	sent(t: string) {
		return this.posted.filter((m) => m.t === t);
	}
}

class FakeStyle {
	[key: string]: unknown;
	set cssText(css: string) {
		for (const key of Object.keys(this)) delete this[key];
		for (const rule of css.split(";").filter(Boolean)) {
			const [name, value] = rule.split(":") as [string, string];
			this[name.replace(/-(\w)/g, (_, c: string) => c.toUpperCase())] = value;
		}
	}
	getPropertyValue() {
		return "";
	}
	setProperty() {}
}

class FakeElement extends EventTarget {
	style = new FakeStyle();
	dataset: Record<string, string> = {};
	parentElement: FakeElement | null = null;
	tabIndex = -1;
	rectReads = 0;
	size: { width: number; height: number };
	constructor(size = { width: 0, height: 0 }) {
		super();
		this.size = size;
	}
	getBoundingClientRect() {
		this.rectReads++;
		return { left: 0, top: 0, ...this.size };
	}
	getAttribute() {
		return null;
	}
	setAttribute() {}
	removeAttribute() {}
	appendChild(el: FakeElement) {
		el.parentElement = this;
	}
	remove() {
		this.parentElement = null;
	}
	transferControlToOffscreen() {
		return { offscreenOf: this };
	}
}

let touch = false;
const gl = { getExtension: () => null, getParameter: () => "Test GPU", RENDERER: 0 };
const emptyWasm = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]);
Object.assign(globalThis, {
	location: { href: "http://localhost/" },
	window: Object.assign(new EventTarget(), { devicePixelRatio: 2 }),
	document: Object.assign(new EventTarget(), { visibilityState: "visible", createElement: () => new FakeElement() }),
	matchMedia: (q: string) => Object.assign(new EventTarget(), { matches: touch && q.includes("coarse") }),
	getComputedStyle: () => ({ position: "static" }),
	Worker: FakeWorker,
	PointerEvent: class {},
	ResizeObserver: class {
		observe() {}
		disconnect() {}
	},
	OffscreenCanvas: class {
		getContext = () => gl;
	},
	HTMLCanvasElement: FakeElement,
	WebGL2RenderingContext: class {},
	fetch: async () => new Response(emptyWasm, { headers: { "Content-Type": "application/wasm" } }),
});

const { createViewer, disposeWarmWorkers, preloadPdfium, warmupWorkers } = (await import("../src/viewer.ts")) as typeof import("../src/viewer.ts");

const workers: FakeWorker[] = [];
const createWorker = (_url: URL, name: string) => {
	const w = new FakeWorker(name);
	workers.push(w);
	return w as unknown as Worker;
};
const base = { wasmUrl: "/pdfium.wasm", workerUrls: { raster: "/raster.js", core: "/core.js" }, createWorker, workers: 1, textLayer: false };
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const container = (width = 800, height = 600) => new FakeElement({ width, height });
const start = (el: FakeElement, source: Parameters<typeof createViewer>[1], options = {}) => createViewer(el as unknown as HTMLElement, source, { ...base, ...options });

/** A standby pair; with `boot` both workers have booted and pdfium.wasm is compiled. */
async function warm(boot = true) {
	workers.length = 0;
	warmupWorkers({ ...base, offscreen: true });
	await preloadPdfium(base.wasmUrl);
	const [raster, core] = workers as [FakeWorker, FakeWorker];
	if (boot) for (const w of [raster, core]) w.emit({ t: "boot" });
	await settle();
	return { raster, core };
}

afterEach(() => disposeWarmWorkers());

for (const [name, source] of [
	["ArrayBuffer", new ArrayBuffer(8)],
	["Uint8Array", new Uint8Array(8)],
] as const) {
	test(`booted standby workers get init before createViewer returns (${name})`, async () => {
		const { raster, core } = await warm();
		core.posted.length = 0;
		const opening = start(container(), source);

		assert.equal(raster.sent("init").length, 1);
		assert.ok(raster.sent("init")[0]!.module instanceof WebAssembly.Module);
		assert.deepEqual(core.posted.map((m) => m.t), ["init", "hidden", "input"]);
		assert.deepEqual(core.posted[2]!.msg, { type: "resize", w: 800, h: 600, dpr: 2 });

		const viewer = await opening;
		await settle();
		assert.equal(raster.sent("init").length, 1);
		assert.equal(core.sent("input").length, 1);
		viewer.destroy();
	});
}

test("boot and wasm waits read 0 when the host blocks the thread after opening on warm workers", async () => {
	const { raster, core } = await warm();
	let timings: Record<string, number> | null = null;
	const opening = start(container(), new Uint8Array(8), {
		onEvent: (e: { type: string; timings?: Record<string, number> }) => {
			if (e.type === "load") timings = e.timings!;
		},
	});
	const until = performance.now() + 25;
	while (performance.now() < until);
	const viewer = await opening;
	await settle();
	raster.emit({ t: "opened" });
	core.emit({ type: "ready", pages: [], layout: [], info: {}, complete: true });
	core.emit({ type: "painted", page: 0 });
	await settle();
	const { wasmWaitMs, workerBootMs, coreBootMs, readyMs } = timings!;
	assert.deepEqual({ wasmWaitMs, workerBootMs, coreBootMs }, { wasmWaitMs: 0, workerBootMs: 0, coreBootMs: 0 });
	assert.ok(readyMs! >= 25, `the stall still counts towards readyMs, got ${readyMs}`);
	viewer.destroy();
});

test("createViewer reads the container's layout once", async () => {
	const { raster, core } = await warm(false);
	const el = container();
	const opening = start(el, new Uint8Array(8));
	assert.equal(el.rectReads, 1);
	raster.emit({ t: "boot" });
	core.emit({ t: "boot" });
	(await opening).destroy();
});

test("a measured container sizes the canvas before the compositor starts, an unmeasured one leaves it to the compositor", async () => {
	for (const [w, h, width, height] of [
		[640, 480.5, "640px", "480.5px"],
		[0, 0, undefined, undefined],
	] as const) {
		const { raster, core } = await warm(false);
		const viewer = await start(container(w, h), new Uint8Array(8));
		await settle();
		const { style } = viewer.canvas as unknown as FakeElement;
		assert.deepEqual([style.width, style.height, style.visibility], [width, height, undefined]);
		// Workers that were still booting are sent nothing until they have, then everything in order.
		assert.equal(raster.posted.length + core.posted.length, 0);
		raster.emit({ t: "boot" });
		core.emit({ t: "boot" });
		await settle();
		assert.equal(raster.sent("init").length, 1);
		assert.deepEqual(core.posted.slice(0, 3).map((m) => m.t), ["init", "hidden", "input"]);
		viewer.destroy();
	}
});

test("a promised source starts the compositor at once and the raster worker when it settles", async () => {
	const { raster, core } = await warm();
	let deliver: (b: Uint8Array) => void = () => {};
	const opening = start(container(), new Promise<Uint8Array>((resolve) => (deliver = resolve)));
	assert.equal(core.sent("init").length, 1);
	await settle();
	assert.equal(raster.sent("init").length, 0);
	deliver(new Uint8Array(8));
	const viewer = await opening;
	await settle();
	assert.equal(raster.sent("init").length, 1);
	viewer.destroy();
});

test("recycled workers get init right behind reset, and the reused canvas stays hidden until it is redrawn", async () => {
	const { raster, core } = await warm();
	const first = await start(container(), new Uint8Array(8));
	await settle();
	raster.emit({ t: "opened" });
	core.emit({ t: "core-started", glInitMs: 0 });
	first.destroy();

	const el = container();
	const seen: string[] = [];
	const opening = start(el, new Uint8Array(8), { onEvent: (e: { type: string }) => seen.push(e.type) });
	assert.deepEqual(raster.posted.slice(-2).map((m) => m.t), ["reset", "init"]);
	assert.deepEqual(core.posted.slice(-4).map((m) => m.t), ["reset", "init", "hidden", "input"]);
	assert.equal(core.posted.at(-3)!.reuseCompositor, true);
	const viewer = await opening;
	const { style } = viewer.canvas as unknown as FakeElement;
	assert.deepEqual([style.width, style.height, style.visibility], ["800px", "600px", "hidden"]);

	// Still from the first viewer: dropped until this viewer's reset is done.
	core.emit({ type: "resized", w: 1, h: 1 });
	assert.deepEqual([style.width, style.visibility, seen.length], ["800px", "hidden", 0]);
	core.emit({ t: "reset-done", token: core.sent("reset")[0]!.token });
	core.emit({ type: "resized", w: 800, h: 600 });
	assert.deepEqual([style.width, style.visibility, seen], ["800px", "", ["resized"]]);
	viewer.destroy();
});

test("canvas2d stays off the GPU once this page lost its context, until the browser restores one", async () => {
	const cpu2d = async (compositor: "auto" | "canvas2d", events: object[] = []) => {
		const { core } = await warm();
		const viewer = await start(container(), new Uint8Array(8), { compositor });
		await settle();
		const { options } = core.sent("init")[0] as { options?: { cpu2d?: boolean } };
		for (const e of events) core.emit(e);
		viewer.destroy();
		disposeWarmWorkers();
		return options!.cpu2d;
	};
	assert.equal(await cpu2d("canvas2d"), false);
	assert.equal(await cpu2d("auto", [{ type: "error", message: "lost", code: "gpu", phase: "render" }]), false);
	assert.equal(await cpu2d("canvas2d"), true, "a host recovering with canvas2d must not open a GPU canvas again");
	assert.equal(await cpu2d("auto", [{ type: "restored" }]), true);
	assert.equal(await cpu2d("canvas2d"), false);
});

test("the first paint replenishes a standby pair for hosts that never warmed one, except on touch devices", async () => {
	// The pool remembers earlier warmups and disposals, so this needs a page of its own.
	const fresh = (await import(`../src/viewer.ts?unwarmed`)) as typeof import("../src/viewer.ts");
	for (const [phone, spawned] of [[true, 0], [false, 2]] as const) {
		touch = phone;
		workers.length = 0;
		const viewer = await fresh.createViewer(container() as unknown as HTMLElement, new Uint8Array(8), base);
		const [core] = workers.filter((w) => w.name === "lector-compositor");
		for (const w of [...workers]) w.emit({ t: "boot" });
		await settle();
		const before = workers.length;
		core!.emit({ type: "ready", pages: [], layout: [], info: {}, complete: true });
		core!.emit({ type: "painted", page: 0 });
		await new Promise((resolve) => setTimeout(resolve, 5));
		assert.equal(workers.length - before, spawned, `touch ${phone}`);
		viewer.destroy();
	}
	touch = false;
	fresh.disposeWarmWorkers();
});

test("destroying a modern-WASM blob viewer terminates a busy raster worker instead of parking it, while still parking an idle one", async () => {
	const modernBase = { ...base, modernWasmUrl: "/pdfium-modern.wasm" };
	workers.length = 0;
	warmupWorkers({ ...modernBase, offscreen: true });
	await preloadPdfium(modernBase.modernWasmUrl);
	const [busyRaster, busyCore] = workers as [FakeWorker, FakeWorker];
	for (const w of [busyRaster, busyCore]) w.emit({ t: "boot" });
	await settle();

	const first = await createViewer(container() as unknown as HTMLElement, new Uint8Array(8), modernBase);
	await settle();
	busyRaster.emit({ t: "opened" });
	busyCore.emit({ t: "core-started", glInitMs: 0 });
	busyRaster.emit({ t: "busy", on: true });
	first.destroy();

	assert.equal(busyRaster.terminated, true, "busy modern-WASM worker must be terminated, not parked");
	assert.equal(busyRaster.sent("reset").length, 0);

	// A subsequent open must spawn a fresh raster worker instead of claiming the terminated one.
	const afterBusy = await createViewer(container() as unknown as HTMLElement, new Uint8Array(8), modernBase);
	const freshRaster = workers.filter((w) => w.name.startsWith("lector-raster-") && w !== busyRaster);
	assert.equal(freshRaster.length, 1);
	assert.equal(freshRaster[0]!.terminated, false);
	afterBusy.destroy();

	// Once idle, a modern-WASM worker is still parked cleanly for the next open.
	workers.length = 0;
	warmupWorkers({ ...modernBase, offscreen: true });
	const [idleRaster, idleCore] = workers as [FakeWorker, FakeWorker];
	for (const w of [idleRaster, idleCore]) w.emit({ t: "boot" });
	await settle();

	const second = await createViewer(container() as unknown as HTMLElement, new Uint8Array(8), modernBase);
	await settle();
	idleRaster.emit({ t: "opened" });
	idleCore.emit({ t: "core-started", glInitMs: 0 });
	idleRaster.emit({ t: "busy", on: true });
	idleRaster.emit({ t: "busy", on: false });
	second.destroy();

	assert.equal(idleRaster.terminated, false, "idle modern-WASM worker should still be parked");
	assert.equal(idleRaster.sent("reset").length, 1);
});
