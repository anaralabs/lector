// When a zoom counts as over: a pinch the browser reports the end of (Safari gesture events, touch) sharpens on the next
// frame once the interaction ends, while ctrl+wheel / trackpad pinches keep the full 180 ms settle window so spaced inputs never thrash.
import assert from "node:assert/strict";
import { register } from "node:module";
import { mock, test } from "node:test";
import type { CoreEvent, InputMsg } from "../src/core.ts";
import type { FromRaster, ToRaster } from "../src/protocol.ts";

register(
	`data:text/javascript,${encodeURIComponent(
		"export async function resolve(s, c, n) { try { return await n(s, c); } catch (e) { if (s.startsWith('.') && !s.endsWith('.ts')) return n(s + '.ts', c); throw e; } }",
	)}`,
);
const { ViewerCore } = await import("../src/core.ts");

const DPR = 2;
const FRAME = 1000 / 60;
/** frames the upload pacer may take to put a viewport of tiles on screen */
const UPLOAD = 6 * FRAME;
type TileAsk = Extract<ToRaster, { t: "tile" }>;

/** a context whose every method is a no-op: enums read as numbers, factories return objects */
function fakeCanvas(kind: "webgl2" | "2d") {
	const answers: Record<string, unknown> = { isContextLost: () => false, getError: () => 0, getShaderParameter: () => true, getProgramParameter: () => true, getAttribLocation: () => 0, getExtension: () => null };
	const ctx = new Proxy(answers, {
		get: (t, k) => (k in t ? t[k as string] : /^[A-Z0-9_]+$/.test(String(k)) ? 0 : String(k).startsWith("create") || k === "getUniformLocation" ? () => ({}) : () => {}),
	});
	return { width: 800, height: 600, addEventListener() {}, removeEventListener() {}, getContext: (k: string) => (k === kind ? ctx : null) };
}

// The 2D compositor's 1x1 scratch surface (test files run in their own process).
(globalThis as Record<string, unknown>).OffscreenCanvas ??= class {
	getContext = () => ({ drawImage() {} });
};

/** A core on a virtual clock whose one worker answers every tile at once. */
function harness(kind: "webgl2" | "2d", options: Record<string, unknown> = {}) {
	let now = 10_000;
	const realNow = performance.now;
	performance.now = () => now;
	mock.timers.enable({ apis: ["setTimeout"] });
	const asked: (TileAsk & { at: number })[] = [];
	const events: CoreEvent[] = [];
	let rafs: ((t: number) => void)[] = [];
	const port = {
		onmessage: null as ((ev: { data: FromRaster }) => void) | null,
		queue: [] as ToRaster[],
		postMessage(m: ToRaster) {
			this.queue.push(m);
			if (m.t === "tile") asked.push({ ...m, at: now });
		},
		close() {},
	};
	const core = new ViewerCore(fakeCanvas(kind) as unknown as HTMLCanvasElement, [port as unknown as MessagePort], (e) => events.push(e), (cb) => rafs.push(cb), {
		compositor: kind === "2d" ? "canvas2d" : "webgl2",
		initialZoom: 1,
		...options,
	});
	const reply = (data: unknown) => port.onmessage?.({ data: data as FromRaster });
	const answer = () => {
		while (port.queue.length) {
			const m = port.queue.shift()!;
			if (m.t === "tile") reply({ t: "tile", id: m.id, ms: 1, heap: 0, ...(m.bake ? { baked: true, bitmap: { width: m.w, height: m.h, close() {} } } : { buf: new ArrayBuffer(m.w * m.h * 4) }) });
			else if (m.t === "text") reply({ t: "text", id: m.id, page: m.page, codes: new Uint32Array(0), boxes: new Float32Array(0), links: [], images: new Float32Array(0), scans: 0, size: { w: 612, h: 792 }, widgets: [], ms: 1, heap: 0 });
		}
	};
	const frame = () => {
		const run = rafs;
		rafs = [];
		for (const cb of run) cb(now);
		answer();
	};
	const advance = (ms: number) => {
		for (let left = ms; left > 1e-9; ) {
			const step = Math.min(FRAME, left);
			now += step;
			left -= step;
			mock.timers.tick(step);
			frame();
		}
	};
	const internal = core as unknown as { targetScale: number; cam: { zoom: number } };
	core.handle({ type: "resize", w: 800, h: 600, dpr: DPR });
	reply({ t: "opened", pageCount: 6, sizes: Array.from({ length: 6 }, (_, i) => [i, 612, 792]), info: { pageCount: 6, encrypted: false, hasForm: false } });
	advance(1000);
	const exact = () => Math.round(internal.cam.zoom * DPR * 4096) / 4096;
	return {
		core,
		asked,
		advance,
		now: () => now,
		input: (m: InputMsg) => core.handle(m),
		wheel: (dy = -2) => core.handle({ type: "wheel", x: 400, y: 300, dx: 0, dy, ctrl: true, mode: 0 }),
		exact,
		isExact: () => internal.targetScale === exact(),
		zoomSharp: () => events.flatMap((e) => (e.type === "sharp" && e.cause === "zoom" ? [e.ms] : [])),
		done() {
			core.dispose();
			mock.timers.reset();
			performance.now = realNow;
		},
	};
}

