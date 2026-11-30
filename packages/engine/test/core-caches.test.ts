import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";
import type { CoreEvent } from "../src/core.ts";
import type { FromRaster, ToRaster } from "../src/protocol.ts";

// src/ imports without extensions (bundler style); resolve them for Node.
register(
	`data:text/javascript,${encodeURIComponent(
		"export async function resolve(s, c, n) { try { return await n(s, c); } catch (e) { if (s.startsWith('.') && !s.endsWith('.ts')) return n(s + '.ts', c); throw e; } }",
	)}`,
);
const { ViewerCore } = await import("../src/core.ts");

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
}

function fake2dCanvas() {
	const listeners = new Map<string, (() => void)[]>();
	const ctx = {
		isContextLost: () => false,
		save() {},
		restore() {},
		beginPath() {},
		rect() {},
		clip() {},
		fillRect() {},
		drawImage() {},
		arc() {},
		fill() {},
		globalCompositeOperation: "source-over",
		imageSmoothingEnabled: true,
		imageSmoothingQuality: "low",
		fillStyle: "",
	};
	const canvas = {
		width: 800,
		height: 600,
		addEventListener(type: string, fn: () => void) {
			const list = listeners.get(type) ?? [];
			list.push(fn);
			listeners.set(type, list);
		},
		getContext(kind: string) {
			return kind === "2d" ? ctx : null;
		},
		fire(type: string) {
			for (const fn of listeners.get(type) ?? []) fn();
		},
	};
	return canvas;
}

function makeCore(pageCount: number, options: Record<string, unknown> = {}) {
	const canvas = fake2dCanvas();
	const port = new FakePort();
	const events: CoreEvent[] = [];
	const rafs: ((t: number) => void)[] = [];
	const core = new ViewerCore(
		canvas as unknown as HTMLCanvasElement,
		[port as unknown as MessagePort],
		(e) => events.push(e),
		(cb) => rafs.push(cb),
		{ compositor: "canvas2d", ...options },
	);
	core.handle({ type: "resize", width: 800, height: 600, dpr: 1 });
	port.reply({
		t: "opened",
		pageCount,
		sizes: Array.from({ length: pageCount }, (_, i) => [i, 612, 792] as [number, number, number]),
		info: { pageCount, encrypted: false, hasForm: false },
	});
	const ask = (id: number, request: Record<string, unknown>, timeoutMs = 2000) =>
		new Promise<unknown>((resolve, reject) => {
			const origLen = events.length;
			const deadline = Date.now() + timeoutMs;
			core.command({ type: "request", id, request } as never);
			const check = () => {
				for (let i = origLen; i < events.length; i++) {
					const e = events[i]!;
					if (e.type === "response" && e.id === id) {
						const r = e.result as { error?: string } | undefined;
						if (r && typeof r === "object" && "error" in r && r.error) reject(new Error(r.error));
						else resolve(e.result);
						return;
					}
				}
				if (Date.now() > deadline) {
					reject(new Error(`request ${id} timed out after ${timeoutMs}ms`));
					return;
				}
				setTimeout(check, 0);
			};
			check();
		});
	return { canvas, port, events, rafs, core, ask };
}

test("65+ concurrent annotations & figures requests never orphan in-flight jobs and trim once settled", async () => {
	const { port, core, ask } = makeCore(70);
	const annotPromises: Promise<unknown>[] = [];
	const figPromises: Promise<unknown>[] = [];
	for (let p = 0; p < 66; p++) {
		annotPromises.push(ask(100 + p, { type: "annotations", page: p }));
		figPromises.push(ask(200 + p, { type: "figures", page: p }));
	}
	// Re-request page 0 while annots:0 and figures:0 are still in flight / queued.
	const annot0Again = ask(900, { type: "annotations", page: 0 });
	const fig0Again = ask(901, { type: "figures", page: 0 });

	// Drain every worker job until all requests resolve.
	for (let step = 0; step < 200; step++) {
		const msg = port.sent.shift();
		if (!msg) break;
		if (msg.t === "annots") port.reply({ t: "annots", id: msg.id, page: msg.page, items: [{ id: `a${msg.page}` }] as never });
		else if (msg.t === "figures") port.reply({ t: "figures", id: msg.id, page: msg.page, items: [{ id: `f${msg.page}` }] as never });
		else if (msg.t === "tile") port.reply({ t: "tile", id: msg.id, buf: new ArrayBuffer(msg.w * msg.h * 4), w: msg.w, h: msg.h, ms: 1, heap: 0 });
		else if (msg.t === "text") port.reply({ t: "text", id: msg.id, page: msg.page, codes: new Uint32Array(0), boxes: new Float32Array(0), links: [], images: new Float32Array(0), scans: 0, size: { w: 612, h: 792 }, widgets: [], ms: 1, heap: 0 });
	}

	const [a0, a0b, f0, f0b] = await Promise.all([annotPromises[0], annot0Again, figPromises[0], fig0Again]);
	await Promise.all([...annotPromises, ...figPromises]);
	assert.deepEqual(a0, [{ id: "a0" }]);
	assert.deepEqual(a0b, [{ id: "a0" }]);
	assert.deepEqual(f0, [{ id: "f0" }]);
	assert.deepEqual(f0b, [{ id: "f0" }]);

	const internal = core as unknown as { annotations: Map<number, unknown>; figures: Map<number, unknown> };
	assert.ok(internal.annotations.size <= 64, `annotations cache should trim to <= 64, got ${internal.annotations.size}`);
	assert.ok(internal.figures.size <= 64, `figures cache should trim to <= 64, got ${internal.figures.size}`);
	core.dispose();
});

