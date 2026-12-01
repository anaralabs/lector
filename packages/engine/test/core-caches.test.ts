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

test("warm search reuses bounded folded-text cache when PageText is evicted, only re-loading matching pages, and clears on hide/option change", async () => {
	// 12 MB text budget (textureBudgetMB <= 128); 10 pages * ~2 MB PageText forces eviction during first search,
	// while folded strings (~100 KB/page * 2 = 2 MB total) fit inside the 4 MB search-text cache.
	const { port, core, ask } = makeCore(10, { textureBudgetMB: 128 });
	const makePageCodes = (page: number) => {
		const word = page === 7 ? "needlevalue" : "fillerword";
		const repeat = `${word} `;
		const total = 100_000;
		const codes = new Uint32Array(total);
		for (let i = 0; i < total; i++) codes[i] = repeat.charCodeAt(i % repeat.length);
		return codes;
	};
	const textRequests: number[] = [];
	const drain = async <T>(p: Promise<T>): Promise<T> => {
		let done = false;
		void p.finally(() => {
			done = true;
		});
		while (!done) {
			while (port.sent.length) {
				const msg = port.sent.shift()!;
				if (msg.t === "text") {
					textRequests.push(msg.page);
					const codes = makePageCodes(msg.page);
					const boxes = new Float32Array(codes.length * 4);
					boxes[0] = 10;
					boxes[1] = 10;
					boxes[2] = 20;
					boxes[3] = 20;
					port.reply({ t: "text", id: msg.id, page: msg.page, codes, boxes, links: [], images: new Float32Array(0), scans: 0, size: { w: 612, h: 792 }, widgets: [], ms: 1, heap: 0 });
				} else if (msg.t === "tile") {
					port.reply({ t: "tile", id: msg.id, buf: new ArrayBuffer(msg.w * msg.h * 4), w: msg.w, h: msg.h, ms: 1, heap: 0 });
				}
			}
			await new Promise((r) => setTimeout(r, 0));
		}
		return p;
	};

	try {
		// Cold search 1: populates searchTexts while PageText evicts older pages.
		const r1 = (await drain(ask(1, { type: "search-results", query: "unmatchedterm", limit: 10, threshold: 1, progress: true }))) as {
			exactMatches: unknown[];
			pagesSearched: number;
		};
		assert.equal(r1.exactMatches.length, 0);
		assert.equal(r1.pagesSearched, 10);
		assert.ok(textRequests.length >= 10);

		const internal = core as unknown as {
			texts: Map<number, unknown>;
			searchTexts: Map<number, string>;
			shedHiddenMemory: () => void;
		};
		assert.ok(internal.texts.size < 10, `PageText cache should have evicted pages, got ${internal.texts.size}`);
		assert.equal(internal.searchTexts.size, 10, "folded searchTexts retains all 10 pages");

		// Warm search 2 (miss): must make ZERO raster text requests even though PageText evicted early pages!
		textRequests.length = 0;
		const r2 = (await drain(ask(2, { type: "search-results", query: "stillmissing", limit: 10, threshold: 0.7, progress: true }))) as {
			exactMatches: unknown[];
			fuzzyMatches: unknown[];
		};
		assert.equal(r2.exactMatches.length, 0);
		assert.equal(r2.fuzzyMatches.length, 0);
		assert.equal(textRequests.length, 0, `expected 0 raster text requests on warm miss, got ${textRequests.length}`);

		// Warm search 3 (hit on page 7): if page 7 was evicted, only page 7 is re-fetched for rects/snippets.
		internal.texts.delete(7);
		textRequests.length = 0;
		const r3 = (await drain(ask(3, { type: "search-results", query: "needlevalue", limit: 3, threshold: 1, progress: true }))) as {
			exactMatches: { page: number }[];
			hasMoreResults: boolean;
		};
		assert.equal(r3.exactMatches.length, 3);
		assert.equal(r3.exactMatches[0]!.page, 7);
		assert.equal(r3.hasMoreResults, true);
		assert.deepEqual(textRequests, [7], "only the matching page should be re-extracted from PDFium");

		// Changing fold options invalidates searchTexts cleanly.
		textRequests.length = 0;
		await drain(ask(4, { type: "search-results", query: "stillmissing", limit: 10, threshold: 1, matchDiacritics: false }));
		assert.ok(textRequests.length > 0, "changing fold options re-populates folded search texts");

		// Hiding tab clears searchTexts completely.
		internal.shedHiddenMemory();
		assert.equal(internal.searchTexts.size, 0, "shedHiddenMemory clears searchTexts");
	} finally {
		core.dispose();
	}
});

