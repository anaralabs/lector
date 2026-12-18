import assert from "node:assert/strict";
import { createRequire, register } from "node:module";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { deflateSync } from "node:zlib";
import * as rangeMod from "../src/range.ts";
import { HEAVY_RESOURCE_BYTES, raceResourcePlan, RANGE_GRANULE, WHOLE_FILE_MAX } from "../src/range.ts";
import { buildSortedBounds, findStartxref, pagePathResources, parseXref, parseXrefDetailed } from "../src/xref.ts";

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
register(`data:text/javascript;base64,${Buffer.from(loader).toString("base64")}`);
const { coalesceGranuleRuns, loadRangeXref, openUrl, prefetchPageFromXref } = (await import("../src/viewer.ts")) as typeof import("../src/viewer.ts");

const MB = 1024 * 1024;
const enc = (s: string) => new TextEncoder().encode(s);

function buildClassicPdf(objects: [number, string][], root: number) {
	let out = "%PDF-1.4\n";
	const offsets = new Map<number, number>();
	for (const [num, body] of objects) {
		offsets.set(num, out.length);
		out += `${num} 0 obj\n${body}\nendobj\n`;
	}
	const max = Math.max(...offsets.keys());
	const xrefAt = out.length;
	out += `xref\n0 ${max + 1}\n0000000000 65535 f \n`;
	for (let i = 1; i <= max; i++) {
		out += `${String(offsets.get(i) ?? 0).padStart(10, "0")} 00000 ${offsets.has(i) ? "n" : "f"} \n`;
	}
	out += `trailer\n<< /Size ${max + 1} /Root ${root} 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
	return { bytes: enc(out), offsets, xrefAt };
}

function spansCover(spans: [number, number][], offset: number): boolean {
	return spans.some(([s, e]) => s <= offset && offset < e);
}

test("pagePathResources resolves /Font chains concurrently with Form XObject header probes", async () => {
	const { bytes, offsets, xrefAt } = buildClassicPdf(
		[
			[1, "<< /Type /Catalog /Pages 2 0 R >>"],
			[2, "<< /Type /Pages /Count 1 /Kids [3 0 R] >>"],
			[3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 10 0 R >> /XObject << /Fm1 20 0 R >> >> >>"],
			[4, "<< /Length 4 >>\nstream\nBTET\nendstream"],
			[10, "<< /Type /Font /Subtype /Type1 /FontDescriptor 11 0 R >>"],
			[11, "<< /Type /FontDescriptor /FontFile 12 0 R >>"],
			[12, "<< /Length 8 >>\nstream\nFONTBODY\nendstream"],
			[20, "<< /Type /XObject /Subtype /Form /BBox [0 0 100 100] /Resources << /XObject << /Im1 21 0 R >> >> /Length 4 >>\nstream\nform\nendstream"],
			[21, "<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /Length 4 >>\nstream\nimgs\nendstream"],
		],
		1,
	);
	const xref = parseXref(bytes, 0, xrefAt)!;

	let fontInFlight = false;
	let formInFlight = false;
	let overlapped = false;
	let releaseFont!: () => void;
	let releaseForm!: () => void;
	const fontGate = new Promise<void>((resolve) => {
		releaseFont = resolve;
	});
	const formGate = new Promise<void>((resolve) => {
		releaseForm = resolve;
	});
	// Guard timeout so sequential implementations fail quickly instead of hanging.
	const timeout = setTimeout(() => {
		releaseFont();
		releaseForm();
	}, 120);

	const res = await pagePathResources(
		xref,
		0,
		{
			read: async (_num, off) => bytes.subarray(off, off + 4096),
			readMany: async (objs) => {
				if (objs.some(([id]) => id === 10)) {
					fontInFlight = true;
					if (formInFlight) {
						overlapped = true;
						releaseFont();
						releaseForm();
					} else {
						await fontGate;
					}
					fontInFlight = false;
				}
				return objs.map(([, o]) => bytes.subarray(o, o + 4096));
			},
			readHeaders: async (objs) => {
				if (objs.some(([id]) => id === 20)) {
					formInFlight = true;
					if (fontInFlight) {
						overlapped = true;
						releaseFont();
						releaseForm();
					} else {
						await formGate;
					}
					formInFlight = false;
				}
				return objs.map(([, o]) => bytes.subarray(o, o + 4096));
			},
		},
		{ fileLength: bytes.length, xrefOffset: xrefAt, completeXref: true },
	);
	clearTimeout(timeout);

	assert.ok(res);
	assert.equal(overlapped, true, "expected /Font readMany and Form XObject header probe to overlap in flight");
	assert.equal(spansCover(res.spans, offsets.get(12)!), true, "expected /FontFile stream to be prefetched");
	assert.equal(spansCover(res.spans, offsets.get(21)!), true, "expected nested /Image XObject to be prefetched");
});

test("pagePathResources deduplicates Form/Image XObject header probes across sibling Form XObjects", async () => {
	const { bytes, offsets, xrefAt } = buildClassicPdf(
		[
			[1, "<< /Type /Catalog /Pages 2 0 R >>"],
			[2, "<< /Type /Pages /Count 1 /Kids [3 0 R] >>"],
			[3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /XObject << /Fa 10 0 R /Fb 11 0 R >> >> >>"],
			[4, "<< /Length 4 >>\nstream\nBTET\nendstream"],
			[10, "<< /Type /XObject /Subtype /Form /BBox [0 0 10 10] /Resources << /XObject << /Shared 12 0 R >> >> /Length 2 >>\nstream\nfa\nendstream"],
			[11, "<< /Type /XObject /Subtype /Form /BBox [0 0 10 10] /Resources << /XObject << /Shared 12 0 R >> >> /Length 2 >>\nstream\nfb\nendstream"],
			[12, "<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /Length 4 >>\nstream\nimg!\nendstream"],
		],
		1,
	);
	const xref = parseXref(bytes, 0, xrefAt)!;
	const probedIds: number[] = [];

	const res = await pagePathResources(
		xref,
		0,
		{
			read: async (_num, off) => bytes.subarray(off, off + 4096),
			readMany: async (objs) => objs.map(([, o]) => bytes.subarray(o, o + 4096)),
			readHeaders: async (objs) => {
				for (const [id] of objs) probedIds.push(id);
				return objs.map(([, o]) => bytes.subarray(o, o + 4096));
			},
		},
		{ fileLength: bytes.length, xrefOffset: xrefAt, completeXref: true },
	);

	assert.ok(res);
	assert.equal(probedIds.filter((id) => id === 12).length, 1, `expected shared XObject 12 to be probed once, got ${probedIds.join(",")}`);
	assert.equal(spansCover(res.spans, offsets.get(12)!), true);
});

test("pagePathResources discovers /ColorSpace ICCBased, /ExtGState /SMask /G, /Pattern, /Shading, and indirect /Annots without starving aux", async () => {
	const objs: [number, string][] = [
		[1, "<< /Type /Catalog /Pages 2 0 R >>"],
		[2, "<< /Type /Pages /Count 1 /Kids [3 0 R] >>"],
		[
			3,
			"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Annots 50 0 R /Resources << /ColorSpace << /CS1 40 0 R >> /ExtGState << /GS1 42 0 R >> /Pattern << /P1 44 0 R >> /Shading << /Sh1 45 0 R >> >> >>",
		],
		[4, "<< /Length 4 >>\nstream\nBTET\nendstream"],
		[40, "[/ICCBased 41 0 R]"],
		[41, "<< /N 3 /Length 12 >>\nstream\nICC_PROFILE!\nendstream"],
		[42, "<< /Type /ExtGState /SMask << /Type /Mask /S /Alpha /G 43 0 R >> >>"],
		[43, "<< /Type /XObject /Subtype /Form /BBox [0 0 10 10] /Length 4 >>\nstream\nmask\nendstream"],
		[44, "<< /Type /Pattern /PatternType 1 /PaintType 1 /TilingType 1 /BBox [0 0 5 5] /XStep 5 /YStep 5 /Length 4 >>\nstream\npat!\nendstream"],
		[45, "<< /ShadingType 2 /ColorSpace /DeviceRGB /Coords [0 0 1 1] >>"],
	];
	// 40 indirect annotations (exceeding MAX_AUX_REFS = 32) behind an indirect /Annots 50 0 R array.
	const annotRefs = Array.from({ length: 40 }, (_, i) => `${51 + i} 0 R`).join(" ");
	objs.push([50, `[ ${annotRefs} ]`]);
	for (let i = 0; i < 40; i++) {
		objs.push([51 + i, `<< /Type /Annot /Subtype /Link /Rect [${i} 0 ${i + 5} 10] >>`]);
	}
	const { bytes, offsets, xrefAt } = buildClassicPdf(objs, 1);
	const xref = parseXref(bytes, 0, xrefAt)!;

	const res = await pagePathResources(
		xref,
		0,
		{
			read: async (_num, off) => bytes.subarray(off, off + 4096),
			readMany: async (list) => list.map(([, o]) => bytes.subarray(o, o + 4096)),
		},
		{ fileLength: bytes.length, xrefOffset: xrefAt, completeXref: true, coalesceGap: 0 },
	);

	assert.ok(res);
	assert.equal(spansCover(res.spans, offsets.get(41)!), true, "expected /ColorSpace /ICCBased profile stream 41");
	assert.equal(spansCover(res.spans, offsets.get(43)!), true, "expected /ExtGState /SMask /G form stream 43");
	assert.equal(spansCover(res.spans, offsets.get(44)!), true, "expected /Pattern 44");
	assert.equal(spansCover(res.spans, offsets.get(45)!), true, "expected /Shading 45");
	assert.equal(spansCover(res.spans, offsets.get(50)!), true, "expected indirect /Annots array 50");
	assert.equal(spansCover(res.spans, offsets.get(90)!), true, "expected 40th indirect annotation 90 without starving aux");
});

test("pagePathResources reuses caller-provided sortedBounds without rebuilding", async () => {
	const bigPad = "x".repeat(500);
	const { bytes, offsets, xrefAt } = buildClassicPdf(
		[
			[1, "<< /Type /Catalog /Pages 2 0 R >>"],
			[2, "<< /Type /Pages /Count 1 /Kids [3 0 R] >>"],
			[3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >>"],
			[4, `<< /Length ${bigPad.length} >>\nstream\n${bigPad}\nendstream`],
		],
		1,
	);
	const xref = parseXref(bytes, 0, xrefAt)!;
	const contentOff = offsets.get(4)!;
	// Insert a synthetic tighter boundary inside object 4; reusing sortedBounds must honor it directly.
	const customBounds = buildSortedBounds(xref, bytes.length, xrefAt, [contentOff + 64]);
	const res = await pagePathResources(
		xref,
		0,
		{
			read: async (_num, off) => bytes.subarray(off, off + 4096),
			readMany: async (list) => list.map(([, o]) => bytes.subarray(o, o + 4096)),
		},
		{ fileLength: bytes.length, xrefOffset: xrefAt, completeXref: true, coalesceGap: 0, sortedBounds: customBounds },
	);
	assert.ok(res);
	assert.deepEqual(res.spans, [[contentOff, contentOff + 64]]);
});

test("parseXrefDetailed rejects 4 MiB non-classic /Type /XRef streams without decoding and preserves truncation edge cases", () => {
	// 4 MiB buffer starting with an XRef stream object rather than "xref".
	const big = new Uint8Array(4 * MB);
	big.fill(0x41);
	big.set(enc("1 0 obj\n<< /Type /XRef /Size 10 >>\nstream\n"), 0);

	// 100 calls take ~450ms when decoding the 4 MiB buffer into a JS string vs <1ms with raw byte inspection.
	const t0 = performance.now();
	for (let i = 0; i < 100; i++) {
		assert.deepEqual(parseXrefDetailed(big, 0, 0), { status: "invalid" });
	}
	const elapsedMs = performance.now() - t0;
	assert.ok(elapsedMs < 100, `expected 100x 4 MiB non-classic rejects in <100ms, took ${elapsedMs.toFixed(2)}ms`);

	// Truncation boundaries matching classic xref syntax.
	assert.deepEqual(parseXrefDetailed(enc("xre"), 0, 0), { status: "truncated" });
	assert.deepEqual(parseXrefDetailed(enc("xref\n0"), 0, 0), { status: "truncated" });
	assert.deepEqual(parseXrefDetailed(enc("xref\n0 "), 0, 0), { status: "truncated" });
	assert.deepEqual(parseXrefDetailed(enc("xref\n0 1\n0000000000 65535"), 0, 0), { status: "truncated" });
	assert.deepEqual(parseXrefDetailed(enc("xref\n0 999999999999999999999999\n"), 0, 0), { status: "invalid" });

	// Huge (>16 KiB) comment between trailer and << still parses cleanly via trailer fallback.
	const hugeComment = `% ${"c".repeat(20_000)}\n`;
	const buf = enc(`xref\n0 2\n0000000000 65535 f \n0000000015 00000 n \ntrailer\n${hugeComment}<< /Size 2 /Root 1 0 R >>\nstartxref\n0\n%%EOF\n`);
	const parsed = parseXrefDetailed(buf, 0, 0);
	assert.equal(parsed.status, "ok");
	assert.equal(parsed.xref.offsets.get(1), 15);
});

test("range heuristics: EAGER_RACE_MIN, near-complete <512 KiB raceResourcePlan, and Range-mode hintedPageIndices", () => {
	assert.equal(rangeMod.EAGER_RACE_MIN, 2 * MB);
	assert.ok(rangeMod.EAGER_RACE_MIN < WHOLE_FILE_MAX);

	// When the racing whole-file stream is almost finished, even a <512 KiB prefetch should finish whole instead of splitting bandwidth.
	assert.equal(
		raceResourcePlan({
			rangeBytes: 128 * 1024,
			received: 2.35 * MB,
			length: 2.5 * MB,
			elapsedMs: 100,
			rttMs: 50,
		}),
		"whole",
	);
	assert.equal(
		raceResourcePlan({
			rangeBytes: HEAVY_RESOURCE_BYTES - 1,
			received: 256 * 1024,
			length: 15 * MB,
			elapsedMs: 120,
			rttMs: 50,
		}),
		"keep-both",
	);

	// Range mode reads only the exact landing page(s) before `opened`; non-Range mode keeps [-1..+2] lookahead.
	assert.deepEqual(rangeMod.hintedPageIndices({ pages: [0] }, 50, true), [0]);
	assert.deepEqual(rangeMod.hintedPageIndices({ pages: [0] }, 50, false), [0, 1, 2]);
	assert.deepEqual(rangeMod.hintedPageIndices({ pages: [5], fraction: 0.5 }, 20, true), [5, 10]);
	assert.deepEqual(rangeMod.hintedPageIndices({ pages: [5] }, 20, false), [0, 4, 5, 6, 7]);
	assert.deepEqual(rangeMod.hintedPageIndices({ pages: [0], maxAll: 8 }, 6, true), [0, 1, 2, 3, 4, 5]);
});

test("openUrl: >2 MiB files race tail ranges eagerly and emit coalesced detached seeds", async () => {
	// Build a ~2.6 MiB classic PDF whose page 0 sits near the end.
	const bodyPad = "a".repeat(2_500_000);
	const { bytes } = buildClassicPdf(
		[
			[1, "<< /Type /Catalog /Pages 2 0 R >>"],
			[2, "<< /Type /Pages /Count 1 /Kids [3 0 R] >>"],
			[10, `<< /Length ${bodyPad.length} >>\nstream\n${bodyPad}\nendstream`],
			[3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >>"],
			[4, "<< /Length 4 >>\nstream\nBTET\nendstream"],
		],
		1,
	);
	assert.ok(bytes.length > 2 * MB && bytes.length < WHOLE_FILE_MAX);

	const origFetch = globalThis.fetch;
	let rangeRequests = 0;
	let probeTimer: ReturnType<typeof setTimeout> | null = null;
	globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
		const hdrs = new Headers(init?.headers);
		const range = hdrs.get("Range") ?? "";
		const m = /^bytes=(\d+)-(\d+)$/.exec(range);
		assert.ok(m, `unexpected Range header: ${range}`);
		const start = Number(m[1]);
		const end = Math.min(bytes.length - 1, Number(m[2]));
		if (start === 0 && end >= bytes.length - 1) {
			// Slow probe stream: delivers the first 64 KiB quickly, then stalls longer than test budget.
			let closed = false;
			const stream = new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(bytes.slice(0, 64 * 1024));
					probeTimer = setTimeout(() => {
						if (!closed) {
							closed = true;
							try {
								controller.enqueue(bytes.slice(64 * 1024));
								controller.close();
							} catch {}
						}
					}, 2000);
				},
				cancel() {
					closed = true;
					if (probeTimer) clearTimeout(probeTimer);
				},
			});
			return new Response(stream, {
				status: 206,
				headers: { "Content-Range": `bytes 0-${end}/${bytes.length}` },
			});
		}
		rangeRequests++;
		return new Response(bytes.slice(start, end + 1), {
			status: 206,
			headers: { "Content-Range": `bytes ${start}-${end}/${bytes.length}` },
		});
	}) as typeof fetch;

	try {
		const t0 = performance.now();
		const opened = await openUrl("https://example.test/mid.pdf", true, true, 0, new AbortController().signal, { requests: 0, bytes: 0 });
		const elapsedMs = performance.now() - t0;
		assert.ok("seeds" in opened, "expected range/race open to beat stalled whole-file probe");
		opened.stream?.stop();
		// Eager race starts tail range immediately instead of waiting RANGES_BESIDE_AFTER_MS (300 ms).
		assert.ok(elapsedMs < 200, `expected eager race open in <200ms (no 300ms wait), took ${elapsedMs.toFixed(1)}ms`);
		assert.ok(rangeRequests >= 1, "expected eager tail range request");
		// Seeds must be coalesced contiguous runs with detached ArrayBuffers (no shared backing buffers).
		let totalGranules = 0;
		for (const [, buf] of opened.seeds) {
			assert.equal(buf.byteOffset, 0, "expected detached seed run with byteOffset === 0");
			assert.equal(buf.buffer.byteLength, buf.byteLength, "expected detached seed run matching exact byteLength");
			totalGranules += Math.ceil(buf.byteLength / RANGE_GRANULE);
		}
		assert.ok(opened.seeds.length < totalGranules, `expected coalesced runs (${opened.seeds.length}) < raw 16 KiB granules (${totalGranules})`);
	} finally {
		if (probeTimer) clearTimeout(probeTimer);
		globalThis.fetch = origFetch;
	}
});

test("prefetchPageFromXref parses >256 KiB /ObjStm containers (MAX_OBJSTM_BYTES = 1 MiB)", async () => {
	// Build a PDF 1.5 with an /ObjStm (>260 KiB compressed) holding Catalog (1), Pages (2), and Page 0 (3) -> Contents (4) + Font (5).
	const parts: Uint8Array[] = [];
	let cursor = 0;
	const push = (b: Uint8Array) => {
		parts.push(b);
		cursor += b.length;
	};
	push(enc("%PDF-1.5\n"));

	const obj1 = "<< /Type /Catalog /Pages 2 0 R >>";
	const obj2 = "<< /Type /Pages /Count 1 /Kids [3 0 R] >>";
	const obj3 = "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>";
	// Deterministic incompressible filler inside ObjStm so the deflated ObjStm exceeds 256 KiB.
	const pseudo = new Uint8Array(420_000);
	let seed = 0x12345678;
	for (let i = 0; i < pseudo.length; i++) {
		seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
		pseudo[i] = 0x41 + (seed % 58);
	}
	const obj99 = `(${new TextDecoder("latin1").decode(pseudo)})`;
	const header = `1 0 2 ${obj1.length} 3 ${obj1.length + obj2.length} 99 ${obj1.length + obj2.length + obj3.length} `;
	const stmDeflated = new Uint8Array(deflateSync(enc(header + obj1 + obj2 + obj3 + obj99)));
	assert.ok(stmDeflated.length > 260 * 1024, `expected >260 KiB compressed ObjStm, got ${stmDeflated.length}`);

	const pad1 = new Uint8Array(128_000);
	pad1.fill(0x20);
	push(pad1);
	const obj4At = cursor;
	push(enc("4 0 obj\n<< /Length 4 >>\nstream\nBTET\nendstream\nendobj\n"));
	const pad2 = new Uint8Array(128_000);
	pad2.fill(0x20);
	push(pad2);
	const obj5At = cursor;
	push(enc("5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n"));
	const pad3 = new Uint8Array(128_000);
	pad3.fill(0x20);
	push(pad3);

	const obj10At = cursor;
	push(enc(`10 0 obj\n<< /Type /ObjStm /N 4 /First ${header.length} /Filter /FlateDecode /Length ${stmDeflated.length} >>\nstream\n`));
	push(stmDeflated);
	push(enc("\nendstream\nendobj\n"));

	const padTail = new Uint8Array(300_000);
	padTail.fill(0x20);
	push(padTail);

	const xrefAt = cursor;
	const entries: [number, number, number][] = [
		[0, 0, 0],
		[2, 10, 0], // 1: Catalog in ObjStm 10
		[2, 10, 1], // 2: Pages in ObjStm 10
		[2, 10, 2], // 3: Page 0 in ObjStm 10
		[1, obj4At, 0],
		[1, obj5At, 0],
		[0, 0, 0],
		[0, 0, 0],
		[0, 0, 0],
		[0, 0, 0],
		[1, obj10At, 0],
		[1, xrefAt, 0],
	];
	const xrefData = new Uint8Array(entries.length * 5);
	for (let i = 0; i < entries.length; i++) {
		const [t, f2, f3] = entries[i]!;
		xrefData[i * 5] = t;
		xrefData[i * 5 + 1] = (f2 >> 16) & 0xff;
		xrefData[i * 5 + 2] = (f2 >> 8) & 0xff;
		xrefData[i * 5 + 3] = f2 & 0xff;
		xrefData[i * 5 + 4] = f3 & 0xff;
	}
	push(enc(`11 0 obj\n<< /Type /XRef /Size ${entries.length} /Root 1 0 R /W [1 3 1] /Length ${xrefData.length} >>\nstream\n`));
	push(xrefData);
	push(enc(`\nendstream\nendobj\nstartxref\n${xrefAt}\n%%EOF\n`));

	const bytes = new Uint8Array(cursor);
	let off = 0;
	for (const p of parts) {
		bytes.set(p, off);
		off += p.length;
	}
	assert.equal(findStartxref(bytes), xrefAt);

	const origFetch = globalThis.fetch;
	globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
		const range = new Headers(init?.headers).get("Range") ?? "";
		const m = /^bytes=(\d+)-(\d+)$/.exec(range);
		assert.ok(m);
		const start = Number(m[1]);
		const end = Math.min(bytes.length - 1, Number(m[2]));
		return new Response(bytes.slice(start, end + 1), {
			status: 206,
			headers: { "Content-Range": `bytes ${start}-${end}/${bytes.length}` },
		});
	}) as typeof fetch;

	try {
		const tailStart = Math.floor(Math.max(0, bytes.length - 256 * 1024) / RANGE_GRANULE) * RANGE_GRANULE;
		const loaded = await loadRangeXref(
			"https://example.test/big-objstm.pdf",
			bytes.length,
			tailStart,
			[[0, bytes.slice(0, 64 * 1024)], [tailStart, bytes.slice(tailStart)]],
			{ requests: 0, bytes: 0 },
			new AbortController().signal,
		);
		assert.ok(loaded, "expected loadRangeXref to parse PDF 1.5 XRef stream");
		const prefetched = await prefetchPageFromXref(loaded.rangeXref, "https://example.test/big-objstm.pdf", 0, { requests: 0, bytes: 0 }, new AbortController().signal);
		assert.equal(prefetched.complete, true);
		const hasOffset = (o: number) => prefetched.runs.some(([s, b]) => s <= o && o < s + b.byteLength);
		assert.equal(hasOffset(obj4At), true, "expected /Contents (4) prefetched via >256 KiB ObjStm 10");
		assert.equal(hasOffset(obj5At), true, "expected /Font (5) prefetched via >256 KiB ObjStm 10");

		// Transferring returned run buffers to a worker must never detach dictCache entries.
		for (const [, buf] of prefetched.runs) {
			if (buf.byteOffset === 0 && buf.buffer.byteLength === buf.byteLength) {
				structuredClone(buf, { transfer: [buf.buffer] });
			}
		}
		assert.ok(loaded.rangeXref.dictCache.size > 0, "expected dictCache to hold cached granules");
		for (const [start, cached] of loaded.rangeXref.dictCache) {
			assert.ok(cached.byteLength > 0, `dictCache granule at ${start} was detached by run buffer transfer`);
		}

		// Single full-buffer granule in `blocks` must also be copied by coalesceGranuleRuns
		// so transferring the returned run buffer never detaches the caller's map entry.
		const single = new Uint8Array(RANGE_GRANULE).fill(7);
		const singleBlocks = new Map([[32768, single.subarray(0, RANGE_GRANULE)]]);
		const singleRuns = coalesceGranuleRuns(singleBlocks, new Set(), new Set([32768]));
		assert.equal(singleRuns.length, 1);
		const [, singleRunBuf] = singleRuns[0]!;
		assert.notEqual(singleRunBuf.buffer, single.buffer);
		structuredClone(singleRunBuf, { transfer: [singleRunBuf.buffer] });
		assert.equal(singleBlocks.get(32768)!.byteLength, RANGE_GRANULE);
	} finally {
		globalThis.fetch = origFetch;
	}
});
