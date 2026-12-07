import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";
import type { CoreEvent } from "../src/core.ts";
import type { FromRaster, ToRaster } from "../src/protocol.ts";
import { URGENT } from "../src/raster-pool.ts";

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
	return {
		width: 800,
		height: 600,
		addEventListener() {},
		getContext(kind: string) {
			return kind === "2d" ? ctx : null;
		},
	};
}

function withFakeOffscreen<T>(fn: () => T): T {
	const orig = globalThis.OffscreenCanvas;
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
		return fn();
	} finally {
		(globalThis as unknown as { OffscreenCanvas: unknown }).OffscreenCanvas = orig;
	}
}

type TileMsg = Extract<ToRaster, { t: "tile" }>;
type CancelMsg = Extract<ToRaster, { t: "cancel" }>;

interface CoreInternal {
	flight: { id: number; start: number; dur: number; from: { x: number; y: number; zoom: number }; to: { x: number; y: number; zoom: number } } | null;
	pinned: Set<string>;
	sharpWait: { cause: string; since: number } | null;
	pool: { debugQueue(): string[]; pending: number };
	tiles: Map<string, { key: string; page: number; scale: number; tex: unknown; arrived: boolean; lastWanted: number }>;
	arrived: { tile: { key: string; page: number; scale: number; tex: unknown; arrived: boolean; lastWanted: number }; pixels: unknown; baked?: boolean }[];
	uploadPacer: { budget: number };
	frameId: number;
	uploadArrived(visible: number[]): void;
	cam: { x: number; y: number; zoom: number };
}

function makeBitmap(w: number, h: number) {
	return { width: w, height: h, close() {} } as unknown as ImageBitmap;
}

function setupViewer(pageCount = 200, workerCount = 4, dpr = 2) {
	const canvas = fake2dCanvas();
	const ports = Array.from({ length: workerCount }, () => new FakePort());
	const events: CoreEvent[] = [];
	const rafs: ((t: number) => void)[] = [];
	const core = new ViewerCore(
		canvas as unknown as HTMLCanvasElement,
		ports as unknown as MessagePort[],
		(e) => events.push(e),
		(cb) => rafs.push(cb),
		{ compositor: "canvas2d", adaptive: false },
	);
	core.handle({ type: "resize", w: 800, h: 600, dpr });
	const sizes = Array.from({ length: pageCount }, (_, i) => [i, 612, 792] as [number, number, number]);
	for (const p of ports) {
		p.reply({ t: "opened", pageCount, sizes, info: { pageCount, encrypted: false, hasForm: false } });
	}
	const drain = (steps = 8, startTime = performance.now()) => {
		let t = startTime;
		for (let i = 0; i < steps; i++) {
			for (const port of ports) {
				while (port.sent.length) {
					const m = port.sent.shift()!;
					if (m.t === "tile") {
						port.reply({ t: "tile", id: m.id, bitmap: makeBitmap(m.w, m.h), baked: true, w: m.w, h: m.h, ms: 1, heap: 0 });
					} else if (m.t === "text") {
						port.reply({
							t: "text",
							id: m.id,
							page: m.page,
							codes: new Uint32Array(0),
							boxes: new Float32Array(0),
							links: [],
							images: new Float32Array(0),
							scans: 0,
							size: { w: 612, h: 792 },
							widgets: [],
							ms: 2,
							heap: 0,
						});
					}
				}
			}
			t += 16;
			const fn = rafs.shift();
			if (fn) fn(t);
		}
		return t;
	};
	// Settle initial page 0 so sharpWait is cleared and all workers are idle.
	const now = drain(12);
	for (const p of ports) p.sent.length = 0;
	events.length = 0;
	return { core, internal: core as unknown as CoreInternal, ports, events, rafs, drain, now };
}

