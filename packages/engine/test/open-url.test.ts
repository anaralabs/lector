import assert from "node:assert/strict";
import { createRequire, register } from "node:module";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { HEAD_BYTES, RACE_FILE_MAX, RANGE_GRANULE } from "../src/range.ts";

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

const { coalesceGranuleRuns, downloadPdf, filterMissingSpans, loadRangeXref, markKnownGranules, openUrl, prefetchPageFromXref, SearchWholeAbandoned, supportsRangeCredentials, supportsRangeProtocol } = await import("../src/viewer.ts");
const { EngineError } = await import("../src/errors.ts");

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
			// Verify the image bytes are actually seeded in opened.seeds (coalesced into contiguous runs)!
			const hasGranule = (off: number) => {
				const g = Math.floor(off / RANGE_GRANULE) * RANGE_GRANULE;
				return opened.seeds.some(([s, b]) => s <= g && s + b.length >= g + RANGE_GRANULE);
			};
			assert.ok(hasGranule(imgStart), "first image granule seeded");
			assert.ok(hasGranule(imgEnd), "last image granule seeded");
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
			const g = Math.floor((offsets.get(5)! + 7_000_000) / 16384) * 16384;
			assert.ok(opened.seeds.some(([s, b]) => s <= g && s + b.length >= g + 16384), "image bytes fetched via range fallback");
		},
	);
});

