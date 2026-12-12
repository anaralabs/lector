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
const { PageText } = await import("../src/text.ts");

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

test("remote range mode skips idle backgroundSizes crawl and offscreen ±3 look-ahead until visible pages paint sharp or full Blob arrives", () => {
	const canvas = fake2dCanvas();
	const port = new FakePort();
	const events: CoreEvent[] = [];
	const rafs: ((t: number) => void)[] = [];
	const core = new ViewerCore(
		canvas as unknown as HTMLCanvasElement,
		[port as unknown as MessagePort],
		(e) => events.push(e),
		(cb) => rafs.push(cb),
		{ compositor: "canvas2d" },
	);
	try {
		// Viewport height 550 with 600pt page 0: view sees only page 0, while 0.25 look-ahead reaches page 1.
		core.handle({ type: "resize", w: 612, h: 550, dpr: 1 });
		// Mark remote BEFORE opened (matches viewer.ts opening flow).
		core.command({ type: "remote", on: true });
		// Only page 0 has a known size; pages 1..99 are estimated.
		port.reply({
			t: "opened",
			pageCount: 100,
			sizes: [[0, 612, 600]],
			info: { pageCount: 100, encrypted: false, hasForm: false },
		});

		const sizesJobs = port.sent.filter((m): m is Extract<ToRaster, { t: "sizes" }> => m.t === "sizes");
		const tileJobs = port.sent.filter((m): m is Extract<ToRaster, { t: "tile" }> => m.t === "tile");
		assert.equal(sizesJobs.length, 0, "remoteBusy must not request sizes for offscreen pages before page 0 paints sharp");
		assert.ok(tileJobs.length > 0 && tileJobs.every((m) => m.page === 0), `remoteBusy must only render visible page 0, got pages: ${tileJobs.map((m) => m.page)}`);

		// Drain initial page-0 tile/text jobs so the single fake worker lane becomes idle.
		while (port.sent.length) {
			const msg = port.sent.shift()!;
			if (msg.t === "tile") port.reply({ t: "tile", id: msg.id, buf: new ArrayBuffer(msg.w * msg.h * 4), w: msg.w, h: msg.h, ms: 1, heap: 0 });
			else if (msg.t === "text") port.reply({ t: "text", id: msg.id, page: msg.page, codes: new Uint32Array(0), boxes: new Float32Array(0), links: [], images: new Float32Array(0), scans: 0, size: { w: 612, h: 600 }, widgets: [], ms: 1, heap: 0 });
		}

		// Simulate painted=true and sharpWait cleared (visible page 0 is sharp).
		const internal = core as unknown as { painted: boolean; sharpWait: unknown; plan: (t: number) => void; unknown: number };
		internal.painted = true;
		internal.sharpWait = null;
		port.sent.length = 0;
		internal.plan(performance.now());
		const afterSharpSizes = port.sent.filter((m): m is Extract<ToRaster, { t: "sizes" }> => m.t === "sizes");
		const allRequestedPages = afterSharpSizes.flatMap((m) => m.pages);
		assert.ok(allRequestedPages.length > 0 && allRequestedPages.length <= 3, `after sharp in remote mode, only near pages should request sizes (not 48-page backgroundSizes crawl), got ${allRequestedPages.length}`);
		assert.ok(allRequestedPages.every((p) => p <= 3), `remote mode must not crawl far pages, got max=${Math.max(0, ...allRequestedPages)}`);

		// Resolve those near sizes: callback must NOT chain into idle backgroundSizes while still remote!
		const sentBeforeReply = port.sent.length;
		for (const msg of afterSharpSizes) {
			port.reply({ t: "sizes", id: msg.id, sizes: msg.pages.map((p) => [p, 612, 792] as [number, number, number]) });
		}
		const chainedRemoteSizes = port.sent.slice(sentBeforeReply).filter((m) => m.t === "sizes");
		assert.equal(chainedRemoteSizes.length, 0, "completing near sizes in remote mode must not trigger idle 48-page backgroundSizes crawl");

		// Drain any queued tile/text jobs so the single worker lane is idle before remote: false.
		while (port.sent.length) {
			const msg = port.sent.shift()!;
			if (msg.t === "tile") port.reply({ t: "tile", id: msg.id, buf: new ArrayBuffer(msg.w * msg.h * 4), w: msg.w, h: msg.h, ms: 1, heap: 0 });
			else if (msg.t === "text") port.reply({ t: "text", id: msg.id, page: msg.page, codes: new Uint32Array(0), boxes: new Float32Array(0), links: [], images: new Float32Array(0), scans: 0, size: { w: 612, h: 792 }, widgets: [], ms: 1, heap: 0 });
		}

		// When the full Blob arrives (remote: false), backgroundSizes must immediately resume to resolve remaining pages locally.
		core.command({ type: "remote", on: false });
		const localSizes = port.sent.filter((m): m is Extract<ToRaster, { t: "sizes" }> => m.t === "sizes");
		assert.ok(localSizes.length > 0 && localSizes[0]!.pages.length >= 40, `remote: false must immediately resume backgroundSizes batch, got ${localSizes.map((m) => m.pages.length)}`);
	} finally {
		core.dispose();
	}
});

