import assert from "node:assert/strict";
import { createRequire, register } from "node:module";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { HEAD_BYTES, RACE_FILE_MAX } from "../src/range.ts";

// viewer.ts and its DOM helpers use extensionless imports and TS parameter properties;
// transpile them via the installed TypeScript compiler so this test exercises the real openUrl().
const tsUrl = pathToFileURL(createRequire(import.meta.url).resolve("typescript")).href;
const loader = `
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import ts from ${JSON.stringify(tsUrl)};
export async function resolve(s, c, n) {
	try { return await n(s, c); }
	catch (e) {
		if (s.startsWith(".") && !s.endsWith(".ts") && !s.endsWith(".js")) return n(s + ".ts", c);
		throw e;
	}
}
export async function load(url, c, n) {
	if (url.endsWith(".ts") && !url.includes("node_modules")) {
		const src = await readFile(fileURLToPath(url), "utf8");
		const out = ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } });
		return { format: "module", source: out.outputText, shortCircuit: true };
	}
	return n(url, c);
}
`;
register(`data:text/javascript,${encodeURIComponent(loader)}`);

const { openUrl } = await import("../src/viewer.ts");

const BIG_SIZE = RACE_FILE_MAX + 1024 * 1024; // 33 MiB

function makeRangeResponse(start: number, end: number, total: number | null, opts: { status?: number; exposeContentRange?: boolean } = {}) {
	const len = end - start + 1;
	const body = new Uint8Array(len);
	// Minimal non-linearized PDF header at offset 0 so readLinearization returns null cleanly.
	if (start === 0) body.set(new TextEncoder().encode("%PDF-1.7\n"), 0);
	const headers = new Headers({ "Content-Length": String(len) });
	if (opts.exposeContentRange !== false && total !== null) {
		headers.set("Content-Range", `bytes ${start}-${end}/${total}`);
	}
	return new Response(body, { status: opts.status ?? 206, headers });
}

function parseRange(h: string | null): [number, number] | null {
	const m = /^bytes=(\d+)-(\d+)$/.exec(h ?? "");
	return m ? [Number(m[1]), Number(m[2])] : null;
}

async function withMockFetch(fn: (url: string, init?: RequestInit) => Promise<Response>, run: () => Promise<void>) {
	const orig = globalThis.fetch;
	globalThis.fetch = fn as typeof fetch;
	try {
		await run();
	} finally {
		globalThis.fetch = orig;
	}
}

test("openUrl fileSize fast path opens with parallel head+tail and no initial probe when Content-Range matches", async () => {
	const calls: { range: string | null; method: string }[] = [];
	await withMockFetch(
		async (_url, init) => {
			const h = new Headers(init?.headers);
			const range = h.get("Range");
			calls.push({ range, method: init?.method ?? "GET" });
			const parsed = parseRange(range);
			assert.ok(parsed, "fast path only sends Range requests");
			return makeRangeResponse(parsed[0], parsed[1], BIG_SIZE);
		},
		async () => {
			const net = { requests: 0, firstByteAt: 0, bytes: 0 };
			const opened = await openUrl("https://example.test/doc.pdf", true, true, 0, new AbortController().signal, net, BIG_SIZE);
			assert.ok("length" in opened, "opened in range mode");
			assert.equal(opened.length, BIG_SIZE);
			assert.equal(calls.length, 2, "only head + tail fetched (no 32 MiB probe)");
			assert.equal(calls[0]!.range, `bytes=0-${HEAD_BYTES - 1}`);
			assert.ok(calls[1]!.range?.endsWith(`-${BIG_SIZE - 1}`), "second request reads file tail");
		},
	);
});

test("openUrl fileSize fast path falls back to authoritative probe when file grew and Content-Range total disagrees", async () => {
	// File grew past the caller-supplied hint: BOTH head and tail return valid 206 bodies of the EXACT requested lengths,
	// differing ONLY in the Content-Range total (`/actualSize` vs `BIG_SIZE`). Only total validation rejects this.
	const actualSize = BIG_SIZE + 65536;
	const calls: { range: string | null; method: string }[] = [];
	await withMockFetch(
		async (_url, init) => {
			const h = new Headers(init?.headers);
			const range = h.get("Range");
			calls.push({ range, method: init?.method ?? "GET" });
			const parsed = parseRange(range);
			assert.ok(parsed);
			return makeRangeResponse(parsed[0], Math.min(parsed[1], actualSize - 1), actualSize);
		},
		async () => {
			const net = { requests: 0, firstByteAt: 0, bytes: 0 };
			const opened = await openUrl("https://example.test/grew.pdf", true, true, 0, new AbortController().signal, net, BIG_SIZE);
			assert.ok("length" in opened, "fell back to authoritative range probe");
			assert.equal(opened.length, actualSize, "discovered true grown length instead of trusting stale fileSize");
			assert.ok(calls.some((c) => c.range === `bytes=0-${RACE_FILE_MAX - 1}`), "issued standard fallback probe");
		},
	);
});