test("clearing a whole-document selection immediately trims cached PageText back within budget", async () => {
	// 12 MB text budget (textureBudgetMB <= 128); each page below is ~2 MB of codes+boxes (100k chars * 20 bytes).
	const { port, core } = makeCore(10, { textureBudgetMB: 128 });
	const chars = 100_000;
	const makeText = (page: number, id: number): FromRaster => ({
		t: "text",
		id,
		page,
		codes: new Uint32Array(chars).fill(65),
		boxes: new Float32Array(chars * 4),
		links: [],
		images: new Float32Array(0),
		scans: 0,
		size: { w: 612, h: 792 },
		widgets: [],
		ms: 1,
		heap: 0,
	});

	// Trigger selectAll("document"): first load page 0, then all 10 pages.
	const internal = core as unknown as {
		selectAll: (scope: "document") => Promise<void>;
		texts: Map<number, unknown>;
		clearSelection: () => void;
	};
	const selDone = internal.selectAll("document");
	for (let round = 0; round < 30; round++) {
		while (port.sent.length) {
			const msg = port.sent.shift()!;
			if (msg.t === "text") {
				assert.equal(msg.images, false, "light mode text request explicitly passes images: false");
				port.reply(makeText(msg.page, msg.id));
			} else if (msg.t === "tile") {
				port.reply({ t: "tile", id: msg.id, buf: new ArrayBuffer(msg.w * msg.h * 4), w: msg.w, h: msg.h, ms: 1, heap: 0 });
			}
		}
		await new Promise((r) => setTimeout(r, 0));
	}
	await selDone;
	assert.equal(internal.texts.size, 10, "all 10 pages stay pinned while selected");

	// Clearing selection must immediately trim texts below budget without loading another page.
	internal.clearSelection();
	assert.ok(internal.texts.size <= 6, `expected texts to trim after clearSelection, got ${internal.texts.size}`);
	core.dispose();
});

test("loadCached miss on a detached tile never puts it in placeholders or deletes a replacement tile", async () => {
	const { core } = makeCore(2);
	let resolveCache!: (v: ImageBitmap | null) => void;
	const internal = core as unknown as {
		cache: { get: () => Promise<ImageBitmap | null> } | null;
		tiles: Map<string, { key: string; page: number; scale: number; x: number; y: number; w: number; h: number; tex: unknown; arrived: boolean; loading?: boolean; failed?: boolean; lastUsed: number; lastWanted: number }>;
		placeholders: Set<unknown>;
		loadCached: (tile: unknown) => void;
	};
	internal.cache = { get: () => new Promise<ImageBitmap | null>((r) => (resolveCache = r)), dispose() {} } as never;

	const key = "0:1:0:0@1";
	const oldTile = { key, page: 0, scale: 1, x: 0, y: 0, w: 612, h: 792, tex: null, arrived: false, lastUsed: 0, lastWanted: 0 };
	const liveTile = { key, page: 0, scale: 1, x: 0, y: 0, w: 612, h: 792, tex: null, arrived: false, lastUsed: 0, lastWanted: 1 };
	internal.tiles.set(key, oldTile);
	internal.loadCached(oldTile);
	// Replace tile while cache read is in flight.
	internal.tiles.set(key, liveTile);
	resolveCache(null);
	await new Promise((r) => setTimeout(r, 0));

	assert.equal(internal.placeholders.has(oldTile), false, "detached tile must not be re-added to placeholders");
	assert.equal(internal.tiles.get(key), liveTile, "live replacement tile stays intact");
	core.dispose();
});