test("remote mode edge cases: pre-paint remote:false resumes backgroundSizes after paint, failed tile unlocks sharpWait without false sharp event, and animated remote flight does not stall on intermediate pages", () => {
	const origOffscreen = globalThis.OffscreenCanvas;
	(globalThis as unknown as { OffscreenCanvas: unknown }).OffscreenCanvas = class {
		width: number;
		height: number;
		constructor(w: number, h: number) {
			this.width = w;
			this.height = h;
		}
		getContext() {
			return { drawImage() {}, putImageData() {}, getImageData: () => ({ data: new Uint8ClampedArray(this.width * this.height * 4) }) };
		}
	};
	try {
	// 1. remote:false arrives before first paint -> first paint must schedule follow-up frame to start backgroundSizes.
	{
		const canvas = fake2dCanvas();
		const port = new FakePort();
		const rafs: ((t: number) => void)[] = [];
		const core = new ViewerCore(canvas as unknown as HTMLCanvasElement, [port as unknown as MessagePort], () => {}, (cb) => rafs.push(cb), { compositor: "canvas2d" });
		try {
			core.handle({ type: "resize", w: 612, h: 400, dpr: 1 });
			core.command({ type: "remote", on: true });
			port.reply({ t: "opened", pageCount: 100, sizes: [[0, 612, 792]], info: { pageCount: 100, encrypted: false, hasForm: false } });
			core.command({ type: "remote", on: false });
			for (let i = 0; i < 6; i++) {
				while (port.sent.length) {
					const m = port.sent.shift()!;
					if (m.t === "tile") port.reply({ t: "tile", id: m.id, bitmap: { width: m.w, height: m.h, close() {} } as unknown as ImageBitmap, baked: true, w: m.w, h: m.h, ms: 1, heap: 0 });
					else if (m.t === "text") port.reply({ t: "text", id: m.id, page: m.page, codes: new Uint32Array(0), boxes: new Float32Array(0), links: [], images: new Float32Array(0), scans: 0, size: { w: 612, h: 792 }, widgets: [], ms: 1, heap: 0 });
					else if (m.t === "sizes") port.reply({ t: "sizes", id: m.id, sizes: m.pages.map((p) => [p, 612, 792] as [number, number, number]) });
				}
				const fn = rafs.shift();
				if (fn) fn(performance.now());
			}
			const internal = core as unknown as { painted: boolean; unknown: number };
			assert.equal(internal.painted, true);
			assert.ok(internal.unknown < 99, `expected backgroundSizes to resolve pages after first paint, unknown=${internal.unknown}`);
		} finally {
			core.dispose();
		}
	}

	// 2. Failed visible tile releases sharpWait (without emitting false sharp event) so remote look-ahead resumes for neighbor pages.
	{
		const canvas = fake2dCanvas();
		const port = new FakePort();
		const events: CoreEvent[] = [];
		const rafs: ((t: number) => void)[] = [];
		const core = new ViewerCore(canvas as unknown as HTMLCanvasElement, [port as unknown as MessagePort], (e) => events.push(e), (cb) => rafs.push(cb), { compositor: "canvas2d" });
		try {
			core.handle({ type: "resize", w: 612, h: 900, dpr: 1 });
			core.command({ type: "remote", on: true });
			// Page 0 (0..792) and page 1 (804..1104) are visible; page 2 starts at y=1116, outside view (~0..950) and inside viewRect(0.25) (~0..1187).
			port.reply({ t: "opened", pageCount: 20, sizes: [[0, 612, 792], [1, 612, 300]], info: { pageCount: 20, encrypted: false, hasForm: false } });
			const requestedSizes: number[] = [];
			for (let step = 0; step < 8; step++) {
				while (port.sent.length) {
					const m = port.sent.shift()!;
					if (m.t === "tile") {
						if (m.page === 0) port.reply({ t: "error", id: m.id, message: "bad page", code: "wasm-trap", phase: "render", recovered: true });
						else port.reply({ t: "tile", id: m.id, bitmap: { width: m.w, height: m.h, close() {} } as unknown as ImageBitmap, baked: true, w: m.w, h: m.h, ms: 1, heap: 0 });
					} else if (m.t === "text") {
						port.reply({ t: "text", id: m.id, page: m.page, codes: new Uint32Array(0), boxes: new Float32Array(0), links: [], images: new Float32Array(0), scans: 0, size: { w: 612, h: 792 }, widgets: [], ms: 1, heap: 0 });
					} else if (m.t === "sizes") {
						requestedSizes.push(...m.pages);
						port.reply({ t: "sizes", id: m.id, sizes: m.pages.map((p) => [p, 612, 792] as [number, number, number]) });
					}
				}
				const fn = rafs.shift();
				if (fn) fn(performance.now());
			}
			const internal = core as unknown as { sharpWait: unknown };
			assert.equal(internal.sharpWait, null, "sharpWait must clear when visible pages settle with a failed tile");
			assert.equal(events.some((e) => e.type === "sharp"), false, "must not emit a false sharp event when page 0 failed");
			assert.ok(requestedSizes.includes(2), `remote look-ahead must unlock for neighbor page 2, got sizes=${JSON.stringify(requestedSizes)}`);
		} finally {
			core.dispose();
		}
	}

	// 3. Remote animated flight starts immediately once destination targetVisible bitmap arrives (does not stall 80ms on omitted intermediate flight.pages).
	{
		const canvas = fake2dCanvas();
		const port = new FakePort();
		const rafs: ((t: number) => void)[] = [];
		const core = new ViewerCore(canvas as unknown as HTMLCanvasElement, [port as unknown as MessagePort], () => {}, (cb) => rafs.push(cb), { compositor: "canvas2d" });
		try {
			core.handle({ type: "resize", w: 612, h: 600, dpr: 1 });
			core.command({ type: "remote", on: true });
			port.reply({ t: "opened", pageCount: 30, sizes: Array.from({ length: 30 }, (_, i) => [i, 612, 792] as [number, number, number]), info: { pageCount: 30, encrypted: false, hasForm: false } });
			// Paint page 0 first.
			for (let i = 0; i < 4; i++) {
				while (port.sent.length) {
					const m = port.sent.shift()!;
					if (m.t === "tile") port.reply({ t: "tile", id: m.id, bitmap: { width: m.w, height: m.h, close() {} } as unknown as ImageBitmap, baked: true, w: m.w, h: m.h, ms: 1, heap: 0 });
					else if (m.t === "text") port.reply({ t: "text", id: m.id, page: m.page, codes: new Uint32Array(0), boxes: new Float32Array(0), links: [], images: new Float32Array(0), scans: 0, size: { w: 612, h: 792 }, widgets: [], ms: 1, heap: 0 });
				}
				const fn = rafs.shift();
				if (fn) fn(performance.now());
			}
			// Trigger animated reveal to page 20.
			core.command({ type: "reveal", page: 20, rect: { x: 100, y: 200, w: 200, h: 40 }, animate: true, flight: 1 });
			// Frame 1 plans destination tile for page 20; reply to it; frame 2 must start the flight immediately (start >= 0).
			const t0 = performance.now();
			const f1 = rafs.shift();
			if (f1) f1(t0);
			const tilePages: number[] = [];
			while (port.sent.length) {
				const m = port.sent.shift()!;
				if (m.t === "tile") {
					tilePages.push(m.page);
					port.reply({ t: "tile", id: m.id, bitmap: { width: m.w, height: m.h, close() {} } as unknown as ImageBitmap, baked: true, w: m.w, h: m.h, ms: 1, heap: 0 });
				} else if (m.t === "text") {
					port.reply({ t: "text", id: m.id, page: m.page, codes: new Uint32Array(0), boxes: new Float32Array(0), links: [], images: new Float32Array(0), scans: 0, size: { w: 612, h: 792 }, widgets: [], ms: 1, heap: 0 });
				}
			}
			const f2 = rafs.shift();
			if (f2) f2(t0 + 16);
			const f3 = rafs.shift();
			if (f3) f3(t0 + 32);
			const internal = core as unknown as { flight: { start: number } | null };
			assert.ok(tilePages.includes(20) && !tilePages.includes(19), `remote flight should only fetch destination page 20, got ${JSON.stringify(tilePages)}`);
			assert.ok(internal.flight && internal.flight.start >= 0, "remote flight must start immediately once destination bitmap arrives");
		} finally {
			core.dispose();
		}
	}
	} finally {
		(globalThis as unknown as { OffscreenCanvas: unknown }).OffscreenCanvas = origOffscreen;
	}
});

