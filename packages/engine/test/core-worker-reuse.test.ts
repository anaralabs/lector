import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";

register(
	`data:text/javascript,${encodeURIComponent(
		"export async function resolve(s, c, n) { try { return await n(s, c); } catch (e) { if (s.startsWith('.') && !s.endsWith('.ts')) return n(s + '.ts', c); throw e; } }",
	)}`,
);

function makeFakeGlCanvas(opts: { loseOnCheck?: boolean; loseAfterPark?: boolean; failCreate?: boolean } = {}) {
	let contextLost = false;
	let getContextCalls = 0;
	let compileCalls = 0;
	let lostContextCalls = 0;
	const listeners = new Map<string, Set<() => void>>();

	const gl = new Proxy(
		{
			COLOR_BUFFER_BIT: 0x4000,
			TEXTURE_2D: 0x0de1,
			RGBA: 0x1908,
			RGBA8: 0x8058,
			UNSIGNED_BYTE: 0x1401,
			TEXTURE0: 0x84c0,
			TRIANGLE_STRIP: 0x0005,
			ARRAY_BUFFER: 0x8892,
			STATIC_DRAW: 0x88e4,
			FLOAT: 0x1406,
			VERTEX_SHADER: 0x8b31,
			FRAGMENT_SHADER: 0x8b30,
			COMPILE_STATUS: 0x8b81,
			LINK_STATUS: 0x8b82,
			BLEND: 0x0be2,
			SCISSOR_TEST: 0x0c11,
			SRC_ALPHA: 0x0302,
			ONE_MINUS_SRC_ALPHA: 0x0303,
			DST_COLOR: 0x0306,
			ZERO: 0,
			ONE: 1,
			MAX: 0x8008,
			FUNC_ADD: 0x8006,
			TEXTURE_MIN_FILTER: 0x2801,
			TEXTURE_MAG_FILTER: 0x2800,
			TEXTURE_WRAP_S: 0x2802,
			TEXTURE_WRAP_T: 0x2802,
			CLAMP_TO_EDGE: 0x812f,
			MAX_TEXTURE_SIZE: 0x0d33,
			MAX_VIEWPORT_DIMS: 0x0d3a,
			isContextLost: () => contextLost,
			getShaderParameter: () => true,
			getProgramParameter: () => true,
			getUniformLocation: () => ({}),
			getAttribLocation: () => 0,
			getParameter: (p: number) => (p === 0x0d3a ? [4096, 4096] : 4096),
			createShader: () => ({}),
			compileShader: () => {
				compileCalls++;
			},
			createProgram: () => ({}),
			createVertexArray: () => ({}),
			createBuffer: () => ({}),
			createTexture: () => ({}),
			deleteTexture: () => {},
			createSampler: () => ({}),
			getExtension: (name: string) =>
				name === "WEBGL_lose_context"
					? {
							loseContext: () => {
								lostContextCalls++;
								contextLost = true;
							},
						}
					: null,
		} as Record<string, unknown>,
		{
			get(target, key) {
				if (key in target) return target[key as string];
				return () => {};
			},
		},
	);

	const canvas = {
		width: 1,
		height: 1,
		addEventListener(type: string, fn: () => void) {
			let set = listeners.get(type);
			if (!set) listeners.set(type, (set = new Set()));
			set.add(fn);
		},
		removeEventListener(type: string, fn: () => void) {
			listeners.get(type)?.delete(fn);
		},
		getContext(kind: string) {
			if (kind !== "webgl2" || opts.failCreate) return null;
			getContextCalls++;
			return gl;
		},
		triggerContextLost() {
			contextLost = true;
			for (const fn of [...(listeners.get("webglcontextlost") ?? [])]) fn();
		},
		setLostSilently() {
			contextLost = true;
		},
		stats: () => ({ getContextCalls, compileCalls, lostContextCalls }),
	};
	return canvas;
}

class FakePort {
	onmessage: ((ev: { data: unknown }) => void) | null = null;
	postMessage() {}
	close() {}
}