test("filterMissingSpans, coalesceGranuleRuns, and markKnownGranules track worker cache window cleanly", () => {
	const G = RANGE_GRANULE;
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
	const knownCap = Math.floor((24 * 1024 * 1024) / G);
	markKnownGranules(lru, 0, (knownCap + 1) * G, (knownCap + 100) * G, pages);
	assert.equal(lru.size, knownCap);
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

test("loadRangeXref and openUrl handle linearized >4.3 MiB head xrefs, >64 KiB /Prev tables, and 5-hop /Prev chains", async () => {
	const { loadRangeXref } = await import("../src/viewer.ts");
	const enc = (s: string) => new TextEncoder().encode(s);

	// Build a ~5.2 MiB synthetic linearized PDF:
	// - Head linearized dict + first-page xref at byte ~200 whose /Prev points to a >64 KiB classic xref table (~3,600 entries = ~72 KiB) near EOF.
	// - Tail startxref points back to the head xref (~5.2 MiB before tailStart, exceeding MAX_XREF_BYTES = 4 MiB).
	const parts: Uint8Array[] = [];
	let cur = 0;
	const push = (b: Uint8Array) => {
		parts.push(b);
		cur += b.length;
	};
	push(enc("%PDF-1.7\n"));
	// Pad body with a 5 MiB stream object 50 so tailStart - headXrefAt > 4 MiB.
	const headLinOff = cur;
	push(enc(`1 0 obj\n<< /Linearized 1 /L 0000000000 /H [ 500 100 ] /O 3 /E 1000 /N 2 /T 0000000000 >>\nendobj\n`));
	const headXrefAt = cur;
	const headXrefPlaceholder = `xref\n0 2\n0000000000 65535 f \n${String(headLinOff).padStart(10, "0")} 00000 n \ntrailer\n<< /Size 3605 /Root 2 0 R /Prev 0000000000 >>\nstartxref\n0\n%%EOF\n`;
	const headXrefOffsetInParts = parts.length;
	push(enc(headXrefPlaceholder));

	const offsets = new Map<number, number>();
	const addObj = (num: number, body: string | Uint8Array) => {
		offsets.set(num, cur);
		push(enc(`${num} 0 obj\n`));
		push(typeof body === "string" ? enc(body) : body);
		push(enc("\nendobj\n"));
	};
	addObj(2, "<< /Type /Catalog /Pages 4 0 R >>");
	addObj(3, "<< /Type /Page /Parent 4 0 R /Contents 6 0 R >>");
	addObj(4, "<< /Type /Pages /Count 2 /Kids [3 0 R 5 0 R] >>");
	addObj(5, "<< /Type /Page /Parent 4 0 R /Contents 7 0 R >>");
	addObj(6, "<< /Length 8 >>\nstream\n01234567\nendstream");
	addObj(7, "<< /Length 8 >>\nstream\n76543210\nendstream");
	// 5 MiB payload so fileLength > 5 MiB and tailStart - headXrefAt > 4 MiB.
	const big = new Uint8Array(5 * 1024 * 1024);
	addObj(8, new Uint8Array([...enc(`<< /Length ${big.length} >>\nstream\n`), ...big, ...enc("\nendstream")]));

	// Large >64 KiB classic /Prev xref table (~3,600 entries = ~72 KiB).
	const mainXrefAt = cur;
	const totalObjs = 3605;
	const lines: string[] = [`xref\n0 ${totalObjs}\n0000000000 65535 f \n`];
	for (let i = 1; i < totalObjs; i++) {
		const o = offsets.get(i);
		lines.push(o !== undefined ? `${String(o).padStart(10, "0")} 00000 n \n` : `0000000000 65535 f \n`);
	}
	lines.push(`trailer\n<< /Size ${totalObjs} /Root 2 0 R >>\nstartxref\n${headXrefAt}\n%%EOF\n`);
	const mainXrefBytes = enc(lines.join(""));
	assert.ok(mainXrefBytes.length > 65536, `main /Prev xref table must exceed 64 KiB (got ${mainXrefBytes.length})`);
	push(mainXrefBytes);

	const totalLen = cur;
	// Patch /L, /T, and /Prev with exact same-width 10-digit numbers so no offsets shift.
	parts[1] = enc(`1 0 obj\n<< /Linearized 1 /L ${String(totalLen).padStart(10, "0")} /H [ 500 100 ] /O 3 /E 1000 /N 2 /T ${String(mainXrefAt).padStart(10, "0")} >>\nendobj\n`);
	parts[headXrefOffsetInParts] = enc(
		`xref\n0 2\n0000000000 65535 f \n${String(headLinOff).padStart(10, "0")} 00000 n \ntrailer\n<< /Size 3605 /Root 2 0 R /Prev ${String(mainXrefAt).padStart(10, "0")} >>\nstartxref\n0\n%%EOF\n`,
	);
	const pdfBytes = new Uint8Array(totalLen);
	let pos = 0;
	for (const p of parts) {
		pdfBytes.set(p, pos);
		pos += p.length;
	}

	await withMockFetch(
		async (_url, init) => {
			const parsed = parseRange(new Headers(init?.headers).get("Range"))!;
			const start = parsed[0];
			const end = Math.min(parsed[1], pdfBytes.length - 1);
			return new Response(pdfBytes.subarray(start, end + 1), {
				status: 206,
				headers: { "Content-Range": `bytes ${start}-${end}/${pdfBytes.length}`, "Content-Length": String(end - start + 1) },
			});
		},
		async () => {
			const tailStart = Math.floor(Math.max(0, pdfBytes.length - 65536) / 16384) * 16384;
			const headSeed: [number, Uint8Array] = [0, pdfBytes.subarray(0, 65536)];
			const tailSeed: [number, Uint8Array] = [tailStart, pdfBytes.subarray(tailStart)];
			const loaded = await loadRangeXref(
				"https://example.test/lin-5mb.pdf",
				pdfBytes.length,
				tailStart,
				[headSeed, tailSeed],
				{ requests: 0, firstByteAt: 0, bytes: 0 },
				new AbortController().signal,
			);
			assert.ok(loaded, "loadRangeXref parsed linearized head xref (>4.3 MiB before tail) and >64 KiB /Prev table");
			assert.equal(loaded.rangeXref.completeXref, true);
			assert.equal(loaded.rangeXref.xref.offsets.get(5), offsets.get(5), "page 2 object offset resolved from >64 KiB /Prev table");
			const jump = await prefetchPageFromXref(loaded.rangeXref, "https://example.test/lin-5mb.pdf", 1, { requests: 0, firstByteAt: 0, bytes: 0 }, new AbortController().signal);
			assert.equal(jump.complete, true, "prefetchPageFromXref resolved page 2 using lazily loaded linearized RangeXref");
		},
	);

	// 5-hop /Prev chain (> old 3-hop cap, <= 8-hop cap) resolves root object in earliest revision.
	const hops: Uint8Array[] = [];
	let hCur = 0;
	const hPush = (s: string) => {
		const b = enc(s);
		hops.push(b);
		hCur += b.length;
	};
	hPush("%PDF-1.7\n");
	const catOff = hCur;
	hPush("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");
	const pagesOff = hCur;
	hPush("2 0 obj\n<< /Type /Pages /Count 1 /Kids [3 0 R] >>\nendobj\n");
	const pageOff = hCur;
	hPush("3 0 obj\n<< /Type /Page /Parent 2 0 R >>\nendobj\n");
	let prev = hCur;
	hPush(`xref\n0 4\n0000000000 65535 f \n${String(catOff).padStart(10, "0")} 00000 n \n${String(pagesOff).padStart(10, "0")} 00000 n \n${String(pageOff).padStart(10, "0")} 00000 n \ntrailer << /Size 4 /Root 1 0 R >>\nstartxref\n${prev}\n%%EOF\n`);
	for (let hop = 0; hop < 5; hop++) {
		const nextAt = hCur;
		hPush(`xref\n0 1\n0000000000 65535 f \ntrailer << /Size 4 /Root 1 0 R /Prev ${prev} >>\nstartxref\n${nextAt}\n%%EOF\n`);
		prev = nextAt;
	}
	const hopBytes = new Uint8Array(hCur);
	let hp = 0;
	for (const b of hops) {
		hopBytes.set(b, hp);
		hp += b.length;
	}
	const loaded5 = await loadRangeXref("https://example.test/5hops.pdf", hopBytes.length, 0, [[0, hopBytes]], { requests: 0, firstByteAt: 0, bytes: 0 }, new AbortController().signal);
	assert.ok(loaded5, "5-hop /Prev chain parsed cleanly");
	assert.equal(loaded5.rangeXref.completeXref, true, "5-hop /Prev chain stays complete under 8-hop cap");
	assert.equal(loaded5.rangeXref.xref.offsets.get(3), pageOff, "earliest revision page object resolved after 5 hops");

	// Linearized <= 4.25 MiB PDF (3 MiB) whose head xref is in [0, 64 KiB) and /Prev main xref is in tail must fetch 0 bytes!
	const smallParts: Uint8Array[] = [];
	let sCur = 0;
	const sPush = (b: Uint8Array) => {
		smallParts.push(b);
		sCur += b.length;
	};
	sPush(enc("%PDF-1.7\n"));
	const sLinOff = sCur;
	sPush(enc(`1 0 obj\n<< /Linearized 1 /L 0000000000 /H [ 500 100 ] /O 3 /E 1000 /N 1 /T 0000000000 >>\nendobj\n`));
	const sHeadXref = sCur;
	const sHeadIdx = smallParts.length;
	sPush(enc(`xref\n0 2\n0000000000 65535 f \n${String(sLinOff).padStart(10, "0")} 00000 n \ntrailer\n<< /Size 4 /Root 2 0 R /Prev 0000000000 >>\nstartxref\n0\n%%EOF\n`));
	const sCatOff = sCur;
	sPush(enc("2 0 obj\n<< /Type /Catalog /Pages 3 0 R >>\nendobj\n"));
	const sPad = new Uint8Array(2_800_000);
	sPush(new Uint8Array([...enc(`3 0 obj\n<< /Type /Pages /Count 1 /Kids [2 0 R] /Pad (`), ...sPad, ...enc(") >>\nendobj\n")]));
	const sMainXref = sCur;
	sPush(enc(`xref\n0 4\n0000000000 65535 f \n${String(sLinOff).padStart(10, "0")} 00000 n \n${String(sCatOff).padStart(10, "0")} 00000 n \n0000000000 65535 f \ntrailer\n<< /Size 4 /Root 2 0 R >>\nstartxref\n${sHeadXref}\n%%EOF\n`));
	smallParts[1] = enc(`1 0 obj\n<< /Linearized 1 /L ${String(sCur).padStart(10, "0")} /H [ 500 100 ] /O 3 /E 1000 /N 1 /T ${String(sMainXref).padStart(10, "0")} >>\nendobj\n`);
	smallParts[sHeadIdx] = enc(`xref\n0 2\n0000000000 65535 f \n${String(sLinOff).padStart(10, "0")} 00000 n \ntrailer\n<< /Size 4 /Root 2 0 R /Prev ${String(sMainXref).padStart(10, "0")} >>\nstartxref\n0\n%%EOF\n`);
	const smallPdf = new Uint8Array(sCur);
	let sp = 0;
	for (const b of smallParts) {
		smallPdf.set(b, sp);
		sp += b.length;
	}
	const smallNet = { requests: 0, firstByteAt: 0, bytes: 0 };
	const sTailStart = Math.floor(Math.max(0, smallPdf.length - 65536) / 16384) * 16384;
	const smallLoaded = await loadRangeXref(
		"https://example.test/lin-3mb.pdf",
		smallPdf.length,
		sTailStart,
		[
			[0, smallPdf.subarray(0, 65536)],
			[sTailStart, smallPdf.subarray(sTailStart)],
		],
		smallNet,
		new AbortController().signal,
	);
	assert.ok(smallLoaded, "3 MiB linearized PDF parsed cleanly");
	assert.equal(smallNet.requests, 0, "3 MiB linearized PDF with head/tail seeds must fetch 0 extra bytes");
	assert.equal(smallLoaded.runs.length, 0);

	// openUrl(fileSize > RACE_FILE_MAX) on linearized PDF with firstPage=true emits lazyXrefTailStart instead of blocking open.
	const fakeBigSize = RACE_FILE_MAX + 2 * 1024 * 1024;
	const linHeader = enc(`%PDF-1.7\n1 0 obj\n<< /Linearized 1 /L ${fakeBigSize} /H [ 500 100 ] /O 3 /E 1000 /N 10 /T ${fakeBigSize - 500} >>\nendobj\n`);
	await withMockFetch(
		async (_url, init) => {
			const parsed = parseRange(new Headers(init?.headers).get("Range"))!;
			const len = parsed[1] - parsed[0] + 1;
			const buf = new Uint8Array(len);
			if (parsed[0] === 0) buf.set(linHeader.subarray(0, Math.min(len, linHeader.length)), 0);
			return new Response(buf, {
				status: 206,
				headers: { "Content-Range": `bytes ${parsed[0]}-${parsed[1]}/${fakeBigSize}`, "Content-Length": String(len) },
			});
		},
		async () => {
			const opened = await openUrl("https://example.test/lin-big.pdf", true, true, 0, new AbortController().signal, { requests: 0, firstByteAt: 0, bytes: 0 }, fakeBigSize);
			assert.ok("seeds" in opened && opened.lazyXrefTailStart !== undefined, "openUrl emits lazyXrefTailStart for linearized firstPage open");
			assert.equal(opened.rangeXref, undefined, "linearized firstPage open does not eagerly parse xref");
		},
	);

	// Unsupported /Filter /ASCII85Decode xref stream outside tail must fail in 1 fetch (no 4 MiB retry storm).
	const badNet = { requests: 0, firstByteAt: 0, bytes: 0 };
	const badLen = 10 * 1024 * 1024;
	const badTailStart = Math.floor((badLen - 65536) / 16384) * 16384;
	const badTail = new Uint8Array(badLen - badTailStart);
	const badEof = enc(`startxref\n100000\n%%EOF\n`);
	badTail.set(badEof, badTail.length - badEof.length);
	const badObj = enc(`5 0 obj\n<< /Type /XRef /Size 2 /W [1 1 1] /Filter /ASCII85Decode /Length 999999 >>\nstream\nabcd`);
	await withMockFetch(
		async (_url, init) => {
			const parsed = parseRange(new Headers(init?.headers).get("Range"))!;
			const len = parsed[1] - parsed[0] + 1;
			const buf = new Uint8Array(len);
			if (parsed[0] <= 100000 && parsed[1] >= 100000) {
				buf.set(badObj.subarray(0, Math.min(badObj.length, len - (100000 - parsed[0]))), 100000 - parsed[0]);
			}
			return new Response(buf, {
				status: 206,
				headers: { "Content-Range": `bytes ${parsed[0]}-${parsed[1]}/${badLen}`, "Content-Length": String(len) },
			});
		},
		async () => {
			const res = await loadRangeXref("https://example.test/bad-xref.pdf", badLen, badTailStart, [[badTailStart, badTail]], badNet, new AbortController().signal);
			assert.equal(res, null);
			assert.equal(badNet.requests, 1, `unsupported xref must stop after 1 window fetch, got ${badNet.requests}`);
		},
	);
});

test("downloadPdf streams progress, cancels cleanly on SearchWholeAbandoned without retrying, and guards Content-Encoding / non-finite Content-Length", async () => {
	// 1. onProgress returning true cancels the stream once and throws SearchWholeAbandoned with zero retries.
	let fetchCount = 0;
	let cancelCount = 0;
	await withMockFetch(
		async () => {
			fetchCount++;
			let sent = 0;
			const body = new ReadableStream<Uint8Array>({
				pull(controller) {
					sent++;
					controller.enqueue(new Uint8Array(64 * 1024));
					if (sent >= 5) controller.close();
				},
				cancel() {
					cancelCount++;
				},
			});
			return new Response(body, { status: 200, headers: { "Content-Length": String(32 * 1024 * 1024) } });
		},
		async () => {
			let calls = 0;
			await assert.rejects(
				downloadPdf("https://example.test/slow.pdf", {}, undefined, (p) => {
					calls++;
					assert.equal(p.length, 32 * 1024 * 1024);
					return calls >= 2;
				}),
				(err) => err instanceof SearchWholeAbandoned,
			);
			assert.equal(fetchCount, 1, "SearchWholeAbandoned must not trigger fetch retries");
			assert.equal(cancelCount, 1, "abandoned stream reader must be cancelled exactly once");
		},
	);

	// 2. Content-Encoding: gzip ignores compressed Content-Length and falls back to expectedLength; non-finite Content-Length also falls back.
	const seenLengths: number[] = [];
	for (const headers of [
		{ "Content-Encoding": "gzip", "Content-Length": "123" },
		{ "Content-Length": "Infinity" },
	]) {
		await withMockFetch(
			async () => {
				const body = new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(new Uint8Array([1, 2, 3, 4]));
						controller.close();
					},
				});
				return new Response(body, { status: 200, headers });
			},
			async () => {
				const blob = await downloadPdf("https://example.test/enc.pdf", {}, undefined, (p) => {
					seenLengths.push(p.length);
					return false;
				}, 9999);
				assert.equal(blob.size, 4);
			},
		);
	}
	assert.deepEqual(seenLengths, [9999, 9999]);

	// 3. Transient 503 retries cleanly and returns the full streamed Blob.
	let attempts = 0;
	await withMockFetch(
		async () => {
			attempts++;
			if (attempts === 1) return new Response(null, { status: 503 });
			const body = new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(new Uint8Array([0x25, 0x50, 0x44, 0x46]));
					controller.close();
				},
			});
			return new Response(body, { status: 200, headers: { "Content-Length": "4" } });
		},
		async () => {
			const blob = await downloadPdf("https://example.test/retry.pdf", {}, undefined, () => false, 4);
			assert.equal(attempts, 2);
			assert.equal(blob.size, 4);
		},
	);
});