test("exact search stops locally before loading nextPage and remote search paces prefetch to AHEAD=4", async () => {
	// 1. Exact search where page 0 is cached with >limit hits must NOT request page 1 (nextPage) or prefetch pages 1..5.
	{
		const { port, core, ask } = makeCore(10);
		const textPages: number[] = [];
		const makeText = (s: string) => ({
			codes: Uint32Array.from([...s].map((c) => c.codePointAt(0)!)),
			boxes: Float32Array.from({ length: s.length * 4 }, (_, idx) => (idx % 4) * 5),
		});
		// Seed page 0 text directly into core cache via an initial page-text request.
		const drain = async <T>(p: Promise<T>): Promise<T> => {
			let done = false;
			void p.finally(() => {
				done = true;
			});
			while (!done) {
				while (port.sent.length) {
					const m = port.sent.shift()!;
					if (m.t === "text") {
						textPages.push(m.page);
						const s = m.page === 0 ? "the cat and the dog and the fox and the owl" : "other page";
						const { codes, boxes } = makeText(s);
						port.reply({ t: "text", id: m.id, page: m.page, codes, boxes, links: [], images: new Float32Array(0), scans: 0, size: { w: 612, h: 792 }, widgets: [], ms: 1, heap: 0 });
					}
				}
				await new Promise((r) => setTimeout(r, 0));
			}
			return p;
		};
		try {
			await drain(ask(1, { type: "page-text", page: 0 }));
			assert.deepEqual(textPages, [0]);
			textPages.length = 0;

			// Limit=2 with 4 exact hits on cached page 0 -> must return 2 hits, hasMoreResults=true, and request 0 additional pages!
			const res = (await drain(ask(2, { type: "search-results", query: "the", limit: 2, threshold: 1 }))) as {
				exactMatches: unknown[];
				hasMoreResults: boolean;
				pagesSearched: number;
			};
			assert.equal(res.exactMatches.length, 2);
			assert.equal(res.hasMoreResults, true);
			assert.equal(res.pagesSearched, 10);
			assert.deepEqual(textPages, [], "exact search saturated on cached page 0 must not request page 1 or prefetch ahead");
		} finally {
			core.dispose();
		}
	}

	// 2. Remote Range mode paces search text prefetch to one page per active worker (up to 4, instead of 6),
	// and fetchingWhole pauses uncached Range text fetches until remote:false (or fallback) arrives.
	{
		const canvas = fake2dCanvas();
		const ports = [new FakePort(), new FakePort(), new FakePort(), new FakePort()];
		const responses = new Map<number, (v: unknown) => void>();
		const core = new ViewerCore(
			canvas as unknown as HTMLCanvasElement,
			ports as unknown as MessagePort[],
			(ev) => {
				if (ev.type === "response") {
					responses.get(ev.id)?.(ev.result);
					responses.delete(ev.id);
				}
			},
			() => {},
			{ compositor: "canvas2d" },
		);
		for (const p of ports) {
			p.reply({
				t: "opened",
				pageCount: 10,
				sizes: Array.from({ length: 10 }, (_, i) => [i, 612, 792] as [number, number, number]),
				info: { pageCount: 10, encrypted: false, hasForm: false },
			});
		}
		const askMulti = (id: number, request: Parameters<ViewerCore["command"]>[0] extends never ? never : Extract<Parameters<ViewerCore["command"]>[0], { type: "request" }>["request"]) =>
			new Promise((resolve) => {
				responses.set(id, resolve);
				core.command({ type: "request", id, request });
			});
		core.command({ type: "remote", on: true });
		try {
			const searchP = askMulti(10, { type: "search-results", query: "missing", limit: 5, threshold: 1 });
			await new Promise((r) => setTimeout(r, 0));
			const pendingRemote = [...(core as unknown as { textPending: Map<number, number> }).textPending.keys()].sort((a, b) => a - b);
			assert.deepEqual(pendingRemote, [0, 1, 2, 3], `remote search must cap prefetch at AHEAD=4, got ${JSON.stringify(pendingRemote)}`);

			// Release remote mode (simulating full Blob arrival): reply to pages 0 and 1 while preserving pages 2..3 in flight, then next page expands prefetch back to AHEAD=6.
			core.command({ type: "remote", on: false });
			for (const p of ports) {
				const keep: typeof p.sent = [];
				while (p.sent.length) {
					const m = p.sent.shift()!;
					if (m.t === "text" && (m.page === 0 || m.page === 1)) {
						p.reply({ t: "text", id: m.id, page: m.page, codes: new Uint32Array(0), boxes: new Float32Array(0), links: [], images: new Float32Array(0), scans: 0, size: { w: 612, h: 792 }, widgets: [], ms: 1, heap: 0 });
					} else {
						keep.push(m);
					}
				}
				p.sent.push(...keep);
			}
			await new Promise((r) => setTimeout(r, 10));
			const pendingAfterLocal = (core as unknown as { textPending: Map<number, number> }).textPending;
			assert.ok(pendingAfterLocal.size >= 5, `local mode must restore parallel AHEAD=6 prefetch, got ${pendingAfterLocal.size} pending`);

			core.command({ type: "cancel", id: 10 });
			while (ports.some((p) => p.sent.length > 0)) {
				for (const p of ports) {
					while (p.sent.length) {
						const m = p.sent.shift()!;
						if (m.t === "text") p.reply({ t: "text", id: m.id, page: m.page, codes: new Uint32Array(0), boxes: new Float32Array(0), links: [], images: new Float32Array(0), scans: 0, size: { w: 612, h: 792 }, widgets: [], ms: 1, heap: 0 });
					}
				}
			}
			await searchP.catch(() => {});

			// 3. When fetchingWhole is active in remote mode, uncached offscreen pages wait without firing Range text fetches,
			// then resume immediately when fetchingWhole:false arrives.
			core.command({ type: "remote", on: true, fetchingWhole: true });
			for (const p of ports) p.sent.length = 0;
			const waitP = askMulti(11, { type: "search-results", query: "missing", limit: 5, threshold: 1, pages: [8, 9] });
			await new Promise((r) => setTimeout(r, 10));
			assert.equal(ports.reduce((s, p) => s + p.sent.filter((m) => m.t === "text").length, 0), 0, "fetchingWhole must pause uncached offscreen Range text fetches");
			// Simulate download failure fallback -> fetchingWhole: false wakes search cleanly.
			core.command({ type: "remote", on: true, fetchingWhole: false });
			await new Promise((r) => setTimeout(r, 10));
			assert.ok(ports.reduce((s, p) => s + p.sent.filter((m) => m.t === "text").length, 0) >= 1, "fetchingWhole:false fallback must resume Range search");
			core.command({ type: "cancel", id: 11 });
			while (ports.some((p) => p.sent.length > 0)) {
				for (const p of ports) {
					while (p.sent.length) {
						const m = p.sent.shift()!;
						if (m.t === "text") p.reply({ t: "text", id: m.id, page: m.page, codes: new Uint32Array(0), boxes: new Float32Array(0), links: [], images: new Float32Array(0), scans: 0, size: { w: 612, h: 792 }, widgets: [], ms: 1, heap: 0 });
					}
				}
			}
			await waitP.catch(() => {});
		} finally {
			core.dispose();
		}
	}

	// 4. Uncached current page 0 under fetchingWhole:true loads page 0 immediately (no prefetch of page 1) and resolves on exact saturation.
	{
		const { port, core, ask } = makeCore(10);
		// Position camera on page 0 directly without triggering tile jobs on FakePort.
		const internal = core as unknown as { vw: number; vh: number; camReady: boolean };
		internal.vw = 612;
		internal.vh = 792;
		internal.camReady = true;
		core.command({ type: "remote", on: true, fetchingWhole: true });
		try {
			const p0Search = ask(12, { type: "search-results", query: "the", limit: 2, threshold: 1 }) as Promise<{ exactMatches: unknown[]; hasMoreResults: boolean }>;
			await new Promise((r) => setTimeout(r, 0));
			assert.equal((core as unknown as { textPending: Map<number, number> }).textPending.get(0), 500, "runSearch must initiate page-0 loadText(0) directly");
			const p0Reqs = port.sent.filter((m) => m.t === "text").map((m) => m.page);
			assert.deepEqual(p0Reqs, [0], `fetchingWhole must load only current page 0 without prefetching page 1, got ${JSON.stringify(p0Reqs)}`);
			const s0 = "the cat and the dog and the fox";
			const codes0 = Uint32Array.from([...s0].map((c) => c.codePointAt(0)!));
			const boxes0 = Float32Array.from({ length: s0.length * 4 }, (_, idx) => (idx % 4) * 5);
			const m0 = port.sent.shift()!;
			assert.equal(m0.t, "text");
			port.reply({ t: "text", id: m0.id, page: 0, codes: codes0, boxes: boxes0, links: [], images: new Float32Array(0), scans: 0, size: { w: 612, h: 792 }, widgets: [], ms: 1, heap: 0 });
			const r0 = await p0Search;
			assert.equal(r0.exactMatches.length, 2);
			assert.equal(r0.hasMoreResults, true);
			assert.equal(port.sent.filter((m) => m.t === "text").length, 0, "saturated page-0 search under fetchingWhole must not request page 1");
		} finally {
			core.dispose();
		}
	}
});