test("core-worker handles warmup-gl, reuseCompositor, unhealthy parked GL -> core-need-canvas retry without duplicating inputs, and reset keepCompositor", async () => {
	const posted: { msg: Record<string, unknown>; transfer?: unknown[] }[] = [];
	let closed = false;
	const fakeSelf: Record<string, unknown> = {
		onmessage: null as ((ev: { data: unknown }) => void) | null,
		postMessage(msg: Record<string, unknown>, transfer?: unknown[]) {
			posted.push({ msg, transfer });
		},
		close() {
			closed = true;
		},
		requestAnimationFrame: () => 1,
	};
	const prevSelf = (globalThis as Record<string, unknown>).self;
	(globalThis as Record<string, unknown>).self = fakeSelf;
	try {
		await import("../src/core-worker.ts");
		const send = (data: unknown) => {
			(fakeSelf.onmessage as (ev: { data: unknown }) => void)({ data });
		};

		// 1. Worker boots and announces itself.
		assert.deepEqual(posted.shift()?.msg, { t: "boot" });

		// 2. warmup-gl initializes WebGL2 once on detached OffscreenCanvas.
		const warmCanvas = makeFakeGlCanvas();
		send({ t: "warmup-gl", canvas: warmCanvas });
		assert.equal(warmCanvas.stats().getContextCalls, 1);
		assert.equal(warmCanvas.stats().compileCalls, 4);
		assert.equal(warmCanvas.stats().lostContextCalls, 0);

		// 3. init({ reuseCompositor: true }) adopts parked GL with zero extra getContext/compileShader.
		const port1 = new FakePort();
		send({ t: "init", reuseCompositor: true, ports: [port1], options: { compositor: "webgl2" } });
		assert.equal(warmCanvas.stats().getContextCalls, 1);
		assert.equal(warmCanvas.stats().compileCalls, 4);
		assert.ok(posted.some((p) => p.msg.t === "core-started"));
		posted.length = 0;

		// 4. reset({ keepCompositor: true }) parks live GL without loseContext and replies reset-done.
		send({ t: "reset", token: 7, keepCompositor: true });
		assert.equal(warmCanvas.stats().lostContextCalls, 0);
		assert.deepEqual(
			posted.map((p) => p.msg),
			[{ t: "reset-done", token: 7 }],
		);
		posted.length = 0;

		// 5. Context silently dies right before the next viewer claims: worker replies core-need-canvas,
		// drops pre-retry inputs sent during awaitingCanvas, and replays cleanly when viewer sends fresh init + unconfirmed once.
		warmCanvas.setLostSilently();
		const port2 = new FakePort();
		send({ t: "init", reuseCompositor: true, ports: [port2], options: { compositor: "webgl2" } });
		const needCanvas = posted.find((p) => p.msg.t === "core-need-canvas");
		assert.ok(needCanvas, "unhealthy parked GL must reply core-need-canvas");
		assert.deepEqual(needCanvas.transfer, [port2]);
		posted.length = 0;

		// Viewer had queued a resize while awaitingCanvas was true — worker must ignore it until replacement init arrives
		// so viewer's single replay of `unconfirmed` delivers it exactly once.
		send({ t: "input", msg: { type: "resize", w: 640, h: 480, dpr: 1 } });
		assert.equal(posted.length, 0);

		const freshCanvas = makeFakeGlCanvas();
		send({ t: "init", canvas: freshCanvas, ports: [port2], options: { compositor: "webgl2" } });
		send({ t: "input", msg: { type: "resize", w: 640, h: 480, dpr: 1 } });
		const resizedEvents = posted.filter((p) => p.msg.type === "resized");
		assert.equal(resizedEvents.length, 1, "replayed resize must be applied exactly once");
		assert.equal(resizedEvents[0]!.msg.w, 640);
		assert.equal(resizedEvents[0]!.msg.h, 480);
		posted.length = 0;

		// 6. reset({ keepCompositor: true }) when context is lost sends gl-lost before reset-done.
		freshCanvas.setLostSilently();
		send({ t: "reset", token: 8, keepCompositor: true });
		assert.deepEqual(
			posted.map((p) => p.msg),
			[{ t: "gl-lost" }, { t: "reset-done", token: 8 }],
		);
		posted.length = 0;

		// 7. dispose releases resources and closes worker.
		send({ t: "dispose" });
		assert.equal(closed, true);
	} finally {
		if (prevSelf === undefined) delete (globalThis as Record<string, unknown>).self;
		else (globalThis as Record<string, unknown>).self = prevSelf;
	}
});
