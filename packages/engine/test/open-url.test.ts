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

const { coalesceGranuleRuns, filterMissingSpans, markKnownGranules, openUrl, prefetchPageFromXref } = await import("../src/viewer.ts");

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

test("openUrl prefetches coalesced Page-1 Form XObject figure spans and cancels competing race FileStream", async () => {
	// Build a real 12 MiB non-linearized PDF with Page 1 referencing a Form XObject (obj 6)
	// containing 16 contiguous images (objs 100..115, ~2.4 MiB total) sitting around offset 5 MiB..7.4 MiB.
	const enc = (s: string) => new TextEncoder().encode(s);
	const parts: Uint8Array[] = [];
	const offsets = new Map<number, number>();
	let cur = 0;
	const push = (b: Uint8Array) => {
		parts.push(b);
		cur += b.length;
	};
	const addObj = (num: number, body: Uint8Array | string) => {
		offsets.set(num, cur);
		push(enc(`${num} 0 obj\n`));
		push(typeof body === "string" ? enc(body) : body);
		push(enc("\nendobj\n"));
	};
	push(enc("%PDF-1.7\n"));
	const imgRefs = Array.from({ length: 16 }, (_, i) => `/I${i} ${100 + i} 0 R`).join(" ");
	addObj(1, "<< /Type /Catalog /Pages 2 0 R >>");
	addObj(2, "<< /Type /Pages /Count 2 /Kids [3 0 R 8 0 R] >>");
	addObj(3, "<< /Type /Page /Parent 2 0 R /Contents 4 0 R /Resources 5 0 R >>");
	addObj(4, "<< /Length 10 >>\nstream\n0123456789\nendstream");
	addObj(5, "<< /XObject << /Im1 6 0 R >> >>");
	addObj(6, `<< /Type /XObject /Subtype /Form /Resources << /XObject << ${imgRefs} >> >> /Length 4 >>\nstream\nabcd\nendstream`);
	addObj(8, "<< /Type /Page /Parent 2 0 R >>");
	// 5 MiB filler pushing Page 1's images past STREAM_SEED_MAX (4 MiB).
	const fillerA = new Uint8Array(5 * 1024 * 1024);
	addObj(50, new Uint8Array([...enc(`<< /Length ${fillerA.length} >>\nstream\n`), ...fillerA, ...enc("\nendstream")]));
	const imgPayload = new Uint8Array(150 * 1024);
	for (let i = 0; i < 16; i++) {
		const h = enc(`<< /Type /XObject /Subtype /Image /Length ${imgPayload.length} >>\nstream\n`);
		const t = enc("\nendstream");
		const full = new Uint8Array(h.length + imgPayload.length + t.length);
		full.set(h, 0);
		full.set(imgPayload, h.length);
		full.set(t, h.length + imgPayload.length);
		addObj(100 + i, full);
	}
	// Another 4.6 MiB filler after Page 1's images so total file is ~12 MiB (race mode: > 8 MiB, <= 32 MiB).
	const fillerB = new Uint8Array(4600 * 1024);
	addObj(51, new Uint8Array([...enc(`<< /Length ${fillerB.length} >>\nstream\n`), ...fillerB, ...enc("\nendstream")]));
	const xrefAt = cur;
	const maxObj = Math.max(...offsets.keys());
	let xrefStr = `xref\n0 ${maxObj + 1}\n0000000000 65535 f \n`;
	for (let i = 1; i <= maxObj; i++) {
		xrefStr += `${String(offsets.get(i) ?? 0).padStart(10, "0")} 00000 ${offsets.has(i) ? "n" : "f"} \n`;
	}
	xrefStr += `trailer\n<< /Size ${maxObj + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
	push(enc(xrefStr));
	const pdfBytes = new Uint8Array(cur);
	let off = 0;
	for (const p of parts) {
		pdfBytes.set(p, off);
		off += p.length;
	}

	let probeCancelled = false;
	const rangeRequests: [number, number][] = [];
	await withMockFetch(
		async (_url, init) => {
			const parsed = parseRange(new Headers(init?.headers).get("Range"))!;
			const start = parsed[0];
			const end = Math.min(parsed[1], pdfBytes.length - 1);
			// Initial 32 MiB race probe: stream slowly (64 KiB/tick) so range prefetch beats whole download and cancels it.
			if (start === 0 && parsed[1] === RACE_FILE_MAX - 1) {
				let cursor = 0;
				const body = new ReadableStream<Uint8Array>({
					async pull(ctrl) {
						if (cursor >= pdfBytes.length) {
							ctrl.close();
							return;
						}
						if (cursor > 0) await new Promise((r) => setTimeout(r, 25));
						if (probeCancelled) return;
						const next = Math.min(pdfBytes.length, cursor + 64 * 1024);
						ctrl.enqueue(pdfBytes.subarray(cursor, next));
						cursor = next;
					},
					cancel() {
						probeCancelled = true;
					},
				});
				return new Response(body, {
					status: 206,
					headers: { "Content-Range": `bytes 0-${pdfBytes.length - 1}/${pdfBytes.length}`, "Content-Length": String(pdfBytes.length) },
				});
			}
			rangeRequests.push([start, end]);
			const slice = pdfBytes.subarray(start, end + 1);
			return new Response(slice, {
				status: 206,
				headers: { "Content-Range": `bytes ${start}-${end}/${pdfBytes.length}`, "Content-Length": String(slice.length) },
			});
		},
		async () => {
			const net = { requests: 0, firstByteAt: 0, bytes: 0 };
			const opened = await openUrl("https://example.test/teaser.pdf", true, true, 0, new AbortController().signal, net);
			assert.ok("seeds" in opened, "opened via ranges");
			assert.equal(probeCancelled, true, "competing slow FileStream was stopped before fetching heavy figure ranges");
			// All 16 images (~2.4 MiB) fetched in one coalesced range request covering offsets.get(100) .. offsets.get(115).
			const imgStart = offsets.get(100)!;
			const imgEnd = offsets.get(115)! + imgPayload.length;
			const coveringReqs = rangeRequests.filter(([s, e]) => s <= imgStart && e >= imgEnd);
			assert.equal(coveringReqs.length, 1, `expected 1 coalesced range request for all 16 images, got ${JSON.stringify(rangeRequests)}`);
			// Verify the image bytes are actually seeded in opened.seeds!
			const seedSet = new Set(opened.seeds.map(([s]) => s));
			assert.ok(seedSet.has(Math.floor(imgStart / 16384) * 16384), "first image granule seeded");
			assert.ok(seedSet.has(Math.floor(imgEnd / 16384) * 16384), "last image granule seeded");
		},
	);
});

test("openUrl lets fast whole-file FileStream win without duplicate figure ranges when plan is 'whole', and falls back to ranges if stream drops", async () => {
	// 10 MiB non-linearized PDF where Page 1's single figure image occupies 9 MiB (>= 85% of remaining file -> plan === "whole").
	const enc = (s: string) => new TextEncoder().encode(s);
	const parts: Uint8Array[] = [];
	const offsets = new Map<number, number>();
	let cur = 0;
	const push = (b: Uint8Array) => {
		parts.push(b);
		cur += b.length;
	};
	const addObj = (num: number, body: Uint8Array | string) => {
		offsets.set(num, cur);
		push(enc(`${num} 0 obj\n`));
		push(typeof body === "string" ? enc(body) : body);
		push(enc("\nendobj\n"));
	};
	push(enc("%PDF-1.7\n"));
	addObj(1, "<< /Type /Catalog /Pages 2 0 R >>");
	addObj(2, "<< /Type /Pages /Count 1 /Kids [3 0 R] >>");
	addObj(3, "<< /Type /Page /Parent 2 0 R /Contents 4 0 R /Resources << /XObject << /Big 5 0 R >> >> >>");
	addObj(4, "<< /Length 8 >>\nstream\n01234567\nendstream");
	const bigImg = new Uint8Array(7_800_000);
	const ih = enc(`<< /Type /XObject /Subtype /Image /Length ${bigImg.length} >>\nstream\n`);
	const it = enc("\nendstream");
	const fullImg = new Uint8Array(ih.length + bigImg.length + it.length);
	fullImg.set(ih, 0);
	fullImg.set(bigImg, ih.length);
	fullImg.set(it, ih.length + bigImg.length);
	addObj(5, fullImg);
	// Trailing 700 KB filler so total file is ~8.5 MB (> WHOLE_FILE_MAX 8 MiB, enters race()) with image >= 85% of remaining bytes.
	const tailPad = new Uint8Array(700_000);
	addObj(6, new Uint8Array([...enc(`<< /Length ${tailPad.length} >>\nstream\n`), ...tailPad, ...enc("\nendstream")]));
	const xrefAt = cur;
	let xrefStr = `xref\n0 7\n0000000000 65535 f \n`;
	for (let i = 1; i <= 6; i++) xrefStr += `${String(offsets.get(i) ?? 0).padStart(10, "0")} 00000 n \n`;
	xrefStr += `trailer\n<< /Size 7 /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
	push(enc(xrefStr));
	const pdfBytes = new Uint8Array(cur);
	let off = 0;
	for (const p of parts) {
		pdfBytes.set(p, off);
		off += p.length;
	}

	// Case 1: whole stream succeeds -> plan === "whole" avoids range-fetching the 7.5 MiB image!
	const rangeReqsWhole: [number, number][] = [];
	await withMockFetch(
		async (_url, init) => {
			const parsed = parseRange(new Headers(init?.headers).get("Range"))!;
			const start = parsed[0];
			const end = Math.min(parsed[1], pdfBytes.length - 1);
			if (start === 0 && parsed[1] === RACE_FILE_MAX - 1) {
				let cursor = 0;
				const body = new ReadableStream<Uint8Array>({
					async pull(ctrl) {
						if (cursor >= pdfBytes.length) return ctrl.close();
						if (cursor > 0) await new Promise((r) => setTimeout(r, 5));
						const next = Math.min(pdfBytes.length, cursor + 2 * 1024 * 1024);
						ctrl.enqueue(pdfBytes.subarray(cursor, next));
						cursor = next;
					},
				});
				return new Response(body, {
					status: 206,
					headers: { "Content-Range": `bytes 0-${pdfBytes.length - 1}/${pdfBytes.length}`, "Content-Length": String(pdfBytes.length) },
				});
			}
			rangeReqsWhole.push([start, end]);
			return new Response(pdfBytes.subarray(start, end + 1), {
				status: 206,
				headers: { "Content-Range": `bytes ${start}-${end}/${pdfBytes.length}`, "Content-Length": String(end - start + 1) },
			});
		},
		async () => {
			const net = { requests: 0, firstByteAt: 0, bytes: 0 };
			const opened = await openUrl("https://example.test/whole.pdf", true, true, 0, new AbortController().signal, net);
			assert.ok("blob" in opened && opened.mode === "whole", "whole stream won without range fallback");
			const bigReqs = rangeReqsWhole.filter(([s, e]) => e - s > 2 * 1024 * 1024);
			assert.equal(bigReqs.length, 0, `expected zero duplicate multi-MB range requests, got ${JSON.stringify(rangeReqsWhole)}`);
		},
	);

	// Case 2: whole stream drops mid-body -> openRanges falls back cleanly and range-fetches the image.
	const rangeReqsDrop: [number, number][] = [];
	await withMockFetch(
		async (_url, init) => {
			const parsed = parseRange(new Headers(init?.headers).get("Range"))!;
			const start = parsed[0];
			const end = Math.min(parsed[1], pdfBytes.length - 1);
			if (start === 0 && parsed[1] === RACE_FILE_MAX - 1) {
				let sentHead = false;
				const body = new ReadableStream<Uint8Array>({
					async pull(ctrl) {
						if (!sentHead) {
							sentHead = true;
							ctrl.enqueue(pdfBytes.subarray(0, 65536));
							return;
						}
						await new Promise((r) => setTimeout(r, 20));
						ctrl.error(new TypeError("connection reset"));
					},
				});
				return new Response(body, {
					status: 206,
					headers: { "Content-Range": `bytes 0-${pdfBytes.length - 1}/${pdfBytes.length}`, "Content-Length": String(pdfBytes.length) },
				});
			}
			rangeReqsDrop.push([start, end]);
			return new Response(pdfBytes.subarray(start, end + 1), {
				status: 206,
				headers: { "Content-Range": `bytes ${start}-${end}/${pdfBytes.length}`, "Content-Length": String(end - start + 1) },
			});
		},
		async () => {
			const net = { requests: 0, firstByteAt: 0, bytes: 0 };
			const opened = await openUrl("https://example.test/drop.pdf", true, true, 0, new AbortController().signal, net);
			assert.ok("seeds" in opened, "recovered via range reads after whole stream dropped");
			const seedSet = new Set(opened.seeds.map(([s]) => s));
			assert.ok(seedSet.has(Math.floor((offsets.get(5)! + 7_000_000) / 16384) * 16384), "image bytes fetched via range fallback");
		},
	);
});