test("openUrl coalesces <=32 KiB granule gaps (not >=48 KiB), fetches pageSpans + path.spans in one wave, and counts pageSpans in raceResourcePlan", async () => {
	const enc = (s: string) => new TextEncoder().encode(s);
	// Build a 34 MiB non-linearized PDF with:
	// - Page 0 at 600, /Contents at 1 MiB, Page 1 at 2 MiB, Page 2 at 2 MiB + 48 KiB (exact 32 KiB / 2-granule gap -> coalesced into 1 Range request!),
	// - /Contents[1] at 2 MiB + 112 KiB (exact 48 KiB / 3-granule gap after Page 2 -> must NOT be coalesced with Page 2!).
	const totalLen = 34 * 1024 * 1024;
	const buf = new Uint8Array(totalLen);
	const offsets = new Map<number, number>();
	const put = (num: number, off: number, body: string) => {
		offsets.set(num, off);
		buf.set(enc(`${num} 0 obj\n${body}\nendobj\n`), off);
	};
	buf.set(enc("%PDF-1.7\n"), 0);
	put(1, 200, "<< /Type /Catalog /Pages 2 0 R >>");
	put(2, 400, "<< /Type /Pages /Count 3 /Kids [3 0 R 5 0 R 6 0 R] >>");
	put(3, 600, "<< /Type /Page /Parent 2 0 R /Contents [4 0 R 8 0 R] >>");
	put(4, 1 * 1024 * 1024, "<< /Length 120 >>\nstream\n" + "c".repeat(120) + "\nendstream");
	put(7, 1 * 1024 * 1024 + 4096, "<< /Filler 1 >>");
	// Page 1 at 2 MiB and Page 2 at 2 MiB + 36 KiB -> gap from Page 1 granule end (2MiB+4K) is 32 KiB (exact maxGap -> MUST bridge!)
	put(5, 2 * 1024 * 1024, "<< /Type /Page /Parent 2 0 R >>");
	put(6, 2 * 1024 * 1024 + 36 * 1024, "<< /Type /Page /Parent 2 0 R >>");
	// Second /Contents at 2 MiB + 112 KiB -> gap from Page 2 granule end (2MiB+40K) is 72 KiB (> maxGap -> MUST NOT bridge!)
	put(8, 2 * 1024 * 1024 + 112 * 1024, "<< /Length 120 >>\nstream\n" + "d".repeat(120) + "\nendstream");
	put(9, 2 * 1024 * 1024 + 116 * 1024, "<< /Filler 2 >>");
	let xref = `xref\n0 10\n0000000000 65535 f \n`;
	for (let i = 1; i <= 9; i++) xref += `${String(offsets.get(i)!).padStart(10, "0")} 00000 n \n`;
	const xrefPrefix = xref;
	let xrefAt = totalLen - (xrefPrefix.length + `trailer\n<< /Size 10 /Root 1 0 R >>\nstartxref\n00000000\n%%EOF\n`.length);
	const xrefBytes = enc(`${xrefPrefix}trailer\n<< /Size 10 /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`);
	xrefAt = totalLen - xrefBytes.length;
	buf.set(enc(`${xrefPrefix}trailer\n<< /Size 10 /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`), xrefAt);

	const midReqs: [number, number][] = [];
	let midInFlight = 0;
	let maxMidInFlight = 0;
	await withMockFetch(
		async (_url, init) => {
			const parsed = parseRange(new Headers(init?.headers).get("Range"))!;
			const start = parsed[0];
			const end = Math.min(parsed[1], totalLen - 1);
			if (start >= 512 * 1024 && start < totalLen - 512 * 1024) {
				midReqs.push([start, end]);
				midInFlight++;
				if (midInFlight > maxMidInFlight) maxMidInFlight = midInFlight;
				await new Promise((r) => setTimeout(r, 10));
				midInFlight--;
			}
			return new Response(buf.subarray(start, end + 1), {
				status: 206,
				headers: { "Content-Range": `bytes ${start}-${end}/${totalLen}`, "Content-Length": String(end - start + 1) },
			});
		},
		async () => {
			const net = { requests: 0, firstByteAt: 0, bytes: 0 };
			const opened = await openUrl("https://example.test/coalesce.pdf", true, true, 0, new AbortController().signal, net, totalLen);
			assert.ok("seeds" in opened && opened.rangeXref);
			// All 3 runs (1 MiB /Contents[0], coalesced 2 MiB Page 1+2, and separate 2 MiB+112 KiB /Contents[1]) issued concurrently in one wave!
			assert.equal(maxMidInFlight, 3, `pageSpans and path.spans must be fetched in parallel, got maxMidInFlight=${maxMidInFlight} reqs=${JSON.stringify(midReqs)}`);
			const page2MBReqs = midReqs.filter(([s]) => s >= 2 * 1024 * 1024).sort((a, b) => a[0] - b[0]);
			assert.equal(page2MBReqs.length, 2, `32 KiB gap bridges while 72 KiB gap stays separate, got ${JSON.stringify(page2MBReqs)}`);
			assert.deepEqual(page2MBReqs[0], [2 * 1024 * 1024, 2 * 1024 * 1024 + 40 * 1024 - 1]);
			// Filler obj 9 sits on the exact 116 KiB boundary, so +512B endstream padding extends obj 8 into [112 KiB, 120 KiB).
			assert.deepEqual(page2MBReqs[1], [2 * 1024 * 1024 + 112 * 1024, 2 * 1024 * 1024 + 120 * 1024 - 1]);
			// Neighbor page dicts are cached in dictCache after ensure().
			assert.equal(opened.rangeXref!.dictCache.has(2 * 1024 * 1024), true, "Page 1 granule recorded in dictCache");
			assert.equal(opened.rangeXref!.dictCache.has(2 * 1024 * 1024 + 36 * 1024), true, "Page 2 granule recorded in dictCache");
		},
	);

	// Race-mode check: when pageSpans (~272 KiB across scattered 4 KiB pages) + path.spans (~256 KiB) together exceed
	// HEAVY_RESOURCE_BYTES (512 KiB) while path.spans alone is < 512 KiB, raceResourcePlan stops the slow FileStream immediately!
	const raceLen = 12 * 1024 * 1024;
	const raceBuf = new Uint8Array(raceLen);
	const rOffs = new Map<number, number>();
	const rPut = (num: number, off: number, body: string) => {
		rOffs.set(num, off);
		raceBuf.set(enc(`${num} 0 obj\n${body}\nendobj\n`), off);
	};
	raceBuf.set(enc("%PDF-1.7\n"), 0);
	const kidCount = 70;
	const targetRacePage = 68;
	const kidList = Array.from({ length: kidCount }, (_, i) => `${10 + i} 0 R`).join(" ");
	rPut(1, 200, "<< /Type /Catalog /Pages 2 0 R >>");
	rPut(2, 400, `<< /Type /Pages /Count ${kidCount} /Kids [${kidList}] >>`);
	rPut(3, 4096, "<< /Filler 0 >>");
	// Scatter 70 page dicts 64 KiB apart starting at 2 MiB -> target=68 requires 69 * 4 KiB = 276 KiB of pageSpans!
	for (let i = 0; i < kidCount; i++) {
		const extra = i === targetRacePage ? " /Contents 4 0 R" : "";
		rPut(10 + i, 2 * 1024 * 1024 + i * 64 * 1024, `<< /Type /Page /Parent 2 0 R${extra} >>`);
	}
	// Target page /Contents is 256 KiB (< 512 KiB alone, but 276 KiB + 256 KiB = 532 KiB >= 512 KiB!).
	rPut(4, 8 * 1024 * 1024, `<< /Length ${256 * 1024} >>\nstream\n`);
	rPut(5, 8 * 1024 * 1024 + 256 * 1024 + 64, "<< /Filler 1 >>");
	const rMax = 10 + kidCount - 1;
	let rXref = `xref\n0 ${rMax + 1}\n0000000000 65535 f \n`;
	for (let i = 1; i <= rMax; i++) {
		rXref += `${String(rOffs.get(i) ?? 0).padStart(10, "0")} 00000 ${rOffs.has(i) ? "n" : "f"} \n`;
	}
	let rXrefAt = raceLen - (rXref.length + `trailer\n<< /Size ${rMax + 1} /Root 1 0 R >>\nstartxref\n00000000\n%%EOF\n`.length);
	const rXrefBytes = enc(`${rXref}trailer\n<< /Size ${rMax + 1} /Root 1 0 R >>\nstartxref\n${rXrefAt}\n%%EOF\n`);
	rXrefAt = raceLen - rXrefBytes.length;
	raceBuf.set(enc(`${rXref}trailer\n<< /Size ${rMax + 1} /Root 1 0 R >>\nstartxref\n${rXrefAt}\n%%EOF\n`), rXrefAt);

	await withMockFetch(
		async (_url, init) => {
			const parsed = parseRange(new Headers(init?.headers).get("Range"))!;
			const start = parsed[0];
			const end = Math.min(parsed[1], raceLen - 1);
			if (start === 0 && parsed[1] === RACE_FILE_MAX - 1) {
				let sent = false;
				const body = new ReadableStream<Uint8Array>({
					async pull(ctrl) {
						if (!sent) {
							sent = true;
							ctrl.enqueue(raceBuf.subarray(0, 65536));
							return;
						}
						await new Promise((r) => setTimeout(r, 4000));
						ctrl.close();
					},
				});
				return new Response(body, {
					status: 206,
					headers: { "Content-Range": `bytes 0-${raceLen - 1}/${raceLen}`, "Content-Length": String(raceLen) },
				});
			}
			return new Response(raceBuf.subarray(start, end + 1), {
				status: 206,
				headers: { "Content-Range": `bytes ${start}-${end}/${raceLen}`, "Content-Length": String(end - start + 1) },
			});
		},
		async () => {
			const net = { requests: 0, firstByteAt: 0, bytes: 0 };
			const t0 = performance.now();
			const opened = await openUrl("https://example.test/race-pagespans.pdf", true, false, targetRacePage, new AbortController().signal, net);
			const elapsed = performance.now() - t0;
			assert.ok("seeds" in opened && opened.stream);
			assert.equal(opened.stream!.stopped, true, "combined pageSpans + path.spans >= 512 KiB must trigger stop-stream in raceResourcePlan");
			assert.ok(elapsed < 2000, `stop-stream must abort immediately instead of waiting on 4s stream timeout (took ${elapsed.toFixed(0)}ms)`);
		},
	);
});

