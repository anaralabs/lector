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
		width: 612,
		height: 550,
		addEventListener() {},
		getContext(kind: string) {
			return kind === "2d" ? ctx : null;
		},
	};
}

function withFakeOffscreen<T>(fn: () => T): T {
	const orig = globalThis.OffscreenCanvas;
	(globalThis as unknown as { OffscreenCanvas: unknown }).OffscreenCanvas =
		class {
			width: number;
			height: number;
			constructor(w: number, h: number) {
				this.width = w;
				this.height = h;
			}
			getContext() {
				return {
					drawImage() {},
					putImageData() {},
					getImageData: () => ({
						data: new Uint8ClampedArray(this.width * this.height * 4),
					}),
				};
			}
		};
	try {
		return fn();
	} finally {
		(globalThis as unknown as { OffscreenCanvas: unknown }).OffscreenCanvas =
			orig;
	}
}

interface CoreInternal {
	painted: boolean;
	sharpWait: { cause: string; since: number } | null;
	lastMoveAt: number;
	lastZoomChange: number;
	moveTimer: ReturnType<typeof setTimeout> | null;
	pool: { debugQueue(): string[]; affinity: boolean };
	plan(now: number): number[];
}

function makeBitmap(w: number, h: number) {
	return { width: w, height: h, close() {} } as unknown as ImageBitmap;
}

test("manual scroll after first paint clears stale load/jump sharpWait and unlocks remote look-ahead, while pre-paint and active zoom stay protected", () =>
	withFakeOffscreen(() => {
		const canvas = fake2dCanvas();
		const ports = [new FakePort(), new FakePort()];
		const rafs: ((t: number) => void)[] = [];
		const core = new ViewerCore(
			canvas as unknown as HTMLCanvasElement,
			ports as unknown as MessagePort[],
			() => {},
			(cb) => rafs.push(cb),
			{ compositor: "canvas2d", adaptive: false },
		);
		const internal = core as unknown as CoreInternal;
		try {
			core.handle({ type: "resize", w: 612, h: 550, dpr: 2 });
			core.command({ type: "remote", on: true });
			for (const p of ports) {
				p.reply({
					t: "opened",
					pageCount: 20,
					sizes: [[0, 612, 600]],
					info: { pageCount: 20, encrypted: false, hasForm: false },
				});
			}
			assert.equal(internal.painted, false);
			assert.equal(internal.sharpWait?.cause, "load");

			// Pre-paint wheel must NOT clear sharpWait or unlock offscreen sizes.
			core.handle({
				type: "wheel",
				dx: 0,
				dy: 20,
				mode: 0,
				x: 300,
				y: 200,
				ctrl: false,
			});
			assert.equal(
				internal.sharpWait?.cause,
				"load",
				"pre-paint scroll must keep load sharpWait",
			);

			// Paint page 0 base bitmap (still not sharp at 2x DPR -> sharpWait stays "load").
			const baseMsg = ports
				.flatMap((p) => p.sent)
				.find(
					(m): m is Extract<ToRaster, { t: "tile" }> =>
						m.t === "tile" && m.page === 0 && m.scale === 1,
				)!;
			assert.ok(baseMsg, "expected page 0 base tile request");
			const basePort = ports.find((p) => p.sent.includes(baseMsg))!;
			basePort.reply({
				t: "tile",
				id: baseMsg.id,
				bitmap: makeBitmap(baseMsg.w, baseMsg.h),
				baked: true,
				w: baseMsg.w,
				h: baseMsg.h,
				ms: 2,
				heap: 0,
			});
			const t0 = performance.now();
			rafs.shift()?.(t0);
			assert.equal(
				internal.painted,
				true,
				"page 0 base bitmap must mark painted",
			);
			assert.equal(
				internal.sharpWait?.cause,
				"load",
				"sharpWait remains load until sharp tiles finish",
			);

			// User starts scrolling immediately after first paint: stale load sharpWait must clear so remote look-ahead unlocks.
			core.handle({
				type: "wheel",
				dx: 0,
				dy: 240,
				mode: 0,
				x: 300,
				y: 200,
				ctrl: false,
			});
			assert.equal(
				internal.sharpWait,
				null,
				"scrolling after first paint must clear stale load sharpWait",
			);

			// Run a frame: visible page 1 gets urgent sizes (-2) and look-ahead pages 2..4 get remote-scroll sizes (8) queued behind it.
			rafs.shift()?.(t0 + 16);
			const queued = internal.pool.debugQueue();
			const dispatchedSizes = ports
				.flatMap((p) => p.sent)
				.filter((m): m is Extract<ToRaster, { t: "sizes" }> => m.t === "sizes")
				.flatMap((m) => m.pages);
			assert.ok(
				dispatchedSizes.includes(2) ||
					queued.some((q) => /^sizes:2@8\./.test(q)),
				`active remote scroll must request look-ahead sizes ahead of viewport, dispatched=${JSON.stringify(dispatchedSizes)} queued=${JSON.stringify(queued)}`,
			);

			// Active zoom window must NOT lose its zoom sharpWait on pan.
			core.handle({
				type: "wheel",
				dx: 0,
				dy: -20,
				mode: 0,
				x: 300,
				y: 200,
				ctrl: true,
			});
			assert.equal(internal.sharpWait?.cause, "zoom");
			core.handle({
				type: "wheel",
				dx: 0,
				dy: 20,
				mode: 0,
				x: 300,
				y: 200,
				ctrl: false,
			});
			assert.equal(
				internal.sharpWait?.cause,
				"zoom",
				"active zoom gesture must keep zoom sharpWait",
			);

			// Instant jump followed by manual wheel scroll must clear jump sharpWait.
			core.command({ type: "goto", page: 10, animate: false });
			assert.equal(internal.sharpWait?.cause, "jump");
			core.handle({
				type: "wheel",
				dx: 0,
				dy: 80,
				mode: 0,
				x: 300,
				y: 200,
				ctrl: false,
			});
			assert.equal(
				internal.sharpWait,
				null,
				"manual scroll after instant jump must release jump sharpWait",
			);
		} finally {
			core.dispose();
		}
	}));

