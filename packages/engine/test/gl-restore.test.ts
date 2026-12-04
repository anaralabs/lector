import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";
import type { CoreEvent } from "../src/core.ts";
import { GLCompositor } from "../src/gl.ts";

// src/ imports without extensions (bundler style); resolve them for Node.
register(
	`data:text/javascript,${encodeURIComponent(
		"export async function resolve(s, c, n) { try { return await n(s, c); } catch (e) { if (s.startsWith('.') && !s.endsWith('.ts')) return n(s + '.ts', c); throw e; } }",
	)}`,
);
const { ViewerCore } = await import("../src/core.ts");

function fakeCanvas(state: { compiles: boolean; log: string | null }) {
	const gl = new Proxy(
		{
			getShaderParameter: () => state.compiles,
			getProgramParameter: () => true,
			getShaderInfoLog: () => state.log,
			isContextLost: () => false,
			createVertexArray: () => ({}),
			createBuffer: () => ({}),
			createShader: () => ({}),
			createProgram: () => ({}),
			getUniformLocation: () => ({}),
			getAttribLocation: () => 0,
		} as Record<string, unknown>,
		{ get: (t, k) => (k in t ? t[k as string] : () => {}) },
	);
	return Object.assign(new EventTarget(), {
		width: 0,
		height: 0,
		getContext: () => gl,
	}) as unknown as OffscreenCanvas;
}

test("a restored context whose shaders fail to compile reports another loss instead of throwing", () => {
	const state = { compiles: true, log: "" as string | null };
	const canvas = fakeCanvas(state);
	const gl = new GLCompositor(canvas);
	const causes: unknown[] = [];
	let restored = 0;
	gl.onLost = (cause) => causes.push(cause);
	gl.onRestored = () => restored++;

	canvas.dispatchEvent(new Event("webglcontextlost", { cancelable: true }));
	state.compiles = false;
	assert.doesNotThrow(() =>
		canvas.dispatchEvent(new Event("webglcontextrestored")),
	);

	assert.equal(restored, 0);
	assert.equal(gl.lost, true);
	assert.equal(causes.length, 2);
	assert.equal(causes[0], undefined);
	assert.equal(
		(causes[1] as Error).message,
		"lector-engine: shader failed to compile",
	);
	gl.dispose();
});

test("a restored context that rebuilds reports restored", () => {
	const canvas = fakeCanvas({ compiles: true, log: null });
	const gl = new GLCompositor(canvas);
	let restored = 0;
	gl.onRestored = () => restored++;
	canvas.dispatchEvent(new Event("webglcontextlost", { cancelable: true }));
	canvas.dispatchEvent(new Event("webglcontextrestored"));
	assert.equal(restored, 1);
	assert.equal(gl.lost, false);
	gl.dispose();
});

test("shader errors carry the driver's info log when it has one", () => {
	assert.throws(
		() =>
			new GLCompositor(
				fakeCanvas({ compiles: false, log: "ERROR: 0:3: syntax error\n" }),
			),
		{
			message:
				"lector-engine: shader failed to compile: ERROR: 0:3: syntax error",
		},
	);
});