test("openUrl avoids bogus spill-over RTTs for objects cached inside head, prefetches large linearized tail xref, and honors custom markKnownGranules cap", async () => {
	const enc = (s: string) => new TextEncoder().encode(s);

	// 1. >32 MiB non-linearized PDF with Catalog, Pages, Page 0..2, and Contents ALL inside [0, 64 KiB),
	//    placed near offset 50 KiB so naive `offset + 64 KiB` reads would spill past 64 KiB and trigger
	//    bogus extra Range requests for 65536..81920 and 81920..98304.
	const totalLen = 34 * 1024 * 1024;
	const buf = new Uint8Array(totalLen);
	buf.set(enc("%PDF-1.7\n"), 0);
	const offs = new Map<number, number>();
	const put = (num: number, at: number, body: string) => {
		offs.set(num, at);
		buf.set(enc(`${num} 0 obj\n${body}\nendobj\n`), at);
	};
	put(1, 50 * 1024, "<< /Type /Catalog /Pages 2 0 R >>");
	put(2, 52 * 1024, "<< /Type /Pages /Count 3 /Kids [3 0 R 4 0 R 5 0 R] >>");
	put(3, 54 * 1024, "<< /Type /Page /Parent 2 0 R /Contents 6 0 R >>");
	put(4, 56 * 1024, "<< /Type /Page /Parent 2 0 R >>");
	put(5, 58 * 1024, "<< /Type /Page /Parent 2 0 R >>");
	put(6, 60 * 1024, "<< /Length 12 >>\nstream\n0123456789ab\nendstream");
	put(7, 62 * 1024, "<< /Filler 1 >>");
	let xref = "xref\n0 8\n0000000000 65535 f \n";
	for (let i = 1; i <= 7; i++) xref += `${String(offs.get(i)!).padStart(10, "0")} 00000 n \n`;
	const xrefAt = totalLen - (xref.length + `trailer\n<< /Size 8 /Root 1 0 R >>\nstartxref\n${totalLen}\n%%EOF\n`.length);
	buf.set(enc(`${xref}trailer\n<< /Size 8 /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`), xrefAt);

	const calls: [number, number][] = [];
	await withMockFetch(
		async (_url, init) => {
			const parsed = parseRange(new Headers(init?.headers).get("Range"))!;
			const start = parsed[0];
			const end = Math.min(parsed[1], totalLen - 1);
			calls.push([start, end]);
			return new Response(buf.subarray(start, end + 1), {
				status: 206,
				headers: { "Content-Range": `bytes ${start}-${end}/${totalLen}`, "Content-Length": String(end - start + 1) },
			});
		},
		async () => {
			const net = { requests: 0, firstByteAt: 0, bytes: 0 };
			const opened = await openUrl("https://example.test/no-spill.pdf", true, true, 0, new AbortController().signal, net, totalLen);
			assert.ok("seeds" in opened);
			assert.equal(
				calls.length,
				2,
				`Catalog/Pages/Page0 already inside 0..64K must require only head+tail (2 requests, no spill-over RTTs), got ${JSON.stringify(calls)}`,
			);
		},
	);

	// 2. Linearized >32 MiB PDF whose main tail xref table starts 400 KiB before EOF (> TAIL_BYTES = 256 KiB):
	//    openUrl must fetch [startxref, tailStart] upfront so PDFium never sync-XHRs the xref table during open.
	const linLen = 34 * 1024 * 1024;
	const linBuf = new Uint8Array(linLen);
	const linHead = enc(`%PDF-1.7\n1 0 obj\n<< /Linearized 1 /L ${linLen} /O 4 /E 90000 /N 500 /T ${linLen - 400 * 1024} /H [512 1024] >>\nendobj\n`);
	linBuf.set(linHead, 0);
	const bigXrefStart = linLen - 400 * 1024;
	const linTail = enc(`startxref\n${bigXrefStart}\n%%EOF\n`);
	linBuf.set(linTail, linLen - linTail.length);

	const linCalls: [number, number][] = [];
	await withMockFetch(
		async (_url, init) => {
			const parsed = parseRange(new Headers(init?.headers).get("Range"))!;
			const start = parsed[0];
			const end = Math.min(parsed[1], linLen - 1);
			linCalls.push([start, end]);
			return new Response(linBuf.subarray(start, end + 1), {
				status: 206,
				headers: { "Content-Range": `bytes ${start}-${end}/${linLen}`, "Content-Length": String(end - start + 1) },
			});
		},
		async () => {
			const net = { requests: 0, firstByteAt: 0, bytes: 0 };
			const opened = await openUrl("https://example.test/lin-big-xref.pdf", true, true, 0, new AbortController().signal, net, linLen);
			assert.ok("seeds" in opened);
			assert.ok(
				linCalls.some(([s, e]) => s <= bigXrefStart && e >= linLen - 256 * 1024 - 1),
				`linearized open must prefetch [startxref, tailStart] for >256 KiB tail xref, got ${JSON.stringify(linCalls)}`,
			);
		},
	);

	// 3. markKnownGranules enforces custom worker cache cap (e.g. 768 granules = 12 MiB on 4-worker pool).
	const G = 16 * 1024;
	const known = new Set<number>();
	const pages = new Set<number>([0, 1]);
	(markKnownGranules as (k: Set<number>, s: number, b: number, l: number, p?: Set<number>, max?: number) => void)(known, 0, 770 * G, 1000 * G, pages, 768);
	assert.equal(known.size, 768, "markKnownGranules must evict at custom knownMax");
	assert.equal(known.has(0), false, "oldest granule evicted past 768 cap");
	assert.equal(pages.size, 0, "eviction clears cached page-residency flags");
});