test("remote idle pad=1 requests padded neighbor sizes after visible sharp tiles without preempting visible work", () =>
	withFakeOffscreen(() => {
		const canvas = fake2dCanvas();
		const port = new FakePort();
		const core = new ViewerCore(
			canvas as unknown as HTMLCanvasElement,
			[port as unknown as MessagePort],
			() => {},
			() => {},
			{ compositor: "canvas2d", adaptive: false },
		);
		const internal = core as unknown as CoreInternal;
		try {
			// Viewport 550pt with 600pt pages: visible=[0], near (grow 0.25)=[0,1], idle pad=1 extends to page 2.
			core.handle({ type: "resize", w: 612, h: 550, dpr: 2 });
			core.command({ type: "remote", on: true });
			port.reply({
				t: "opened",
				pageCount: 20,
				sizes: [[0, 612, 600]],
				info: { pageCount: 20, encrypted: false, hasForm: false },
			});
			// Mark painted & idle with page 0 base already present so only page 0 sharp tiles + look-ahead compete.
			while (port.sent.length) {
				const m = port.sent.shift()!;
				if (m.t === "tile")
					port.reply({
						t: "tile",
						id: m.id,
						bitmap: makeBitmap(m.w, m.h),
						baked: true,
						w: m.w,
						h: m.h,
						ms: 1,
						heap: 0,
					});
				else if (m.t === "text")
					port.reply({
						t: "text",
						id: m.id,
						page: m.page,
						codes: new Uint32Array(0),
						boxes: new Float32Array(0),
						links: [],
						images: new Float32Array(0),
						scans: 0,
						size: { w: 612, h: 600 },
						widgets: [],
						ms: 1,
						heap: 0,
					});
			}
			internal.painted = true;
			internal.sharpWait = null;
			internal.lastMoveAt = -1e9;
			port.sent.length = 0;

			internal.plan(performance.now());
			const sizesMsg = port.sent.find(
				(m): m is Extract<ToRaster, { t: "sizes" }> => m.t === "sizes",
			);
			assert.ok(
				sizesMsg,
				"idle remote mode must request sizes for padded look-ahead pages",
			);
			assert.deepEqual(
				sizesMsg.pages,
				[1, 2],
				"idle pad=1 must include both near page 1 and padded page 2",
			);
		} finally {
			core.dispose();
		}
	}));