test("warm search drops stale searchTexts and never emits NaN/undefined hits when an evicted page or nextPage fails re-extraction", async () => {
	const { port, core, ask } = makeCore(3, { textureBudgetMB: 128 });
	const pageStrings = ["intro text", "needle red", "fox tail"];
	const failPages = new Set<number>();
	const drain = async <T>(p: Promise<T>): Promise<T> => {
		let done = false;
		void p.finally(() => {
			done = true;
		});
		while (!done) {
			while (port.sent.length) {
				const msg = port.sent.shift()!;
				if (msg.t === "text") {
					if (failPages.has(msg.page)) {
						port.reply({ t: "error", id: msg.id, message: "transient error" });
					} else {
						const s = pageStrings[msg.page] ?? "";
						const codes = Uint32Array.from([...s].map((c) => c.charCodeAt(0)));
						const boxes = new Float32Array(codes.length * 4);
						for (let i = 0; i < codes.length; i++) {
							boxes[i * 4] = i * 6;
							boxes[i * 4 + 1] = 10;
							boxes[i * 4 + 2] = i * 6 + 5;
							boxes[i * 4 + 3] = 20;
						}
						port.reply({ t: "text", id: msg.id, page: msg.page, codes, boxes, links: [], images: new Float32Array(0), scans: 0, size: { w: 612, h: 792 }, widgets: [], ms: 1, heap: 0 });
					}
				} else if (msg.t === "tile") {
					port.reply({ t: "tile", id: msg.id, buf: new ArrayBuffer(msg.w * msg.h * 4), w: msg.w, h: msg.h, ms: 1, heap: 0 });
				}
			}
			await new Promise((r) => setTimeout(r, 0));
		}
		return p;
	};
	try {
		// Warm up searchTexts for all 3 pages.
		await drain(ask(1, { type: "search-results", query: "unmatched", limit: 10, threshold: 1 }));
		const internal = core as unknown as { texts: Map<number, unknown>; searchTexts: Map<number, string> };
		assert.equal(internal.searchTexts.size, 3);

		// Evict page 2 and make its re-extraction fail: cross-page "red fox" must not emit NaN/undefined parts[1].
		internal.texts.delete(2);
		failPages.add(2);
		const rCross = (await drain(ask(2, { type: "search-results", query: "red fox", limit: 10, threshold: 1 }))) as {
			exactMatches: { index: number; length: number }[];
		};
		assert.equal(rCross.exactMatches.length, 0, "cross-page hit is skipped when nextPage fails re-extraction");
		assert.equal(internal.searchTexts.get(2), "", "stale page 2 search text is replaced with empty string after failed re-extraction");

		// Evict page 1 and make its re-extraction fail: page-local "needle" must not emit NaN/undefined hit.
		internal.texts.delete(1);
		failPages.add(1);
		const rLocal = (await drain(ask(3, { type: "search-results", query: "needle", limit: 10, threshold: 1 }))) as {
			exactMatches: { index: number; length: number }[];
		};
		assert.equal(rLocal.exactMatches.length, 0, "page-local hit is skipped when page fails re-extraction");
		assert.equal(internal.searchTexts.has(1), false, "failed page 1 is dropped from searchTexts and not re-populated until next visit");
	} finally {
		core.dispose();
	}
});

test("failed fuzzy re-extraction never increments fuzzyCount or truncates valid exact matches via splitLimit", async () => {
	const { port, core, ask } = makeCore(2, { textureBudgetMB: 128 });
	const pageStrings = ["needle needle needle needle", "needlx needly"];
	const failPages = new Set<number>();
	const drain = async <T>(p: Promise<T>): Promise<T> => {
		let done = false;
		void p.finally(() => {
			done = true;
		});
		while (!done) {
			while (port.sent.length) {
				const msg = port.sent.shift()!;
				if (msg.t === "text") {
					if (failPages.has(msg.page)) {
						port.reply({ t: "error", id: msg.id, message: "transient error" });
					} else {
						const s = pageStrings[msg.page] ?? "";
						const codes = Uint32Array.from([...s].map((c) => c.charCodeAt(0)));
						const boxes = new Float32Array(codes.length * 4);
						for (let i = 0; i < codes.length; i++) {
							boxes[i * 4] = i * 6;
							boxes[i * 4 + 1] = 10;
							boxes[i * 4 + 2] = i * 6 + 5;
							boxes[i * 4 + 3] = 20;
						}
						port.reply({ t: "text", id: msg.id, page: msg.page, codes, boxes, links: [], images: new Float32Array(0), scans: 0, size: { w: 612, h: 792 }, widgets: [], ms: 1, heap: 0 });
					}
				} else if (msg.t === "tile") {
					port.reply({ t: "tile", id: msg.id, buf: new ArrayBuffer(msg.w * msg.h * 4), w: msg.w, h: msg.h, ms: 1, heap: 0 });
				}
			}
			await new Promise((r) => setTimeout(r, 0));
		}
		return p;
	};
	try {
		await drain(ask(1, { type: "search-results", query: "unmatched", limit: 4, threshold: 0.7 }));
		const internal = core as unknown as { texts: Map<number, unknown> };
		// Evict page 1 (which has 2 fuzzy matches "needlx"/"needly") and fail its re-extraction.
		internal.texts.delete(1);
		failPages.add(1);
		const res = (await drain(ask(2, { type: "search-results", query: "needle", limit: 4, threshold: 0.7, progress: true }))) as {
			exactMatches: unknown[];
			fuzzyMatches: unknown[];
			hasMoreResults: boolean;
		};
		assert.equal(res.exactMatches.length, 4, "all 4 exact matches on page 0 must survive without splitLimit truncation");
		assert.equal(res.fuzzyMatches.length, 0, "failed fuzzy hits on page 1 must be omitted");
		assert.equal(res.hasMoreResults, false, "failed fuzzy hits must not flip hasMoreResults to true");
	} finally {
		core.dispose();
	}
});