test("openUrl and loadRangeXref shift xref and page-path offsets when leading bytes precede %PDF-", async () => {
	const enc = (s: string) => new TextEncoder().encode(s);
	const buildPrefixedPdf = (prefixLen: number) => {
		const parts: Uint8Array[] = [];
		const relOffsets = new Map<number, number>();
		let cur = 0;
		const push = (b: Uint8Array) => {
			parts.push(b);
			cur += b.length;
		};
		const addObj = (num: number, body: Uint8Array | string) => {
			relOffsets.set(num, cur);
			push(enc(`${num} 0 obj\n`));
			push(typeof body === "string" ? enc(body) : body);
			push(enc("\nendobj\n"));
		};
		push(enc("%PDF-1.4\n"));
		addObj(1, "<< /Type /Catalog /Pages 2 0 R >>");
		addObj(2, "<< /Type /Pages /Count 2 /Kids [3 0 R 6 0 R] >>");
		addObj(3, "<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>");
		addObj(4, "<< /Length 4 >>\nstream\ntest\nendstream");
		// Push Page 2 past the initial 64 KiB head seed so prefetchPageFromXref must read its shifted offset.
		const filler = new Uint8Array(128 * 1024).fill(0x41);
		addObj(5, new Uint8Array([...enc(`<< /Length ${filler.length} >>\nstream\n`), ...filler, ...enc("\nendstream")]));
		addObj(6, "<< /Type /Page /Parent 2 0 R /Contents 7 0 R >>");
		addObj(7, "<< /Length 4 >>\nstream\npg02\nendstream");
		// Push the tail xref past Page 2 so Page 2 sits outside both the 64 KiB head seed and 64 KiB tail seed.
		const fillerTail = new Uint8Array(96 * 1024).fill(0x42);
		addObj(8, new Uint8Array([...enc(`<< /Length ${fillerTail.length} >>\nstream\n`), ...fillerTail, ...enc("\nendstream")]));
		const relXrefAt = cur;
		const maxObj = Math.max(...relOffsets.keys());
		let xrefStr = `xref\n0 ${maxObj + 1}\n0000000000 65535 f \n`;
		for (let i = 1; i <= maxObj; i++) {
			xrefStr += `${String(relOffsets.get(i) ?? 0).padStart(10, "0")} 00000 ${relOffsets.has(i) ? "n" : "f"} \n`;
		}
		xrefStr += `trailer\n<< /Size ${maxObj + 1} /Root 1 0 R >>\nstartxref\n${relXrefAt}\n%%EOF\n`;
		push(enc(xrefStr));
		const prefix = new Uint8Array(prefixLen).fill(0x23);
		const out = new Uint8Array(prefixLen + cur);
		out.set(prefix, 0);
		let at = prefixLen;
		for (const p of parts) {
			out.set(p, at);
			at += p.length;
		}
		return { bytes: out, relOffsets, relXrefAt };
	};

	for (const prefixLen of [128, 2048]) {
		const { bytes, relOffsets, relXrefAt } = buildPrefixedPdf(prefixLen);
		const tailStart = Math.floor(Math.max(0, bytes.length - 65536) / 16384) * 16384;
		await withMockFetch(
			async (_url, init) => {
				const [s, e] = parseRange(new Headers(init?.headers).get("Range"))!;
				const end = Math.min(e, bytes.length - 1);
				return new Response(bytes.subarray(s, end + 1), {
					status: 206,
					headers: { "Content-Range": `bytes ${s}-${end}/${bytes.length}`, "Content-Length": String(end - s + 1) },
				});
			},
			async () => {
				const loaded = await loadRangeXref(
					`https://example.test/prefixed-${prefixLen}.pdf`,
					bytes.length,
					tailStart,
					[
						[0, bytes.subarray(0, 65536)],
						[tailStart, bytes.subarray(tailStart)],
					],
					{ requests: 0, firstByteAt: 0, bytes: 0 },
					new AbortController().signal,
				);
				assert.ok(loaded?.rangeXref, `loadRangeXref must parse PDF with ${prefixLen}-byte header prefix`);
				const xr = loaded.rangeXref;
				assert.equal(xr.startxref, relXrefAt + prefixLen);
				assert.equal(xr.xref.offsets.get(6), relOffsets.get(6)! + prefixLen);
				const jump = await prefetchPageFromXref(
					xr,
					`https://example.test/prefixed-${prefixLen}.pdf`,
					1,
					{ requests: 0, firstByteAt: 0, bytes: 0 },
					new AbortController().signal,
				);
				assert.equal(jump.complete, true);
				const p2Off = relOffsets.get(6)! + prefixLen;
				assert.ok(
					jump.runs.some(([s, b]) => s <= p2Off && s + b.length > p2Off),
					`prefetchPageFromXref must return shifted Page 2 run for ${prefixLen}-byte prefix`,
				);
			},
		);
	}

	// Prefixed PDF whose xref table already stores file-relative (absolute) offsets must keep working like main.
	const absPrefix = 128;
	const absParts: Uint8Array[] = [new Uint8Array(absPrefix).fill(0x23)];
	const absOffsets = new Map<number, number>();
	let absCur = absPrefix;
	const absPush = (b: Uint8Array) => {
		absParts.push(b);
		absCur += b.length;
	};
	const absAdd = (num: number, body: Uint8Array | string) => {
		absOffsets.set(num, absCur);
		absPush(enc(`${num} 0 obj\n`));
		absPush(typeof body === "string" ? enc(body) : body);
		absPush(enc("\nendobj\n"));
	};
	absPush(enc("%PDF-1.4\n"));
	absAdd(1, "<< /Type /Catalog /Pages 2 0 R >>");
	absAdd(2, "<< /Type /Pages /Count 2 /Kids [3 0 R 6 0 R] >>");
	absAdd(3, "<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>");
	absAdd(4, "<< /Length 4 >>\nstream\ntest\nendstream");
	const absMid = new Uint8Array(128 * 1024).fill(0x41);
	absAdd(5, new Uint8Array([...enc(`<< /Length ${absMid.length} >>\nstream\n`), ...absMid, ...enc("\nendstream")]));
	absAdd(6, "<< /Type /Page /Parent 2 0 R /Contents 7 0 R >>");
	absAdd(7, "<< /Length 4 >>\nstream\npg02\nendstream");
	const absEnd = new Uint8Array(96 * 1024).fill(0x42);
	absAdd(8, new Uint8Array([...enc(`<< /Length ${absEnd.length} >>\nstream\n`), ...absEnd, ...enc("\nendstream")]));
	const absXrefAt = absCur;
	let absXrefStr = "xref\n0 9\n0000000000 65535 f \n";
	for (let i = 1; i <= 8; i++) absXrefStr += `${String(absOffsets.get(i) ?? 0).padStart(10, "0")} 00000 ${absOffsets.has(i) ? "n" : "f"} \n`;
	absXrefStr += `trailer\n<< /Size 9 /Root 1 0 R >>\nstartxref\n${absXrefAt}\n%%EOF\n`;
	absPush(enc(absXrefStr));
	const absBytes = new Uint8Array(absCur);
	let absAt = 0;
	for (const p of absParts) {
		absBytes.set(p, absAt);
		absAt += p.length;
	}
	const absTailStart = Math.floor(Math.max(0, absBytes.length - 65536) / 16384) * 16384;
	await withMockFetch(
		async (_url, init) => {
			const [s, e] = parseRange(new Headers(init?.headers).get("Range"))!;
			const end = Math.min(e, absBytes.length - 1);
			return new Response(absBytes.subarray(s, end + 1), {
				status: 206,
				headers: { "Content-Range": `bytes ${s}-${end}/${absBytes.length}`, "Content-Length": String(end - s + 1) },
			});
		},
		async () => {
			const loaded = await loadRangeXref(
				"https://example.test/prefixed-abs.pdf",
				absBytes.length,
				absTailStart,
				[
					[0, absBytes.subarray(0, 65536)],
					[absTailStart, absBytes.subarray(absTailStart)],
				],
				{ requests: 0, firstByteAt: 0, bytes: 0 },
				new AbortController().signal,
			);
			assert.ok(loaded?.rangeXref, "prefixed PDF with file-relative xrefs must fall back to shift=0 cleanly");
			assert.equal(loaded.rangeXref.startxref, absXrefAt);
			assert.equal(loaded.rangeXref.xref.offsets.get(6), absOffsets.get(6));
		},
	);

	// 1-byte prefix (`\n` before `%PDF-1.5`) with file-relative offsets and a 2-digit XRef stream (`15 0 obj`):
	// `rawStartxref + 1` points at `5 0 obj` mid-token and must be rejected so shift=0 wins with exact offsets.
	const oneParts: Uint8Array[] = [enc("\n%PDF-1.5\n")];
	let oneCur = oneParts[0]!.length;
	const oneAdd = (s: string) => {
		const b = enc(s);
		oneParts.push(b);
		oneCur += b.length;
	};
	const oneObj1At = oneCur;
	oneAdd("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");
	const oneObj2At = oneCur;
	oneAdd("2 0 obj\n<< /Type /Pages /Count 1 /Kids [3 0 R] >>\nendobj\n");
	const oneObj3At = oneCur;
	oneAdd("3 0 obj\n<< /Type /Page /Parent 2 0 R >>\nendobj\n");
	const oneXrefAt = oneCur;
	const oneRow = (t: number, f1: number, f2: number) => [t, (f1 >> 16) & 0xff, (f1 >> 8) & 0xff, f1 & 0xff, f2];
	const oneRawEntries = new Uint8Array([
		...oneRow(0, 0, 255),
		...oneRow(1, oneObj1At, 0),
		...oneRow(1, oneObj2At, 0),
		...oneRow(1, oneObj3At, 0),
		...Array.from({ length: 11 }, () => oneRow(0, 0, 0)).flat(),
		...oneRow(1, oneXrefAt, 0),
	]);
	oneAdd(`15 0 obj\n<< /Type /XRef /Size 16 /W [1 3 1] /Root 1 0 R /Length ${oneRawEntries.length} >>\nstream\n`);
	oneParts.push(oneRawEntries);
	oneCur += oneRawEntries.length;
	oneAdd(`\nendstream\nendobj\nstartxref\n${oneXrefAt}\n%%EOF\n`);
	const oneBytes = new Uint8Array(oneCur);
	let oneAt = 0;
	for (const p of oneParts) {
		oneBytes.set(p, oneAt);
		oneAt += p.length;
	}
	await withMockFetch(
		async () => new Response(null, { status: 500 }),
		async () => {
			const loaded = await loadRangeXref(
				"https://example.test/one-byte-prefix-abs-xrefstm.pdf",
				oneBytes.length,
				0,
				[[0, oneBytes]],
				{ requests: 0, firstByteAt: 0, bytes: 0 },
				new AbortController().signal,
			);
			assert.ok(loaded?.rangeXref, "1-byte prefixed file-relative /Type /XRef stream must fall back to shift=0");
			assert.equal(loaded.rangeXref.startxref, oneXrefAt, "must not accept mid-token `5 0 obj` at X+1");
			assert.equal(loaded.rangeXref.xref.offsets.get(1), oneObj1At);
			assert.equal(loaded.rangeXref.xref.offsets.get(3), oneObj3At);
		},
	);

	// Unprefixed PDF (shift=0) whose XRef stream immediately follows `endobj` with no separator keeps parsing.
	const tightParts: Uint8Array[] = [enc("%PDF-1.5\n")];
	let tightCur = tightParts[0]!.length;
	const tightAdd = (s: string) => {
		const b = enc(s);
		tightParts.push(b);
		tightCur += b.length;
	};
	const tightObj1At = tightCur;
	tightAdd("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj");
	const tightXrefAt = tightCur;
	const tightEntries = new Uint8Array([...oneRow(0, 0, 255), ...oneRow(1, tightObj1At, 0), ...oneRow(1, tightXrefAt, 0)]);
	tightAdd(`2 0 obj\n<< /Type /XRef /Size 3 /W [1 3 1] /Root 1 0 R /Length ${tightEntries.length} >>\nstream\n`);
	tightParts.push(tightEntries);
	tightCur += tightEntries.length;
	tightAdd(`\nendstream\nendobj\nstartxref\n${tightXrefAt}\n%%EOF\n`);
	const tightBytes = new Uint8Array(tightCur);
	let tightAt = 0;
	for (const p of tightParts) {
		tightBytes.set(p, tightAt);
		tightAt += p.length;
	}
	await withMockFetch(
		async () => new Response(null, { status: 500 }),
		async () => {
			const loaded = await loadRangeXref(
				"https://example.test/tight-unprefixed-xrefstm.pdf",
				tightBytes.length,
				0,
				[[0, tightBytes]],
				{ requests: 0, firstByteAt: 0, bytes: 0 },
				new AbortController().signal,
			);
			assert.ok(loaded?.rangeXref, "unprefixed PDF with `endobj2 0 obj` must still parse under shift=0");
			assert.equal(loaded.rangeXref.startxref, tightXrefAt);
		},
	);
});