test("citation jump pre-queues destination tiles immediately at flight start before rAF and fans out sharp tiles without text or neighbor preemption", () =>
	withFakeOffscreen(() => {
		const { core, internal, ports, rafs, now } = setupViewer(200, 4, 2);
		try {
			const page0CamY = internal.cam.y;
			core.command({ type: "reveal", page: 120, rect: { x: 80, y: 300, w: 300, h: 40 }, animate: true, flight: 1 });

			// Immediately after command (before any rAF runs and while camera is still at page 0):
			assert.equal(internal.cam.y, page0CamY, "viewport camera has not moved yet");
			const dispatched = ports.flatMap((p) => p.sent.filter((m): m is TileMsg => m.t === "tile"));
			assert.ok(dispatched.some((m) => m.page === 120 && m.scale === 1), `expected immediate base probe for page 120 before rAF, got ${JSON.stringify(dispatched.map((m) => [m.page, m.scale]))}`);
			// Local long jumps may also pin the teleported ease-in start page's base tile (page 119) behind page 120 so the ease-in never slides across blank paper; no sharp tiles for 119 or neighbors are queued.
			const queued = internal.pool.debugQueue();
			assert.ok(queued.some((entry) => entry.startsWith("120:")), "destination sharp tiles must be pre-queued at flight start");
			for (const entry of queued) {
				assert.ok(entry.startsWith("120:"), `expected only page 120 tiles queued during flight, got ${JSON.stringify(queued)}`);
				const prio = Number(entry.split("@")[1]);
				assert.ok(prio < URGENT, `target sharp tile ${entry} must be urgent (< ${URGENT})`);
			}
			assert.equal(
				ports.flatMap((p) => p.sent).some((m) => m.t === "text"),
				false,
				"text extraction must not be dispatched during flight ahead of sharp tiles",
			);

			// Complete the base probes (destination page 120 + local ease-in start page 119): all workers fan out page 120 sharp tiles in parallel.
			for (const p of ports) {
				for (const m of [...p.sent]) {
					if (m.t === "tile" && m.scale === 1) {
						p.reply({ t: "tile", id: m.id, bitmap: makeBitmap(m.w, m.h), baked: true, w: m.w, h: m.h, ms: 8, heap: 0 });
					}
				}
			}

			const sharpSent = ports.flatMap((p) => p.sent.filter((m): m is TileMsg => m.t === "tile" && m.scale > 1));
			assert.equal(sharpSent.length, 4, `all 4 workers must fan out page 120 sharp tiles after base probes, got ${sharpSent.length}`);
			assert.ok(
				sharpSent.every((m) => m.page === 120 && m.scale > 1),
				`every fanned-out tile must be a sharp tile for page 120, got ${JSON.stringify(sharpSent.map((m) => [m.page, m.scale]))}`,
			);

			// On the very next rAF, stepFlight starts immediately because both page 120 and the ease-in start page base bitmaps have arrived (no blank slide-in).
			const f1 = rafs.shift()!;
			f1(now + 16);
			assert.ok(internal.flight && internal.flight.start >= 0, "flight must start on the first rAF once destination and ease-in start base bitmaps have arrived");
		} finally {
			core.dispose();
		}
	}));