test("search emits page-0 hits immediately even while page 1 is still loading, and flushes trailing hits before slow page 2", async () => {
	const { port, events, core, ask } = makeCore(4);
	try {
		const encode = (s: string) => new Uint32Array([...s].map((c) => c.codePointAt(0)!));
		const searchPromise = ask(500, { type: "search-results", query: "hello", progress: true });

		// Deliver ONLY page 0 immediately (with match "hello") and hold page 1+.
		const held: Extract<ToRaster, { t: "text" }>[] = [];
		const pumpOnce = (allowUpTo: number) => {
			while (port.sent.length) {
				const msg = port.sent.shift()!;
				if (msg.t === "text") {
					if (msg.page <= allowUpTo) {
						const s = msg.page === 0 ? "hello world" : msg.page === 1 ? "hello again" : "other page";
						port.reply({
							t: "text",
							id: msg.id,
							page: msg.page,
							codes: encode(s),
							boxes: new Float32Array(s.length * 4),
							links: [],
							images: new Float32Array(0),
							scans: 0,
							size: { w: 612, h: 792 },
							widgets: [],
							ms: 1,
							heap: 0,
						});
					} else {
						held.push(msg);
					}
				} else if (msg.t === "tile") {
					port.reply({ t: "tile", id: msg.id, buf: new ArrayBuffer(msg.w * msg.h * 4), w: msg.w, h: msg.h, ms: 1, heap: 0 });
				}
			}
		};
		for (let i = 0; i < 5; i++) {
			pumpOnce(0);
			await new Promise((r) => setTimeout(r, 0));
		}
		const p0Progress = events.filter((e) => e.type === "search-progress");
		assert.ok(p0Progress.length >= 1, "page 0 hits emitted immediately even while page 1 is held");
		assert.equal((p0Progress.at(-1) as Extract<CoreEvent, { type: "search-progress" }>).results.exactMatches.length, 1);

		// Release page 1 (which also has a hit) while page 2 is still held -> trailing hits flush immediately before waiting on page 2.
		for (let i = 0; i < 5; i++) {
			pumpOnce(1);
			for (let k = held.length - 1; k >= 0; k--) {
				const msg = held[k]!;
				if (msg.page === 1) {
					held.splice(k, 1);
					const s = "hello again";
					port.reply({ t: "text", id: msg.id, page: 1, codes: encode(s), boxes: new Float32Array(s.length * 4), links: [], images: new Float32Array(0), scans: 0, size: { w: 612, h: 792 }, widgets: [], ms: 1, heap: 0 });
				}
			}
			await new Promise((r) => setTimeout(r, 0));
		}
		const p1Progress = events.filter((e) => e.type === "search-progress");
		assert.equal((p1Progress.at(-1) as Extract<CoreEvent, { type: "search-progress" }>).results.exactMatches.length, 2, "trailing hit on page 1 flushed before awaiting slow page 2");

		// Unblock remaining pages so search finishes cleanly.
		for (let i = 0; i < 10; i++) {
			pumpOnce(99);
			while (held.length) {
				const msg = held.shift()!;
				port.reply({ t: "text", id: msg.id, page: msg.page, codes: encode("other"), boxes: new Float32Array(20), links: [], images: new Float32Array(0), scans: 0, size: { w: 612, h: 792 }, widgets: [], ms: 1, heap: 0 });
			}
			await new Promise((r) => setTimeout(r, 0));
		}
		await searchPromise;
	} finally {
		core.dispose();
	}
});

test("search flushes confirmed cross-page hits before awaiting an unloaded later page even when current page has no local hit", async () => {
	const { port, events, core, ask } = makeCore(3);
	try {
		const encode = (s: string) => new Uint32Array([...s].map((c) => c.codePointAt(0)!));
		const textsByPage = ["red fox red", "fox", "tail"];
		const searchPromise = ask(500, { type: "search-results", query: "red fox", progress: true });
		const held: Extract<ToRaster, { t: "text" }>[] = [];
		const replyText = (msg: Extract<ToRaster, { t: "text" }>) => {
			const s = textsByPage[msg.page] ?? "";
			port.reply({
				t: "text",
				id: msg.id,
				page: msg.page,
				codes: encode(s),
				boxes: new Float32Array(s.length * 4),
				links: [],
				images: new Float32Array(0),
				scans: 0,
				size: { w: 612, h: 792 },
				widgets: [],
				ms: 1,
				heap: 0,
			});
		};
		const pump = (allowUpTo: number) => {
			while (port.sent.length) {
				const msg = port.sent.shift()!;
				if (msg.t === "text") {
					if (msg.page <= allowUpTo) replyText(msg);
					else held.push(msg);
				} else if (msg.t === "tile") {
					port.reply({ t: "tile", id: msg.id, buf: new ArrayBuffer(msg.w * msg.h * 4), w: msg.w, h: msg.h, ms: 1, heap: 0 });
				}
			}
		};
		// Stage page 0 FIRST while holding page 1+ so the preview flush sets sentTotal = 1.
		for (let i = 0; i < 6; i++) {
			pump(0);
			await new Promise((r) => setTimeout(r, 0));
		}
		const p0Progress = events.filter((e) => e.type === "search-progress") as Extract<CoreEvent, { type: "search-progress" }>[];
		assert.ok(p0Progress.length >= 1, "emitted page-0 preview while page 1 is held");
		assert.equal(p0Progress.at(-1)!.results.exactMatches.length, 1, "page-0 preview sent 1 local hit before page 1 arrived");

		// Now release ONLY page 1 (producing the p0->p1 cross-page hit) while page 2 stays held.
		for (const m of held.splice(0)) {
			if (m.page === 1) replyText(m);
			else held.push(m);
		}
		for (let i = 0; i < 6; i++) {
			pump(1);
			await new Promise((r) => setTimeout(r, 0));
		}
		const progress = events.filter((e) => e.type === "search-progress") as Extract<CoreEvent, { type: "search-progress" }>[];
		assert.equal(progress.at(-1)!.results.exactMatches.length, 2, "both page-0 local and p0->p1 cross-page hit flushed while page 2 is held");

		// Unblock page 2 to finish cleanly.
		for (let i = 0; i < 6; i++) {
			pump(99);
			while (held.length) replyText(held.shift()!);
			await new Promise((r) => setTimeout(r, 0));
		}
		const finalRes = (await searchPromise) as { exactMatches: unknown[] };
		assert.equal(finalRes.exactMatches.length, 2);
	} finally {
		core.dispose();
	}
});