test("openUrl and prefetchPageFromXref fetch the /SMask and /Mask streams of images inside a many-XObject Form before PDFium draws the page", async () => {
	// Page 1 and page 2 each draw a Form XObject wrapping 12 images (more than the nested header-probe limit),
	// like an arXiv-stamped page. Every image has a soft mask stored far from the images, as pdfTeX writes them.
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
	const stream = (dict: string, size: number) => new Uint8Array([...enc(`<< ${dict} /Length ${size} >>\nstream\n`), ...new Uint8Array(size), ...enc("\nendstream")]);
	const images = (first: number, masks: number, n: number, mask = (i: number) => `/SMask ${masks + i} 0 R`) => {
		for (let i = 0; i < n; i++) addObj(first + i, stream(`/Type /XObject /Subtype /Image /Width 8 /Height 8 ${mask(i)}`, 40 * 1024));
	};
	const refs = (first: number, n: number) => Array.from({ length: n }, (_, i) => `/I${i} ${first + i} 0 R`).join(" ");
	push(enc("%PDF-1.7\n"));
	addObj(1, "<< /Type /Catalog /Pages 2 0 R >>");
	addObj(2, "<< /Type /Pages /Count 2 /Kids [3 0 R 8 0 R] >>");
	addObj(3, "<< /Type /Page /Parent 2 0 R /Contents 4 0 R /Resources << /XObject << /Im1 6 0 R >> >> >>");
	addObj(4, "<< /Length 8 >>\nstream\n/Im1 Do\n\nendstream");
	addObj(6, `<< /Type /XObject /Subtype /Form /Resources << /XObject << ${refs(100, 12)} >> >> /Length 4 >>\nstream\nabcd\nendstream`);
	addObj(8, "<< /Type /Page /Parent 2 0 R /Contents 9 0 R /Resources << /XObject << /Im1 10 0 R >> >> >>");
	addObj(9, "<< /Length 8 >>\nstream\n/Im1 Do\n\nendstream");
	addObj(10, `<< /Type /XObject /Subtype /Form /Resources << /XObject << ${refs(300, 12)} >> >> /Length 4 >>\nstream\nabcd\nendstream`);
	addObj(50, stream("", 2 * 1024 * 1024));
	// Image 11 of page 1 uses a stencil /Mask; image 10 shares image 9's soft mask.
	images(100, 200, 12, (i) => (i === 11 ? "/Mask 211 0 R" : `/SMask ${200 + Math.min(i, 9)} 0 R`));
	addObj(51, stream("", 3 * 1024 * 1024));
	images(300, 400, 12);
	addObj(52, stream("", RACE_FILE_MAX));
	for (let i = 0; i < 12; i++) addObj(200 + i, stream("/Type /XObject /Subtype /Image /Width 8 /Height 8 /ColorSpace /DeviceGray", 8 * 1024));
	addObj(54, stream("", 1024 * 1024));
	for (let i = 0; i < 12; i++) addObj(400 + i, stream("/Type /XObject /Subtype /Image /Width 8 /Height 8 /ColorSpace /DeviceGray", 8 * 1024));
	addObj(53, stream("", 2 * 1024 * 1024));
	const xrefAt = cur;
	const maxObj = Math.max(...offsets.keys());
	let xrefStr = `xref\n0 ${maxObj + 1}\n0000000000 65535 f \n`;
	for (let i = 1; i <= maxObj; i++) xrefStr += `${String(offsets.get(i) ?? 0).padStart(10, "0")} 00000 ${offsets.has(i) ? "n" : "f"} \n`;
	xrefStr += `trailer\n<< /Size ${maxObj + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
	push(enc(xrefStr));
	const pdfBytes = new Uint8Array(cur);
	let off = 0;
	for (const p of parts) {
		pdfBytes.set(p, off);
		off += p.length;
	}
	assert.ok(pdfBytes.length > RACE_FILE_MAX);
	const covered = (blocks: [number, Uint8Array][], num: number) => {
		const start = offsets.get(num)!;
		for (let g = Math.floor(start / RANGE_GRANULE) * RANGE_GRANULE; g < start + 8 * 1024; g += RANGE_GRANULE) if (!blocks.some(([s, b]) => s <= g && s + b.length >= Math.min(pdfBytes.length, g + RANGE_GRANULE))) return false;
		return true;
	};
	const requests: [number, number][] = [];
	await withMockFetch(
		async (_url, init) => {
			const [start, last] = parseRange(new Headers(init?.headers).get("Range"))!;
			const end = Math.min(last, pdfBytes.length - 1);
			requests.push([start, end]);
			return new Response(pdfBytes.subarray(start, end + 1), {
				status: 206,
				headers: { "Content-Range": `bytes ${start}-${end}/${pdfBytes.length}`, "Content-Length": String(end - start + 1) },
			});
		},
		async () => {
			const opened = await openUrl("https://example.test/masks.pdf", true, true, 0, new AbortController().signal, { requests: 0, firstByteAt: 0, bytes: 0 }, pdfBytes.length);
			assert.ok("seeds" in opened && opened.rangeXref);
			for (const num of [100, 111]) assert.ok(covered(opened.seeds, num), `image ${num} seeded`);
			for (let i = 0; i < 12; i++) assert.ok(covered(opened.seeds, 200 + i), `mask ${200 + i} seeded before the workers open`);
			const maskStart = offsets.get(200)!;
			assert.equal(requests.filter(([s, e]) => e >= maskStart && s < offsets.get(212 - 1)! + 8192).length, 1, `the 12 contiguous masks arrive in one request: ${JSON.stringify(requests)}`);
			for (let i = 0; i < 12; i++) assert.ok(!covered(opened.seeds, 400 + i), "page 2's masks are not fetched for page 1");

			// A jump to page 2 fetches its images' masks too.
			const xr = opened.rangeXref!;
			for (const [s, b] of opened.seeds) markKnownGranules(xr.known, s, b.length, xr.length, xr.pages);
			const jump = await prefetchPageFromXref(xr, "https://example.test/masks.pdf", 1, { requests: 0, firstByteAt: 0, bytes: 0 }, new AbortController().signal);
			assert.equal(jump.complete, true);
			for (let i = 0; i < 12; i++) assert.ok(covered(jump.runs, 400 + i), `page 2 mask ${400 + i} returned by the jump prefetch`);
		},
	);
});

test("prefetchPageFromXref includes a mask in a bridged <=32 KiB gap without extra network fetches", async () => {
	// Place a trailing sibling page dict (missingDicts) at 16 KiB-aligned G, Page 2's /SMask at
	// G + 16 KiB, and Page 2's Image XObject (missingRes) at G + 32 KiB. `store.ensure(toFetch)`
	// bridges the 16 KiB gap in one Range request without touching G + 16 KiB, so imageMasks must
	// check known/touched rather than store.hasSpan() or jump.runs will omit the already-fetched mask.
	const enc = (s: string) => new TextEncoder().encode(s);
	const parts: Uint8Array[] = [];
	const offsets = new Map<number, number>();
	let cur = 0;
	const push = (b: Uint8Array) => {
		parts.push(b);
		cur += b.length;
	};
	const padTo = (target: number) => {
		if (target > cur) push(new Uint8Array(target - cur).fill(0x20));
	};
	const addObj = (num: number, body: Uint8Array | string) => {
		offsets.set(num, cur);
		push(enc(`${num} 0 obj\n`));
		push(typeof body === "string" ? enc(body) : body);
		push(enc("\nendobj\n"));
	};
	const stream = (dict: string, size: number) =>
		new Uint8Array([...enc(`<< ${dict} /Length ${size} >>\nstream\n`), ...new Uint8Array(size), ...enc("\nendstream")]);

	push(enc("%PDF-1.7\n"));
	addObj(1, "<< /Type /Catalog /Pages 2 0 R >>");
	addObj(2, "<< /Type /Pages /Count 4 /Kids [3 0 R 8 0 R 30 0 R 31 0 R] >>");
	addObj(3, "<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>");
	addObj(4, stream("", 64));
	addObj(30, "<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>");
	// Put a 2 MiB spacer so Page 2's objects live strictly outside the initial head/tail seeds.
	addObj(50, stream("", 2 * 1024 * 1024));
	addObj(8, "<< /Type /Page /Parent 2 0 R /Contents 9 0 R /Resources << /XObject << /Im1 10 0 R >> >> >>");
	addObj(9, "<< /Length 8 >>\nstream\n/Im1 Do\n\nendstream");
	// Wrap 10 images (> MAX_FORM_PROBES_NESTED = 8) so Mask 200 is discovered by imageMasks(), not pagePathResources().
	const xrefs = Array.from({ length: 10 }, (_, i) => `/I${i} ${100 + i} 0 R`).join(" ");
	addObj(10, `<< /Type /XObject /Subtype /Form /Resources << /XObject << ${xrefs} >> >> /Length 4 >>\nstream\nabcd\nendstream`);
	// Separate obj 10 from G with a real xref object (>64 KiB) so sortedBounds bounds obj 10 tightly and path.spans does not bridge into G.
	addObj(51, stream("", 128 * 1024));
	const G = Math.ceil(cur / 16384) * 16384;
	padTo(G);
	// G + 0 KiB: Page 4 dict (index 3 = target+2 on jump to page 1; in missingDicts, not seeded on page 0 open).
	addObj(31, "<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>");
	// G + 16 KiB: Mask 200 sitting strictly in the 16 KiB gap between missingDicts (G) and missingRes (G + 32 KiB).
	padTo(G + 16384);
	addObj(200, stream("/Type /XObject /Subtype /Image /Width 8 /Height 8 /ColorSpace /DeviceGray", 4 * 1024));
	// G + 32 KiB: Page 2's 10 Image XObjects (in missingRes); put /SMask 200 0 R on image 109 (index 9 >= MAX_FORM_PROBES_NESTED)
	// so Mask 200 is discovered by imageMasks() after store.ensure(toFetch), not by pagePathResources().
	padTo(G + 32768);
	for (let i = 0; i < 9; i++) addObj(100 + i, stream("/Type /XObject /Subtype /Image /Width 8 /Height 8", 4 * 1024));
	addObj(109, stream("/Type /XObject /Subtype /Image /Width 8 /Height 8 /SMask 200 0 R", 20 * 1024));
	// Large spacer so total size > RACE_FILE_MAX (32 MiB).
	addObj(52, stream("", RACE_FILE_MAX));
	const xrefAt = cur;
	const maxObj = Math.max(...offsets.keys());
	let xrefStr = `xref\n0 ${maxObj + 1}\n0000000000 65535 f \n`;
	for (let i = 1; i <= maxObj; i++) xrefStr += `${String(offsets.get(i) ?? 0).padStart(10, "0")} 00000 ${offsets.has(i) ? "n" : "f"} \n`;
	xrefStr += `trailer\n<< /Size ${maxObj + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
	push(enc(xrefStr));
	const pdfBytes = new Uint8Array(cur);
	let off = 0;
	for (const p of parts) {
		pdfBytes.set(p, off);
		off += p.length;
	}
	const maskGranule = Math.floor(offsets.get(200)! / 16384) * 16384;
	assert.equal(maskGranule, G + 16384);

	const requests: [number, number][] = [];
	await withMockFetch(
		async (_url, init) => {
			const [start, last] = parseRange(new Headers(init?.headers).get("Range"))!;
			const end = Math.min(last, pdfBytes.length - 1);
			requests.push([start, end]);
			return new Response(pdfBytes.subarray(start, end + 1), {
				status: 206,
				headers: { "Content-Range": `bytes ${start}-${end}/${pdfBytes.length}`, "Content-Length": String(end - start + 1) },
			});
		},
		async () => {
			const opened = await openUrl("https://example.test/bridged-mask.pdf", true, true, 0, new AbortController().signal, { requests: 0, firstByteAt: 0, bytes: 0 }, pdfBytes.length);
			assert.ok("seeds" in opened && opened.rangeXref);
			const xr = opened.rangeXref!;
			for (const [s, b] of opened.seeds) markKnownGranules(xr.known, s, b.length, xr.length, xr.pages);
			assert.equal(xr.known.has(maskGranule), false, "mask granule must not be known before jumping to page 2");

			const reqsBeforeJump = requests.length;
			const jump = await prefetchPageFromXref(xr, "https://example.test/bridged-mask.pdf", 1, { requests: 0, firstByteAt: 0, bytes: 0 }, new AbortController().signal);
			assert.equal(jump.complete, true);
			const coversMask = jump.runs.some(([s, b]) => s <= maskGranule && s + b.length >= maskGranule + 16384);
			assert.equal(coversMask, true, "mask granule bridged by store.ensure(toFetch) must still be returned in jump.runs");
			const maskReqs = requests.slice(reqsBeforeJump).filter(([s, e]) => s <= maskGranule && e >= maskGranule);
			assert.equal(maskReqs.length, 1, `bridged mask granule must be fetched once with its neighbors, not re-fetched: ${JSON.stringify(maskReqs)}`);
		},
	);
});

test("supportsRangeCredentials disables range mode only for same-origin omit", () => {
	assert.equal(supportsRangeCredentials("https://nature.com/paper.pdf", "include", "https://nature.com"), true);
	assert.equal(supportsRangeCredentials("https://nature.com/paper.pdf", "same-origin", "https://nature.com"), true);
	assert.equal(supportsRangeCredentials("https://nature.com/paper.pdf", "omit", "chrome-extension://abc"), true);
	assert.equal(supportsRangeCredentials("https://nature.com/paper.pdf", "omit", "https://nature.com"), false);
	assert.equal(supportsRangeCredentials("https://nature.com/paper.pdf", "omit", "null"), true);
});

test("openUrl falls back to whole download with credentials='omit' on same-origin URLs", async () => {
	const seen: { range: string | null; credentials: RequestCredentials | undefined }[] = [];
	const payload = new TextEncoder().encode("%PDF-1.4\n%%EOF\n");
	await withMockFetch(
		async (_url, init) => {
			seen.push({ range: new Headers(init?.headers).get("Range"), credentials: init?.credentials });
			return new Response(payload, { status: 200 });
		},
		async () => {
			const opened = await openUrl(
				"https://app.example/doc.pdf",
				true,
				true,
				0,
				new AbortController().signal,
				{ requests: 0, firstByteAt: 0, bytes: 0 },
				undefined,
				"omit",
				"https://app.example",
			);
			assert.ok("blob" in opened);
			assert.equal(opened.mode, "download");
			assert.deepEqual(seen, [{ range: null, credentials: "omit" }]);
		},
	);
});

test("openUrl still allows range mode for cross-origin credentials='omit'", async () => {
	const seen: { range: string | null; credentials: RequestCredentials | undefined }[] = [];
	await withMockFetch(
		async (_url, init) => {
			const range = new Headers(init?.headers).get("Range");
			seen.push({ range, credentials: init?.credentials });
			const parsed = parseRange(range);
			assert.ok(parsed);
			return makeRangeResponse(parsed[0], parsed[1], BIG_SIZE);
		},
		async () => {
			const opened = await openUrl(
				"https://cdn.example/doc.pdf",
				true,
				true,
				0,
				new AbortController().signal,
				{ requests: 0, firstByteAt: 0, bytes: 0 },
				BIG_SIZE,
				"omit",
				"https://app.example",
			);
			assert.ok("length" in opened);
			assert.equal(opened.length, BIG_SIZE);
			assert.ok(seen.every((r) => r.credentials === "omit" && r.range !== null));
		},
	);
});

test("supportsRangeProtocol enables ranges only for http and https", () => {
	assert.equal(supportsRangeProtocol("https://arxiv.org/pdf/2401.00001.pdf"), true);
	assert.equal(supportsRangeProtocol("http://127.0.0.1:8080/a.pdf"), true);
	assert.equal(supportsRangeProtocol("file:///Users/test/paper.pdf"), false);
	assert.equal(supportsRangeProtocol("blob:chrome-extension://abc/123"), false);
	assert.equal(supportsRangeProtocol("data:application/pdf;base64,JVBERi0="), false);
});

test("openUrl forwards credentials='include' across range probe, HEAD, SeedBlocks, and full download", async () => {
	const seen: { method: string; range: string | null; credentials: RequestCredentials | undefined }[] = [];
	const payload = new Uint8Array(64 * 1024);
	payload.set(new TextEncoder().encode("%PDF-1.7\n"));
	await withMockFetch(
		async (_url, init) => {
			const method = init?.method ?? "GET";
			const range = new Headers(init?.headers).get("Range");
			seen.push({ method, range, credentials: init?.credentials });
			if (method === "HEAD") {
				return new Response(null, { status: 200, headers: { "Content-Length": String(payload.length) } });
			}
			if (range) {
				return new Response(payload, { status: 206, headers: { "Content-Length": String(payload.length) } });
			}
			return new Response(payload, { status: 200, headers: { "Content-Length": String(payload.length) } });
		},
		async () => {
			const opened = await openUrl(
				"https://publisher.example/article.pdf",
				true,
				true,
				0,
				new AbortController().signal,
				{ requests: 0, firstByteAt: 0, bytes: 0 },
				undefined,
				"include",
			);
			assert.ok("blob" in opened || "seeds" in opened);
			assert.ok(seen.length > 0);
			for (const req of seen) {
				assert.equal(req.credentials, "include", `expected include on ${req.method} (range=${req.range})`);
			}
		},
	);
});

test("openUrl skips range probing for file:// URLs even when range=true", async () => {
	const rangesSeen: (string | null)[] = [];
	const payload = new TextEncoder().encode("%PDF-1.4\n%%EOF\n");
	await withMockFetch(
		async (_url, init) => {
			rangesSeen.push(new Headers(init?.headers).get("Range"));
			return new Response(payload, { status: 200 });
		},
		async () => {
			const opened = await openUrl(
				"file:///Users/test/local.pdf",
				true,
				true,
				0,
				new AbortController().signal,
				{ requests: 0, firstByteAt: 0, bytes: 0 },
				undefined,
				"include",
			);
			assert.ok("blob" in opened);
			assert.equal(opened.mode, "download");
			assert.deepEqual(rangesSeen, [null]);
		},
	);
});

test("downloadPdf attaches HTTP status code to EngineError on non-OK responses", async () => {
	await withMockFetch(
		async () => new Response("Forbidden", { status: 403 }),
		async () => {
			await assert.rejects(
				() => downloadPdf("https://paywall.example/paper.pdf", { credentials: "include" }),
				(err: unknown) => {
					assert.ok(err instanceof EngineError);
					assert.equal(err.code, "fetch");
					assert.equal(err.phase, "document-load");
					assert.equal(err.status, 403);
					return true;
				},
			);
		},
	);
});

test("openUrl fires speculative tail at t=0 alongside probe for known mid-size PDFs and reuses it without duplicate fetch", async () => {
	const midSize = 6 * 1024 * 1024;
	const tailStart = Math.floor((midSize - 256 * 1024) / (16 * 1024)) * (16 * 1024);
	const expectedTailRange = `bytes=${tailStart}-${midSize - 1}`;
	let probeResolved = false;
	let tailStartedBeforeProbeResolved = false;
	let releaseProbe!: () => void;
	const probeGate = new Promise<void>((r) => {
		releaseProbe = r;
	});
	const probeTimeout = setTimeout(releaseProbe, 100);
	const calls: { range: string | null }[] = [];

	await withMockFetch(
		async (_url, init) => {
			const range = new Headers(init?.headers).get("Range");
			calls.push({ range });
			if (range === `bytes=0-${RACE_FILE_MAX - 1}`) {
				await probeGate;
				clearTimeout(probeTimeout);
				probeResolved = true;
				const headChunk = new Uint8Array(HEAD_BYTES);
				headChunk.set(new TextEncoder().encode("%PDF-1.7\n"), 0);
				const stream = new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(headChunk);
					},
				});
				return new Response(stream, {
					status: 206,
					headers: {
						"Content-Length": String(midSize),
						"Content-Range": `bytes 0-${midSize - 1}/${midSize}`,
					},
				});
			}
			if (range === expectedTailRange) {
				if (!probeResolved) tailStartedBeforeProbeResolved = true;
				releaseProbe();
				return makeRangeResponse(tailStart, midSize - 1, midSize);
			}
			const parsed = parseRange(range);
			assert.ok(parsed, `unexpected non-range call: ${range}`);
			return makeRangeResponse(parsed[0], parsed[1], midSize);
		},
		async () => {
			const ac = new AbortController();
			const net = { requests: 0, firstByteAt: 0, bytes: 0 };
			const opened = await openUrl("https://example.test/mid.pdf", true, true, 0, ac.signal, net, midSize);
			ac.abort();
			assert.ok("length" in opened, "opened via ranges");
			assert.equal(opened.length, midSize);
			assert.equal(tailStartedBeforeProbeResolved, true, "speculative tail must fire at t=0 before probe headers arrive");
			const tailCalls = calls.filter((c) => c.range === expectedTailRange);
			assert.equal(tailCalls.length, 1, "speculative tail must be reused without issuing a duplicate tail request");
		},
	);
});

