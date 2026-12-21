import assert from "node:assert/strict";
import { test } from "node:test";
import { TextLayer, type TextLayerLine } from "../src/text-layer.ts";

class FakeNode {
	parentNode: FakeElement | null = null;
	remove() {
		if (!this.parentNode) return;
		const i = this.parentNode.children.indexOf(this);
		if (i >= 0) this.parentNode.children.splice(i, 1);
		this.parentNode = null;
	}
}

class FakeText extends FakeNode {
	textContent: string;
	constructor(textContent: string) {
		super();
		this.textContent = textContent;
	}
}

class FakeElement extends FakeNode {
	children: FakeNode[] = [];
	attrs = new Map<string, string>();
	dataset: Record<string, string> = {};
	style: Record<string, string> = { opacity: "", transform: "" };
	className = "";
	dir = "";
	textContent = "";
	tagName: string;
	constructor(tagName: string) {
		super();
		this.tagName = tagName;
	}
	setAttribute(k: string, v: string) {
		this.attrs.set(k, v);
	}
	appendChild(child: FakeNode) {
		if (child instanceof FakeFragment) {
			for (const c of child.children.splice(0)) this.appendChild(c);
			return child;
		}
		child.remove();
		child.parentNode = this;
		this.children.push(child);
		return child;
	}
	insertBefore(child: FakeNode, ref: FakeNode | null) {
		child.remove();
		child.parentNode = this;
		if (!ref) {
			this.children.push(child);
			return child;
		}
		const idx = this.children.indexOf(ref);
		if (idx < 0) this.children.push(child);
		else this.children.splice(idx, 0, child);
		return child;
	}
	getContext() {
		return {
			font: "",
			measureText: (t: string) => ({ width: t.length * 50 }),
		};
	}
}

class FakeFragment extends FakeNode {
	children: FakeNode[] = [];
	appendChild(child: FakeNode) {
		this.children.push(child);
		return child;
	}
}

function withFakeDom<T>(fn: (container: FakeElement, flushIdle: () => void) => Promise<T> | T) {
	const origDoc = globalThis.document;
	const origRIC = globalThis.requestIdleCallback;
	const origCIC = globalThis.cancelIdleCallback;
	const origOffscreen = globalThis.OffscreenCanvas;
	let nextIdle = 1;
	const idleCbs = new Map<number, () => void>();
	(globalThis as unknown as { document: unknown }).document = {
		createElement: (tag: string) => new FakeElement(tag.toUpperCase()),
		createDocumentFragment: () => new FakeFragment(),
		createTextNode: (t: string) => new FakeText(t),
	};
	(globalThis as unknown as { OffscreenCanvas: unknown }).OffscreenCanvas = undefined;
	(globalThis as unknown as { requestIdleCallback: unknown }).requestIdleCallback = (cb: () => void) => {
		const id = nextIdle++;
		idleCbs.set(id, cb);
		return id;
	};
	(globalThis as unknown as { cancelIdleCallback: unknown }).cancelIdleCallback = (id: number) => {
		idleCbs.delete(id);
	};
	const flushIdle = () => {
		for (const [id, cb] of [...idleCbs]) {
			idleCbs.delete(id);
			cb();
		}
	};
	const container = new FakeElement("DIV");
	const restore = () => {
		(globalThis as unknown as { document: unknown }).document = origDoc;
		(globalThis as unknown as { requestIdleCallback: unknown }).requestIdleCallback = origRIC;
		(globalThis as unknown as { cancelIdleCallback: unknown }).cancelIdleCallback = origCIC;
		(globalThis as unknown as { OffscreenCanvas: unknown }).OffscreenCanvas = origOffscreen;
	};
	return Promise.resolve(fn(container, flushIdle)).finally(restore);
}

const makeLayout = (n: number) => Array.from({ length: n }, (_, i) => ({ x: 0, y: i * 800, w: 600, h: 780 }));
const sampleLines = (p: number): TextLayerLine[] => [{ text: `Page ${p} line`, x: 10, y: 20, w: 120, h: 12 }];