test("PageText builds lines lazily on first geometry access and sheds them in trimDerived()", () => {
	const s = "Hello world\nSecond line\nThird line";
	const codes = Uint32Array.from([...s].map((c) => c.codePointAt(0)!));
	const boxes = new Float32Array(codes.length * 4);
	let row = 0;
	let col = 0;
	for (let i = 0; i < codes.length; i++) {
		if (codes[i] === 0x0a) {
			row++;
			col = 0;
			continue;
		}
		boxes[i * 4] = 10 + col * 6;
		boxes[i * 4 + 1] = 20 + row * 16;
		boxes[i * 4 + 2] = 15 + col * 6;
		boxes[i * 4 + 3] = 32 + row * 16;
		col++;
	}
	const pt = new PageText(codes, boxes, 792);
	const rawBytes = codes.byteLength + boxes.byteLength;
	// Before accessing geometry (`lines`, `rects`, `isOverText`), `lines` must not be built yet.
	assert.equal(pt.byteSize(), rawBytes, "constructor must not eagerly build PageText.lines");
	assert.equal(pt.text(0, 5), "Hello");
	assert.equal(pt.byteSize(), rawBytes, "text() must not trigger PageText.lines construction");
	const lines = pt.lines;
	assert.equal(lines.length, 3);
	assert.equal(pt.byteSize(), rawBytes + 3 * 64, "accessing .lines populates linesCache and accounts for its bytes");
	pt.trimDerived();
	assert.equal(pt.byteSize(), rawBytes, "trimDerived() drops linesCache to shed offscreen memory");
	assert.equal(pt.lines.length, 3, "lines rebuilds identically on subsequent access");
});

test("offscreen search skips links/widgets (meta: false), visible visit loads meta: true, and warm search pipelines evicted matches", async () => {
	const canvas = fake2dCanvas();
	const ports = [new FakePort(), new FakePort(), new FakePort(), new FakePort()];
	const responses = new Map<number, (v: unknown) => void>();
	const core = new ViewerCore(
		canvas as unknown as HTMLCanvasElement,
		ports as unknown as MessagePort[],
		(ev) => {
			if (ev.type === "response") {
				responses.get(ev.id)?.(ev.result);
				responses.delete(ev.id);
			}
		},
		() => {},
		{ compositor: "canvas2d" },
	);
	const pageCount = 12;
	for (const p of ports) {
		p.reply({
			t: "opened",
			pageCount,
			sizes: Array.from({ length: pageCount }, (_, i) => [i, 612, 792] as [number, number, number]),
			info: { pageCount, encrypted: false, hasForm: false },
		});
	}
	const askMulti = (id: number, request: Parameters<ViewerCore["command"]>[0] extends never ? never : Extract<Parameters<ViewerCore["command"]>[0], { type: "request" }>["request"]) =>
		new Promise((resolve) => {
			responses.set(id, resolve);
			core.command({ type: "request", id, request });
		});
	const seenTextReqs: { page: number; meta?: boolean; ephemeral?: boolean }[] = [];
	const drain = async <T>(p: Promise<T>): Promise<T> => {
		let done = false;
		void p.finally(() => {
			done = true;
		});
		while (!done) {
			for (const port of ports) {
				while (port.sent.length) {
					const m = port.sent.shift()!;
					if (m.t === "text") {
						seenTextReqs.push({ page: m.page, meta: m.meta, ephemeral: m.ephemeral });
						const s = m.page % 2 === 0 ? `needle on page ${m.page} needlx` : `other page ${m.page}`;
						const codes = Uint32Array.from([...s].map((c) => c.codePointAt(0)!));
						const boxes = new Float32Array(codes.length * 4);
						for (let i = 0; i < codes.length; i++) {
							boxes[i * 4] = i * 6;
							boxes[i * 4 + 1] = 10;
							boxes[i * 4 + 2] = i * 6 + 5;
							boxes[i * 4 + 3] = 20;
						}
						const wantMeta = m.meta !== false;
						port.reply({
							t: "text",
							id: m.id,
							page: m.page,
							codes,
							boxes,
							links: wantMeta ? [{ rect: [0, 0, 10, 10], url: `https://example.com/${m.page}` }] : [],
							images: new Float32Array(0),
							scans: 0,
							size: { w: 612, h: 792 },
							widgets: [],
							...(wantMeta ? {} : { meta: false }),
							ms: 1,
							heap: 0,
						});
					}
				}
			}
			await new Promise((r) => setTimeout(r, 0));
		}
		return p;
	};
	try {
		// 1. Cold offscreen search sends meta: false on every page and leaves `links` empty.
		await drain(askMulti(1, { type: "search-results", query: "unmatched", limit: 10, threshold: 1 }));
		assert.equal(seenTextReqs.length, pageCount);
		assert.ok(seenTextReqs.every((r) => r.meta === false && r.ephemeral === true), "offscreen search must pass meta: false and ephemeral: true");
		const internal = core as unknown as {
			opts: { dark: boolean };
			texts: Map<number, unknown>;
			links: Map<number, unknown[]>;
			metaLoaded: Set<number>;
			imagesLoaded: Set<number>;
			requestText(page: number, priority: number): void;
		};
		assert.equal(internal.links.size, 0, "offscreen search must not populate core.links");
		assert.equal(internal.metaLoaded.size, 0, "offscreen search must not mark metaLoaded");

		// 2. Visiting a previously searched page (priority < 100) loads links via meta !== false.
		seenTextReqs.length = 0;
		internal.requestText(0, 5);
		let replied0 = false;
		for (const port of ports) {
			for (let idx = port.sent.length - 1; idx >= 0; idx--) {
				const m = port.sent[idx]!;
				if (m.t === "text" && m.page === 0) {
					port.sent.splice(idx, 1);
					assert.notEqual(m.meta, false, "visible visit must request meta !== false even when PageText is already cached");
					const s = "needle on page 0 needlx";
					const codes = Uint32Array.from([...s].map((c) => c.codePointAt(0)!));
					const boxes = new Float32Array(codes.length * 4);
					for (let i = 0; i < codes.length; i++) {
						boxes[i * 4] = i * 6;
						boxes[i * 4 + 1] = 10;
						boxes[i * 4 + 2] = i * 6 + 5;
						boxes[i * 4 + 3] = 20;
					}
					port.reply({
						t: "text",
						id: m.id,
						page: 0,
						codes,
						boxes,
						links: [{ rect: [0, 0, 10, 10], url: "https://example.com/0" }],
						images: new Float32Array(0),
						scans: 0,
						size: { w: 612, h: 792 },
						widgets: [],
						ms: 1,
						heap: 0,
					});
					replied0 = true;
				}
			}
		}
		assert.equal(replied0, true, "visible visit dispatched a meta !== false text request for page 0");
		assert.equal(internal.links.get(0)?.length, 1, "visible visit populates core.links for page 0");
		assert.equal(internal.metaLoaded.has(0), true, "visible visit marks page 0 in metaLoaded");

		// 3. Warm search over evicted pages pipelines upcoming matching pages in parallel across workers.
		internal.texts.clear();
		seenTextReqs.length = 0;
		const warmP = askMulti(2, { type: "search-results", query: "needle", limit: 10, threshold: 1 });
		await new Promise((r) => setTimeout(r, 0));
		const dispatchedInFirstWave = ports.reduce((s, p) => s + p.sent.filter((m) => m.t === "text").length, 0);
		assert.ok(dispatchedInFirstWave >= 2, `warm search must pipeline evicted matching pages across workers, got ${dispatchedInFirstWave}`);
		const warmRes = (await drain(warmP)) as { exactMatches: unknown[] };
		assert.equal(warmRes.exactMatches.length, 6);
		// Non-matching odd pages must NOT have been re-extracted during warm search.
		assert.ok(seenTextReqs.every((r) => r.page % 2 === 0), `warm search must only reload matching pages, got ${JSON.stringify(seenTextReqs.map((r) => r.page))}`);

		// 4. A permanently failed visible meta:true reload must mark metaLoaded (no retry loop) and preserve already-extracted PageText.
		const cachedPage2 = internal.texts.get(2);
		assert.ok(cachedPage2, "page 2 PageText is cached from warm search");
		assert.equal(internal.metaLoaded.has(2), false);
		internal.requestText(2, 5);
		let failedAttempts = 0;
		for (let round = 0; round < 4; round++) {
			let dispatched = false;
			for (const port of ports) {
				for (let idx = port.sent.length - 1; idx >= 0; idx--) {
					const m = port.sent[idx]!;
					if (m.t === "text" && m.page === 2) {
						port.sent.splice(idx, 1);
						dispatched = true;
						failedAttempts++;
						port.reply({ t: "error", id: m.id, page: 2, phase: "text", code: "wasm-trap", message: "meta failed", recovered: true });
					}
				}
			}
			if (!dispatched) break;
		}
		assert.ok(failedAttempts >= 1, "visible visit dispatched meta:true reload for page 2");
		assert.equal(internal.metaLoaded.has(2), true, "failed visible meta reload marks metaLoaded to stop per-frame retry loops");
		assert.equal(internal.texts.get(2), cachedPage2, "failed visible meta reload preserves existing PageText");
		internal.requestText(2, 5);
		assert.equal(ports.reduce((s, p) => s + p.sent.length, 0), 0, "subsequent visible frame must not re-request failed page 2");

		// 5. In dark mode, a visible meta reload for a page already cached by search sends images: false
		// so requestImages(page) does not decode scan bitmaps a second time; uncached pages still bundle images: true.
		internal.opts.dark = true;
		assert.equal(internal.texts.has(4), true, "page 4 is cached from warm search");
		assert.equal(internal.metaLoaded.has(4), false);
		assert.equal(internal.imagesLoaded.has(4), false);
		assert.equal(internal.texts.has(5), false, "page 5 is not in texts");
		internal.requestText(4, 20);
		internal.requestText(5, 20);
		const sentDark = ports.flatMap((p) => p.sent.filter((m) => m.t === "text"));
		const req4 = sentDark.find((m) => m.page === 4);
		const req5 = sentDark.find((m) => m.page === 5);
		assert.ok(req4, "visible dark-mode meta reload dispatched for cached page 4");
		assert.equal(req4.images, false, "meta-only reload on searched page must send images: false to avoid duplicate decode");
		assert.notEqual(req4.meta, false, "meta-only reload must still request links/widgets");
		assert.ok(req5, "visible dark-mode initial text load dispatched for uncached page 5");
		assert.equal(req5.images, true, "uncached page still bundles images: true with initial dark-mode text load");
	} finally {
		core.dispose();
	}
});