/** half-octave steps (powers of sqrt 2): the only scales a moving zoom may ask for */
const onPyramid = (scale: number) => Math.abs(Math.log2(scale) * 2 - Math.round(Math.log2(scale) * 2)) < 1e-2;

test("a zoom without an end event keeps the 180 ms settle window so spaced inputs up to 170 ms never thrash exact tiles", () => {
	for (const gap of [16, 50, 150, 170]) {
		const h = harness("webgl2");
		try {
			const from = h.asked.length;
			for (let i = 0; i < 6; i++) {
				h.wheel();
				h.advance(i < 5 ? gap : 1);
			}
			const during = h.asked.slice(from).filter((m) => !onPyramid(m.scale));
			assert.deepEqual(during.map((m) => m.scale), [], `inputs every ${gap} ms must not render exact tiles mid-gesture`);
			assert.deepEqual(h.zoomSharp(), [], `inputs every ${gap} ms must not report sharp mid-gesture`);
			assert.ok(!onPyramid(h.exact()), "the gesture must end off the pyramid for this test to mean anything");
			const last = h.now() - 1;
			h.advance(400);
			const rest = h.asked.find((m) => m.scale === h.exact())!.at - last;
			assert.ok(rest >= 180 && rest <= 210, `exact tiles asked ${rest} ms after the last input`);
			const sharp = h.zoomSharp();
			assert.equal(sharp.length, 1, `one sharp per gesture, got ${sharp}`);
			assert.ok(h.isExact());
		} finally {
			h.done();
		}
	}
});

test("a Safari pinch sharpens on the frame after the fingers lift; look-ahead still waits, and the next pinch is a gesture again", () => {
	const h = harness("webgl2");
	try {
		const pinch = (phase: "start" | "change" | "end", scale = 1) => h.input({ type: "gesture", phase, x: 400, y: 300, scale });
		pinch("start");
		for (let i = 1; i <= 12; i++) {
			pinch("change", 1 + i * 0.03);
			h.advance(FRAME);
			assert.ok(!h.isExact(), "fingers down: pyramid scale");
		}
		const lifted = h.now();
		pinch("end", 1.36);
		h.advance(2 * FRAME);
		assert.ok(h.isExact(), "fingers up: exact scale at once");
		// Only tiles in view are exact until the settle window closes: the reader may pinch again.
		const bottom = (m: TileAsk) => m.y / m.scale;
		const view = 600 / (h.exact() / DPR);
		const exactAsks = () => h.asked.filter((m) => m.at >= lifted && m.scale === h.exact());
		const early = exactAsks().length;
		h.advance(300);
		assert.equal(h.zoomSharp().length, 1);
		assert.ok(h.zoomSharp()[0]! <= 2 * FRAME + UPLOAD, `sharp ${h.zoomSharp()[0]} ms after the last change`);
		const late = exactAsks().slice(early);
		assert.ok(early > 0 && late.length > 0, `visible tiles first (${early}), look-ahead later (${late.length})`);
		assert.ok(late.every((m) => m.at - lifted >= 160), "look-ahead waits for the settle window");
		assert.ok(late.some((m) => bottom(m) > view * 0.5 || m.page > 0));

		pinch("start");
		pinch("change", 1.05);
		h.advance(FRAME);
		assert.ok(!h.isExact(), "a second pinch uses the pyramid again");
	} finally {
		h.done();
	}
});

