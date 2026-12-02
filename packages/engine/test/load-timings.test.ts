import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";

// src/ imports without extensions (bundler style); resolve them for Node.
register(
	`data:text/javascript,${encodeURIComponent(
		"export async function resolve(s, c, n) { try { return await n(s, c); } catch (e) { if (s.startsWith('.') && !s.endsWith('.ts')) return n(s + '.ts', c); throw e; } }",
	)}`,
);
const { resolvePaintTimings } = await import("../src/core.ts");

test("negative worker timeOrigin skew does not produce negative firstPaintMs or firstTileMs", () => {
	// Main thread opened at t=1000, ready at 1016, painted event received at 1030.
	// Compositor worker's performance.timeOrigin is skewed -71.5ms behind main thread,
	// so worker paintedAt=958.5 and firstTileAt=957.7 (0.8ms before worker paint).
	const res = resolvePaintTimings(1000, 1016, 1030, { firstTileAt: 957.7, paintedAt: 958.5 });
	assert.equal(res.readyMs, 16);
	assert.equal(res.firstPaintMs, 30);
	assert.ok(Math.abs(res.firstTileMs - 29.2) < 1e-9, `expected ~29.2, got ${res.firstTileMs}`);
});

test("positive worker timeOrigin skew does not inflate firstPaintMs or firstTileMs", () => {
	// Worker clock runs +60ms ahead of main thread; true tile->paint gap is 4ms.
	const res = resolvePaintTimings(5000, 5012, 5025, { firstTileAt: 5081, paintedAt: 5085 });
	assert.equal(res.readyMs, 12);
	assert.equal(res.firstPaintMs, 25);
	assert.equal(res.firstTileMs, 21);
});

test("handles missing timing, inverted deltas, oversized deltas, and non-finite inputs", () => {
	assert.deepEqual(resolvePaintTimings(100, 110, 120), { readyMs: 10, firstTileMs: 20, firstPaintMs: 20 });
	// firstTileAt > paintedAt clamps tileToPaintMs to 0
	assert.deepEqual(resolvePaintTimings(100, 110, 120, { firstTileAt: 55, paintedAt: 50 }), { readyMs: 10, firstTileMs: 20, firstPaintMs: 20 });
	// tileToPaintMs > firstPaintMs clamps firstTileMs to 0
	assert.deepEqual(resolvePaintTimings(100, 110, 120, { firstTileAt: 10, paintedAt: 80 }), { readyMs: 10, firstTileMs: 0, firstPaintMs: 20 });
	// Non-finite inputs never produce NaN
	assert.deepEqual(resolvePaintTimings(100, 110, 120, { firstTileAt: Number.NaN, paintedAt: 120 }), { readyMs: 10, firstTileMs: 20, firstPaintMs: 20 });
	assert.deepEqual(resolvePaintTimings(100, 90, 95, { firstTileAt: 10, paintedAt: 12 }), { readyMs: 0, firstTileMs: 0, firstPaintMs: 0 });
});