test("discrete zoom and fit commands plan the final scale on the first frame, even after a wheel gesture", () => {
	const { core, events, rafs } = makeCore(1, { initialZoom: 1, adaptive: false });
	try {
		core.handle({ type: "resize", w: 800, h: 600, dpr: 2 });
		core.command({ type: "fit-page" });
		const c = core as unknown as {
			cam: { zoom: number };
			targetScale: number;
			reportSharp(sharp: boolean, settled: boolean, now: number): void;
		};
		const wheel = () => core.handle({ type: "wheel", x: 100, y: 80, dx: 0, dy: -10, ctrl: true, mode: 0 });
		const nextFrame = () => rafs.shift()!(performance.now());
		const exact = () => Math.round(c.cam.zoom * 2 * 4096) / 4096;
		for (const action of [
			() => core.command({ type: "zoom", zoom: 1.15 }),
			() => core.command({ type: "fit-width" }),
			() => core.command({ type: "fit-page" }),
			() => core.handle({ type: "key", key: "+", mod: true, shift: true }),
		]) {
			wheel();
			nextFrame();
			assert.notEqual(c.targetScale, exact(), "wheel motion still uses the zoom pyramid");
			const before = events.filter((e) => e.type === "sharp").length;
			action();
			nextFrame();
			assert.equal(c.targetScale, exact());
			assert.equal(events.filter((e) => e.type === "sharp").length, before, "tiles are still pending");
			c.reportSharp(true, true, performance.now());
			assert.equal(events.filter((e) => e.type === "sharp").length, before + 1);
		}
	} finally {
		core.dispose();
	}
});

test("an isolated zoom uses full resolution on adaptive displays and repeated steps reuse the pyramid", () => {
	const { core, rafs } = makeCore(2, { initialZoom: 1, adaptive: true });
	const savedNow = performance.now;
	let now = savedNow.call(performance);
	performance.now = () => now;
	try {
		core.handle({ type: "resize", w: 800, h: 600, dpr: 2 });
		core.command({ type: "fit-page" });
		const c = core as unknown as {
			drawnDpr: number;
			targetScale: number;
			pool: { queue: Map<string, { priority: number }> };
		};
		const step = (zoom: number, elapsed: number) => {
			now += elapsed;
			core.command({ type: "zoom", zoom });
			rafs.shift()!(now);
		};
		step(1.5, 250);
		assert.equal(c.targetScale, 3);
		assert.equal(c.drawnDpr, 2);
		assert.ok([...c.pool.queue.values()].every((job) => job.priority < 30));
		step(1.6, 16);
		assert.equal(c.targetScale, Math.round(Math.SQRT2 * 4096) / 4096);
		step(1.7, 16);
		assert.equal(c.targetScale, Math.round(Math.SQRT2 * 4096) / 4096);
		now += 250;
		core.requestFrame();
		rafs.shift()!(now);
		assert.equal(c.targetScale, Math.round(3.4 * 4096) / 4096);
		assert.equal(c.drawnDpr, 2);
		assert.ok([...c.pool.queue.values()].some((job) => job.priority >= 30));
	} finally {
		performance.now = savedNow;
		core.dispose();
	}
});