test("lifting all fingers ends a touch pinch immediately, while a 1-finger pan tail avoids 2D half-res thrash and preserves sharp tracking", () => {
	for (const kind of ["webgl2", "2d"] as const) {
		// Case A: clean two-finger lift (both fingers up) sharpens on the next frame.
		{
			const h = harness(kind, { adaptive: true });
			try {
				const touch = (phase: "down" | "move" | "up", id: number, x: number) =>
					h.input({ type: "pointer", phase, x, y: 300, buttons: phase === "up" ? 0 : 1, shift: false, clicks: 1, kind: "touch", id, primary: id === 1 });
				touch("down", 1, 300);
				touch("down", 2, 500);
				touch("move", 2, 500);
				for (let i = 1; i <= 12; i++) {
					touch("move", 2, 500 + i * 5);
					h.advance(FRAME);
					assert.ok(!h.isExact(), `${kind}: fingers down`);
				}
				touch("up", 2, 560);
				h.advance(FRAME);
				assert.ok(!h.isExact(), `${kind}: one finger still down waits before landing`);
				touch("up", 1, 300);
				h.advance(2 * FRAME);
				assert.ok(h.isExact(), `${kind}: exact right after the final finger lifts`);
				h.advance(500);
				assert.equal(h.zoomSharp().length, 1);
				assert.ok(h.zoomSharp()[0]! <= 4 * FRAME + UPLOAD, `${kind}: sharp ${h.zoomSharp()[0]} ms`);
			} finally {
				h.done();
			}
		}
		// Case B: pinch transitions into a 1-finger pan tail before final release (W1 regression).
		{
			const h = harness(kind, { adaptive: true });
			try {
				const touch = (phase: "down" | "move" | "up", id: number, x: number, y = 300) =>
					h.input({ type: "pointer", phase, x, y, buttons: phase === "up" ? 0 : 1, shift: false, clicks: 1, kind: "touch", id, primary: id === 1 });
				touch("down", 1, 300);
				touch("down", 2, 500);
				touch("move", 2, 500);
				for (let i = 1; i <= 12; i++) {
					touch("move", 2, 500 + i * 5);
					h.advance(FRAME);
				}
				const from = h.asked.length;
				touch("up", 2, 560);
				h.advance(FRAME);
				touch("move", 1, 300, 290);
				h.advance(FRAME);
				touch("up", 1, 300, 290);
				h.advance(500);
				assert.ok(h.isExact(), `${kind}: exact after pinch->pan release`);
				assert.equal(h.zoomSharp().length, 1, `${kind}: zoom sharp event must not be lost on pinch->pan tail`);
				const scales = new Set(h.asked.slice(from).map((m) => m.scale));
				assert.equal(
					scales.has(Math.round((h.exact() / DPR) * 4096) / 4096),
					false,
					`${kind}: no throwaway 1x exact-scale tile during pinch->pan tail, asked ${[...scales]}`,
				);
			} finally {
				h.done();
			}
		}
	}
});

test("an unmatched gestureend does not settle a ctrl+wheel zoom, and panning right after gestureend keeps zoom sharp reporting", () => {
	// 1. Stray gestureend without an active gesture must not land a ctrl+wheel zoom mid-gesture.
	{
		const h = harness("webgl2");
		try {
			const from = h.asked.length;
			for (let i = 0; i < 5; i++) {
				h.wheel();
				if (i === 1) {
					h.advance(20);
					h.input({ type: "gesture", phase: "end", x: 400, y: 300, scale: 1 });
					h.advance(60);
				} else if (i < 4) {
					h.advance(80);
				}
			}
			const during = h.asked.slice(from).filter((m) => !onPyramid(m.scale));
			assert.deepEqual(during.map((m) => m.scale), [], "stray gestureend must not trigger mid-gesture exact tiles");
			assert.deepEqual(h.zoomSharp(), [], "stray gestureend must not emit premature sharp");
			h.advance(400);
			assert.equal(h.zoomSharp().length, 1);
		} finally {
			h.done();
		}
	}
	// 2. Wheel pan right after gestureend (before exact tiles arrive) must not drop the zoom sharp event.
	{
		const h = harness("webgl2");
		try {
			h.input({ type: "gesture", phase: "start", x: 400, y: 300, scale: 1 });
			h.input({ type: "gesture", phase: "change", x: 400, y: 300, scale: 1.08 });
			h.advance(FRAME);
			h.input({ type: "gesture", phase: "change", x: 400, y: 300, scale: 1.247 });
			h.advance(FRAME);
			h.input({ type: "gesture", phase: "end", x: 400, y: 300, scale: 1.247 });
			// Pan arrives 8 ms after gestureend, once landed exact tiles are planned but before they finish sharpening.
			h.advance(8);
			assert.ok(h.isExact(), "gestureend must already have landed exact scale before the pan arrives");
			assert.equal(h.zoomSharp().length, 0);
			h.input({ type: "wheel", x: 400, y: 300, dx: 0, dy: 22, ctrl: false, mode: 0 });
			for (let i = 0; i < 6; i++) {
				h.advance(FRAME);
				h.input({ type: "wheel", x: 400, y: 300, dx: 0, dy: 22, ctrl: false, mode: 0 });
			}
			h.advance(400);
			assert.ok(h.isExact());
			assert.equal(h.zoomSharp().length, 1, "post-gestureend pan must preserve the pending zoom sharp event");
		} finally {
			h.done();
		}
	}
});