test("TextLayer defers DOM sync and worker loads during WebGL2 scroll while keeping transform live, then loads landed pages in parallel", async () => {
	await withFakeDom(async (container, flushIdle) => {
		const requested: number[] = [];
		const resolvers = new Map<number, (lines: TextLayerLine[]) => void>();
		const layer = new TextLayer(container as unknown as HTMLElement, (page) => {
			requested.push(page);
			return new Promise<TextLayerLine[]>((resolve) => {
				resolvers.set(page, resolve);
			});
		});
		layer.setViewport(800, 900);
		layer.setLayout(makeLayout(40));

		// Simulate active WebGL2 scroll (moving=true, hide=false) BEFORE the initial idle callback fires:
		// opacity stays visible and transform updates smoothly, while idle sync bails and marks dirty.
		layer.setCamera({ x: 0, y: 0, zoom: 1 }, true, false);
		assert.equal(layer.root.style.opacity, "", "WebGL2 scroll must not hide existing spans");
		flushIdle();
		assert.deepEqual(requested, [], "idle sync scheduled before scroll must bail while moving=true");

		// Scroll rapidly across pages 5..25 while moving=true, hide=false.
		for (let p = 5; p <= 25; p += 2) {
			layer.setCamera({ x: 0, y: p * 800, zoom: 1 }, true, false);
			flushIdle();
		}
		assert.equal(layer.root.style.transform, "matrix(1,0,0,1,0,-20000)", "WebGL2 transform stays synchronized during scroll");
		assert.equal(layer.root.style.opacity, "", "WebGL2 opacity stays visible during scroll");
		assert.deepEqual(requested, [], "no transient pages may be requested during active WebGL2 scroll");
		assert.deepEqual(layer.pages, []);

		// Scroll rests on page 25 (moving=false, hide=false): pages 24, 25, 26, 27 all request in parallel!
		layer.setCamera({ x: 0, y: 25 * 800, zoom: 1 }, false, false);
		flushIdle();
		assert.deepEqual(requested, [24, 25, 26, 27], "all visible ±1 pages must be requested in parallel in one tick");

		// Resolve out of order; DOM sections still mount in ascending page order.
		for (const p of [27, 25, 26, 24]) resolvers.get(p)!(sampleLines(p));
		await new Promise((r) => setTimeout(r, 0));
		assert.deepEqual(layer.pages, [24, 25, 26, 27]);
		const domOrder = (layer.root as unknown as FakeElement).children.map((c) => Number((c as FakeElement).dataset.page));
		assert.deepEqual(domOrder, [24, 25, 26, 27]);

		layer.destroy();
	});
});