test("intermediate scrolled-past pages and offscreen neighbors are suppressed during flight and jump-landing sharp wait, then resume once sharp", () =>
	withFakeOffscreen(() => {
		// 1. Long animated flight (page 0 -> page 20, teleporting 1 viewport short across uncached page 19):
		// intermediate page 19 and offscreen neighbors (18, 21) must never be rasterised mid-flight.
		{
			const { core, internal, ports, rafs, now } = setupViewer(40, 4, 2);
			try {
				core.command({ type: "reveal", page: 20, rect: { x: 80, y: 300, w: 300, h: 40 }, animate: true, flight: 2 });
				let t = now;
				if (!ports.some((p) => p.sent.some((m) => m.t === "tile" && m.page === 20))) {
					t += 16;
					rafs.shift()?.(t);
				}
				const dispatchedPages = new Set<number>();
				for (const p of ports) for (const m of p.sent) if (m.t === "tile") dispatchedPages.add(m.page);
				// Step mid-flight frames while replying to base tiles (keep sharp tiles pending so flight stays in progress).
				for (const p of ports) {
					for (const m of [...p.sent]) {
						if (m.t === "tile" && m.scale === 1) {
							p.reply({ t: "tile", id: m.id, bitmap: makeBitmap(m.w, m.h), baked: true, w: m.w, h: m.h, ms: 5, heap: 0 });
						}
					}
				}
				const sharpPages = new Set<number>();
				for (let step = 0; step < 5; step++) {
					t += 30;
					const fn = rafs.shift();
					if (fn) fn(t);
					for (const p of ports) {
						for (const m of p.sent) {
							if (m.t === "tile") {
								dispatchedPages.add(m.page);
								if (m.scale > 1) sharpPages.add(m.page);
							}
						}
					}
				}
				assert.ok(internal.flight !== null, "flight should still be in progress mid-way");
				assert.ok(dispatchedPages.has(20), "destination page 20 must be dispatched");
				assert.equal(sharpPages.has(19), false, `intermediate page 19 must never queue sharp tiles mid-flight, saw sharp pages ${[...sharpPages]}`);
				assert.equal(dispatchedPages.has(18), false, `offscreen neighbor page 18 must be suppressed during flight, saw pages ${[...dispatchedPages]}`);
				assert.equal(dispatchedPages.has(21), false, `offscreen neighbor page 21 must be suppressed during flight, saw pages ${[...dispatchedPages]}`);
				const queued = internal.pool.debugQueue();
				assert.ok(
					queued.every((q) => q.startsWith("20:")),
					`only destination page 20 tiles should be queued mid-flight, got ${JSON.stringify(queued)}`,
				);
			} finally {
				core.dispose();
			}
		}

		// 2. Instant jump (goto animate:false) keeps workers dedicated to page 120 until sharp, then resumes neighbor look-ahead.
		{
			const { core, internal, ports, events, drain, now } = setupViewer(200, 4, 2);
			try {
				core.command({ type: "goto", page: 120, animate: false, flight: 3 });
				assert.equal(internal.sharpWait?.cause, "jump");
				const beforeSharp = ports.flatMap((p) => p.sent.filter((m): m is TileMsg => m.t === "tile"));
				assert.equal(beforeSharp.length, 1, "instant jump must dispatch target base probe immediately without crowding other lanes with neighbors");
				assert.equal(beforeSharp[0]!.page, 120);
				assert.ok(
					internal.pool.debugQueue().every((q) => q.startsWith("120:")),
					`only page 120 tiles should be queued during jump sharpWait, got ${JSON.stringify(internal.pool.debugQueue())}`,
				);

				// Drain frames until page 120 becomes sharp, then verify look-ahead resumes for neighbors and text:120.
				const seenPages = new Set<number>();
				const seenText = new Set<number>();
				let t = now;
				for (let step = 0; step < 12; step++) {
					for (const p of ports) {
						for (const m of p.sent) {
							if (m.t === "tile") seenPages.add(m.page);
							if (m.t === "text") seenText.add(m.page);
						}
					}
					t = drain(1, t);
				}
				assert.equal(internal.sharpWait, null, "sharpWait must clear once page 120 paints sharp");
				assert.ok(
					events.some((e) => e.type === "sharp" && e.cause === "jump"),
					"must emit sharp(jump) once landing page completes",
				);
				assert.ok(seenPages.has(119) || seenPages.has(121), `neighbor look-ahead must resume after landing page becomes sharp, saw ${[...seenPages]}`);
				assert.ok(seenText.has(120), "page 120 text extraction must resume once sharpWait clears");
			} finally {
				core.dispose();
			}
		}
	}));