test("cancelling an in-progress selectAll(document) via clearSelection releases the pin immediately while a page is still pending", async () => {
	const { port, core } = makeCore(10, { textureBudgetMB: 128 });
	try {
		const chars = 100_000;
		const makeText = (page: number, id: number): FromRaster => ({
			t: "text",
			id,
			page,
			codes: new Uint32Array(chars).fill(65),
			boxes: new Float32Array(chars * 4),
			links: [],
			images: new Float32Array(0),
			scans: 0,
			size: { w: 612, h: 792 },
			widgets: [],
			ms: 1,
			heap: 0,
		});
		const internal = core as unknown as {
			selectAll: (scope: "document") => Promise<void>;
			texts: Map<number, unknown>;
			clearSelection: () => void;
		};
		const selPromise = internal.selectAll("document");
		const held: Extract<ToRaster, { t: "text" }>[] = [];
		// Reply to pages 0..8 (18 MB > 12 MB budget) but hold page 9 so selectAll stays in flight.
		for (let round = 0; round < 20; round++) {
			while (port.sent.length) {
				const msg = port.sent.shift()!;
				if (msg.t === "text") {
					if (msg.page < 9) port.reply(makeText(msg.page, msg.id));
					else held.push(msg);
				} else if (msg.t === "tile") {
					port.reply({ t: "tile", id: msg.id, buf: new ArrayBuffer(msg.w * msg.h * 4), w: msg.w, h: msg.h, ms: 1, heap: 0 });
				}
			}
			await new Promise((r) => setTimeout(r, 0));
		}
		assert.equal(internal.texts.size, 9, "pages 0..8 pinned while selectAll is active");
		// User hits Escape while page 9 is still pending: pin invalidates immediately and trims cache!
		internal.clearSelection();
		assert.ok(internal.texts.size <= 6, `cancelled selectAll should trim immediately, got ${internal.texts.size}`);
		for (const msg of held) port.reply(makeText(msg.page, msg.id));
		await selPromise;
	} finally {
		core.dispose();
	}
});

test("Canvas2D contextRestored frees existing ImageBitmaps and resets textureBytes before re-upload", () => {
	const { canvas, core } = makeCore(1);
	let closed = 0;
	const fakeBitmap = {
		width: 100,
		height: 100,
		close() {
			closed++;
		},
	} as unknown as ImageBitmap;
	const internal = core as unknown as {
		gl: { upload: (p: ImageBitmap, w: number, h: number, g: number, b: boolean) => unknown; textureBytes: number };
		tiles: Map<string, { key: string; page: number; scale: number; x: number; y: number; w: number; h: number; tex: unknown; arrived: boolean; lastUsed: number; lastWanted: number }>;
	};
	const tex = internal.gl.upload(fakeBitmap, 100, 100, 1, true);
	internal.tiles.set("0:1:0:0@1", { key: "0:1:0:0@1", page: 0, scale: 1, x: 0, y: 0, w: 100, h: 100, tex, arrived: false, lastUsed: 0, lastWanted: 0 });
	assert.equal(internal.gl.textureBytes, 100 * 100 * 4);

	canvas.fire("contextlost");
	canvas.fire("contextrestored");
	assert.equal(closed, 1, "Canvas2D bitmap was closed on restore");
	assert.equal(internal.gl.textureBytes, 0, "textureBytes returned to 0 instead of leaking/double-counting");
	core.dispose();
});