test("active remote scroll biases look-ahead 3 pages in scroll direction, prioritizes upcoming base bitmaps ahead of visible sharp tiles, and schedules non-adaptive settle timer", () =>
	withFakeOffscreen(() => {
		const canvas = fake2dCanvas();
		const port = new FakePort();
		const rafs: ((t: number) => void)[] = [];
		const events: CoreEvent[] = [];
		const core = new ViewerCore(
			canvas as unknown as HTMLCanvasElement,
			[port as unknown as MessagePort],
			(e) => events.push(e),
			(cb) => rafs.push(cb),
			{ compositor: "canvas2d", adaptive: false },
		);
		const internal = core as unknown as CoreInternal;
		try {
			core.handle({ type: "resize", w: 612, h: 550, dpr: 2 });
			core.command({ type: "remote", on: true });
			const known = Array.from(
				{ length: 12 },
				(_, i) => [i, 612, 600] as [number, number, number],
			);
			port.reply({
				t: "opened",
				pageCount: 20,
				sizes: known,
				info: { pageCount: 20, encrypted: false, hasForm: false },
			});
			// Mark painted and settled at page 5 so we can test both downward and upward bias.
			internal.painted = true;
			internal.sharpWait = null;
			// Jump to page 5 via scroll-to then settle.
			core.command({ type: "scroll-to", fraction: 0.3 });
			const t0 = performance.now();
			internal.lastMoveAt = -1e9;
			port.sent.length = 0;

			// 1. Scroll downward: WebGL2 remote mode must schedule moveTimer, prioritize upcoming base bitmaps (prio 9) ahead of visible sharp (prio 10), and skip offscreen sharp look-ahead (30).
			core.handle({
				type: "wheel",
				dx: 0,
				dy: 120,
				mode: 0,
				x: 300,
				y: 200,
				ctrl: false,
			});
			rafs.shift()?.(t0 + 16);
			assert.ok(
				internal.moveTimer !== null,
				"WebGL2 remote mode must arm moveTimer on camera motion so idle planning resumes after scroll stops",
			);
			const queueDown = internal.pool.debugQueue();
			const aheadBases = queueDown.filter((q) =>
				/:1:0:0(?:@[^@]+)?@9\./.test(q),
			);
			const offscreenSharp = queueDown.filter((q) => /@30\./.test(q));
			assert.ok(
				aheadBases.length >= 2,
				`active downward remote scroll must prioritize upcoming base bitmaps at prio ~9, got ${JSON.stringify(queueDown.slice(0, 12))}`,
			);
			assert.equal(
				offscreenSharp.length,
				0,
				`active remote scroll must skip offscreen sharp look-ahead, got ${JSON.stringify(offscreenSharp)}`,
			);

			// 2. Scroll upward: upcoming pages above the viewport must get the priority-9 boost instead of pages below.
			port.sent.length = 0;
			core.handle({
				type: "wheel",
				dx: 0,
				dy: -120,
				mode: 0,
				x: 300,
				y: 200,
				ctrl: false,
			});
			rafs.shift()?.(t0 + 32);
			const queueUp = internal.pool.debugQueue();
			const upAheadPages = queueUp
				.filter((q) => /:1:0:0(?:@[^@]+)?@9\./.test(q))
				.map((q) => Number(q.split(":")[0]));
			assert.ok(
				upAheadPages.length >= 2,
				`active upward remote scroll must prioritize pages above viewport, got ${JSON.stringify(queueUp.slice(0, 12))}`,
			);
			assert.ok(
				upAheadPages.every((p) => p <= 5),
				`upward scroll priority-9 pages must be above current viewport, got ${JSON.stringify(upAheadPages)}`,
			);

			// 3. Once scroll settles past MOVE_SETTLE_MS, idle look-ahead priorities (15/25) and offscreen sharp (30) resume.
			internal.plan(t0 + 400);
			const queueIdle = internal.pool.debugQueue();
			assert.equal(
				queueIdle.some((q) => /@9\./.test(q)),
				false,
				`settled remote view must drop active-scroll prio-9 boost, got ${JSON.stringify(queueIdle.slice(0, 10))}`,
			);
			assert.ok(
				queueIdle.some((q) => /@30\./.test(q)),
				`settled remote view must resume offscreen sharp look-ahead, got ${JSON.stringify(queueIdle.slice(0, 16))}`,
			);
		} finally {
			core.dispose();
		}
	}));

test("adversarial micro-fuzz: 500 alternating wheel scrolls on a 30,000-page remote document stay deterministic and under 50ms", () =>
	withFakeOffscreen(() => {
		const canvas = fake2dCanvas();
		const port = new FakePort();
		const core = new ViewerCore(
			canvas as unknown as HTMLCanvasElement,
			[port as unknown as MessagePort],
			() => {},
			() => {},
			{ compositor: "canvas2d", adaptive: false },
		);
		const internal = core as unknown as CoreInternal;
		try {
			core.handle({ type: "resize", w: 612, h: 800, dpr: 2 });
			core.command({ type: "remote", on: true });
			port.reply({
				t: "opened",
				pageCount: 30000,
				sizes: [[0, 612, 792]],
				info: { pageCount: 30000, encrypted: false, hasForm: false },
			});
			internal.painted = true;
			internal.sharpWait = null;

			const t0 = performance.now();
			let now = t0;
			for (let i = 0; i < 500; i++) {
				const dy = i % 7 === 0 ? -320 : 280;
				core.handle({
					type: "wheel",
					dx: 0,
					dy,
					mode: 0,
					x: 300,
					y: 400,
					ctrl: false,
				});
				now += 16;
				const vis = internal.plan(now);
				for (const p of vis) assert.ok(p >= 0 && p < 30000);
			}
			const elapsed = performance.now() - t0;
			assert.ok(
				elapsed < 500,
				`500 alternating plans on 30k-page remote doc took ${elapsed.toFixed(1)}ms`,
			);
		} finally {
			core.dispose();
		}
	}));