test("retargeting mid-flight (A -> B) cancels A's in-flight tiles, drops A's queue and pins, and immediately prioritizes B", () =>
	withFakeOffscreen(() => {
		const { core, internal, ports, events, rafs, now } = setupViewer(200, 2, 2);
		try {
			// Start Flight A -> page 50.
			core.command({ type: "reveal", page: 50, rect: { x: 80, y: 300, w: 300, h: 40 }, animate: true, flight: 10 });
			if (!ports.some((p) => p.sent.some((m) => m.t === "tile" && m.page === 50))) rafs.shift()?.(now + 16);
			// Finish Flight A base probes (destination page 50 + local ease-in start page 49) so BOTH lanes start rendering page 50 sharp tiles.
			const baseIds = new Set<number>();
			for (const p of ports) {
				for (const m of [...p.sent]) {
					if (m.t === "tile" && m.scale === 1) {
						baseIds.add(m.id);
						p.reply({ t: "tile", id: m.id, bitmap: makeBitmap(m.w, m.h), baked: true, w: m.w, h: m.h, ms: 6, heap: 0 });
					}
				}
			}
			const inflightA = ports.map((p) => p.sent.filter((m): m is TileMsg => m.t === "tile" && !baseIds.has(m.id)).at(-1)!);
			assert.equal(inflightA.filter((m) => m?.page === 50).length, 2, "both workers should be busy on Flight A sharp tiles");
			for (const p of ports) p.sent.length = 0;

			// Retarget mid-flight to Flight B -> page 150 (synchronously, before any rAF).
			core.command({ type: "reveal", page: 150, rect: { x: 80, y: 300, w: 300, h: 40 }, animate: true, flight: 11 });

			assert.ok(
				events.some((e) => e.type === "flight" && e.id === 10 && e.landed === false && e.cause === "jump"),
				"Flight A must emit landed:false cause:jump immediately on retarget",
			);
			// Both in-flight page 50 jobs must be cancelled immediately so Flight B can take the workers.
			const cancels = ports.flatMap((p) => p.sent.filter((m): m is CancelMsg => m.t === "cancel").map((m) => m.id));
			assert.deepEqual(
				cancels.sort((a, b) => a - b),
				inflightA.map((m) => m.id).sort((a, b) => a - b),
				"both in-flight Flight A tiles must receive cancel immediately",
			);
			// Queue and pins must contain ONLY Flight B (destination page 150 + local ease-in start page 149 base; no leftover page 50 tiles or text:50).
			const queued = internal.pool.debugQueue();
			assert.ok(
				queued.length > 0 && queued[0]!.startsWith("150:1:") && queued.every((q) => q.startsWith("150:") || q.startsWith("149:1:")),
				`queue must only hold Flight B page 150 tiles and ease-in start page 149 base, got ${JSON.stringify(queued)}`,
			);
			assert.ok(
				[...internal.pinned].every((k) => k.startsWith("150:") || k.startsWith("149:1:")),
				`pinned must only hold Flight B page 150 and ease-in page 149 base keys, got ${JSON.stringify([...internal.pinned])}`,
			);

			// Once workers acknowledge cancellation, page 150's base tile dispatches first (followed by ease-in page 149 base on the second worker).
			for (let i = 0; i < ports.length; i++) {
				ports[i]!.sent.length = 0;
				ports[i]!.reply({ t: "cancelled", id: inflightA[i]!.id });
			}
			const dispatchedB = ports.flatMap((p) => p.sent.filter((m): m is TileMsg => m.t === "tile"));
			assert.ok(dispatchedB.length >= 1 && dispatchedB.every((m) => m.page === 150 || (m.page === 149 && m.scale === 1)));
			assert.equal(dispatchedB[0]!.page, 150);

			// Also verify page 50's already-arrived base bitmap is dropped as stale on the next frame instead of uploaded.
			const hadArrived50 = internal.arrived.some((a) => a.tile.page === 50);
			assert.equal(hadArrived50, true, "page 50 base bitmap was still awaiting upload in arrived[]");
			const f1 = rafs.shift()!;
			f1(now + 16);
			const tile50After = [...internal.tiles.values()].find((tile) => tile.page === 50 && tile.tex);
			assert.equal(tile50After, undefined, "abandoned Flight A arrived tile must be dropped as stale instead of uploaded");
		} finally {
			core.dispose();
		}
	}));