test("filterMissingSpans, coalesceGranuleRuns, and markKnownGranules track worker cache window cleanly", () => {
	const G = 16384;
	const known = new Set<number>([G, 2 * G]);
	const missing = filterMissingSpans(
		[
			[0, 5 * G],
			[100, 100], // empty unaligned -> ignored
			[500, 100], // inverted -> ignored
			[-100, 1000], // negative start -> clamped to 0
			[Number.NEGATIVE_INFINITY, 1000], // non-finite -> ignored
		],
		known,
		10 * G,
	);
	assert.deepEqual(missing, [
		[0, G],
		[3 * G, 5 * G],
	]);

	const blocks = new Map<number, Uint8Array>([
		[0, new Uint8Array(G).fill(1)],
		[G, new Uint8Array(G).fill(2)], // already known -> skipped
		[3 * G, new Uint8Array(G).fill(3)],
		[4 * G, new Uint8Array(G).fill(4)],
		[8 * G, new Uint8Array(G).fill(9)], // not in include set -> skipped
	]);
	const runs = coalesceGranuleRuns(blocks, known, new Set([0, G, 3 * G, 4 * G]));
	assert.equal(runs.length, 2);
	assert.equal(runs[0]![0], 0);
	assert.equal(runs[0]![1].length, G);
	assert.equal(runs[1]![0], 3 * G);
	assert.equal(runs[1]![1].length, 2 * G);
	assert.equal(runs[1]![1][0], 3);
	assert.equal(runs[1]![1][G], 4);

	// Incomplete non-EOF granule is NOT marked known; complete EOF granule IS marked known.
	const partial = new Set<number>();
	markKnownGranules(partial, 0, G + 4000, 10 * G);
	assert.deepEqual([...partial], [0], "trailing partial non-EOF granule not marked known");
	markKnownGranules(partial, 0, G + 4000, G + 4000);
	assert.deepEqual([...partial], [0, G], "trailing EOF granule marked known");
	markKnownGranules(partial, -G, G, 10 * G);
	assert.equal(partial.has(-G), false, "negative start ignored");

	// Exceeding the 24 MiB worker LRU granule cap evicts oldest granules and clears prefetched pages.
	const lru = new Set<number>();
	const pages = new Set<number>([0, 5]);
	markKnownGranules(lru, 0, 1537 * G, 2000 * G, pages);
	assert.equal(lru.size, 1536);
	assert.equal(lru.has(0), false, "oldest granule evicted");
	assert.equal(pages.size, 0, "prefetched page set cleared once worker LRU starts evicting");
});