test("zooming quantizes down to half-octave pyramid without oversampling, skips offscreen sharp look-ahead, and visible sharp tiles outrank offscreen base tiles", () => {
	const { core, events } = makeCore(10, { initialZoom: 1.0, adaptive: false });
	try {
		const internal = core as unknown as {
			vw: number;
			vh: number;
			dpr: number;
			camReady: boolean;
			cam: { x: number; y: number; zoom: number };
			lastZoomChange: number;
			targetScale: number;
			dirty: boolean;
			sharpWait: { cause: string; since: number } | null;
			pool: { queue: Map<string, { page: number; priority: number; msg: { t: string; scale?: number; y?: number } }> };
			plan(now: number): void;
			reportSharp(sharp: boolean, settled: boolean, now: number): void;
		};
		internal.vw = 800;
		internal.vh = 600;
		internal.dpr = 2;
		internal.camReady = true;
		internal.cam = { x: -400, y: 0, zoom: 1.075 };
		// 1. Active zoom to zoom=1.075 at dpr=2 -> S=2.15: must quantize to half-octave floor 2.0 (not 4.0),
		//    and must never oversample below exact half-octave boundaries like S=1.4 (must floor to 1.0, not sqrt(2)).
		const now = performance.now();
		internal.lastZoomChange = now;
		internal.cam = { x: -400, y: 0, zoom: 0.7 }; // S = 1.4 (< sqrt(2) ≈ 1.4142)
		internal.plan(now + 5);
		assert.equal(internal.targetScale, 1, `active zoom S=1.4 must floor to 1.0 without oversampling (got ${internal.targetScale})`);
		internal.cam = { x: -400, y: 0, zoom: 1.075 };
		internal.plan(now + 10);
		assert.equal(internal.targetScale, 2, `active zoom S=2.15 must quantize to 2.0, not 4.0 (got ${internal.targetScale})`);
		const zoomingTiles = [...internal.pool.queue.values()].filter((j) => j.msg.t === "tile");
		assert.ok(zoomingTiles.length > 0, "expected visible/near tiles queued during zoom");
		assert.ok(
			zoomingTiles.some((j) => j.page === 0 && j.msg.scale === 2 && j.priority >= 10 && j.priority < 15),
			"active zoom must still queue visible sharp tiles at quantized scale 2.0",
		);
		assert.ok(
			zoomingTiles.every((j) => j.priority < 30),
			`active zoom must skip offscreen sharp look-ahead (priority >= 30), got ${JSON.stringify(zoomingTiles.map((j) => `${j.page}@${j.priority.toFixed(1)}`))}`,
		);

		// 2. After ZOOM_SETTLE_MS (250ms later), targetScale snaps to exact S=2.15, offscreen sharp look-ahead
		//    resumes (priority >= 30), and visible sharp tiles (page 0, priority ~10) outrank offscreen near base tiles (page 1, priority ~15).
		internal.plan(now + 250);
		assert.equal(internal.targetScale, Math.round(2.15 * 4096) / 4096, "settled zoom must render at exact S=2.15");
		const settledTiles = [...internal.pool.queue.values()].filter((j) => j.msg.t === "tile");
		assert.ok(settledTiles.some((j) => j.priority >= 30), "offscreen sharp look-ahead must resume after ZOOM_SETTLE_MS");
		const visibleBottomDocY = 600 / 1.075;
		const visibleSharp = settledTiles.filter((j) => j.page === 0 && (j.msg.scale ?? 0) > 2 && (j.msg.y ?? 0) / (j.msg.scale ?? 1) < visibleBottomDocY);
		const offscreenBase = settledTiles.filter((j) => j.page === 1 && (j.msg.scale ?? 0) <= 2);
		assert.ok(visibleSharp.length > 0, "expected visible sharp tiles queued for page 0");
		assert.ok(offscreenBase.length > 0, "expected offscreen near base tile queued for page 1");
		const maxVisibleSharpPrio = Math.max(...visibleSharp.map((j) => j.priority));
		const minOffscreenBasePrio = Math.min(...offscreenBase.map((j) => j.priority));
		assert.ok(
			maxVisibleSharpPrio < minOffscreenBasePrio,
			`visible sharp tiles (max ${maxVisibleSharpPrio.toFixed(2)}) must outrank offscreen near base tiles (min ${minOffscreenBasePrio.toFixed(2)})`,
		);

		// 3. Straddling ZOOM_SETTLE_MS: if rAF `now` was still inside ZOOM_SETTLE_MS even when performance.now()
		//    crossed it (and settleTimer already fired), plan() requests a follow-up frame and reportSharp
		//    must not emit a premature "sharp" event until the settled rAF frame arrives.
		const sharpBefore = events.filter((e) => e.type === "sharp").length;
		const pastZoom = performance.now() - 185;
		internal.lastZoomChange = pastZoom;
		internal.sharpWait = { cause: "zoom", since: pastZoom };
		internal.dirty = false;
		internal.plan(pastZoom + 175);
		assert.equal(internal.dirty, true, "straddling rAF after settleTimer fired must schedule a follow-up frame");
		internal.reportSharp(true, true, pastZoom + 175);
		assert.equal(events.filter((e) => e.type === "sharp").length, sharpBefore, "straddling rAF frame must not emit premature sharp");
		assert.ok(internal.sharpWait !== null, "sharpWait must remain armed until settled rAF frame");
		internal.reportSharp(true, true, pastZoom + 185);
		assert.equal(events.filter((e) => e.type === "sharp").length, sharpBefore + 1, "settled rAF frame emits sharp");
		assert.equal(internal.sharpWait, null);
	} finally {
		core.dispose();
	}
});

test("trimTexts and shedHiddenMemory evict offscreen dark-mode image boxes and clear imagesLoaded", () => {
	const { core, port } = makeCore(40, { textureBudgetMB: 64, dark: true });
	try {
		core.handle({ type: "resize", w: 800, h: 600, dpr: 1 });
		const internal = core as unknown as {
			texts: Map<number, PageText>;
			images: Map<number, Float32Array>;
			imagesLoaded: Set<number>;
			imagesPending: Set<number>;
			layout: { y: number; h: number }[];
			storeText: (page: number, text: PageText) => void;
			shedHiddenMemory: () => void;
			plan: (now: number) => void;
			cam: { x: number; y: number; zoom: number };
		};
		// Move viewport to page 30 so early pages are offscreen and unpinned.
		internal.cam.y = internal.layout[30]!.y;
		// Each PageText is 100k chars => 400 KiB codes + 1.6 MiB boxes = 2.0 MiB (real byteSize, never NaN).
		// 12 MiB textBudgetBytes (textureBudgetMB <= 128): storing 10 pages (20 MiB) trims oldest to <= 9.6 MiB (~4 pages).
		for (let p = 0; p < 10; p++) {
			const codes = new Uint32Array(100_000).fill(120);
			const text = new PageText(codes, new Float32Array(codes.length * 4), 792);
			assert.ok(Number.isFinite(text.byteSize()) && text.byteSize() >= 1_900_000, "PageText.byteSize() must be finite ~2 MiB");
			internal.images.set(p, new Float32Array([0, 0, 100, 100]));
			internal.imagesLoaded.add(p);
			internal.storeText(p, text);
		}
		assert.equal(internal.texts.has(0), false, "oldest unpinned page 0 text evicted by byte budget");
		assert.equal(internal.images.has(0), false, "page 0 image boxes evicted alongside text");
		assert.equal(internal.imagesLoaded.has(0), false, "page 0 imagesLoaded cleared for revisit re-extraction");
		assert.equal(internal.texts.has(9), true, "most recent unpinned page 9 survives within 80% budget floor");
		assert.equal(internal.images.has(9), true, "surviving page 9 keeps its image boxes");

		// Keep page 30 visible and seed an offscreen page 20 with both text and image boxes.
		internal.texts.set(20, new PageText(new Uint32Array(10).fill(65), new Float32Array(40), 792));
		internal.images.set(30, new Float32Array([10, 10, 50, 50]));
		internal.imagesLoaded.add(30);
		internal.images.set(20, new Float32Array([10, 10, 50, 50]));
		internal.imagesLoaded.add(20);
		internal.shedHiddenMemory();
		assert.equal(internal.images.has(30), true, "visible page image boxes kept across hide");
		assert.equal(internal.images.has(20), false, "offscreen page image boxes evicted on hide");
		assert.equal(internal.imagesLoaded.has(20), false, "offscreen page imagesLoaded cleared on hide");

		// Revisiting page 20 in dark mode (with texts still cached) must re-request image boxes once settled.
		internal.cam.y = internal.layout[20]!.y;
		internal.plan(performance.now() + 500);
		assert.equal(internal.imagesPending.has(20), true, "revisiting dark-mode page 20 queues images re-extraction");
		// Drain any prior/higher-priority tile/text jobs on the single fake lane until the queued images job dispatches.
		let dispatchedImages = false;
		for (let i = 0; i < 32 && !dispatchedImages; i++) {
			const m = port.sent.shift();
			if (!m) break;
			if (m.t === "images" && m.page === 20) {
				dispatchedImages = true;
				break;
			}
			if (m.t === "tile") {
				port.reply({ t: "cancelled", id: m.id, heap: 0 });
			} else if (m.t === "text") {
				port.reply({ t: "text", id: m.id, page: m.page, codes: new Uint32Array(0), boxes: new Float32Array(0), links: [], images: new Float32Array(0), scans: 0, size: { w: 612, h: 792 }, widgets: [], ms: 1, heap: 0 });
			}
		}
		assert.equal(dispatchedImages, true, "revisiting dark-mode page 20 after shedHiddenMemory dispatches images re-extraction");
	} finally {
		core.dispose();
	}
});