test("user wheel and pointer-down interruptions cancel flight cleanly, drop destination boost, and restore viewport planning", () =>
	withFakeOffscreen(() => {
		// 1. Wheel interruption mid-flight.
		{
			const { core, internal, ports, events, rafs, now } = setupViewer(200, 2, 2);
			try {
				core.command({ type: "reveal", page: 80, rect: { x: 80, y: 300, w: 300, h: 40 }, animate: true, flight: 20 });
				if (!ports.some((p) => p.sent.some((m) => m.t === "tile" && m.page === 80))) rafs.shift()?.(now + 16);
				const basePort = ports.find((p) => p.sent.some((m) => m.t === "tile" && m.page === 80))!;
				const baseJob = basePort.sent.find((m): m is TileMsg => m.t === "tile" && m.page === 80)!;
				// Complete base so both lanes are busy with page 80 sharp tiles.
				basePort.reply({ t: "tile", id: baseJob.id, bitmap: makeBitmap(baseJob.w, baseJob.h), baked: true, w: baseJob.w, h: baseJob.h, ms: 5, heap: 0 });
				for (const p of ports) p.sent.length = 0;

				// User wheels down past page 0 into page 1 (which needs sharp tiles): must cancel flight & page 80 jobs immediately.
				core.handle({ type: "wheel", dx: 0, dy: 900, mode: 0, x: 400, y: 300, ctrl: false });

				assert.equal(internal.flight, null, "wheel must clear active flight");
				assert.equal(internal.pinned.size, 0, "wheel must clear flight pins");
				assert.ok(
					events.some((e) => e.type === "flight" && e.id === 20 && e.landed === false && e.cause === "input"),
					"wheel must emit landed:false cause:input",
				);
				const queued = internal.pool.debugQueue();
				assert.equal(
					queued.some((q) => q.startsWith("80:")),
					false,
					`wheel interruption must drop all queued page 80 tiles, got ${JSON.stringify(queued)}`,
				);
				const cancels = ports.flatMap((p) => p.sent.filter((m): m is CancelMsg => m.t === "cancel").map((m) => m.id));
				assert.ok(cancels.length > 0, "in-flight page 80 tiles must be cancelled when current viewport work waits");
			} finally {
				core.dispose();
			}
		}

		// 2. Pointer-down interruption mid-flight.
		{
			const { core, internal, events } = setupViewer(200, 2, 2);
			try {
				core.command({ type: "reveal", page: 90, rect: { x: 80, y: 300, w: 300, h: 40 }, animate: true, flight: 21 });
				assert.ok(internal.flight !== null);
				assert.ok(internal.pinned.size > 0);
				core.handle({ type: "pointer", phase: "down", kind: "mouse", id: 1, x: 200, y: 200, buttons: 1, clicks: 1, shift: false, primary: true });
				assert.equal(internal.flight, null, "pointer down must clear active flight");
				assert.equal(internal.pinned.size, 0, "pointer down must clear flight pins");
				assert.ok(
					events.some((e) => e.type === "flight" && e.id === 21 && e.landed === false && e.cause === "input"),
					"pointer down must emit landed:false cause:input",
				);
				assert.equal(
					internal.pool.debugQueue().some((q) => q.startsWith("90:")),
					false,
					"pointer down must drop queued destination tiles immediately",
				);
			} finally {
				core.dispose();
			}
		}
	}));

test("uploadArrived ranks flight destination base and sharp tiles ahead of departure-page tiles", () =>
	withFakeOffscreen(() => {
		const { core, internal, ports, rafs, now } = setupViewer(200, 2, 2);
		try {
			core.command({ type: "reveal", page: 100, rect: { x: 80, y: 300, w: 300, h: 40 }, animate: true, flight: 30 });
			if (!ports.some((p) => p.sent.some((m) => m.t === "tile" && m.page === 100))) rafs.shift()?.(now + 16);
			const basePort = ports.find((p) => p.sent.some((m) => m.t === "tile" && m.page === 100))!;
			const baseJob = basePort.sent.find((m): m is TileMsg => m.t === "tile" && m.page === 100)!;
			// Complete destination page 100 base tile -> sits in arrived[].
			basePort.reply({ t: "tile", id: baseJob.id, bitmap: makeBitmap(baseJob.w, baseJob.h), baked: true, w: baseJob.w, h: baseJob.h, ms: 5, heap: 0 });
			// Prepend a planned departure-page (page 0) tile with lastWanted === frameId ahead of page 100 in arrived[],
			// and cap uploadPacer.budget so only 1 tile uploads in this uploadArrived() call.
			const departureTile = {
				key: "0:0.5:0:0@1",
				page: 0,
				scale: 0.5,
				x: 0,
				y: 0,
				w: 306,
				h: 396,
				tex: null,
				arrived: true,
				lastUsed: 0,
				lastWanted: internal.frameId,
			};
			internal.tiles.set(departureTile.key, departureTile);
			internal.arrived.unshift({ tile: departureTile, pixels: makeBitmap(306, 396), baked: true });
			internal.uploadPacer.budget = 1;

			internal.uploadArrived([0]);

			const destTile = [...internal.tiles.values()].find((t) => t.page === 100 && t.scale === baseJob.scale);
			assert.ok(destTile?.tex, "destination page 100 base tile must upload first ahead of departure-page tile");
			assert.equal(departureTile.tex, null, "departure-page tile must wait behind destination tile under tight upload budget");
		} finally {
			core.dispose();
		}
	}));