test("openUrl retains rangeXref and prefetchPageFromXref coalesces post-open jump figure spans while skipping known granules", async () => {
	const enc = (s: string) => new TextEncoder().encode(s);
	const parts: Uint8Array[] = [];
	const offsets = new Map<number, number>();
	let cur = 0;
	const push = (b: Uint8Array) => {
		parts.push(b);
		cur += b.length;
	};
	const addObj = (num: number, body: Uint8Array | string) => {
		offsets.set(num, cur);
		push(enc(`${num} 0 obj\n`));
		push(typeof body === "string" ? enc(body) : body);
		push(enc("\nendobj\n"));
	};
	push(enc("%PDF-1.7\n"));
	const imgRefs = Array.from({ length: 12 }, (_, i) => `/I${i} ${100 + i} 0 R`).join(" ");
	addObj(1, "<< /Type /Catalog /Pages 2 0 R >>");
	addObj(2, "<< /Type /Pages /Count 2 /Kids [3 0 R 8 0 R] >>");
	addObj(3, "<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>");
	addObj(4, "<< /Length 10 >>\nstream\n0123456789\nendstream");
	addObj(8, "<< /Type /Page /Parent 2 0 R /Contents 9 0 R /Resources 10 0 R >>");
	addObj(9, "<< /Length 10 >>\nstream\nabcdefghij\nendstream");
	addObj(10, "<< /XObject << /F1 11 0 R >> >>");
	addObj(11, `<< /Type /XObject /Subtype /Form /Resources << /XObject << ${imgRefs} >> >> /Length 4 >>\nstream\ntest\nendstream`);
	const fillerA = new Uint8Array(5 * 1024 * 1024);
	addObj(50, new Uint8Array([...enc(`<< /Length ${fillerA.length} >>\nstream\n`), ...fillerA, ...enc("\nendstream")]));
	const imgPayload = new Uint8Array(128 * 1024);
	for (let i = 0; i < 12; i++) {
		const h = enc(`<< /Type /XObject /Subtype /Image /Length ${imgPayload.length} >>\nstream\n`);
		const t = enc("\nendstream");
		const full = new Uint8Array(h.length + imgPayload.length + t.length);
		full.set(h, 0);
		full.set(imgPayload, h.length);
		full.set(t, h.length + imgPayload.length);
		addObj(100 + i, full);
	}
	const fillerB = new Uint8Array(2 * 1024 * 1024);
	addObj(51, new Uint8Array([...enc(`<< /Length ${fillerB.length} >>\nstream\n`), ...fillerB, ...enc("\nendstream")]));
	const xrefAt = cur;
	const maxObj = Math.max(...offsets.keys());
	let xrefStr = `xref\n0 ${maxObj + 1}\n0000000000 65535 f \n`;
	for (let i = 1; i <= maxObj; i++) {
		xrefStr += `${String(offsets.get(i) ?? 0).padStart(10, "0")} 00000 ${offsets.has(i) ? "n" : "f"} \n`;
	}
	xrefStr += `trailer\n<< /Size ${maxObj + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
	push(enc(xrefStr));
	const pdfBytes = new Uint8Array(cur);
	let off = 0;
	for (const p of parts) {
		pdfBytes.set(p, off);
		off += p.length;
	}

	const jumpReqs: [number, number][] = [];
	let recordingJump = false;
	await withMockFetch(
		async (_url, init) => {
			const parsed = parseRange(new Headers(init?.headers).get("Range"))!;
			const start = parsed[0];
			const end = Math.min(parsed[1], pdfBytes.length - 1);
			if (start === 0 && parsed[1] === RACE_FILE_MAX - 1) {
				let sent = false;
				const body = new ReadableStream<Uint8Array>({
					async pull(ctrl) {
						if (!sent) {
							sent = true;
							ctrl.enqueue(pdfBytes.subarray(0, 65536));
							return;
						}
						await new Promise((r) => setTimeout(r, 4000));
						ctrl.close();
					},
				});
				return new Response(body, {
					status: 206,
					headers: { "Content-Range": `bytes 0-${pdfBytes.length - 1}/${pdfBytes.length}`, "Content-Length": String(pdfBytes.length) },
				});
			}
			if (recordingJump) jumpReqs.push([start, end]);
			return new Response(pdfBytes.subarray(start, end + 1), {
				status: 206,
				headers: { "Content-Range": `bytes ${start}-${end}/${pdfBytes.length}`, "Content-Length": String(end - start + 1) },
			});
		},
		async () => {
			const net = { requests: 0, firstByteAt: 0, bytes: 0 };
			const opened = await openUrl("https://example.test/jump.pdf", true, true, 0, new AbortController().signal, net);
			assert.ok("seeds" in opened && opened.rangeXref, "openUrl retained rangeXref for post-open jumps");
			opened.stream?.stop();
			const xr = opened.rangeXref!;
			const imgStart = Math.floor(offsets.get(100)! / 16384) * 16384;
			assert.equal(xr.known.has(imgStart), false, "Page 2 images were not downloaded during Page 1 open");

			// Post-open jump to Page 2 (index 1) coalesces all 12 images into 1 single Range request!
			recordingJump = true;
			const res1 = await prefetchPageFromXref(xr, "https://example.test/jump.pdf", 1, { requests: 0, firstByteAt: 0, bytes: 0 }, new AbortController().signal);
			assert.equal(res1.complete, true);
			const bigReqs = jumpReqs.filter(([s, e]) => e - s > 512 * 1024);
			assert.equal(bigReqs.length, 1, `expected 1 coalesced multi-image Range request, got ${JSON.stringify(jumpReqs)}`);
			assert.ok(res1.runs.some(([s, b]) => s <= offsets.get(100)! && s + b.length >= offsets.get(111)!), "returned coalesced run covers all 12 images");
			for (const [s, b] of res1.runs) markKnownGranules(xr.known, s, b.length, xr.length, xr.pages);
			// Dict cache entries are detached single-granule buffers (never pinning multi-granule buffers).
			for (const b of xr.dictCache.values()) {
				assert.equal(b.byteOffset, 0);
				assert.equal(b.buffer.byteLength, b.byteLength);
			}

			// Second jump to Page 2 skips all already-known image granules (zero multi-KB image fetches).
			jumpReqs.length = 0;
			const res2 = await prefetchPageFromXref(xr, "https://example.test/jump.pdf", 1, { requests: 0, firstByteAt: 0, bytes: 0 }, new AbortController().signal);
			assert.equal(res2.runs.length, 0, "no duplicate blocks returned when all granules are already known");
			assert.equal(jumpReqs.filter(([s, e]) => e - s > 512 * 1024).length, 0, "no duplicate multi-image fetches");

			// Pre-aborted signal & negative/NaN page indices return cleanly with 0 network requests.
			const netGuard = { requests: 0, firstByteAt: 0, bytes: 0 };
			const ab = new AbortController();
			ab.abort();
			assert.deepEqual(await prefetchPageFromXref(xr, "https://example.test/jump.pdf", 1, netGuard, ab.signal), { runs: [], complete: false });
			assert.deepEqual(await prefetchPageFromXref(xr, "https://example.test/jump.pdf", -1, netGuard, new AbortController().signal), { runs: [], complete: false });
			assert.deepEqual(await prefetchPageFromXref(xr, "https://example.test/jump.pdf", Number.NaN, netGuard, new AbortController().signal), { runs: [], complete: false });
			assert.equal(netGuard.requests, 0, "aborted / invalid page indices make zero network requests");
		},
	);
});