test("active scroll WASM pressure respects pre-paint, flight, remote sharpWait, mobile/desktop budgets, and cooldown", () => {
	const MB = 1024 * 1024;
	const runCase = (textureBudgetMB: number) => {
		const canvas = fake2dCanvas();
		const ports = [new FakePort(), new FakePort()];
		const events: CoreEvent[] = [];
		const core = new ViewerCore(
			canvas as unknown as HTMLCanvasElement,
			ports as unknown as MessagePort[],
			(e) => events.push(e),
			() => {},
			{ compositor: "canvas2d", textureBudgetMB },
		);
		core.handle({ type: "resize", w: 800, h: 600, dpr: 1 });
		for (const p of ports) {
			p.reply({
				t: "opened",
				pageCount: 20,
				sizes: Array.from({ length: 20 }, (_, i) => [i, 612, 792] as [number, number, number]),
				info: { pageCount: 20, encrypted: false, hasForm: false },
				heap: 20 * MB,
				wasmBytes: 20 * MB,
				cacheBytes: 0,
			});
		}
		const internal = core as unknown as {
			painted: boolean;
			animating: boolean;
			flight: unknown;
			sharpWait: unknown;
			lastRecycleAt: number;
			pool: {
				affinity: boolean;
				retain: (keys: Set<string>) => void;
				request: (key: string, priority: number, msg: ToRaster, onDone: () => void, frac?: number) => void;
				pump: () => void;
				replace: (idx: number, port: MessagePort) => void;
			};
		};
		internal.pool.retain(new Set());
		for (let i = 0; i < 8 && ports.some((p) => p.sent.length); i++) {
			for (const p of ports) {
				for (const m of p.sent.splice(0)) {
					if (m.t === "tile" || m.t === "text") p.reply({ t: "cancelled", id: m.id, heap: 20 * MB, wasmBytes: 20 * MB, cacheBytes: 0 });
				}
			}
		}
		const seedBoth = (pA: number, mbA: number, pB: number, mbB: number) => {
			internal.pool.request(`seed-${pA}`, 1, { t: "tile", page: pA, scale: 1, x: 0, y: 0, w: 256, h: 256 }, () => {}, 1);
			internal.pool.request(`seed-${pB}`, 2, { t: "tile", page: pB, scale: 1, x: 0, y: 0, w: 256, h: 256 }, () => {}, 1);
			internal.pool.pump();
			const jA = ports.flatMap((p) => p.sent).find((m) => m.t === "tile" && m.page === pA)! as Extract<ToRaster, { t: "tile" }>;
			const jB = ports.flatMap((p) => p.sent).find((m) => m.t === "tile" && m.page === pB)! as Extract<ToRaster, { t: "tile" }>;
			ports.find((p) => p.sent.includes(jA))!.reply({ t: "tile", id: jA.id, buf: new ArrayBuffer(0), w: 256, h: 256, ms: 20, heap: mbA * MB, wasmBytes: mbA * MB, cacheBytes: 0 });
			ports.find((p) => p.sent.includes(jB))!.reply({ t: "tile", id: jB.id, buf: new ArrayBuffer(0), w: 256, h: 256, ms: 20, heap: mbB * MB, wasmBytes: mbB * MB, cacheBytes: 0 });
		};
		const dispatchOff = (page: number, wasmMB: number) => {
			internal.pool.request(`off-${page}`, 1, { t: "tile", page, scale: 1, x: 0, y: 0, w: 256, h: 256 }, () => {}, 1);
			internal.pool.pump();
			const all = ports.flatMap((p) => p.sent.map((m) => ({ p, m }))).filter(({ m }) => m.t === "tile" && m.page === page);
			const last = all[all.length - 1]!;
			const j = last.m as Extract<ToRaster, { t: "tile" }>;
			last.p.reply({ t: "tile", id: j.id, buf: new ArrayBuffer(0), w: 256, h: 256, ms: 20, heap: wasmMB * MB, wasmBytes: wasmMB * MB, cacheBytes: 0 });
		};
		return { core, ports, events, internal, seedBoth, dispatchOff };
	};

	// 1. Mobile budget (128 MB): active threshold 180 MiB, floor 64 MiB.
	const mob = runCase(128);
	try {
		const restartCount = () => mob.events.filter((e) => e.type === "raster-worker" && e.action === "restart").length;
		// Pre-paint: 200 MiB (> 180 MiB) must NOT recycle.
		mob.internal.painted = false;
		mob.seedBoth(10, 100, 11, 100);
		assert.equal(restartCount(), 0, "must not recycle before first paint");

		// Active flight: must NOT recycle while flight is active.
		mob.internal.painted = true;
		mob.internal.flight = { id: 1 };
		mob.dispatchOff(12, 110);
		assert.equal(restartCount(), 0, "must not recycle during active flight");
		mob.internal.flight = null;

		// Remote mode waiting for sharp: must NOT recycle while sharpWait is armed.
		mob.internal.pool.affinity = true;
		mob.internal.sharpWait = { cause: "jump", since: performance.now() };
		mob.dispatchOff(13, 115);
		assert.equal(restartCount(), 0, "must not recycle in remote mode while sharpWait is armed");
		mob.internal.pool.affinity = false;
		mob.internal.sharpWait = null;

		// Normal active scroll over 180 MiB recycles bloated offscreen lane even while another job is in flight.
		mob.internal.pool.request("off-14", 1, { t: "tile", page: 14, scale: 1, x: 0, y: 0, w: 256, h: 256 }, () => {}, 1);
		mob.internal.pool.request("off-15", 2, { t: "tile", page: 15, scale: 1, x: 0, y: 0, w: 256, h: 256 }, () => {}, 1);
		mob.internal.pool.pump();
		const j14 = mob.ports.flatMap((p) => p.sent).find((m) => m.t === "tile" && m.page === 14)! as Extract<ToRaster, { t: "tile" }>;
		const p14 = mob.ports.find((p) => p.sent.includes(j14))!;
		p14.reply({ t: "tile", id: j14.id, buf: new ArrayBuffer(0), w: 256, h: 256, ms: 20, heap: 120 * MB, wasmBytes: 120 * MB, cacheBytes: 0 });
		assert.equal(restartCount(), 1, "active mobile WASM pressure > 180 MiB recycles bloated offscreen lane");

		// Cooldown: immediate follow-up completion after replacement boots must NOT recycle within 2s cooldown.
		const restartedIdx = (mob.events.find((e) => e.type === "raster-worker" && e.action === "restart") as { index: number }).index;
		const fresh = new FakePort();
		mob.ports[restartedIdx] = fresh;
		mob.internal.pool.replace(restartedIdx, fresh as unknown as MessagePort);
		fresh.reply({ t: "opened", pageCount: 20, sizes: Array.from({ length: 20 }, (_, i) => [i, 612, 792] as [number, number, number]), info: { pageCount: 20, encrypted: false, hasForm: false }, heap: 20 * MB, wasmBytes: 20 * MB, cacheBytes: 0 });
		const j15 = mob.ports.flatMap((p) => p.sent).find((m) => m.t === "tile" && m.page === 15)! as Extract<ToRaster, { t: "tile" }>;
		const p15 = mob.ports.find((p) => p.sent.includes(j15))!;
		p15.reply({ t: "tile", id: j15.id, buf: new ArrayBuffer(0), w: 256, h: 256, ms: 20, heap: 190 * MB, wasmBytes: 190 * MB, cacheBytes: 0 });
		assert.equal(restartCount(), 1, "cooldown suppresses immediate back-to-back active recycle");
	} finally {
		mob.core.dispose();
	}

	// 2. Desktop budget (384 MB): active threshold 320 MiB, floor 96 MiB (280 MiB stays calm, 340 MiB recycles,
	//    and transient pending===0 on sole visible-page holder must NOT recycle it).
	const desk = runCase(384);
	try {
		const restartCount = () => desk.events.filter((e) => e.type === "raster-worker" && e.action === "restart").length;
		desk.internal.painted = true;
		// Put sole visible page 0 on lane 0 at 260 MiB and offscreen page 11 on lane 1 at 80 MiB (< 96 MiB floor):
		// total 340 MiB > 320 MiB, pending hits 0 when page 0 finishes, yet maybeRecycleActive must NOT kill sole visible holder.
		desk.seedBoth(0, 260, 11, 80);
		assert.equal(restartCount(), 0, "maybeRecycleActive must not evict sole warm holder of visible page 0 on transient pending===0");
		// Once lane 1 grows above 96 MiB floor on offscreen page 12 (while lane 0 stays at 260 MiB on page 0 -> 380 MiB > 320 MiB), lane 1 recycles.
		desk.seedBoth(0, 260, 12, 120);
		assert.equal(restartCount(), 1, "desktop 380 MiB (> 320 MiB active threshold) recycles bloated offscreen lane");
	} finally {
		desk.core.dispose();
	}

	// 3. Idle recycle timer resets whenever new tile work completes: a tile completing at t=2900ms must NOT
	//    allow an earlier t=0 idle timer to recycle the sole visible-page holder at t=3000ms (100ms later).
	const origNow = performance.now.bind(performance);
	const origSetTimeout = globalThis.setTimeout;
	const origClearTimeout = globalThis.clearTimeout;
	let fakeNow = 10_000;
	let nextTimerId = 1;
	const timers = new Map<number, { at: number; fn: () => void }>();
	performance.now = () => fakeNow;
	globalThis.setTimeout = ((fn: () => void, ms = 0) => {
		const id = nextTimerId++;
		timers.set(id, { at: fakeNow + Math.max(0, ms), fn });
		return id as unknown as ReturnType<typeof setTimeout>;
	}) as typeof setTimeout;
	globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
		timers.delete(id as unknown as number);
	}) as typeof clearTimeout;
	const advanceTo = (target: number) => {
		while (true) {
			let nextId = -1;
			let nextAt = target + 1;
			for (const [id, t] of timers) {
				if (t.at <= target && t.at < nextAt) {
					nextAt = t.at;
					nextId = id;
				}
			}
			if (nextId < 0) break;
			const entry = timers.get(nextId)!;
			timers.delete(nextId);
			fakeNow = entry.at;
			entry.fn();
		}
		fakeNow = target;
	};
	const idleCase = runCase(384);
	try {
		const restartCount = () => idleCase.events.filter((e) => e.type === "raster-worker" && e.action === "restart").length;
		idleCase.internal.painted = true;
		// At t=10_000: sole visible page 0 at 260 MiB on lane 0, offscreen page 11 at 40 MiB on lane 1 (total 300 MiB > 256 MiB idle threshold).
		// Idle timer arms for t=13_000.
		idleCase.seedBoth(0, 260, 11, 40);
		assert.equal(restartCount(), 0, "idle timer armed, no immediate recycle of sole visible holder");

		// At t=12_900 (2900ms later), a new tile on page 0 completes -> resets the 3000ms idle window to t=15_900.
		advanceTo(12_900);
		idleCase.dispatchOff(0, 260);
		assert.equal(restartCount(), 0);

		// At t=13_000 (100ms after the t=12_900 tile), the sole visible-page holder must STILL be alive!
		advanceTo(13_000);
		assert.equal(restartCount(), 0, "idle timer must reset when work resumes; must not recycle 100ms after tile completion");

		// At t=15_899 (2999ms idle), still alive; at t=15_900 (full 3000ms idle), recycles cleanly.
		advanceTo(15_899);
		assert.equal(restartCount(), 0, "must wait the full 3000ms idle window");
		advanceTo(15_900);
		assert.equal(restartCount(), 1, "recycles bloated sole visible holder after a full 3000ms true idle window");
	} finally {
		idleCase.core.dispose();
	}

	// 4. Idle timer firing while animating (e.g. momentum fling over cached pages) reschedules instead of dropping.
	const animCase = runCase(384);
	try {
		const restartCount = () => animCase.events.filter((e) => e.type === "raster-worker" && e.action === "restart").length;
		animCase.internal.painted = true;
		const t0 = fakeNow;
		animCase.seedBoth(0, 260, 11, 40);
		animCase.internal.animating = true;
		advanceTo(t0 + 3_000);
		assert.equal(restartCount(), 0, "must not recycle while animating");
		animCase.internal.animating = false;
		advanceTo(t0 + 6_000);
		assert.equal(restartCount(), 1, "rescheduled idle timer recycles once animation settles with no new tile jobs");
	} finally {
		animCase.core.dispose();
		performance.now = origNow;
		globalThis.setTimeout = origSetTimeout;
		globalThis.clearTimeout = origClearTimeout;
	}
});