test("openUrl fileSize fast path falls back to authoritative probe when file shrank (206 head mismatch + 416 tail)", async () => {
	const actualSize = 512 * 1024;
	const calls: { range: string | null; method: string }[] = [];
	await withMockFetch(
		async (_url, init) => {
			const h = new Headers(init?.headers);
			const range = h.get("Range");
			calls.push({ range, method: init?.method ?? "GET" });
			const parsed = parseRange(range);
			if (parsed) {
				if (parsed[0] >= actualSize) return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${actualSize}` } });
				if (parsed[1] < actualSize) return makeRangeResponse(parsed[0], parsed[1], actualSize);
			}
			return new Response(new Uint8Array(actualSize), { status: 200, headers: { "Content-Length": String(actualSize) } });
		},
		async () => {
			const net = { requests: 0, firstByteAt: 0, bytes: 0 };
			const opened = await openUrl("https://example.test/shrank.pdf", true, true, 0, new AbortController().signal, net, BIG_SIZE);
			assert.ok("blob" in opened, "fell back to authoritative probe/download");
			assert.equal(opened.blob.size, actualSize);
			assert.equal(calls.length, 3, "2 rejected fast-path requests + 1 fallback probe (no retries)");
		},
	);
});

test("openUrl fileSize fast path falls back to probe + HEAD when CORS hides Content-Range", async () => {
	const actualSize = BIG_SIZE + 65536;
	const calls: { range: string | null; method: string }[] = [];
	await withMockFetch(
		async (_url, init) => {
			const h = new Headers(init?.headers);
			const range = h.get("Range");
			const method = init?.method ?? "GET";
			calls.push({ range, method });
			if (method === "HEAD") {
				return new Response(null, { status: 200, headers: { "Content-Length": String(actualSize) } });
			}
			const parsed = parseRange(range)!;
			// CORS without Access-Control-Expose-Headers: Content-Range -> header is hidden (null)
			return makeRangeResponse(parsed[0], Math.min(parsed[1], actualSize - 1), null, { exposeContentRange: false });
		},
		async () => {
			const net = { requests: 0, firstByteAt: 0, bytes: 0 };
			const opened = await openUrl("https://cdn.example.test/cors.pdf", true, true, 0, new AbortController().signal, net, BIG_SIZE);
			assert.ok("length" in opened);
			assert.equal(opened.length, actualSize, "discovered authoritative size via HEAD instead of trusting stale fileSize");
			assert.ok(calls.some((c) => c.method === "HEAD"), "fell back to HEAD when Content-Range was hidden");
		},
	);
});

test("openUrl fileSize fast path falls back immediately without retries when CORS preflight rejects Range", async () => {
	const calls: { range: string | null }[] = [];
	await withMockFetch(
		async (_url, init) => {
			const range = new Headers(init?.headers).get("Range");
			calls.push({ range });
			if (range) throw new TypeError("Failed to fetch (CORS preflight rejected Range)");
			return new Response(new Uint8Array(1024), { status: 200, headers: { "Content-Length": "1024" } });
		},
		async () => {
			const net = { requests: 0, firstByteAt: 0, bytes: 0 };
			const opened = await openUrl("https://cors.example.test/doc.pdf", true, true, 0, new AbortController().signal, net, BIG_SIZE);
			assert.ok("blob" in opened);
			assert.equal(opened.blob.size, 1024);
			// 2 fast-path attempts (1 try each, 0 retries) + 1 probe + 1 plain GET download = 4 calls total.
			assert.equal(calls.length, 4, `expected 4 total requests without backoff retries, got ${calls.length}`);
		},
	);
});

test("openUrl fileSize fast path bails immediately when AbortSignal aborts instead of firing fallback probe", async () => {
	const ac = new AbortController();
	let calls = 0;
	await withMockFetch(
		async (_url, init) => {
			calls++;
			ac.abort();
			if (init?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
			throw new TypeError("Aborted");
		},
		async () => {
			const net = { requests: 0, firstByteAt: 0, bytes: 0 };
			await assert.rejects(
				() => openUrl("https://example.test/abort.pdf", true, true, 0, ac.signal, net, BIG_SIZE),
				/aborted/i,
			);
			assert.equal(calls, 2, "aborted during initial head+tail without issuing a fallback probe");
		},
	);
});