test("openUrl aborts stale speculative tail and falls back cleanly when actual Content-Range length disagrees with fileSize", async () => {
	const hintSize = 6 * 1024 * 1024;
	const actualSize = 7 * 1024 * 1024;
	const staleTailStart = Math.floor((hintSize - 256 * 1024) / (16 * 1024)) * (16 * 1024);
	const actualTailStart = Math.floor((actualSize - 256 * 1024) / (16 * 1024)) * (16 * 1024);
	let staleTailAborted = false;
	const rangesSeen: (string | null)[] = [];
	await withMockFetch(
		async (_url, init) => {
			const range = new Headers(init?.headers).get("Range");
			rangesSeen.push(range);
			if (range === `bytes=${staleTailStart}-${hintSize - 1}`) {
				return new Promise<Response>((_res, rej) => {
					init?.signal?.addEventListener("abort", () => {
						staleTailAborted = true;
						rej(new DOMException("Aborted", "AbortError"));
					});
				});
			}
			if (range === `bytes=0-${RACE_FILE_MAX - 1}`) {
				const headChunk = new Uint8Array(HEAD_BYTES);
				headChunk.set(new TextEncoder().encode("%PDF-1.7\n"), 0);
				const stream = new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(headChunk);
					},
				});
				return new Response(stream, {
					status: 206,
					headers: {
						"Content-Length": String(actualSize),
						"Content-Range": `bytes 0-${actualSize - 1}/${actualSize}`,
					},
				});
			}
			const parsed = parseRange(range);
			assert.ok(parsed);
			return makeRangeResponse(parsed[0], parsed[1], actualSize);
		},
		async () => {
			const ac = new AbortController();
			const net = { requests: 0, firstByteAt: 0, bytes: 0 };
			const opened = await openUrl("https://example.test/grew-mid.pdf", true, true, 0, ac.signal, net, hintSize);
			ac.abort();
			assert.ok("length" in opened);
			assert.equal(opened.length, actualSize);
			assert.equal(staleTailAborted, true, "stale speculative tail must be aborted when Content-Range disagrees");
			assert.ok(rangesSeen.includes(`bytes=${actualTailStart}-${actualSize - 1}`), "must fetch authoritative tail at actualSize");
		},
	);
});