test("a tile touching the viewport edge cannot replace the preview or signal sharp", () => {
	const { core, events } = makeCore(1, { adaptive: false });
	try {
		core.handle({ type: "resize", w: 128, h: 128, dpr: 1 });
		const c = core as unknown as {
			layout: { x: number; y: number }[];
			cam: { x: number; y: number; zoom: number };
			targetScale: number;
			tiles: Map<string, { tex: string | null; scale: number }>;
			plan(now: number): number[];
			reportSharp(sharp: boolean, settled: boolean, now: number): void;
			sharpWait: { cause: string; since: number };
			coveredByTarget(page: number, ready: unknown[], target: number): boolean;
			tilesByPage: Map<number, Set<unknown>>;
			gl: { drawTexture(texture: string): void; free(): void };
			draw(visible: number[], now: number): { sharp: boolean; settled: boolean };
		};
		// The viewport coincides with the second tile in each direction.
		c.cam = { x: c.layout[0]!.x + 128, y: c.layout[0]!.y + 128, zoom: 4 };
		c.targetScale = 4;
		const draws: string[] = [];
		c.gl.drawTexture = (tex) => draws.push(tex);
		c.gl.free = () => {};
		const base = { page: 0, scale: 1, x: 0, y: 0, w: 612, h: 792, tex: "base" };
		const tile = { ...base, scale: 4, w: 512, h: 512, x: 512, y: 512, tex: "target" };
		for (const [x, y] of [[0, 512], [1024, 512], [512, 0], [512, 1024]]) {
			assert.equal(c.coveredByTarget(0, [{ ...tile, x, y }], tile.scale), false);
			draws.length = 0;
			c.tilesByPage.set(0, new Set([base, { ...tile, x, y, tex: "neighbor" }]));
			assert.deepEqual(c.draw([0], performance.now()), { sharp: false, settled: false });
			assert.deepEqual(draws, ["base"]);
		}
		draws.length = 0;
		c.tilesByPage.set(0, new Set([base, tile]));
		assert.equal(c.draw([0], performance.now()).sharp, true);
		assert.deepEqual(draws, ["target"]);

		// At a fractional zoom the bottom can be just past a tile boundary in
		// raster pixels, even though division rounds the tile origin onto the edge.
		core.handle({ type: "resize", w: 800, h: 1024, dpr: 1.5 });
		c.cam = { x: c.layout[0]!.x, y: c.layout[0]!.y, zoom: 1.25 ** 5 };
		c.tilesByPage.clear();
		c.tiles.clear();
		const now = performance.now() + 250;
		c.sharpWait = { cause: "load", since: now };
		const visible = c.plan(now);
		for (const tile of c.tiles.values()) tile.tex = tile.scale === c.targetScale ? "target" : "base";
		draws.length = 0;
		const frame = c.draw(visible, now);
		c.reportSharp(frame.sharp, frame.settled, now);
		assert.deepEqual(frame, { sharp: true, settled: true });
		assert.ok(events.some((e) => e.type === "sharp"));
		assert.ok(draws.includes("target") && !draws.includes("base"));
		assert.equal(c.coveredByTarget(0, [base], base.scale), true);
	} finally {
		core.dispose();
	}
});