test("GLCompositor pools 512x512 textures, tracks pooled VRAM, prevents double-free, resets state on restore, and cleans up failed shader batches", () => {
	let createdTex = 0;
	let deletedTex = 0;
	let texStorageCalls = 0;
	let createdProgs = 0;
	let deletedProgs = 0;
	let createdShaders = 0;
	let deletedShaders = 0;
	let blendEnables = 0;
	let compiles = true;
	const gl = new Proxy(
		{
			BLEND: 0x0be2,
			SRC_ALPHA: 0x0302,
			ONE_MINUS_SRC_ALPHA: 0x0303,
			DST_COLOR: 0x0306,
			ZERO: 0,
			TEXTURE_2D: 0x0de1,
			RGBA8: 0x8058,
			RGBA: 0x1908,
			UNSIGNED_BYTE: 0x1401,
			getShaderParameter: () => compiles,
			getProgramParameter: () => true,
			getShaderInfoLog: () => "",
			isContextLost: () => false,
			createVertexArray: () => ({}),
			createBuffer: () => ({}),
			createShader: () => ({ id: ++createdShaders }),
			deleteShader: () => { deletedShaders++; },
			createProgram: () => ({ id: ++createdProgs }),
			deleteProgram: () => { deletedProgs++; },
			createTexture: () => ({ id: ++createdTex }),
			deleteTexture: () => { deletedTex++; },
			texStorage2D: () => { texStorageCalls++; },
			enable: (cap: number) => { if (cap === 0x0be2) blendEnables++; },
			getUniformLocation: () => ({}),
			getAttribLocation: () => 0,
		} as Record<string, unknown>,
		{ get: (t, k) => (k in t ? t[k as string] : () => {}) },
	);
	const canvas = Object.assign(new EventTarget(), { width: 0, height: 0, getContext: () => gl }) as unknown as OffscreenCanvas;
	const comp = new GLCompositor(canvas);
	const px512 = new Uint8Array(512 * 512 * 4);
	const t1 = comp.upload(px512, 512, 512);
	assert.equal(createdTex, 1);
	assert.equal(texStorageCalls, 1);
	assert.equal(comp.textureBytes, 512 * 512 * 4);

	// Free parks 512x512 in pool; textureBytes still reflects live GPU VRAM; double-free is ignored.
	comp.free(t1, 512, 512);
	comp.free(t1, 512, 512);
	assert.equal(deletedTex, 0);
	assert.equal(comp.textureBytes, 512 * 512 * 4);

	// Reuse skips createTexture and texStorage2D.
	const t2 = comp.upload(px512, 512, 512);
	assert.equal(t2, t1);
	assert.equal(createdTex, 1);
	assert.equal(texStorageCalls, 1);
	assert.equal(comp.textureBytes, 512 * 512 * 4);

	// Non-512 texture is deleted immediately on free.
	const tSmall = comp.upload(new Uint8Array(64 * 64 * 4), 64, 64);
	comp.free(tSmall, 64, 64);
	assert.equal(deletedTex, 1);

	// trim() actually deletes pooled textures and drops textureBytes.
	comp.free(t2, 512, 512);
	comp.trim();
	assert.equal(deletedTex, 2);
	assert.equal(comp.textureBytes, 0);

	// Restore resets cached blend state so blending is re-enabled on next solid draw.
	comp.drawRect(0, 0, 10, 10, [1, 0, 0, 0.5], "alpha");
	const beforeRestoreBlends = blendEnables;
	canvas.dispatchEvent(new Event("webglcontextlost", { cancelable: true }));
	canvas.dispatchEvent(new Event("webglcontextrestored"));
	comp.drawRect(0, 0, 10, 10, [1, 0, 0, 0.5], "alpha");
	assert.ok(blendEnables > beforeRestoreBlends, "blend state reset after context restore");

	// Failed shader rebuild cleans up every created shader and program in the batch.
	const progsBeforeFail = createdProgs;
	const delProgsBeforeFail = deletedProgs;
	const shadersBeforeFail = createdShaders;
	const delShadersBeforeFail = deletedShaders;
	compiles = false;
	canvas.dispatchEvent(new Event("webglcontextlost", { cancelable: true }));
	canvas.dispatchEvent(new Event("webglcontextrestored"));
	assert.equal(deletedProgs - delProgsBeforeFail, createdProgs - progsBeforeFail, "all failed programs deleted");
	assert.equal(deletedShaders - delShadersBeforeFail, createdShaders - shadersBeforeFail, "all failed shaders deleted");
	comp.dispose();
});

test("ViewerCore.swapCanvas still switches to Canvas 2D and emits compositor when the old WebGL dispose throws", () => {
	let prevGl: GLCompositor | null = null;
	const throwingGl = new Proxy(
		{
			getShaderParameter: () => true,
			getProgramParameter: () => true,
			getShaderInfoLog: () => "",
			isContextLost: () => false,
			createVertexArray: () => ({}),
			createBuffer: () => ({}),
			createShader: () => ({}),
			createProgram: () => ({}),
			getUniformLocation: () => ({}),
			getAttribLocation: () => 0,
			deleteProgram: () => {
				prevGl?.onLost();
				prevGl?.onRestored();
				throw new Error("GPU process died during teardown");
			},
		} as Record<string, unknown>,
		{ get: (t, k) => (k in t ? t[k as string] : () => {}) },
	);
	const oldCanvas = Object.assign(new EventTarget(), {
		width: 400,
		height: 300,
		getContext: (kind: string) => (kind === "webgl2" ? throwingGl : null),
	}) as unknown as OffscreenCanvas;
	const ctx2d = new Proxy(
		{ isContextLost: () => false } as Record<string, unknown>,
		{ get: (t, k) => (k in t ? t[k as string] : () => {}) },
	);
	const freshCanvas = Object.assign(new EventTarget(), {
		width: 400,
		height: 300,
		getContext: (kind: string) => (kind === "2d" ? ctx2d : null),
	}) as unknown as OffscreenCanvas;

	const ch = new MessageChannel();
	const events: CoreEvent[] = [];
	const core = new ViewerCore(oldCanvas, [ch.port1], (e) => events.push(e), () => {}, { compositor: "webgl2" });
	prevGl = (core as unknown as { gl: GLCompositor }).gl;
	try {
		assert.doesNotThrow(() => core.swapCanvas(freshCanvas));
		assert.deepEqual(events, [{ type: "compositor", kind: "canvas2d", reason: "context-lost" }]);
		// Even direct callback invocations on the disposed compositor must stay silent.
		prevGl.onLost();
		prevGl.onRestored();
		assert.deepEqual(events, [{ type: "compositor", kind: "canvas2d", reason: "context-lost" }]);
	} finally {
		core.dispose();
		ch.port2.close();
	}
});