test("TextLayer recovers cleanly when moving=true cancels an initial sync and returns to the same page, and invalidates stale in-flight loads on layout reset", async () => {
	await withFakeDom(async (container, flushIdle) => {
		let docLabel = "DOC1";
		const resolvers: (() => void)[] = [];
		const requested: string[] = [];
		const layer = new TextLayer(container as unknown as HTMLElement, (page) => {
			const label = docLabel;
			requested.push(`${label}:${page}`);
			return new Promise<TextLayerLine[]>((resolve) => {
				resolvers.push(() => resolve([{ text: `${label}-P${page}`, x: 10, y: 20, w: 120, h: 12 }]));
			});
		});
		layer.setViewport(800, 600);
		layer.setLayout(makeLayout(5));
		// Moving starts before initial idle runs, then stops on the SAME page 0.
		layer.setCamera({ x: 0, y: 0, zoom: 1 }, true, false);
		flushIdle();
		assert.deepEqual(requested, []);
		layer.setCamera({ x: 0, y: 0, zoom: 1 }, false, false);
		flushIdle();
		assert.deepEqual(requested, ["DOC1:0", "DOC1:1"], "returning to moving=false on the same page must still mount via dirty flag");

		// Full layout reset invalidates in-flight loads AND prevents stale results from poisoning cache for the new layout.
		const staleResolvers = resolvers.splice(0);
		docLabel = "DOC2";
		layer.setLayout(makeLayout(3));
		for (const r of staleResolvers) r();
		await new Promise((r) => setTimeout(r, 0));
		assert.deepEqual(layer.pages, [], "stale in-flight loads from prior layout must not mount");

		flushIdle();
		assert.deepEqual(requested, ["DOC1:0", "DOC1:1", "DOC2:0", "DOC2:1"], "new layout must request fresh lines instead of reading stale cache");
		for (const r of resolvers.splice(0)) r();
		await new Promise((r) => setTimeout(r, 0));
		assert.deepEqual(layer.pages, [0, 1]);
		const sec0 = (layer.root as unknown as FakeElement).children[0] as FakeElement;
		const span0 = sec0.children[0] as FakeElement;
		assert.equal(span0.textContent, "DOC2-P0", "mounted text must come from the new layout, not stale DOC1 lines");

		// Canvas 2D hide=true hides spans and skips transform until resting.
		layer.setCamera({ x: 0, y: 800, zoom: 1 }, true, true);
		assert.equal(layer.root.style.opacity, "0");
		layer.setCamera({ x: 0, y: 800, zoom: 1 }, false, false);
		assert.equal(layer.root.style.opacity, "");
		assert.equal(layer.root.style.transform, "matrix(1,0,0,1,0,-800)");

		layer.destroy();
	});
});

test("TextLayer mounts ready pages immediately without waiting for slower neighboring pages", async () => {
	await withFakeDom(async (container, flushIdle) => {
		const resolvers = new Map<number, (lines: TextLayerLine[]) => void>();
		const layer = new TextLayer(container as unknown as HTMLElement, (page) => {
			return new Promise<TextLayerLine[]>((resolve) => {
				resolvers.set(page, resolve);
			});
		});
		layer.setViewport(800, 600);
		layer.setLayout(makeLayout(5));
		flushIdle();
		assert.deepEqual([...resolvers.keys()], [0, 1], "both visible page 0 and look-ahead page 1 should start loading in parallel");

		// Resolve page 0 while page 1 stays pending: page 0 must mount immediately.
		resolvers.get(0)!(sampleLines(0));
		await new Promise((r) => setTimeout(r, 0));
		assert.deepEqual(layer.pages, [0], "ready page 0 must mount without waiting for pending neighbor page 1");

		// Later resolving page 1 mounts it after page 0 in ascending DOM order.
		resolvers.get(1)!(sampleLines(1));
		await new Promise((r) => setTimeout(r, 0));
		assert.deepEqual(layer.pages, [0, 1]);
		const domOrder = (layer.root as unknown as FakeElement).children.map((c) => Number((c as FakeElement).dataset.page));
		assert.deepEqual(domOrder, [0, 1]);
		layer.destroy();
	});
});

test("TextLayer adversarial 30,000-page visible layout syncs linearly without O(N^2 log N) insertion scans", async () => {
	await withFakeDom(async (container, flushIdle) => {
		const n = 30_000;
		const layout = Array.from({ length: n }, (_, i) => ({ x: 0, y: i, w: 10, h: 1 }));
		const empty: TextLayerLine[] = [];
		const layer = new TextLayer(container as unknown as HTMLElement, () => Promise.resolve(empty));
		layer.setViewport(800, n);
		layer.setLayout(layout);
		const t0 = performance.now();
		flushIdle();
		await new Promise((r) => setTimeout(r, 0));
		const elapsedMs = performance.now() - t0;
		assert.equal(layer.pages.length, n);
		assert.ok(elapsedMs < 1500, `30,000-page TextLayer sync took ${elapsedMs.toFixed(1)}ms (expected linear, << 13s)`);
		layer.destroy();
	});
});