test("openUrl aborts speculative tail when server returns 200 full-body", async () => {
	const midSize = 3 * 1024 * 1024;
	const tailStart = Math.floor((midSize - 256 * 1024) / (16 * 1024)) * (16 * 1024);
	let tailAborted = false;
	await withMockFetch(
		async (_url, init) => {
			const range = new Headers(init?.headers).get("Range");
			if (range === `bytes=${tailStart}-${midSize - 1}`) {
				return new Promise<Response>((_res, rej) => {
					init?.signal?.addEventListener("abort", () => {
						tailAborted = true;
						rej(new DOMException("Aborted", "AbortError"));
					});
				});
			}
			return new Response(new Uint8Array(1024), { status: 200, headers: { "Content-Length": "1024" } });
		},
		async () => {
			const net = { requests: 0, firstByteAt: 0, bytes: 0 };
			const opened = await openUrl("https://example.test/no-range.pdf", true, true, 0, new AbortController().signal, net, midSize);
			assert.ok("blob" in opened);
			assert.equal(opened.mode, "download");
			assert.equal(tailAborted, true, "speculative tail must be aborted when server replies 200 full-body");
		},
	);
});

test("openUrl lets a racing FileStream deliver contiguous prefix spans without issuing competing Range reads", async () => {
	const midSize = 8 * 1024 * 1024;
	const firstPageEnd = 900 * 1024;
	const tailStart = Math.floor((midSize - 256 * 1024) / (16 * 1024)) * (16 * 1024);
	const expectedTailRange = `bytes=${tailStart}-${midSize - 1}`;
	const enc = (s: string) => new TextEncoder().encode(s);
	const linHeader = enc(`%PDF-1.7\n1 0 obj\n<< /Linearized 1 /L ${midSize} /H [ 500 100 ] /O 3 /E ${firstPageEnd} /N 10 /T ${midSize - 500} >>\nendobj\n`);
	const extraRanges: string[] = [];

	await withMockFetch(
		async (_url, init) => {
			const range = new Headers(init?.headers).get("Range");
			if (range === `bytes=0-${RACE_FILE_MAX - 1}`) {
				await new Promise((r) => setTimeout(r, 60));
				let sent = 0;
				const stream = new ReadableStream<Uint8Array>({
					async pull(controller) {
						if (init?.signal?.aborted) {
							controller.close();
							return;
						}
						if (sent >= 1024 * 1024) return;
						const chunk = new Uint8Array(64 * 1024);
						if (sent === 0) chunk.set(linHeader, 0);
						if (sent > 0) await new Promise((r) => setTimeout(r, 15));
						if (init?.signal?.aborted) {
							controller.close();
							return;
						}
						sent += chunk.length;
						controller.enqueue(chunk);
					},
				});
				return new Response(stream, {
					status: 206,
					headers: {
						"Content-Length": String(midSize),
						"Content-Range": `bytes 0-${midSize - 1}/${midSize}`,
					},
				});
			}
			if (range === expectedTailRange) {
				await new Promise((r) => setTimeout(r, 60));
				return makeRangeResponse(tailStart, midSize - 1, midSize);
			}
			if (range) extraRanges.push(range);
			const parsed = parseRange(range);
			assert.ok(parsed);
			return makeRangeResponse(parsed[0], parsed[1], midSize);
		},
		async () => {
			const ac = new AbortController();
			const net = { requests: 0, firstByteAt: 0, bytes: 0 };
			const opened = await openUrl("https://example.test/lin-stream.pdf", true, true, 0, ac.signal, net, midSize);
			ac.abort();
			assert.ok("seeds" in opened, "opened via ranges");
			assert.deepEqual(extraRanges, [], "contiguous prefix within STREAM_SEED_MAX must come from the stream without a competing Range split");
		},
	);
});

test("openUrl avoids 16 KiB read amplification on scattered multi-page jumps while covering PDFium's 512-byte syntax chunks", async () => {
	const enc = (s: string) => new TextEncoder().encode(s);
	const totalLen = 36 * 1024 * 1024;
	const buf = new Uint8Array(totalLen).fill(0x20);
	buf.set(enc("%PDF-1.7\n"), 0);
	const offsets = new Map<number, number>();
	const put = (num: number, at: number, body: string) => {
		offsets.set(num, at);
		buf.set(enc(`${num} 0 obj\n${body}\nendobj\n`), at);
	};
	const pages = 200;
	const firstPageObj = 5;
	const kidsStr = Array.from({ length: pages }, (_, i) => `${firstPageObj + i} 0 R`).join(" ");
	put(1, 200, "<< /Type /Catalog /Pages 2 0 R >>");
	put(2, 400, `<< /Type /Pages /Count ${pages} /Kids [${kidsStr}] >>`);
	// Target page /Contents ends 60 bytes before a 4 KiB granule boundary with an immediately following
	// filler object (obj 4) inside the same granule, so PDFium's trailing 512-byte `endstream` read
	// only crosses into [132 KiB, 136 KiB) when `padStreamSpans` extends `path.spans` by +512B.
	const contentsStart = 128 * 1024 + 4096 - 260;
	const contentsBody = "<< /Length 120 >>\nstream\n" + "c".repeat(120) + "\nendstream";
	put(3, contentsStart, contentsBody);
	const contentsEnd = contentsStart + enc(`3 0 obj\n${contentsBody}\nendobj\n`).length;
	put(4, contentsEnd, "<< /Filler 1 >>");
	const nextBounds = new Map<number, number>();
	// Place 200 /Page dicts spaced 128 KiB apart (mimicking scanned-book image gaps):
	// - i % 4 === 0: short (~260B) dict ending 150B before a 4 KiB boundary (exact <= 4096, 1st 512B chunk crosses 4096)
	// - i % 4 === 2: >512B (~640B) dict ending 60B before a 4 KiB boundary (exact <= 4096, 2nd 512B chunk [off+512, off+1024) crosses 4096)
	// - i === 5: large 10.4 KiB /Page dict (between 4 KiB and 16 KiB, spanning 3 granules) to verify exact bounds up to 16 KiB are fully seeded without inflating wide gaps
	const padComment = "a".repeat(520);
	const largePagePad = "b".repeat(10_000);
	for (let i = 0; i < pages; i++) {
		const baseOff = 256 * 1024 + i * 128 * 1024;
		let off: number;
		let nextOff: number;
		if (i === 5) {
			off = baseOff + 128;
			put(firstPageObj + i, off, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 3 0 R /LargeAnnots (${largePagePad}) >>`);
			nextOff = off + 10_400; // 10.4 KiB dict (spans 3 granules within 16 KiB maxSize -> must seed full dict + 512B chunk)
		} else if (i % 4 === 0) {
			off = baseOff + 4096 - 450;
			put(firstPageObj + i, off, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 3 0 R >>");
			nextOff = off + 300; // baseOff + 3946 <= 4096, while off + 512 = baseOff + 4158 > 4096
		} else if (i % 4 === 2) {
			off = baseOff + 4096 - 710;
			put(firstPageObj + i, off, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 3 0 R /AnaraNote (${padComment}) >>`);
			nextOff = off + 650; // baseOff + 4036 <= 4096, while off + 1024 = baseOff + 4410 > 4096
		} else {
			off = baseOff + 128;
			put(firstPageObj + i, off, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 3 0 R >>");
			nextOff = off + 300;
		}
		nextBounds.set(firstPageObj + i, nextOff);
		put(firstPageObj + pages + i, nextOff, "<< /Length 16 >>\nstream\n0123456789abcdef\nendstream");
	}
	const maxObj = firstPageObj + pages * 2 - 1;
	let xref = `xref\n0 ${maxObj + 1}\n0000000000 65535 f \n`;
	for (let i = 1; i <= maxObj; i++) xref += `${String(offsets.get(i)!).padStart(10, "0")} 00000 n \n`;
	const tailTpl = `${xref}trailer\n<< /Size ${maxObj + 1} /Root 1 0 R >>\nstartxref\n00000000\n%%EOF\n`;
	let xrefAt = totalLen - tailTpl.length;
	const xrefFinal = enc(`${xref}trailer\n<< /Size ${maxObj + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`);
	xrefAt = totalLen - xrefFinal.length;
	buf.set(enc(`${xref}trailer\n<< /Size ${maxObj + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`), xrefAt);

	await withMockFetch(
		async (_url, init) => {
			const [start, last] = parseRange(new Headers(init?.headers).get("Range"))!;
			const end = Math.min(last, totalLen - 1);
			return new Response(buf.subarray(start, end + 1), {
				status: 206,
				headers: { "Content-Range": `bytes ${start}-${end}/${totalLen}`, "Content-Length": String(end - start + 1) },
			});
		},
		async () => {
			const net = { requests: 0, firstByteAt: 0, bytes: 0 };
			const target = 180;
			const opened = await openUrl("https://example.test/scattered-pages.pdf", true, false, target, new AbortController().signal, net, totalLen);
			assert.ok("seeds" in opened);
			const seedBytes = opened.seeds.reduce((sum, [, b]) => sum + b.length, 0);
			// With 4 KiB granules, 183 scattered /Page dicts + head + tail stay well under 1.6 MiB (16 KiB granules fetched >3.5 MiB).
			assert.ok(seedBytes < 1.6 * 1024 * 1024, `expected <1.6 MiB seeded for 180 scattered pages, got ${(seedBytes / 1048576).toFixed(2)} MiB`);
			// Every preceding + target /Page dict's full 512-byte PDFium chunk window is covered across 4 KiB boundaries (both <512B and >512B dicts).
			for (let i = 0; i <= target; i++) {
				const off = offsets.get(firstPageObj + i)!;
				const nextOff = nextBounds.get(firstPageObj + i)!;
				const chunkEnd = off + Math.ceil((nextOff - off + 1) / 512) * 512;
				const covered = opened.seeds.some(([s, b]) => s <= off && s + b.length >= chunkEnd);
				assert.equal(covered, true, `page ${i} 512-byte chunk window [${off}, ${chunkEnd}) must be seeded`);
			}
			// Target /Contents stream's trailing 512-byte endstream read across a 4 KiB boundary is also seeded.
			const contentsCovered = opened.seeds.some(([s, b]) => s <= contentsStart && s + b.length >= contentsEnd + 512);
			assert.equal(contentsCovered, true, `target /Contents trailing 512-byte window [${contentsStart}, ${contentsEnd + 512}) must be seeded`);
		},
	);
});
