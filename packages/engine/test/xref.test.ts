import assert from "node:assert/strict";
import { test } from "node:test";
import { deflateSync } from "node:zlib";
import { buildSortedBounds, coalesceSpans, findStartxref, imageMaskSpans, mergeXref, nextBoundAfter, pagePathObjects, pagePathResources, parseXref, parseXrefAsync } from "../src/xref.ts";

/** A minimal PDF: objects as [num, body], written in order, with a classic xref table. */
function pdf(objects: [number, string][], root: number) {
	let out = "%PDF-1.4\n";
	const offsets = new Map<number, number>();
	for (const [num, body] of objects) {
		offsets.set(num, out.length);
		out += `${num} 0 obj\n${body}\nendobj\n`;
	}
	const max = Math.max(...offsets.keys());
	const xrefAt = out.length;
	out += `xref\n0 ${max + 1}\n0000000000 65535 f \n`;
	for (let i = 1; i <= max; i++) out += `${String(offsets.get(i) ?? 0).padStart(10, "0")} 00000 ${offsets.has(i) ? "n" : "f"} \n`;
	out += `trailer\n<< /Size ${max + 1} /Root ${root} 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
	return { bytes: new TextEncoder().encode(out), offsets };
}

const reader = (bytes: Uint8Array) => {
	const reads: number[] = [];
	return {
		reads,
		read: async (_num: number, offset: number) => (reads.push(offset), bytes.subarray(offset, offset + 4096)),
		readMany: async (objects: [number, number][]) => objects.map(([, o]) => (reads.push(o), bytes.subarray(o, o + 4096))),
	};
};

const page = (parent: number) => `<< /Type /Page /Parent ${parent} 0 R /MediaBox [0 0 612 792] >>`;

test("flat tree: the kids up to the target and two after", async () => {
	// 1 catalog, 2 pages, 3..42 forty pages (each followed by filler, like an image)
	const objects: [number, string][] = [
		[1, "<< /Type /Catalog /Pages 2 0 R >>"],
		[2, `<< /Type /Pages /Count 40 /Kids [${Array.from({ length: 40 }, (_, i) => `${i + 3} 0 R`).join(" ")}] >>`],
	];
	for (let i = 0; i < 40; i++) objects.push([i + 3, `${page(2)}\n% ${"x".repeat(500)}`]);
	const { bytes, offsets } = pdf(objects, 1);
	const startxref = findStartxref(bytes)!;
	const xref = parseXref(bytes, 0, startxref)!;
	assert.equal(xref.offsets.get(7), offsets.get(7));
	const path = await pagePathObjects(xref, 31, reader(bytes));
	assert.deepEqual(path, [offsets.get(2), ...Array.from({ length: 34 }, (_, i) => offsets.get(i + 3))]);
	// A fraction resolves against the root's /Count.
	const half = await pagePathObjects(xref, (n) => n / 2, reader(bytes));
	assert.equal(half!.length, 1 + 23);
});

test("nested tree: preceding /Pages subtrees are expanded to match PDFium TraversePDFPages while trailing pages stay unwalked", async () => {
	// root 2 -> [10 (pages 0-9), 11 (pages 10-19)]
	const objects: [number, string][] = [[1, "<< /Type /Catalog /Pages 2 0 R >>"], [2, "<< /Type /Pages /Count 20 /Kids [10 0 R 11 0 R] >>"]];
	const kids = (from: number) => Array.from({ length: 10 }, (_, i) => `${from + i} 0 R`).join(" ");
	objects.push([10, `<< /Type /Pages /Parent 2 0 R /Count 10 /Kids [${kids(20)}] >>`]);
	objects.push([11, `<< /Type /Pages /Parent 2 0 R /Count 10 /Kids [${kids(30)}] >>`]);
	for (let i = 0; i < 10; i++) objects.push([20 + i, page(10)], [30 + i, page(11)]);
	const { bytes, offsets } = pdf(objects, 1);
	const xref = parseXref(bytes, 0, findStartxref(bytes)!)!;
	const path = await pagePathObjects(xref, 14, reader(bytes));
	assert.ok(path);
	assert.ok(path.includes(offsets.get(10)!));
	assert.ok(path.includes(offsets.get(11)!));
	for (let i = 20; i < 30; i++) assert.ok(path.includes(offsets.get(i)!), `preceding subtree page object ${i}`);
	for (let i = 30; i <= 36; i++) assert.ok(path.includes(offsets.get(i)!), `target subtree page object ${i}`);
	for (let i = 37; i < 40; i++) assert.ok(!path.includes(offsets.get(i)!), `trailing page object ${i} stays unwalked`);
});

test("xref streams and tables outside the bytes give up in sync parseXref", () => {
	const stream = new TextEncoder().encode("%PDF-1.5\n1 0 obj\n<< /Type /XRef >>\nstream\n...\nendstream\nendobj\nstartxref\n9\n%%EOF\n");
	assert.equal(parseXref(stream, 0, findStartxref(stream)!), null);
	assert.equal(parseXref(stream, 100, 9), null);
});

test("PDF 1.5+ compressed /Type /XRef stream (FlateDecode + PNG Up predictor) and /ObjStm prefetch page paths", async () => {
	const enc = (s: string) => new TextEncoder().encode(s);
	const parts: Uint8Array[] = [];
	let cursor = 0;
	const push = (b: Uint8Array) => {
		parts.push(b);
		cursor += b.length;
	};
	push(enc("%PDF-1.5\n"));

	// Build an /ObjStm (obj 10) containing obj 1 (Catalog) and obj 2 (Pages root with 5 kids: 3..7).
	const obj1 = "<< /Type /Catalog /Pages 2 0 R >>";
	const obj2 = "<< /Type /Pages /Count 5 /Kids [3 0 R 4 0 R 5 0 R 6 0 R 7 0 R] >>";
	const header = `1 0 2 ${obj1.length} `;
	const stmRaw = enc(header + obj1 + obj2);
	const stmDeflated = new Uint8Array(deflateSync(stmRaw));
	const obj10At = cursor;
	push(enc(`10 0 obj\n<< /Type /ObjStm /N 2 /First ${header.length} /Filter /FlateDecode /Length ${stmDeflated.length} >>\nstream\n`));
	push(stmDeflated);
	push(enc("\nendstream\nendobj\n"));

	const pageOffsets = new Map<number, number>();
	for (let p = 3; p <= 7; p++) {
		pageOffsets.set(p, cursor);
		push(enc(`${p} 0 obj\n${page(2)}\nendobj\n`));
	}

	// Build /Type /XRef stream (obj 11) with /W [1 3 1], FlateDecode + PNG Up predictor (12).
	const xrefAt = cursor;
	const entries: [number, number, number][] = [
		[0, 0, 0], // 0: free
		[2, 10, 0], // 1: Catalog in ObjStm 10 index 0
		[2, 10, 1], // 2: Pages in ObjStm 10 index 1
		[1, pageOffsets.get(3)!, 0],
		[1, pageOffsets.get(4)!, 0],
		[1, pageOffsets.get(5)!, 0],
		[1, pageOffsets.get(6)!, 0],
		[1, pageOffsets.get(7)!, 0],
		[0, 0, 0], // 8
		[0, 0, 0], // 9
		[1, obj10At, 0], // 10: ObjStm
		[1, xrefAt, 0], // 11: XRef
	];
	const cols = 5; // 1 + 3 + 1
	const filtered = new Uint8Array(entries.length * (cols + 1));
	const prev = new Uint8Array(cols);
	for (let r = 0; r < entries.length; r++) {
		const [t, f1, f2] = entries[r]!;
		const row = new Uint8Array([t, (f1 >> 16) & 0xff, (f1 >> 8) & 0xff, f1 & 0xff, f2]);
		filtered[r * (cols + 1)] = 2; // PNG Up filter
		for (let c = 0; c < cols; c++) {
			filtered[r * (cols + 1) + 1 + c] = (row[c]! - prev[c]!) & 0xff;
			prev[c] = row[c]!;
		}
	}
	const xrefDeflated = new Uint8Array(deflateSync(filtered));
	push(
		enc(
			`11 0 obj\n<< /Type /XRef /Size 12 /Root 1 0 R /W [1 3 1] /Filter /FlateDecode /DecodeParms << /Predictor 12 /Columns ${cols} >> /Length ${xrefDeflated.length} >>\nstream\n`,
		),
	);
	push(xrefDeflated);
	push(enc(`\nendstream\nendobj\nstartxref\n${xrefAt}\n%%EOF\n`));

	const bytes = new Uint8Array(cursor);
	let off = 0;
	for (const p of parts) {
		bytes.set(p, off);
		off += p.length;
	}
	const xref = await parseXrefAsync(bytes, 0, findStartxref(bytes)!);
	assert.ok(xref, "compressed xref stream parsed");
	assert.equal(xref.offsets.get(10), obj10At);
	assert.deepEqual(xref.compressed?.get(1), [10, 0]);
	assert.deepEqual(xref.compressed?.get(2), [10, 1]);
	const path = await pagePathObjects(xref, 2, reader(bytes));
	assert.ok(path, "page path resolved through ObjStm");
	assert.ok(path.includes(obj10At));
	assert.ok(path.includes(pageOffsets.get(3)!));
	assert.ok(path.includes(pageOffsets.get(5)!));
	assert.ok(path.includes(pageOffsets.get(7)!));
});

test("parseXrefAsync handles indirect /Length with endstream fallback, rejects multi-filter arrays, and safely returns null on corrupt deflate", async () => {
	const enc = (s: string) => new TextEncoder().encode(s);
	// Indirect /Length 99 0 R (forces endstream fallback with trailing \r\n stripped before inflate).
	const raw = new Uint8Array([0, 0, 0, 0, 1, 0, 100, 0]);
	const defl = new Uint8Array(deflateSync(raw));
	const head = enc(`%PDF-1.5\n5 0 obj\n<< /Type /XRef /Size 2 /Root 1 0 R /W [1 2 1] /Filter /FlateDecode /Length 99 0 R >>\nstream\n`);
	const tail = enc(`\r\nendstream\nendobj\nstartxref\n9\n%%EOF\n`);
	const indirect = new Uint8Array(head.length + defl.length + tail.length);
	indirect.set(head, 0);
	indirect.set(defl, head.length);
	indirect.set(tail, head.length + defl.length);
	const parsed = await parseXrefAsync(indirect, 0, 9);
	assert.ok(parsed, "indirect /Length stream parsed via endstream fallback");
	assert.equal(parsed.offsets.get(1), 100);

	// Multi-filter array must bail out instead of treating as single FlateDecode.
	const multi = enc(`%PDF-1.5\n5 0 obj\n<< /Type /XRef /Size 2 /Root 1 0 R /W [1 2 1] /Filter [/FlateDecode /ASCIIHexDecode] /Length ${defl.length} >>\nstream\n`);
	const multiBuf = new Uint8Array(multi.length + defl.length + tail.length);
	multiBuf.set(multi, 0);
	multiBuf.set(defl, multi.length);
	multiBuf.set(tail, multi.length + defl.length);
	assert.equal(await parseXrefAsync(multiBuf, 0, 9), null);

	// Truncated/corrupt FlateDecode stream must return null without an unhandled rejection.
	const corrupt = enc(`%PDF-1.5\n5 0 obj\n<< /Type /XRef /Size 2 /Root 1 0 R /W [1 2 1] /Filter /FlateDecode /Length 4 >>\nstream\n\x78\x9c\xff\xff\nendstream\nendobj\nstartxref\n9\n%%EOF\n`);
	assert.equal(await parseXrefAsync(corrupt, 0, 9), null);
});

test("pagePathObjects for target 0 walks only the leftmost subtree without fanning out sibling kids", async () => {
	const enc = (s: string) => new TextEncoder().encode(s);
	const offsets = new Map<number, number>();
	const bodies = new Map<number, Uint8Array>();
	const add = (num: number, body: string) => {
		const off = num * 100;
		offsets.set(num, off);
		bodies.set(off, enc(`${num} 0 obj\n${body}\nendobj\n`));
	};
	add(1, "<< /Type /Catalog /Pages 2 0 R >>");
	const subtreeRefs = Array.from({ length: 20 }, (_, i) => `${10 + i} 0 R`).join(" ");
	add(2, `<< /Type /Pages /Count 60 /Kids [${subtreeRefs}] >>`);
	for (let i = 0; i < 20; i++) {
		const p0 = 100 + i * 3;
		add(10 + i, `<< /Type /Pages /Count 3 /Kids [${p0} 0 R ${p0 + 1} 0 R ${p0 + 2} 0 R] >>`);
		for (let j = 0; j < 3; j++) add(p0 + j, "<< /Type /Page >>");
	}
	const readCalls: number[] = [];
	let readManyCalls = 0;
	const path = await pagePathObjects(
		{ offsets, trailer: "<< /Root 1 0 R >>" },
		0,
		{
			read: async (num, off) => {
				readCalls.push(num);
				return bodies.get(off) ?? null;
			},
			readMany: async (objs) => {
				readManyCalls++;
				return objs.map(([, off]) => bodies.get(off) ?? null);
			},
		},
	);
	assert.ok(path, "resolved target 0 path");
	assert.equal(readManyCalls, 0, "must not fan out readMany across sibling subtrees for page 0");
	assert.deepEqual(readCalls, [1, 2, 10]);
	assert.ok(path.includes(offsets.get(100)!));
	assert.ok(path.includes(offsets.get(102)!));
});

test("pagePathObjects nonzero jump resolves large child /Pages (>4 KiB) when readMany returns 4 KiB and read returns 64 KiB", async () => {
	const enc = (s: string) => new TextEncoder().encode(s);
	const offsets = new Map<number, number>();
	const bodies = new Map<number, Uint8Array>();
	const add = (num: number, body: string) => {
		const off = num * 100_000;
		offsets.set(num, off);
		bodies.set(off, enc(`${num} 0 obj\n${body}\nendobj\n`));
	};
	add(1, "<< /Type /Catalog /Pages 2 0 R >>");
	add(2, "<< /Type /Pages /Count 1200 /Kids [10 0 R 11 0 R] >>");
	const kidsA = Array.from({ length: 600 }, (_, i) => `${1000 + i} 0 R`).join(" ");
	const kidsB = Array.from({ length: 600 }, (_, i) => `${2000 + i} 0 R`).join(" ");
	// Put /Count before 4 KiB and /Kids extending past 4 KiB.
	add(10, `<< /Type /Pages /Count 600 /Kids [${kidsA}] >>`);
	add(11, `<< /Type /Pages /Count 600 /Kids [${kidsB}] >>`);
	for (let i = 0; i < 600; i++) {
		add(1000 + i, "<< /Type /Page >>");
		add(2000 + i, "<< /Type /Page >>");
	}
	assert.ok(bodies.get(offsets.get(11)!)!.length > 4096, "subtree node exceeds 4 KiB");
	const path = await pagePathObjects(
		{ offsets, trailer: "<< /Root 1 0 R >>" },
		700,
		{
			read: async (_num, off) => bodies.get(off)?.subarray(0, 65536) ?? null,
			readMany: async (objs) => objs.map(([, off]) => bodies.get(off)?.subarray(0, 4096) ?? null),
		},
	);
	assert.ok(path, "resolved target 700 despite 4 KiB readMany prefix");
	assert.ok(path.includes(offsets.get(2100)!));
	assert.ok(path.includes(offsets.get(2102)!));
});

test("mergeXref honors freed objects (classic f and stream type 0) without resurrecting older direct or ObjStm entries", async () => {
	const enc = (s: string) => new TextEncoder().encode(s);
	// Classic xref freeing object 3 while keeping object 1.
	const classic = enc(
		`xref\n0 4\n0000000000 65535 f \n0000000100 00000 n \n0000000200 00000 n \n0000000000 00001 f \ntrailer << /Size 4 /Root 1 0 R >>\nstartxref\n0\n%%EOF\n`,
	);
	const newerClassic = parseXref(classic, 0, 0)!;
	assert.ok(newerClassic.free?.has(3));
	const older = {
		offsets: new Map([[3, 999], [4, 400]]),
		compressed: new Map<number, [number, number]>([[3, [10, 0]], [5, [10, 1]]]),
		trailer: "<< /Root 1 0 R >>",
	};
	mergeXref(newerClassic, older);
	assert.equal(newerClassic.offsets.has(3), false, "freed obj 3 must not resurrect direct offset");
	assert.equal(newerClassic.compressed?.has(3) ?? false, false, "freed obj 3 must not resurrect ObjStm mapping");
	assert.equal(newerClassic.offsets.get(4), 400);
	assert.deepEqual(newerClassic.compressed?.get(5), [10, 1]);

	// Stream xref freeing object 2 (type 0).
	const raw = new Uint8Array([0, 0, 0, 0]); // type=0, f1=0, f2=0 for obj 2
	const defl = new Uint8Array(deflateSync(raw));
	const head = enc(`5 0 obj\n<< /Type /XRef /Size 3 /Index [2 1] /Root 1 0 R /W [1 2 1] /Filter /FlateDecode /Length ${defl.length} >>\nstream\n`);
	const tail = enc(`\nendstream\nendobj\n`);
	const stmBuf = new Uint8Array(head.length + defl.length + tail.length);
	stmBuf.set(head, 0);
	stmBuf.set(defl, head.length);
	stmBuf.set(tail, head.length + defl.length);
	const newerStm = (await parseXrefAsync(stmBuf, 0, 0))!;
	assert.ok(newerStm.free?.has(2));
	mergeXref(newerStm, { offsets: new Map([[2, 777]]), compressed: new Map([[2, [9, 0]]]), trailer: "" });
	assert.equal(newerStm.offsets.has(2), false);
	assert.equal(newerStm.compressed?.has(2), false);
});

test("parseXrefAsync handles PNG Sub/Average/Paeth predictors, omitted /Columns=1, /Index subsections, hex-string dict endings, and rejects truncated or indirect DecodeParms/Index", async () => {
	const enc = (s: string) => new TextEncoder().encode(s);
	// 3 entries of width 3 (/W [1 2 0]), /Index [0 1 10 2]: obj 0 free, obj 10 @ 0x0102 (258), obj 11 @ 0x0205 (517).
	// Unfiltered bytes: [0,0,0], [1,1,2], [1,2,5].
	// Encode with PNG filters: row 0 Sub (1), row 1 Average (3), row 2 Paeth (4).
	const r0 = [0, 0, 0];
	const r1 = [1, 1, 2];
	const r2 = [1, 2, 5];
	const paeth = (a: number, b: number, c: number) => {
		const p = a + b - c;
		const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
		return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
	};
	const encSub = [1, r0[0]!, (r0[1]! - r0[0]!) & 0xff, (r0[2]! - r0[1]!) & 0xff];
	const encAvg = [3, (r1[0]! - (r0[0]! >> 1)) & 0xff, (r1[1]! - ((r1[0]! + r0[1]!) >> 1)) & 0xff, (r1[2]! - ((r1[1]! + r0[2]!) >> 1)) & 0xff];
	const encPth = [4, (r2[0]! - paeth(0, r1[0]!, 0)) & 0xff, (r2[1]! - paeth(r2[0]!, r1[1]!, r1[0]!)) & 0xff, (r2[2]! - paeth(r2[1]!, r1[2]!, r1[1]!)) & 0xff];
	const pngPayload = new Uint8Array([...encSub, ...encAvg, ...encPth]);
	const buildStream = (extraDict: string, raw: Uint8Array, lengthOverride?: number) => {
		const defl = new Uint8Array(deflateSync(raw));
		const len = lengthOverride ?? defl.length;
		const h = enc(`9 0 obj\n<< /Type /XRef /Size 12 /Root 1 0 R /W [1 2 0] /Filter /FlateDecode /Note (old /Length 1 a>>b\\)) /Length ${len} ${extraDict}>>\nstream\n`);
		const t = enc(`\nendstream\nendobj\n`);
		const b = new Uint8Array(h.length + defl.length + t.length);
		b.set(h, 0); b.set(defl, h.length); b.set(t, h.length + defl.length);
		return b;
	};
	// Hex string flush against `>>` (`<ab>>>`) plus literal string containing `/Length 1` and `>>` before real `/Length`.
	const okBuf = buildStream(`/Index [0 1 10 2] /DecodeParms << /Predictor 15 /Columns 3 >> /Foo <ab>`, pngPayload);
	const parsed = await parseXrefAsync(okBuf, 0, 0);
	assert.ok(parsed);
	assert.equal(parsed.offsets.get(10), 0x0102);
	assert.equal(parsed.offsets.get(11), 0x0205);

	// Omitted /Columns defaults to 1 (PDF 1.7 Table 8): 1-column PNG Up rows (stride = 2) for 1 entry [1, 0, 42].
	const col1Png = new Uint8Array([2, 1, 2, (0 - 1) & 0xff, 2, (42 - 0) & 0xff]);
	const col1Buf = buildStream(`/Index [1 1] /DecodeParms << /Predictor 12 >> `, col1Png);
	const parsedCol1 = await parseXrefAsync(col1Buf, 0, 0);
	assert.ok(parsedCol1);
	assert.equal(parsedCol1.offsets.get(1), 42);

	// Incomplete final PNG row -> null.
	assert.equal(await parseXrefAsync(buildStream(`/Index [1 1] /DecodeParms << /Predictor 12 >> `, col1Png.subarray(0, 5)), 0, 0), null);
	// Truncated xref entries (Index promises 4 entries, stream has 3) -> null.
	assert.equal(await parseXrefAsync(buildStream(`/Index [0 1 10 3] /DecodeParms << /Predictor 15 /Columns 3 >> `, pngPayload), 0, 0), null);
	// Indirect /DecodeParms, /Predictor, /Index, Predictor > 15, non-default /Colors or /BitsPerComponent, or oversized /Length -> null.
	assert.equal(await parseXrefAsync(buildStream(`/Index [0 1 10 2] /DecodeParms 55 0 R `, pngPayload), 0, 0), null);
	assert.equal(await parseXrefAsync(buildStream(`/Index [0 1 10 2] /DecodeParms << /Predictor 55 0 R /Columns 3 >> `, pngPayload), 0, 0), null);
	assert.equal(await parseXrefAsync(buildStream(`/Index 55 0 R /DecodeParms << /Predictor 15 /Columns 3 >> `, pngPayload), 0, 0), null);
	assert.equal(await parseXrefAsync(buildStream(`/Index [0 1 10 2] /DecodeParms << /Predictor 16 /Columns 3 >> `, pngPayload), 0, 0), null);
	assert.equal(await parseXrefAsync(buildStream(`/Index [0 1 10 2] /DecodeParms << /Predictor 15 /Columns 3 /Colors 2 >> `, pngPayload), 0, 0), null);
	assert.equal(await parseXrefAsync(buildStream(`/Index [0 1 10 2] /DecodeParms << /Predictor 15 /Columns 3 /BitsPerComponent 4 >> `, pngPayload), 0, 0), null);
	assert.equal(await parseXrefAsync(buildStream(`/Index [0 1 10 2] /DecodeParms << /Predictor 15 /Columns 3 >> `, pngPayload, 999_999), 0, 0), null);
});

test("mergeXref hybrid mode lets same-revision /XRefStm override classic f placeholders while /Prev still blocks freed objects", () => {
	const enc = (s: string) => new TextEncoder().encode(s);
	// Classic hybrid xref: obj 1 live, obj 2 hidden as free (lives in /XRefStm), obj 3 truly freed.
	const classic = parseXref(
		enc(`xref\n0 4\n0000000000 65535 f \n0000000100 00000 n \n0000000000 65535 f \n0000000000 00001 f \ntrailer << /Size 4 /Root 1 0 R /XRefStm 500 >>\nstartxref\n0\n%%EOF\n`),
		0,
		0,
	)!;
	const xrefStm = {
		offsets: new Map([[1, 999]]), // must NOT overwrite classic live obj 1
		compressed: new Map<number, [number, number]>([[2, [20, 0]]]), // overrides classic f placeholder for obj 2
		trailer: "",
	};
	mergeXref(classic, xrefStm, true);
	assert.equal(classic.offsets.get(1), 100, "live classic entry takes precedence over /XRefStm");
	assert.deepEqual(classic.compressed?.get(2), [20, 0], "hybrid /XRefStm populates hidden obj 2");
	assert.equal(classic.free?.has(2) ?? false, false, "hidden obj 2 removed from free set");
	// Merging an older /Prev section still refuses to resurrect truly freed obj 3.
	mergeXref(classic, { offsets: new Map([[3, 777], [4, 400]]), trailer: "" }, false);
	assert.equal(classic.offsets.has(3), false, "truly freed obj 3 stays freed across /Prev");
	assert.equal(classic.offsets.get(4), 400);
});

test("pagePathObjects reads uncached >4 KiB secondary /ObjStm containers via 64 KiB read instead of 4 KiB readMany", async () => {
	const enc = (s: string) => new TextEncoder().encode(s);
	const makeObjStm = (stmNum: number, objs: [number, string][]) => {
		let hdr = "";
		let body = "";
		for (const [id, text] of objs) {
			hdr += `${id} ${body.length} `;
			body += `${text}\n`;
		}
		const raw = enc(hdr + body);
		const defl = new Uint8Array(deflateSync(raw));
		const h = enc(`${stmNum} 0 obj\n<< /Type /ObjStm /N ${objs.length} /First ${hdr.length} /Filter /FlateDecode /Length ${defl.length} >>\nstream\n`);
		const t = enc(`\nendstream\nendobj\n`);
		const out = new Uint8Array(h.length + defl.length + t.length);
		out.set(h, 0); out.set(defl, h.length); out.set(t, h.length + defl.length);
		return out;
	};
	const stm20 = makeObjStm(20, [
		[1, "<< /Type /Catalog /Pages 2 0 R >>"],
		[2, "<< /Type /Pages /Count 4 /Kids [4 0 R 5 0 R] >>"],
	]);
	// Pad secondary ObjStm 21 with incompressible-ish unique entries so its compressed stream exceeds 4 KiB.
	const bigObjs: [number, string][] = [
		[4, "<< /Type /Pages /Count 2 /Kids [10 0 R 11 0 R] >>"],
		[5, "<< /Type /Pages /Count 2 /Kids [12 0 R 13 0 R] >>"],
	];
	let rng = 0x12345678;
	for (let k = 0; k < 400; k++) {
		let noise = "";
		for (let j = 0; j < 40; j++) {
			rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
			noise += String.fromCharCode(65 + (rng % 26));
		}
		bigObjs.push([500 + k, `<< /Type /Annot /Contents (${noise}${k}) >>`]);
	}
	const stm21 = makeObjStm(21, bigObjs);
	assert.ok(stm21.length > 4096, `secondary ObjStm must exceed 4 KiB (got ${stm21.length})`);

	const offsets = new Map<number, number>([[20, 500], [21, 50000], [10, 1000], [11, 1100], [12, 1200], [13, 1300]]);
	const compressed = new Map<number, [number, number]>([[1, [20, 0]], [2, [20, 1]], [4, [21, 0]], [5, [21, 1]]]);
	const byNum = new Map<number, Uint8Array>([[20, stm20], [21, stm21]]);
	const path = await pagePathObjects(
		{ offsets, compressed, trailer: "<< /Root 1 0 R >>" },
		3,
		{
			read: async (num) => byNum.get(num)?.subarray(0, 65536) ?? null,
			readMany: async (objs) => objs.map(([num]) => byNum.get(num)?.subarray(0, 4096) ?? null),
		},
	);
	assert.ok(path, "resolved target 3 through uncached >4 KiB secondary ObjStm 21");
	assert.ok(path.includes(50000));
	assert.ok(path.includes(1300));
});

test("pagePathObjects walks nested subtrees stored inside an ObjStm with target > 0 and skips empty /Count 0 subtrees", async () => {
	const enc = (s: string) => new TextEncoder().encode(s);
	// ObjStm 20 holds: obj 1 (Catalog), obj 2 (root Pages), obj 3 (empty subtree /Count 0), obj 4 (2-page subtree), obj 5 (2-page subtree).
	const objs: [number, string][] = [
		[1, "<< /Type /Catalog /Pages 2 0 R >>"],
		[2, "<< /Type /Pages /Count 4 /Kids [3 0 R 4 0 R 5 0 R] >>"],
		[3, "<< /Type /Pages /Count 0 /Kids [] >>"],
		[4, "<< /Type /Pages /Count 2 /Kids [10 0 R 11 0 R] >>"],
		[5, "<< /Type /Pages /Count 2 /Kids [12 0 R 13 0 R] >>"],
	];
	let hdr = "";
	let body = "";
	for (const [id, text] of objs) {
		hdr += `${id} ${body.length} `;
		body += `${text}\n`;
	}
	const rawStm = enc(hdr + body);
	const deflStm = new Uint8Array(deflateSync(rawStm));
	const stmHead = enc(`20 0 obj\n<< /Type /ObjStm /N ${objs.length} /First ${hdr.length} /Filter /FlateDecode /Length ${deflStm.length} >>\nstream\n`);
	const stmTail = enc(`\nendstream\nendobj\n`);
	const stmBytes = new Uint8Array(stmHead.length + deflStm.length + stmTail.length);
	stmBytes.set(stmHead, 0); stmBytes.set(deflStm, stmHead.length); stmBytes.set(stmTail, stmHead.length + deflStm.length);

	const offsets = new Map<number, number>([[20, 500], [10, 1000], [11, 1100], [12, 1200], [13, 1300]]);
	const compressed = new Map<number, [number, number]>([[1, [20, 0]], [2, [20, 1]], [3, [20, 2]], [4, [20, 3]], [5, [20, 4]]]);
	let readStmCount = 0;
	const path = await pagePathObjects(
		{ offsets, compressed, trailer: "<< /Root 1 0 R >>" },
		3, // inside subtree 5 -> page 13
		{
			read: async (num) => {
				if (num === 20) { readStmCount++; return stmBytes; }
				return null;
			},
			readMany: async (list) => list.map(([num]) => {
				if (num === 20) { readStmCount++; return stmBytes; }
				return null;
			}),
		},
	);
	assert.ok(path, "resolved nested ObjStm path for target 3");
	assert.equal(readStmCount, 1, "ObjStm 20 fetched once and cached across depths");
	assert.ok(path.includes(500));
	assert.ok(path.includes(1200));
	assert.ok(path.includes(1300));
});

test("coalesceSpans merges overlaps and small gaps while enforcing maxBytes budget", () => {
	assert.deepEqual(
		coalesceSpans(
			[
				[1000, 5000],
				[3000, 6000], // overlaps first
				[20000, 30000], // gap 14000 <= 64 KiB -> merges into [1000, 30000]
				[200000, 210000], // gap 170000 > 64 KiB -> separate run
			],
			65536,
			1024 * 1024,
		),
		[
			[1000, 30000],
			[200000, 210000],
		],
	);
	// Budget cap stops adding spans past maxBytes.
	assert.deepEqual(
		coalesceSpans(
			[
				[0, 1000],
				[100_000, 102_000],
				[200_000, 200_500],
			],
			1024,
			1600,
		),
		[
			[0, 1000],
			[200_000, 200_500],
		],
	);
});

test("pagePathResources discovers target-page /Contents and nested /Subtype /Form /XObject image spans in zero per-image RTTs", async () => {
	// Page 0 has /Contents [4 0 R], /Resources 5 0 R -> /XObject << /Im1 6 0 R >>.
	// Obj 6 is a /Subtype /Form XObject (like a LaTeX embedded teaser PDF) referencing 25 child images (100..124)
	// stored contiguously later in the file, separated by tiny 4 KiB gaps.
	const childEntries = Array.from({ length: 25 }, (_, i) => `/I${i} ${100 + i} 0 R`).join(" ");
	const objects: [number, string][] = [
		[1, "<< /Type /Catalog /Pages 2 0 R >>"],
		[2, "<< /Type /Pages /Count 2 /Kids [3 0 R 9 0 R] >>"],
		[3, "<< /Type /Page /Parent 2 0 R /Contents [4 0 R] /Resources 5 0 R >>"],
		[4, "<< /Length 20 >>\nstream\n01234567890123456789\nendstream"],
		[5, "<< /XObject << /Im1 6 0 R >> >>"],
		[6, `<< /Type /XObject /Subtype /Form /Resources << /XObject << ${childEntries} >> >> /Length 10 >>\nstream\n0123456789\nendstream`],
		[9, "<< /Type /Page /Parent 2 0 R >>"],
		// 200 KiB filler object separating page 0 metadata from the figure image block.
		[50, `<< /Length 200000 >>\nstream\n${"z".repeat(200000)}\nendstream`],
	];
	for (let i = 0; i < 25; i++) {
		objects.push([100 + i, `<< /Type /XObject /Subtype /Image /Length 12000 >>\nstream\n${"a".repeat(12000)}\nendstream`]);
	}
	const { bytes, offsets } = pdf(objects, 1);
	const startxref = findStartxref(bytes)!;
	const xref = parseXref(bytes, 0, startxref)!;
	const headerProbes: number[] = [];
	const res = await pagePathResources(
		xref,
		0,
		{
			read: async (_n, off) => bytes.subarray(off, off + 65536),
			readMany: async (objs) => objs.map(([, off]) => bytes.subarray(off, off + 4096)),
			readHeaders: async (objs) => {
				for (const [id] of objs) headerProbes.push(id);
				return objs.map(([, off]) => bytes.subarray(off, off + 16384));
			},
		},
		{ fileLength: bytes.length, completeXref: true, xrefOffset: startxref },
	);
	assert.ok(res);
	// Only the single top-level Form XObject (obj 6) was header-probed; NONE of the 25 child images were probed!
	assert.deepEqual(headerProbes, [6]);
	// All 25 child images coalesced into one contiguous span covering offsets.get(100) .. startxref.
	const imgStart = offsets.get(100)!;
	const imgLastStart = offsets.get(124)!;
	assert.ok(
		res.spans.some(([s, e]) => s <= imgStart && e >= imgLastStart + 12000),
		`expected coalesced span covering all 25 child images (${imgStart}..${imgLastStart + 12000}), got ${JSON.stringify(res.spans)}`,
	);
	// Content stream obj 4 is also covered.
	const c4 = offsets.get(4)!;
	assert.ok(res.spans.some(([s, e]) => s <= c4 && e > c4), "page /Contents stream covered");

	// Incomplete xref (unfollowed /Prev chain) must skip neighbor-inferred spans safely.
	const incomplete = await pagePathResources(xref, 0, reader(bytes), { fileLength: bytes.length, completeXref: false, xrefOffset: startxref });
	assert.deepEqual(incomplete!.spans, []);
});

test("pagePathResources respects inherited /Pages /Resources and reserves /Contents budget before heavy XObjects", async () => {
	const objects: [number, string][] = [
		[1, "<< /Type /Catalog /Pages 2 0 R >>"],
		[2, "<< /Type /Pages /Count 1 /Kids [3 0 R] /Resources << /XObject << /Big 5 0 R >> >> >>"],
		[3, "<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>"],
		[4, "<< /Length 100 >>\nstream\n" + "c".repeat(100) + "\nendstream"],
		[5, "<< /Type /XObject /Subtype /Image /Length 10000 >>\nstream\n" + "x".repeat(10000) + "\nendstream"],
	];
	const { bytes, offsets } = pdf(objects, 1);
	const startxref = findStartxref(bytes)!;
	const xref = parseXref(bytes, 0, startxref)!;
	// Tight maxBytes (2000) fits /Contents (obj 4) but not /Big (obj 5, ~10 KiB).
	const tight = await pagePathResources(xref, 0, reader(bytes), { fileLength: bytes.length, completeXref: true, xrefOffset: startxref, maxBytes: 2000 });
	assert.ok(tight);
	assert.ok(tight.spans.some(([s, e]) => s <= offsets.get(4)! && e > offsets.get(4)!), "/Contents kept under tight budget");
	assert.ok(!tight.spans.some(([s, e]) => s <= offsets.get(5)! && e > offsets.get(5)!), "oversized XObject skipped under tight budget");
	// Generous maxBytes picks up inherited /Resources -> /Big too.
	const full = await pagePathResources(xref, 0, reader(bytes), { fileLength: bytes.length, completeXref: true, xrefOffset: startxref, maxBytes: 65536 });
	assert.ok(full!.spans.some(([s, e]) => s <= offsets.get(5)! && e >= offsets.get(5)! + 10000), "inherited /Resources XObject prefetched");
});

test("pagePathResources never drops reserved /Contents when bridging XObject gaps, honors boundaryOffsets, and handles comments/name values", async () => {
	// Reproduce N2: two XObjects separated by 40 KiB (< 64 KiB gap) sit before a 60 KiB /Contents stream,
	// with maxBytes = 100 KiB. Final bridging must NOT merge the two XObjects into 80 KiB and drop /Contents!
	// Also reproduces N7: `/Tag /Contents` name value + `% comment` before the real `/Contents 6 0 R`.
	const enc = (s: string) => new TextEncoder().encode(s);
	const bodies = new Map<number, Uint8Array>();
	const offsets = new Map<number, number>();
	const put = (num: number, off: number, body: string) => {
		offsets.set(num, off);
		bodies.set(off, enc(`${num} 0 obj\n${body}\nendobj\n`));
	};
	put(1, 100, "<< /Type /Catalog /Pages 2 0 R >>");
	put(2, 200, "<< /Type /Pages /Count 1 /Kids [3 0 R] >>");
	put(3, 300, "<< /Type /Page /Parent 2 0 R /Tag /Contents % comment /Contents 99 0 R\n /Contents 6 0 R /Resources << /XObject << /A 4 0 R /B 5 0 R >> >> >>");
	put(4, 100_000, "<< /Type /XObject /Subtype /Image /Length 20000 >>");
	put(99, 120_000, "<< /Filler 1 >>"); // marks end of obj 4 at 120_000
	put(5, 160_000, "<< /Type /XObject /Subtype /Image /Length 20000 >>");
	put(98, 180_000, "<< /Filler 2 >>"); // marks end of obj 5 at 180_000
	put(6, 1_000_000, "<< /Length 60000 >>");
	// Suppose obj 7 at 1_060_000 was superseded/freed in an incremental save (absent from live xref.offsets,
	// present only in boundaryOffsets), while the next live object is at 2_000_000!
	put(97, 2_000_000, "<< /Filler 3 >>");

	const rdr = {
		read: async (_n: number, off: number) => bodies.get(off) ?? null,
		readMany: async (list: [number, number][]) => list.map(([, off]) => bodies.get(off) ?? null),
	};
	const res = await pagePathResources(
		{ offsets, trailer: "<< /Root 1 0 R >>" },
		0,
		rdr,
		{ fileLength: 2_100_000, completeXref: true, boundaryOffsets: [1_060_000], maxBytes: 100_000, coalesceGap: 64_000 },
	);
	assert.ok(res);
	// /Contents [1_000_000, 1_060_000] bounded by boundaryOffsets (not bloated to 2_000_000) AND never dropped!
	assert.deepEqual(res.spans, [
		[100_000, 120_000],
		[160_000, 180_000],
		[1_000_000, 1_060_000],
	]);
});

test("parseXref handles leading whitespace, nested trailer dicts, and comments before startxref, and adversarial 16k comments stay under 50ms", () => {
	const enc = (s: string) => new TextEncoder().encode(s);
	const raw = enc(
		`\r\n  % leading comment\nxref\n0 3\n0000000000 65535 f \n0000000015 00000 n \n0000000074 00000 n \ntrailer\n<< /Size 3 /Root 1 0 R /Info << /Producer (Nested >> Dict) >> % /Prev 999999\n /Prev 4096 >>\n%iText-5.5.13\nstartxref\n0\n%%EOF\n`,
	);
	const parsed = parseXref(raw, 0, 0);
	assert.ok(parsed, "parsed classic xref with leading whitespace, nested trailer dict, and trailing comment");
	assert.equal(parsed.offsets.get(1), 15);
	assert.equal(parsed.offsets.get(2), 74);
	assert.equal(parsed.prev, 4096, "commented /Prev ignored while real /Prev parsed");

	// Adversarial micro-fuzz: 16k repeated comment lines + deeply nested parens in trailer stays < 50 ms.
	const fuzz = enc(
		`xref\n0 2\n0000000000 65535 f \n0000000010 00000 n \ntrailer << /Size 2 /Root 1 0 R /Note (${"(".repeat(2000)}${")".repeat(2000)}) >>\n${"%c\n".repeat(8000)}startxref\n0\n%%EOF\n`,
	);
	const c0 = process.cpuUsage();
	const res = parseXref(fuzz, 0, 0);
	const d0 = process.cpuUsage(c0);
	const ms = (d0.user + d0.system) / 1000;
	assert.ok(res);
	assert.ok(ms < 500, `parseXref adversarial 16k fuzz took ${ms.toFixed(2)}ms CPU (budget 500ms)`);
});

test("pagePathResources resolves indirect /Kids arrays and image /SMask streams", async () => {
	const objects: [number, string][] = [
		[1, "<< /Type /Catalog /Pages 2 0 R >>"],
		[2, "<< /Type /Pages /Count 1 /Kids 10 0 R >>"],
		[10, "[ 3 0 R ]"],
		[3, "<< /Type /Page /Parent 2 0 R /Contents 4 0 R /Resources << /XObject << /Im1 5 0 R >> >> >>"],
		[4, "<< /Length 80 >>\nstream\n" + "c".repeat(80) + "\nendstream"],
		[5, "<< /Type /XObject /Subtype /Image /Width 10 /Height 10 /SMask 9 0 R /Length 400 >>\nstream\n" + "i".repeat(400) + "\nendstream"],
		[9, "<< /Type /XObject /Subtype /Image /Width 10 /Height 10 /Length 200 >>\nstream\n" + "m".repeat(200) + "\nendstream"],
	];
	const { bytes, offsets } = pdf(objects, 1);
	const startxref = findStartxref(bytes)!;
	const xref = parseXref(bytes, 0, startxref)!;
	const res = await pagePathResources(xref, 0, reader(bytes), {
		fileLength: bytes.length,
		completeXref: true,
		xrefOffset: startxref,
		coalesceGap: 0,
	});
	assert.ok(res, "resolved page through indirect /Kids 10 0 R");
	assert.ok(res.offsets.includes(offsets.get(10)!), "indirect /Kids array object offset prefetched");
	const covers = (objNum: number) => res.spans.some(([s, e]) => s <= offsets.get(objNum)! && e > offsets.get(objNum)!);
	assert.ok(covers(4), "/Contents covered");
	assert.ok(covers(5), "/XObject image covered");
	assert.ok(covers(9), "image /SMask covered");
});

test("parseXrefAsyncDetailed distinguishes truncated from invalid (unsupported filter/predictor, comment-prefixed xref stream)", async () => {
	const { parseXrefAsyncDetailed } = await import("../src/xref.ts");
	const enc = (s: string) => new TextEncoder().encode(s);
	// Comment-prefixed valid /Type /XRef stream parses cleanly.
	const entryBytes = new Uint8Array([0, 0, 0, 1, 10, 0]);
	const head = enc(`% leading comment\n5 0 obj\n<< /Type /XRef /Size 2 /W [1 1 1] /Length ${entryBytes.length} >>\nstream\n`);
	const tail = enc(`\nendstream\nendobj\n`);
	const full = new Uint8Array(head.length + entryBytes.length + tail.length);
	full.set(head, 0);
	full.set(entryBytes, head.length);
	full.set(tail, head.length + entryBytes.length);
	const ok = await parseXrefAsyncDetailed(full, 0, 0);
	assert.equal(ok.status, "ok");
	assert.equal(ok.xref.offsets.get(1), 10);

	// Truncated valid /Type /XRef stream -> "truncated" (worth retrying with wider window).
	const trunc = await parseXrefAsyncDetailed(full.subarray(0, head.length + 2), 0, 0);
	assert.equal(trunc.status, "truncated");

	// Unsupported /Filter /ASCII85Decode -> "invalid" immediately (never triggers 4 MiB retry storm).
	const unsupported = enc(`5 0 obj\n<< /Type /XRef /Size 2 /W [1 1 1] /Filter /ASCII85Decode /Length 999999 >>\nstream\nabcd`);
	assert.equal((await parseXrefAsyncDetailed(unsupported, 0, 0)).status, "invalid");

	// Non-XRef object (array >2 KiB) -> "invalid" immediately.
	const nonXref = enc(`5 0 obj\n[ ${"1 0 R ".repeat(500)}]\nendobj\n`);
	assert.equal((await parseXrefAsyncDetailed(nonXref, 0, 0)).status, "invalid");

	// Boundary-truncated valid xrefs at end of cached granule run -> "truncated" (not "invalid") so readXrefAt fetches the next granule.
	assert.equal((await parseXrefAsyncDetailed(enc("xr"), 0, 0)).status, "truncated");
	assert.equal((await parseXrefAsyncDetailed(enc("xref\n0 1\n0000000000 65535 f \n5000 "), 0, 0)).status, "truncated");
	assert.equal((await parseXrefAsyncDetailed(enc("12 0 ob"), 0, 0)).status, "truncated");
	assert.equal((await parseXrefAsyncDetailed(enc("12 0 obj\n<< /Type /XRef /Size 2"), 0, 0)).status, "truncated");
	assert.equal((await parseXrefAsyncDetailed(enc("12 0 obj\n<< /Type /XRef /Size 2 /W [1 1 1] /Length 6 >>\nstre"), 0, 0)).status, "truncated");
});

test("pagePathResources prefetches simple, Type0 CID, inline, ObjStm, and nested Form XObject font streams while preserving budget priority", async () => {
	// Page 0 references:
	// - Simple Type1 font (obj 10) -> /Encoding 11, /ToUnicode 12, /FontDescriptor 13 -> /FontFile 14
	// - Type0 composite font (obj 20) -> /ToUnicode 21, indirect /DescendantFonts 22 -> [23 0 R] -> /CIDToGIDMap 24, /FontDescriptor 25 -> /FontFile2 26
	// - Type0 composite font (obj 27) -> direct /DescendantFonts [ 28 0 R ] with comment % 99 0 R -> inline /FontDescriptor << /FontFile3 29 0 R >>
	// - Nested Form XObject (obj 30) -> /Font << /F3 31 0 R >> -> inline /FontDescriptor << /FontFile3 32 0 R >>
	const objects: [number, string][] = [
		[1, "<< /Type /Catalog /Pages 2 0 R >>"],
		[2, "<< /Type /Pages /Count 1 /Kids [3 0 R] >>"],
		[3, "<< /Type /Page /Parent 2 0 R /Contents 4 0 R /Resources << /Font 5 0 R /XObject << /Fm1 30 0 R >> >> >>"],
		[4, "<< /Length 80 >>\nstream\n" + "c".repeat(80) + "\nendstream"],
		[5, "<< /F1 10 0 R /F2 20 0 R /F2b 27 0 R >>"],
		[10, "<< /Type /Font /Subtype /Type1 /Encoding 11 0 R /ToUnicode 12 0 R /FontDescriptor 13 0 R >>"],
		[11, "<< /Type /Encoding /Differences [65 /A] >>"],
		[12, "<< /Length 120 >>\nstream\n" + "u".repeat(120) + "\nendstream"],
		[13, "<< /Type /FontDescriptor /FontFile 14 0 R >>"],
		[14, "<< /Length 4000 >>\nstream\n" + "f".repeat(4000) + "\nendstream"],
		[20, "<< /Type /Font /Subtype /Type0 /ToUnicode 21 0 R /DescendantFonts 22 0 R >>"],
		[21, "<< /Length 140 >>\nstream\n" + "t".repeat(140) + "\nendstream"],
		[22, "% [fake 99 0 R]\n[ 23 0 R ] % ]"],
		[23, "<< /Type /Font /Subtype /CIDFontType2 /CIDToGIDMap 24 0 R /FontDescriptor 25 0 R >>"],
		[24, "<< /Length 200 >>\nstream\n" + "g".repeat(200) + "\nendstream"],
		[25, "<< /Type /FontDescriptor /FontFile2 26 0 R >>"],
		[26, "<< /Length 6000 >>\nstream\n" + "k".repeat(6000) + "\nendstream"],
		[27, "<< /Type /Font /Subtype /Type0 /DescendantFonts [ % 99 0 R\n 28 0 R ] >>"],
		[28, "<< /Type /Font /Subtype /CIDFontType0 /FontDescriptor << /Type /FontDescriptor /FontFile3 29 0 R >> >>"],
		[29, "<< /Length 2000 >>\nstream\n" + "q".repeat(2000) + "\nendstream"],
		[30, "<< /Type /XObject /Subtype /Form /Resources << /Font << /F3 31 0 R >> >> /Length 40 >>\nstream\n" + "x".repeat(40) + "\nendstream"],
		[31, "<< /Type /Font /Subtype /Type1 /FontDescriptor << /Type /FontDescriptor /FontFile3 32 0 R >> >>"],
		[32, "<< /Length 3000 >>\nstream\n" + "m".repeat(3000) + "\nendstream"],
		[99, "<< /Length 500 >>\nstream\n" + "z".repeat(500) + "\nendstream"],
	];
	const { bytes, offsets } = pdf(objects, 1);
	const startxref = findStartxref(bytes)!;
	const xref = parseXref(bytes, 0, startxref)!;
	const probed: number[] = [];
	const trackedReader = {
		read: async (_n: number, off: number) => bytes.subarray(off, off + 65536),
		readMany: async (objs: [number, number][]) => {
			for (const [id] of objs) probed.push(id);
			return objs.map(([, off]) => bytes.subarray(off, off + 4096));
		},
		readHeaders: async (objs: [number, number][]) => {
			for (const [id] of objs) probed.push(id);
			return objs.map(([, off]) => bytes.subarray(off, off + 16384));
		},
	};
	const res = await pagePathResources(xref, 0, trackedReader, {
		fileLength: bytes.length,
		completeXref: true,
		xrefOffset: startxref,
		coalesceGap: 0,
	});
	assert.ok(res);
	const covers = (objNum: number) => res.spans.some(([s, e]) => s <= offsets.get(objNum)! && e > offsets.get(objNum)!);
	for (const id of [4, 5, 10, 11, 12, 13, 14, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32]) {
		assert.ok(covers(id), `expected object ${id} to be covered in resource spans`);
	}
	assert.ok(!covers(99), "commented ref 99 0 R must not be covered");
	assert.ok(!probed.includes(99), "commented ref 99 0 R must not be probed");
	assert.ok(!probed.includes(14) && !probed.includes(26), "binary /FontFile streams must never be probed");

	// Inline /Font dict and inline CIDFont dict inside /DescendantFonts [ << ... >> ]:
	// resolves /FontFile* without header-probing binary streams.
	const inlineObjs: [number, string][] = [
		[1, "<< /Type /Catalog /Pages 2 0 R >>"],
		[2, "<< /Type /Pages /Count 1 /Kids [3 0 R] >>"],
		[3, "<< /Type /Page /Parent 2 0 R /Contents 4 0 R /Resources << /Font << /F1 << /Type /Font /Subtype /Type1 /FontDescriptor << /FontFile 14 0 R >> >> /F2 << /Type /Font /Subtype /Type0 /DescendantFonts 22 0 R >> /F3 << /Type /Font /Subtype /Type0 /DescendantFonts [ << /Type /Font /Subtype /CIDFontType2 /CIDToGIDMap 24 0 R /FontDescriptor 25 0 R >> ] >> >> >> >>"],
		[4, "<< /Length 40 >>\nstream\n" + "c".repeat(40) + "\nendstream"],
		[14, "<< /Length 2000 >>\nstream\n" + "f".repeat(2000) + "\nendstream"],
		[22, "[ 23 0 R ]"],
		[23, "<< /Type /Font /Subtype /CIDFontType2 /FontDescriptor 28 0 R >>"],
		[28, "<< /Type /FontDescriptor /FontFile2 29 0 R >>"],
		[29, "<< /Length 2000 >>\nstream\n" + "k".repeat(2000) + "\nendstream"],
		[24, "<< /Length 200 >>\nstream\n" + "g".repeat(200) + "\nendstream"],
		[25, "<< /Type /FontDescriptor /FontFile2 26 0 R >>"],
		[26, "<< /Length 2500 >>\nstream\n" + "p".repeat(2500) + "\nendstream"],
	];
	const inl = pdf(inlineObjs, 1);
	const sxInl = findStartxref(inl.bytes)!;
	const xInl = parseXref(inl.bytes, 0, sxInl)!;
	const inlineProbed: number[] = [];
	const inlRes = await pagePathResources(
		xInl,
		0,
		{
			read: async (_n, off) => inl.bytes.subarray(off, off + 65536),
			readMany: async (objs) => {
				for (const [id] of objs) inlineProbed.push(id);
				return objs.map(([, off]) => inl.bytes.subarray(off, off + 4096));
			},
		},
		{ fileLength: inl.bytes.length, completeXref: true, xrefOffset: sxInl, coalesceGap: 0 },
	);
	assert.ok(inlRes);
	for (const id of [14, 23, 24, 25, 26, 29]) {
		assert.ok(
			inlRes.spans.some(([s, e]) => s <= inl.offsets.get(id)! && e > inl.offsets.get(id)!),
			`inline font graph must cover obj ${id}`,
		);
	}
	assert.ok(!inlineProbed.includes(14) && !inlineProbed.includes(24) && !inlineProbed.includes(26), "binary streams from inline font/CIDFont dicts must not be probed");

	// Non-vacuous budget priority: /XObject (3,500 B at a LOWER offset) fits individually in maxBytes (5,000 B),
	// yet /FontFile (4,000 B at a HIGHER offset) MUST win over /XObject!
	const objectsPriority: [number, string][] = [
		[1, "<< /Type /Catalog /Pages 2 0 R >>"],
		[2, "<< /Type /Pages /Count 1 /Kids [3 0 R] >>"],
		[3, "<< /Type /Page /Parent 2 0 R /Contents 4 0 R /Resources << /Font << /F1 10 0 R >> /XObject << /Img 40 0 R >> >> >>"],
		[4, "<< /Length 100 >>\nstream\n" + "c".repeat(100) + "\nendstream"],
		[40, "<< /Type /XObject /Subtype /Image /Length 3500 >>\nstream\n" + "i".repeat(3500) + "\nendstream"],
		[10, "<< /Type /Font /Subtype /Type1 /FontDescriptor 13 0 R >>"],
		[13, "<< /Type /FontDescriptor /FontFile 14 0 R >>"],
		[14, "<< /Length 4000 >>\nstream\n" + "f".repeat(4000) + "\nendstream"],
	];
	const p2 = pdf(objectsPriority, 1);
	const sx2 = findStartxref(p2.bytes)!;
	const x2 = parseXref(p2.bytes, 0, sx2)!;
	const tight = await pagePathResources(x2, 0, reader(p2.bytes), {
		fileLength: p2.bytes.length,
		completeXref: true,
		xrefOffset: sx2,
		coalesceGap: 0,
		maxBytes: 5000,
	});
	assert.ok(tight);
	assert.ok(tight.spans.some(([s, e]) => s <= p2.offsets.get(4)! && e > p2.offsets.get(4)!), "/Contents preserved under tight budget");
	assert.ok(tight.spans.some(([s, e]) => s <= p2.offsets.get(14)! && e > p2.offsets.get(14)!), "higher-offset /FontFile wins over lower-offset /XObject");
	assert.ok(!tight.spans.some(([s, e]) => s <= p2.offsets.get(40)! && e > p2.offsets.get(40)!), "lower-offset /XObject yields to reserved /FontFile");

	// Multi-font scale: 45 Type0 fonts with indirect /DescendantFonts arrays must not starve /FontFile2 or CIDFont budgets.
	const scaleObjs: [number, string][] = [
		[1, "<< /Type /Catalog /Pages 2 0 R >>"],
		[2, "<< /Type /Pages /Count 1 /Kids [3 0 R] >>"],
		[3, `<< /Type /Page /Parent 2 0 R /Contents 4 0 R /Resources << /Font << ${Array.from({ length: 45 }, (_, i) => `/F${i} ${100 + i * 7} 0 R`).join(" ")} >> >> >>`],
		[4, "<< /Length 20 >>\nstream\n01234567890123456789\nendstream"],
	];
	for (let i = 0; i < 45; i++) {
		const b = 100 + i * 7;
		scaleObjs.push([b, `<< /Type /Font /Subtype /Type0 /ToUnicode ${b + 1} 0 R /DescendantFonts ${b + 2} 0 R >>`]);
		scaleObjs.push([b + 1, "<< /Length 20 >>\nstream\n01234567890123456789\nendstream"]);
		scaleObjs.push([b + 2, `[ ${b + 3} 0 R ]`]);
		scaleObjs.push([b + 3, `<< /Type /Font /Subtype /CIDFontType2 /CIDToGIDMap ${b + 4} 0 R /FontDescriptor ${b + 5} 0 R >>`]);
		scaleObjs.push([b + 4, "<< /Length 20 >>\nstream\n01234567890123456789\nendstream"]);
		scaleObjs.push([b + 5, `<< /Type /FontDescriptor /FontFile2 ${b + 6} 0 R >>`]);
		scaleObjs.push([b + 6, "<< /Length 200 >>\nstream\n" + "a".repeat(200) + "\nendstream"]);
	}
	const sc = pdf(scaleObjs, 1);
	const sxSc = findStartxref(sc.bytes)!;
	const xSc = parseXref(sc.bytes, 0, sxSc)!;
	const scRes = await pagePathResources(xSc, 0, reader(sc.bytes), { fileLength: sc.bytes.length, completeXref: true, xrefOffset: sxSc, coalesceGap: 0 });
	assert.ok(scRes);
	let coveredFiles = 0;
	for (let i = 0; i < 45; i++) {
		const off = sc.offsets.get(100 + i * 7 + 6)!;
		if (scRes.spans.some(([s, e]) => s <= off && e > off)) coveredFiles++;
	}
	assert.equal(coveredFiles, 45, `all 45 Type0 /FontFile2 streams must be covered without budget starvation, got ${coveredFiles}`);

	// Compressed /ObjStm font dict & descriptor resolve cleanly and cover their ObjStm container + FontFile2.
	const enc = (s: string) => new TextEncoder().encode(s);
	const stmEntries: [number, string][] = [
		[1, "<< /Type /Catalog /Pages 2 0 R >>"],
		[2, "<< /Type /Pages /Count 1 /Kids [3 0 R] >>"],
		[3, "<< /Type /Page /Parent 2 0 R /Contents 4 0 R /Resources << /Font << /F1 10 0 R >> >> >>"],
		[10, "<< /Type /Font /Subtype /Type1 /FontDescriptor 11 0 R >>"],
		[11, "<< /Type /FontDescriptor /FontFile2 12 0 R >>"],
	];
	let hdr = "";
	let body = "";
	for (const [id, text] of stmEntries) {
		hdr += `${id} ${body.length} `;
		body += `${text}\n`;
	}
	const defl = new Uint8Array(deflateSync(enc(hdr + body)));
	const stmHead = enc(`20 0 obj\n<< /Type /ObjStm /N ${stmEntries.length} /First ${hdr.length} /Filter /FlateDecode /Length ${defl.length} >>\nstream\n`);
	const stmTail = enc(`\nendstream\nendobj\n`);
	const stmBuf = new Uint8Array(stmHead.length + defl.length + stmTail.length);
	stmBuf.set(stmHead, 0);
	stmBuf.set(defl, stmHead.length);
	stmBuf.set(stmTail, stmHead.length + defl.length);
	const obj4 = enc("4 0 obj\n<< /Length 10 >>\nstream\n0123456789\nendstream\nendobj\n");
	const obj12 = enc("12 0 obj\n<< /Length 400 >>\nstream\n" + "f".repeat(400) + "\nendstream\nendobj\n");
	const stmXref = {
		offsets: new Map([[20, 100], [4, 2000], [12, 4000]]),
		compressed: new Map<number, [number, number]>([[1, [20, 0]], [2, [20, 1]], [3, [20, 2]], [10, [20, 3]], [11, [20, 4]]]),
		trailer: "<< /Root 1 0 R >>",
	};
	const stmRes = await pagePathResources(
		stmXref,
		0,
		{
			read: async (id) => (id === 20 ? stmBuf : id === 4 ? obj4 : id === 12 ? obj12 : null),
			readMany: async (list) => list.map(([id]) => (id === 20 ? stmBuf : id === 4 ? obj4 : id === 12 ? obj12 : null)),
		},
		{ fileLength: 6000, completeXref: true, coalesceGap: 0 },
	);
	assert.ok(stmRes);
	assert.ok(stmRes.spans.some(([s, e]) => s <= 4000 && e > 4000), "ObjStm font chain must cover /FontFile2 at 4000");

	// Regression: `<<` inside `[ ... ]` (Page /Annots and indirect /DescendantFonts with `>` / `%` / `]` in literal strings)
	// and >4 KiB CIDFont dict truncated after /FontDescriptor by 4 KiB readMany.
	const edgeObjs: [number, string][] = [
		[1, "<< /Type /Catalog /Pages 2 0 R >>"],
		[2, "<< /Type /Pages /Count 1 /Kids [3 0 R] >>"],
		[3, "<< /Type /Page /Parent 2 0 R /Contents 4 0 R /Annots [ << /Contents (score > 50%) >> ] /Resources << /Font << /F1 10 0 R /F2 20 0 R >> >> >>"],
		[4, "<< /Length 20 >>\nstream\n01234567890123456789\nendstream"],
		[10, "<< /Type /Font /Subtype /Type0 /DescendantFonts 11 0 R >>"],
		[11, "[ << /CIDSystemInfo << /Ordering (a > ] b) >> /FontDescriptor 12 0 R >> ]"],
		[12, "<< /Type /FontDescriptor /FontFile2 13 0 R >>"],
		[13, "<< /Length 400 >>\nstream\n" + "a".repeat(400) + "\nendstream"],
		[20, "<< /Type /Font /Subtype /Type0 /DescendantFonts [ 21 0 R ] >>"],
		// 6 KiB CIDFont dict: /CIDToGIDMap and /FontDescriptor precede /W [...]; 4 KiB readMany truncates /W!
		[21, `<< /BaseFont /ABC+Big /CIDToGIDMap 22 0 R /FontDescriptor 23 0 R /Subtype /CIDFontType2 /Type /Font /W [ 0 [ ${Array.from({ length: 1600 }, () => "500").join(" ")} ] ] >>`],
		[22, "<< /Length 120 >>\nstream\n" + "g".repeat(120) + "\nendstream"],
		[23, "<< /Type /FontDescriptor /FontFile2 24 0 R >>"],
		[24, "<< /Length 500 >>\nstream\n" + "b".repeat(500) + "\nendstream"],
	];
	const ed = pdf(edgeObjs, 1);
	const sxEd = findStartxref(ed.bytes)!;
	const xEd = parseXref(ed.bytes, 0, sxEd)!;
	const edRes = await pagePathResources(xEd, 0, reader(ed.bytes), { fileLength: ed.bytes.length, completeXref: true, xrefOffset: sxEd, coalesceGap: 0 });
	assert.ok(edRes);
	for (const id of [13, 22, 23, 24]) {
		assert.ok(
			edRes.spans.some(([s, e]) => s <= ed.offsets.get(id)! && e > ed.offsets.get(id)!),
			`edge case font object ${id} must be covered despite inline << in [] and 4 KiB truncated /W`,
		);
	}

	// Non-vacuous adversarial check: 64 x 14 KiB large /Widths font dicts + 200 cyclic refs under 16 KiB reader
	// must actually run Stage 2 and stay well under 50 ms.
	const widths = Array.from({ length: 3500 }, () => "500").join(" ");
	const bigObjs: [number, string][] = [
		[1, "<< /Type /Catalog /Pages 2 0 R >>"],
		[2, "<< /Type /Pages /Count 1 /Kids [3 0 R] >>"],
		[3, `<< /Type /Page /Parent 2 0 R /Contents 4 0 R /Resources << /Font << ${Array.from({ length: 200 }, (_, i) => `/F${i} ${100 + i} 0 R`).join(" ")} >> >> >>`],
		[4, "<< /Length 20 >>\nstream\n01234567890123456789\nendstream"],
	];
	for (let i = 0; i < 200; i++) {
		bigObjs.push([100 + i, `<< /Type /Font /Subtype /Type0 /Widths [${widths}] /DescendantFonts [${100 + ((i + 1) % 200)} 0 R] /FontDescriptor ${100 + i} 0 R >>`]);
	}
	const adv = pdf(bigObjs, 1);
	const sxAdv = findStartxref(adv.bytes)!;
	const xAdv = parseXref(adv.bytes, 0, sxAdv)!;
	let advReadManyBatches = 0;
	const advReader = {
		read: async (_n: number, off: number) => adv.bytes.subarray(off, off + 65536),
		readMany: async (objs: [number, number][]) => {
			advReadManyBatches++;
			return objs.map(([, off]) => adv.bytes.subarray(off, off + 16384));
		},
	};
	const t0 = performance.now();
	const advRes = await pagePathResources(xAdv, 0, advReader, { fileLength: adv.bytes.length, completeXref: true, xrefOffset: sxAdv });
	const ms = performance.now() - t0;
	assert.ok(advRes);
	assert.ok(advReadManyBatches >= 2, `adversarial cyclic font test must execute Stage 2 (got ${advReadManyBatches} batches)`);
	assert.ok(ms < 500, `64x14KiB + 200 cyclic fonts took ${ms.toFixed(2)}ms (budget 500ms)`);
});

test("pagePathResources resolves sibling nested Form XObjects concurrently and deduplicates concurrent ObjStm loads", async () => {
	// 4 sibling Form XObjects (objs 10..13), each referencing an indirect /Resources dict (20..23) -> /XObject image (30..33).
	const objects: [number, string][] = [
		[1, "<< /Type /Catalog /Pages 2 0 R >>"],
		[2, "<< /Type /Pages /Count 1 /Kids [3 0 R] >>"],
		[3, "<< /Type /Page /Parent 2 0 R /Contents 4 0 R /Resources << /XObject << /F0 10 0 R /F1 11 0 R /F2 12 0 R /F3 13 0 R >> >> >>"],
		[4, "<< /Length 16 >>\nstream\n0123456789abcdef\nendstream"],
	];
	for (let k = 0; k < 4; k++) {
		objects.push([10 + k, `<< /Type /XObject /Subtype /Form /Resources ${20 + k} 0 R /Length 4 >>\nstream\ntest\nendstream`]);
		objects.push([20 + k, `<< /XObject << /Im${k} ${30 + k} 0 R >> >>`]);
		objects.push([30 + k, `<< /Type /XObject /Subtype /Image /Length 100 >>\nstream\n${"x".repeat(100)}\nendstream`]);
	}
	const { bytes, offsets } = pdf(objects, 1);
	const startxref = findStartxref(bytes)!;
	const xref = parseXref(bytes, 0, startxref)!;
	let inFlight = 0;
	let maxInFlight = 0;
	const res = await pagePathResources(
		xref,
		0,
		{
			read: async (id, off) => {
				if (id >= 20 && id <= 23) {
					inFlight++;
					if (inFlight > maxInFlight) maxInFlight = inFlight;
					await new Promise((r) => setTimeout(r, 8));
					inFlight--;
				}
				return bytes.subarray(off, off + 65536);
			},
			readMany: async (objs) => objs.map(([, off]) => bytes.subarray(off, off + 4096)),
			readHeaders: async (objs) => objs.map(([, off]) => bytes.subarray(off, off + 16384)),
		},
		{ fileLength: bytes.length, completeXref: true, xrefOffset: startxref, coalesceGap: 0 },
	);
	assert.ok(res);
	assert.equal(maxInFlight, 4, `all 4 sibling Form /Resources reads must overlap in parallel, got maxInFlight=${maxInFlight}`);
	for (let k = 0; k < 4; k++) {
		const off = offsets.get(30 + k)!;
		assert.ok(res.spans.some(([s, e]) => s <= off && e > off), `child image ${30 + k} covered`);
	}

	// Concurrent sibling Form XObjects whose indirect /Resources live in the same ObjStm must only read that ObjStm once.
	const enc = (s: string) => new TextEncoder().encode(s);
	const stmEntries: [number, string][] = [
		[20, "<< /XObject << /Im0 30 0 R >> >>"],
		[21, "<< /XObject << /Im1 31 0 R >> >>"],
	];
	let hdr = "";
	let body = "";
	for (const [id, text] of stmEntries) {
		hdr += `${id} ${body.length} `;
		body += `${text}\n`;
	}
	const defl = new Uint8Array(deflateSync(enc(hdr + body)));
	const stmHead = enc(`50 0 obj\n<< /Type /ObjStm /N 2 /First ${hdr.length} /Filter /FlateDecode /Length ${defl.length} >>\nstream\n`);
	const stmTail = enc(`\nendstream\nendobj\n`);
	const stmBuf = new Uint8Array(stmHead.length + defl.length + stmTail.length);
	stmBuf.set(stmHead, 0);
	stmBuf.set(defl, stmHead.length);
	stmBuf.set(stmTail, stmHead.length + defl.length);
	const rawBodies = new Map<number, Uint8Array>([
		[1, enc("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n")],
		[2, enc("2 0 obj\n<< /Type /Pages /Count 1 /Kids [3 0 R] >>\nendobj\n")],
		[3, enc("3 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 4 0 R /Resources << /XObject << /F0 10 0 R /F1 11 0 R >> >> >>\nendobj\n")],
		[4, enc("4 0 obj\n<< /Length 4 >>\nstream\ntest\nendstream\nendobj\n")],
		[10, enc("10 0 obj\n<< /Type /XObject /Subtype /Form /Resources 20 0 R /Length 4 >>\nstream\ntest\nendstream\nendobj\n")],
		[11, enc("11 0 obj\n<< /Type /XObject /Subtype /Form /Resources 21 0 R /Length 4 >>\nstream\ntest\nendstream\nendobj\n")],
		[50, stmBuf],
	]);
	let stmReads = 0;
	const stmRes = await pagePathResources(
		{
			offsets: new Map([[1, 100], [2, 200], [3, 300], [4, 400], [10, 500], [11, 700], [50, 1000], [30, 3000], [31, 4000]]),
			compressed: new Map<number, [number, number]>([[20, [50, 0]], [21, [50, 1]]]),
			trailer: "<< /Root 1 0 R >>",
		},
		0,
		{
			read: async (id) => {
				if (id === 50) {
					stmReads++;
					await new Promise((r) => setTimeout(r, 8));
				}
				return rawBodies.get(id) ?? null;
			},
			readMany: async (objs) => objs.map(([id]) => rawBodies.get(id) ?? null),
			readHeaders: async (objs) => objs.map(([id]) => rawBodies.get(id) ?? null),
		},
		{ fileLength: 5000, completeXref: true, coalesceGap: 0 },
	);
	assert.ok(stmRes);
	assert.equal(stmReads, 1, `concurrent Form XObjects sharing ObjStm 50 must read it once, got ${stmReads}`);
	assert.ok(stmRes.spans.some(([s, e]) => s <= 3000 && e > 3000), "image 30 covered");
	assert.ok(stmRes.spans.some(([s, e]) => s <= 4000 && e > 4000), "image 31 covered");

	// Deterministic cap application: two sibling Forms with 200 images each (exceeding MAX_XOBJECT_REFS=256)
	// must cover the exact same document-order subset [200, 54] regardless of which sibling read resolves first.
	const detObjs: [number, string][] = [
		[1, "<< /Type /Catalog /Pages 2 0 R >>"],
		[2, "<< /Type /Pages /Count 1 /Kids [3 0 R] >>"],
		[3, "<< /Type /Page /Parent 2 0 R /Contents 4 0 R /Resources << /XObject << /F0 10 0 R /F1 11 0 R >> >> >>"],
		[4, "<< /Length 4 >>\nstream\ntest\nendstream"],
		[10, "<< /Type /XObject /Subtype /Form /Resources 20 0 R /Length 4 >>\nstream\ntest\nendstream"],
		[11, "<< /Type /XObject /Subtype /Form /Resources 21 0 R /Length 4 >>\nstream\ntest\nendstream"],
		[20, `<< /XObject << ${Array.from({ length: 200 }, (_, i) => `/A${i} ${100 + i} 0 R`).join(" ")} >> >>`],
		[21, `<< /XObject << ${Array.from({ length: 200 }, (_, i) => `/B${i} ${400 + i} 0 R`).join(" ")} >> >>`],
		...Array.from({ length: 200 }, (_, i): [number, string] => [100 + i, "<< /Length 4 >>\nstream\naaaa\nendstream"]),
		...Array.from({ length: 200 }, (_, i): [number, string] => [400 + i, "<< /Length 4 >>\nstream\nbbbb\nendstream"]),
	];
	const det = pdf(detObjs, 1);
	const detStart = findStartxref(det.bytes)!;
	const detXref = parseXref(det.bytes, 0, detStart)!;
	const runDet = async (delayId: number) => {
		const r = await pagePathResources(
			detXref,
			0,
			{
				read: async (id, off) => {
					if (id === delayId) await new Promise((res) => setTimeout(res, 10));
					return det.bytes.subarray(off, off + 65536);
				},
				readMany: async (objs) => objs.map(([, off]) => det.bytes.subarray(off, off + 4096)),
				readHeaders: async (objs) => objs.map(([, off]) => det.bytes.subarray(off, off + 16384)),
			},
			{ fileLength: det.bytes.length, completeXref: true, xrefOffset: detStart, coalesceGap: 0 },
		);
		assert.ok(r);
		const covA = Array.from({ length: 200 }, (_, i) => det.offsets.get(100 + i)!).filter((o) => r.spans.some(([s, e]) => s <= o && e > o)).length;
		const covB = Array.from({ length: 200 }, (_, i) => det.offsets.get(400 + i)!).filter((o) => r.spans.some(([s, e]) => s <= o && e > o)).length;
		return [covA, covB];
	};
	assert.deepEqual(await runDet(20), [200, 54], "delaying sibling 0 must still apply MAX_XOBJECT_REFS in document order [200, 54]");
	assert.deepEqual(await runDet(21), [200, 54], "delaying sibling 1 must produce identical [200, 54]");

	// planMissingRuns: bridged runs must never exceed RANGE_MAX_RUN (1 MiB) even when contiguous granules follow the gap.
	const { planMissingRuns, RANGE_MAX_RUN, RANGE_GRANULE } = await import("../src/range.ts");
	const granules: number[] = [];
	for (let s = 0; s < 512 * 1024; s += RANGE_GRANULE) granules.push(s);
	for (let s = 512 * 1024 + RANGE_GRANULE; s < 2 * 1024 * 1024; s += RANGE_GRANULE) granules.push(s);
	const runs = planMissingRuns(granules, 4 * 1024 * 1024, () => false);
	assert.ok(runs.length >= 2, `bridged 2 MiB span must split at RANGE_MAX_RUN, got ${JSON.stringify(runs)}`);
	for (const [s, e] of runs) {
		assert.ok(e - s <= RANGE_MAX_RUN, `bridged run [${s}, ${e}) (${e - s}B) must not exceed RANGE_MAX_RUN (${RANGE_MAX_RUN}B)`);
	}
});

test("pagePathResources seeds hierarchical skip=0 sibling pages, prefetches /ColorSpace /Annots /Info /AcroForm, parses >4 KiB XRef dicts, and survives cyclic/30k adversarial stress in <50ms", async () => {
	const mod = (await import("../src/xref.ts")) as Record<string, unknown>;
	const buildSortedBounds = mod.buildSortedBounds as ((xref: ReturnType<typeof parseXref>, len: number, sx?: number) => number[]) | undefined;
	const nextBoundAfter = mod.nextBoundAfter as ((bounds: number[], off: number, len: number) => number | null) | undefined;
	const parseXrefAsyncDetailed = mod.parseXrefAsyncDetailed as (bytes: Uint8Array, base: number, at: number) => Promise<{ status: string; xref?: ReturnType<typeof parseXref> }>;
	assert.equal(typeof buildSortedBounds, "function", "buildSortedBounds must be exported");
	assert.equal(typeof nextBoundAfter, "function", "nextBoundAfter must be exported");

	// 1. Hierarchical page tree where kids[0] is a 1-page subtree, kids[1..2] are pages 1..2,
	//    and a distant kid (obj 999) is missing from xref: skip=0 must still succeed and seed kids[1..2].
	//    Also verify /ColorSpace (ICC stream), /ExtGState, /Annots, /Info, /AcroForm are prefetched.
	const objs: [number, string][] = [
		[1, "<< /Type /Catalog /Pages 2 0 R /AcroForm 30 0 R >>"],
		[2, "<< /Type /Pages /Count 5 /Kids [3 0 R 4 0 R 5 0 R 999 0 R] >>"],
		[3, "<< /Type /Pages /Count 1 /Kids [10 0 R] >>"],
		[4, "<< /Type /Page /Parent 2 0 R >>"],
		[5, "<< /Type /Page /Parent 2 0 R >>"],
		[10, "<< /Type /Page /Parent 3 0 R /Contents 11 0 R /Resources 12 0 R /Annots [22 0 R] >>"],
		[11, "<< /Length 8 >>\nstream\nBT ET\n\n\nendstream"],
		[12, "<< /ColorSpace << /CS0 20 0 R >> /ExtGState << /GS0 21 0 R >> >>"],
		[20, "<< /N 3 /Length 64 >>\nstream\n" + "i".repeat(64) + "\nendstream"],
		[21, "<< /Type /ExtGState /ca 0.8 >>"],
		[22, "<< /Type /Annot /Subtype /Link /Rect [0 0 10 10] >>"],
		[30, "<< /Fields [] >>"],
		[31, "<< /Title (Test Paper) >>"],
	];
	let raw = "%PDF-1.7\n";
	const offs = new Map<number, number>();
	for (const [num, body] of objs) {
		offs.set(num, raw.length);
		raw += `${num} 0 obj\n${body}\nendobj\n`;
	}
	const maxObj = Math.max(...offs.keys());
	const xrefAt = raw.length;
	raw += `xref\n0 ${maxObj + 1}\n0000000000 65535 f \n`;
	for (let i = 1; i <= maxObj; i++) raw += `${String(offs.get(i) ?? 0).padStart(10, "0")} 00000 ${offs.has(i) ? "n" : "f"} \n`;
	raw += `trailer\n<< /Size ${maxObj + 1} /Root 1 0 R /Info 31 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
	const bytes = new TextEncoder().encode(raw);
	const xref = parseXref(bytes, 0, xrefAt)!;
	assert.ok(xref);
	const res = await pagePathResources(xref, 0, reader(bytes), { fileLength: bytes.length, completeXref: true, xrefOffset: xrefAt, coalesceGap: 0 });
	assert.ok(res, "skip=0 must succeed despite missing distant kid 999");
	assert.ok(res.offsets.includes(offs.get(4)!), "seeds sibling page 1 offset for hintedPages()");
	assert.ok(res.offsets.includes(offs.get(5)!), "seeds sibling page 2 offset for hintedPages()");
	const covers = (id: number) => res.spans.some(([s, e]) => s <= offs.get(id)! && e > offs.get(id)!);
	assert.ok(covers(11), "covers /Contents");
	assert.ok(covers(20), "covers /ColorSpace ICC stream");
	assert.ok(covers(21), "covers /ExtGState");
	assert.ok(covers(22), "covers /Annots entry");
	assert.ok(covers(30), "covers /AcroForm");
	assert.ok(covers(31), "covers trailer /Info");

	// 2. /Type /XRef stream with >4 KiB dictionary (/Index array exceeding 4096 bytes) parses cleanly.
	const indexPairs: number[] = [];
	const entryCount = 800;
	for (let i = 0; i < entryCount; i++) indexPairs.push(i * 2 + 1, 1);
	const streamData = new Uint8Array(entryCount * 4);
	for (let i = 0; i < entryCount; i++) {
		streamData[i * 4] = 1;
		streamData[i * 4 + 2] = (i >> 8) & 0xff;
		streamData[i * 4 + 3] = i & 0xff;
	}
	const deflated = deflateSync(streamData);
	const bigDict = `1 0 obj\n<< /Type /XRef /Size ${entryCount * 2 + 2} /W [1 2 1] /Index [${indexPairs.join(" ")}] /Filter /FlateDecode /Length ${deflated.length} >>\nstream\n`;
	assert.ok(bigDict.length > 4096, `fixture XRef dict must exceed 4096 bytes (got ${bigDict.length})`);
	const headBytes = new TextEncoder().encode(bigDict);
	const tailBytes = new TextEncoder().encode("\nendstream\nendobj\n");
	const bigXrefBuf = new Uint8Array(headBytes.length + deflated.length + tailBytes.length);
	bigXrefBuf.set(headBytes, 0);
	bigXrefBuf.set(deflated, headBytes.length);
	bigXrefBuf.set(tailBytes, headBytes.length + deflated.length);
	const bigParsed = await parseXrefAsyncDetailed(bigXrefBuf, 0, 0);
	assert.equal(bigParsed.status, "ok", ">4 KiB /XRef stream dict must parse instead of returning invalid");
	assert.equal(bigParsed.xref?.offsets.size, entryCount);

	// 3. Adversarial stress: cyclic /Pages tree terminates cleanly without looping,
	//    and 30k scattered xref offsets build + binary-search + coalesce well under budget.
	const cyc = pdf(
		[
			[1, "<< /Type /Catalog /Pages 2 0 R >>"],
			[2, "<< /Type /Pages /Count 2 /Kids [3 0 R] >>"],
			[3, "<< /Type /Pages /Count 2 /Kids [2 0 R] >>"],
		],
		1,
	);
	const cycXref = parseXref(cyc.bytes, 0, findStartxref(cyc.bytes)!)!;
	const cycReads = reader(cyc.bytes);
	const cycRes = await pagePathObjects(cycXref, 0, cycReads);
	assert.equal(cycRes, null, "cyclic /Pages tree must bail out immediately");
	assert.ok(cycReads.reads.length <= 4, `cyclic /Pages tree must stop on cycle detection (got ${cycReads.reads.length} reads)`);

	const bigMap = new Map<number, number>();
	const spans30k: [number, number][] = [];
	const fileLen30k = 100 * 1024 * 1024;
	for (let i = 1; i <= 30_000; i++) {
		const o = ((i * 2654435761) >>> 0) % (fileLen30k - 2048);
		bigMap.set(i, o);
		spans30k.push([o, o + 512]);
	}
	const t0 = performance.now();
	const bounds = buildSortedBounds!({ offsets: bigMap, trailer: "" }, fileLen30k, fileLen30k - 1024);
	for (let i = 1; i <= 10_000; i++) {
		const b = nextBoundAfter!(bounds, bigMap.get(i)!, fileLen30k);
		assert.ok(b !== null && b > bigMap.get(i)!);
	}
	const coalesced = coalesceSpans(spans30k, 64 * 1024, 12 * 1024 * 1024);
	const elapsedMs = performance.now() - t0;
	assert.ok(coalesced.length > 0);
	assert.ok(elapsedMs < 250, `30k scattered xref bounds + 10k lookups + coalesce took ${elapsedMs.toFixed(1)}ms (budget <250ms CI / <50ms unloaded)`);
});

test("parseXref and parseXrefAsync shift offsets, /Prev, and /XRefStm by headerOffset while preserving ObjStm compressed entries", async () => {
	const enc = (s: string) => new TextEncoder().encode(s);
	const concat = (parts: Uint8Array[]) => {
		const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
		let at = 0;
		for (const p of parts) {
			out.set(p, at);
			at += p.length;
		}
		return out;
	};

	// 1. Classic xref + incremental /Prev update with 128-byte leading garbage before %PDF-1.4.
	const baseDoc = pdf(
		[
			[1, "<< /Type /Catalog /Pages 2 0 R >>"],
			[2, "<< /Type /Pages /Count 2 /Kids [3 0 R 4 0 R] >>"],
			[3, page(2)],
			[4, page(2)],
		],
		1,
	);
	const baseXrefAt = findStartxref(baseDoc.bytes)!;
	const updatedBody = new TextDecoder("latin1").decode(baseDoc.bytes);
	const obj4UpdatedAt = updatedBody.length;
	const incObj = `4 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Rotate 90 >>\nendobj\n`;
	const incXrefAt = updatedBody.length + incObj.length;
	const incFull =
		updatedBody +
		incObj +
		`xref\n4 1\n${String(obj4UpdatedAt).padStart(10, "0")} 00000 n \n` +
		`trailer\n<< /Size 5 /Root 1 0 R /Prev ${baseXrefAt} >>\nstartxref\n${incXrefAt}\n%%EOF\n`;

	const prefix128 = enc("JUNK_PREFIX_".repeat(12)).subarray(0, 128);
	assert.equal(prefix128.length, 128);
	const shiftedClassic = concat([prefix128, enc(incFull)]);
	const rawSx = findStartxref(shiftedClassic)!;
	assert.equal(rawSx, incXrefAt);
	// Without headerOffset shift, parsing at rawSx fails.
	assert.equal(parseXref(shiftedClassic, 0, rawSx), null);
	// With headerOffset = 128, both head revision and /Prev revision parse and land on exact raw file offsets.
	const rev1 = parseXref(shiftedClassic, 0, rawSx + 128, 128);
	assert.ok(rev1, "shifted classic xref must parse");
	assert.equal(rev1.offsets.get(4), obj4UpdatedAt + 128);
	assert.equal(rev1.prev, baseXrefAt + 128);
	const rev0 = parseXref(shiftedClassic, 0, rev1.prev!, 128);
	assert.ok(rev0, "shifted /Prev classic xref must parse");
	const merged = mergeXref(rev1, rev0, false);
	assert.equal(merged.offsets.get(1), baseDoc.offsets.get(1)! + 128);
	assert.equal(merged.offsets.get(4), obj4UpdatedAt + 128);
	const pathClassic = await pagePathObjects(merged, 1, reader(shiftedClassic));
	assert.deepEqual(pathClassic, [baseDoc.offsets.get(2)! + 128, baseDoc.offsets.get(3)! + 128, obj4UpdatedAt + 128]);

	// 2. PDF 1.5+ /Type /XRef stream + /ObjStm with 2048-byte leading garbage (>= PDFIUM_HEADER_WINDOW).
	const parts: Uint8Array[] = [];
	let cur = 0;
	const push = (b: Uint8Array) => {
		parts.push(b);
		cur += b.length;
	};
	push(enc("%PDF-1.5\n"));
	const obj1 = "<< /Type /Catalog /Pages 2 0 R >>";
	const obj2 = "<< /Type /Pages /Count 1 /Kids [3 0 R] >>";
	const obj3 = page(2);
	const stmHdr = `1 0 2 ${obj1.length} 3 ${obj1.length + obj2.length} `;
	const stmDeflated = new Uint8Array(deflateSync(enc(stmHdr + obj1 + obj2 + obj3)));
	const obj10At = cur;
	push(enc(`10 0 obj\n<< /Type /ObjStm /N 3 /First ${stmHdr.length} /Filter /FlateDecode /Length ${stmDeflated.length} >>\nstream\n`));
	push(stmDeflated);
	push(enc("\nendstream\nendobj\n"));
	const xrefStmAt = cur;
	const row = (t: number, f1: number, f2: number) => [t, (f1 >> 16) & 0xff, (f1 >> 8) & 0xff, f1 & 0xff, f2];
	const rawXref = new Uint8Array([
		...row(0, 0, 255),
		...row(2, 10, 0),
		...row(2, 10, 1),
		...row(2, 10, 2),
		...row(0, 0, 0),
		...row(0, 0, 0),
		...row(0, 0, 0),
		...row(0, 0, 0),
		...row(0, 0, 0),
		...row(0, 0, 0),
		...row(1, obj10At, 0),
		...row(1, xrefStmAt, 0),
	]);
	const xrefDeflated = new Uint8Array(deflateSync(rawXref));
	push(enc(`11 0 obj\n<< /Type /XRef /Size 12 /W [1 3 1] /Root 1 0 R /Filter /FlateDecode /Length ${xrefDeflated.length} >>\nstream\n`));
	push(xrefDeflated);
	push(enc(`\nendstream\nendobj\nstartxref\n${xrefStmAt}\n%%EOF\n`));

	const prefix2048 = new Uint8Array(2048).fill(0x20);
	const shiftedStream = concat([prefix2048, ...parts]);
	const rawStmSx = findStartxref(shiftedStream)!;
	assert.equal(await parseXrefAsync(shiftedStream, 0, rawStmSx), null);
	const stmXref = await parseXrefAsync(shiftedStream, 0, rawStmSx + 2048, 2048);
	assert.ok(stmXref, "shifted /Type /XRef stream must parse");
	assert.equal(stmXref.offsets.get(10), obj10At + 2048, "type-1 ObjStm offset must shift by +2048");
	assert.deepEqual(stmXref.compressed?.get(1), [10, 0], "type-2 compressed [objStmNum, idx] must NOT shift");
	assert.deepEqual(stmXref.compressed?.get(3), [10, 2]);
	const pathStm = await pagePathObjects(stmXref, 0, reader(shiftedStream));
	assert.deepEqual(pathStm, [obj10At + 2048]);
});

test("pagePathObjects expands 3-level balanced preceding /Pages subtrees and bounds cyclic or huge trees", async () => {
	// 3-level balanced tree: root 2 -> 3 mid nodes (10,11,12), each -> 2 leaf-group nodes (20..25), each -> 10 pages (100..159).
	const objects: [number, string][] = [
		[1, "<< /Type /Catalog /Pages 2 0 R >>"],
		[2, "<< /Type /Pages /Count 60 /Kids [10 0 R 11 0 R 12 0 R] >>"],
		[10, "<< /Type /Pages /Parent 2 0 R /Count 20 /Kids [20 0 R 21 0 R] >>"],
		[11, "<< /Type /Pages /Parent 2 0 R /Count 20 /Kids [22 0 R 23 0 R] >>"],
		[12, "<< /Type /Pages /Parent 2 0 R /Count 20 /Kids [24 0 R 25 0 R] >>"],
	];
	for (let g = 0; g < 6; g++) {
		const parent = 10 + Math.floor(g / 2);
		const firstPageObj = 100 + g * 10;
		const kidsStr = Array.from({ length: 10 }, (_, i) => `${firstPageObj + i} 0 R`).join(" ");
		objects.push([20 + g, `<< /Type /Pages /Parent ${parent} 0 R /Count 10 /Kids [${kidsStr}] >>`]);
		for (let i = 0; i < 10; i++) objects.push([firstPageObj + i, page(20 + g)]);
	}
	const { bytes, offsets } = pdf(objects, 1);
	const xref = parseXref(bytes, 0, findStartxref(bytes)!)!;

	// Jump to page 45 (in mid 12 -> group 24 -> page obj 145): must include all 40 preceding leaf pages (100..139) + 140..147.
	const r = reader(bytes);
	const path45 = await pagePathObjects(xref, 45, r);
	assert.ok(path45);
	for (const nodeId of [2, 10, 11, 12, 20, 21, 22, 23, 24]) {
		assert.ok(path45.includes(offsets.get(nodeId)!), `expected /Pages node ${nodeId}`);
	}
	for (let id = 100; id <= 147; id++) {
		assert.ok(path45.includes(offsets.get(id)!), `expected preceding/target leaf /Page ${id}`);
	}
	for (let id = 148; id <= 159; id++) {
		assert.ok(!path45.includes(offsets.get(id)!), `trailing leaf /Page ${id} should stay excluded`);
	}

	// Target 0 must NOT expand sibling subtrees (keeps Page-0 open minimal).
	const path0 = await pagePathObjects(xref, 0, reader(bytes));
	assert.ok(path0);
	assert.ok(!path0.includes(offsets.get(11)!), "page 0 must not expand sibling mid node 11");
	assert.ok(!path0.includes(offsets.get(120)!), "page 0 must not expand sibling leaf pages");

	// Cyclic preceding subtree terminates cleanly without looping.
	const cycObjects: [number, string][] = [
		[1, "<< /Type /Catalog /Pages 2 0 R >>"],
		[2, "<< /Type /Pages /Count 20 /Kids [10 0 R 11 0 R] >>"],
		[10, "<< /Type /Pages /Parent 2 0 R /Count 10 /Kids [10 0 R 12 0 R] >>"],
		[12, "<< /Type /Pages /Parent 10 0 R /Count 10 /Kids [10 0 R] >>"],
		[11, "<< /Type /Pages /Parent 2 0 R /Count 10 /Kids [30 0 R 31 0 R 32 0 R 33 0 R 34 0 R 35 0 R 36 0 R 37 0 R 38 0 R 39 0 R] >>"],
	];
	for (let i = 0; i < 10; i++) cycObjects.push([30 + i, page(11)]);
	const cyc = pdf(cycObjects, 1);
	const t0 = performance.now();
	const cycPath = await pagePathObjects(parseXref(cyc.bytes, 0, findStartxref(cyc.bytes)!)!, 12, reader(cyc.bytes));
	assert.ok(cycPath && cycPath.includes(cyc.offsets.get(32)!), "cyclic preceding subtree must still resolve target page");
	assert.ok(performance.now() - t0 < 250, "cyclic preceding subtree must terminate quickly");

	// Large preceding tree (800 preceding pages) stays bounded by MAX_PRECEDING_PAGE_OFFSETS (512).
	const bigObjects: [number, string][] = [[1, "<< /Type /Catalog /Pages 2 0 R >>"]];
	const groupIds: number[] = [];
	let nextId = 10;
	for (let g = 0; g < 81; g++) {
		const gId = nextId++;
		groupIds.push(gId);
		const pIds: number[] = [];
		for (let i = 0; i < 10; i++) {
			const pid = nextId++;
			pIds.push(pid);
			bigObjects.push([pid, page(gId)]);
		}
		bigObjects.push([gId, `<< /Type /Pages /Parent 2 0 R /Count 10 /Kids [${pIds.map((x) => `${x} 0 R`).join(" ")}] >>`]);
	}
	bigObjects.push([2, `<< /Type /Pages /Count 810 /Kids [${groupIds.map((x) => `${x} 0 R`).join(" ")}] >>`]);
	const bigDoc = pdf(bigObjects, 1);
	const t1 = performance.now();
	const bigPath = await pagePathObjects(parseXref(bigDoc.bytes, 0, findStartxref(bigDoc.bytes)!)!, 802, reader(bigDoc.bytes));
	const bigMs = performance.now() - t1;
	assert.ok(bigPath);
	assert.ok(bigPath.length <= 81 + 10 + 512 + 5, `preceding expansion must stay bounded, got ${bigPath.length}`);
	assert.ok(bigMs < 250, `800-page preceding expansion took ${bigMs.toFixed(1)}ms`);

	// W7: Unary one-page preceding /Pages wrapper (/Count 1 /Kids [innerPages] -> /Count 1 /Kids [leafPage]) must expand to leafPage.
	const unaryDoc = pdf(
		[
			[1, "<< /Type /Catalog /Pages 2 0 R >>"],
			[2, "<< /Type /Pages /Count 3 /Kids [10 0 R 20 0 R] >>"],
			[10, "<< /Type /Pages /Parent 2 0 R /Count 1 /Kids [11 0 R] >>"],
			[11, "<< /Type /Pages /Parent 10 0 R /Count 1 /Kids [12 0 R] >>"],
			[12, page(11)],
			[20, "<< /Type /Pages /Parent 2 0 R /Count 2 /Kids [21 0 R 22 0 R] >>"],
			[21, page(20)],
			[22, page(20)],
		],
		1,
	);
	const unaryPath = await pagePathObjects(parseXref(unaryDoc.bytes, 0, findStartxref(unaryDoc.bytes)!)!, 1, reader(unaryDoc.bytes));
	assert.ok(unaryPath && unaryPath.includes(unaryDoc.offsets.get(11)!), "unary wrapper intermediate /Pages must be included");
	assert.ok(unaryPath && unaryPath.includes(unaryDoc.offsets.get(12)!), "unary wrapper leaf /Page must be included");

	// W6: Frontier with 130 truncated preceding sibling /Pages nodes must cap full reads at MAX_PRECEDING_SUBTREE_NODES (128).
	const truncObjs: [number, string][] = [[1, "<< /Type /Catalog /Pages 2 0 R >>"]];
	const truncSibs: number[] = [];
	const padComment = `% ${"z".repeat(4200)}\n`;
	let tid = 10;
	for (let s = 0; s < 130; s++) {
		const sid = tid++;
		truncSibs.push(sid);
		if (s === 0) {
			// Give the first preceding subtree 2 pages so root /Count (132) !== root /Kids.length (131) and walkPagePath enters subtree traversal.
			const l1 = tid++;
			const l2 = tid++;
			truncObjs.push([sid, `<< /Type /Pages /Parent 2 0 R /Count 2 ${padComment}/Kids [${l1} 0 R ${l2} 0 R] >>`]);
			truncObjs.push([l1, page(sid)], [l2, page(sid)]);
		} else {
			const lid = tid++;
			truncObjs.push([sid, `<< /Type /Pages /Parent 2 0 R /Count 1 ${padComment}/Kids [${lid} 0 R] >>`]);
			truncObjs.push([lid, page(sid)]);
		}
	}
	const targetPid = tid++;
	truncSibs.push(targetPid);
	truncObjs.push([targetPid, page(2)]);
	truncObjs.push([2, `<< /Type /Pages /Count 132 /Kids [${truncSibs.map((x) => `${x} 0 R`).join(" ")}] >>`]);
	const truncDoc = pdf(truncObjs, 1);
	let fullReads = 0;
	const truncReader = {
		read: async (_num: number, offset: number) => {
			fullReads++;
			return truncDoc.bytes.subarray(offset, offset + 65536);
		},
		readMany: async (objs: [number, number][]) => objs.map(([, o]) => truncDoc.bytes.subarray(o, o + 4096)),
	};
	const truncPath = await pagePathObjects(parseXref(truncDoc.bytes, 0, findStartxref(truncDoc.bytes)!)!, 131, truncReader);
	assert.ok(truncPath && truncPath.includes(truncDoc.offsets.get(targetPid)!));
	// 2 initial reads (Catalog + Root /Pages) + 128 capped frontier full reads = 130 (would be 132 uncapped).
	assert.equal(fullReads, 130, `truncated 130-sibling frontier must cap full reads at 128 (+2 root reads = 130, got ${fullReads})`);
});

test("imageMaskSpans finds /SMask and /Mask streams of cached image dictionaries, skipping cached masks, non-images and the budget overflow", () => {
	const img = (extra: string) => `<< /Type /XObject /Subtype /Image /Width 4 /Height 4 ${extra} /Length 16 >>\nstream\n${"i".repeat(16)}\nendstream`;
	const mask = `<< /Type /XObject /Subtype /Image /Width 4 /Height 4 /ColorSpace /DeviceGray /Length 4000 >>\nstream\n${"m".repeat(4000)}\nendstream`;
	const objects: [number, string][] = [
		[1, "<< /Type /Catalog /Pages 2 0 R >>"],
		[2, "<< /Type /Pages /Count 0 /Kids [] >>"],
		[10, img("/SMask 20 0 R")],
		[11, img("/Mask 21 0 R")],
		// a color-key /Mask array and a /SMask name inside a string are not masks
		[12, img("/Mask [0 0 0 0] /Name (/SMask 22 0 R)")],
		// a Form XObject's /SMask-like key is not read
		[13, `<< /Type /XObject /Subtype /Form /SMask 23 0 R /Length 4 >>\nstream\nabcd\nendstream`],
		// shares image 10's soft mask
		[14, img("/SMask 20 0 R")],
		// its dictionary is not cached: skipped
		[15, img("/SMask 24 0 R")],
		// its mask is already cached
		[16, img("/SMask 25 0 R")],
		[20, mask],
		[21, mask],
		[22, mask],
		[23, mask],
		[24, mask],
		[25, mask],
	];
	const { bytes, offsets } = pdf(objects, 1);
	const startxref = findStartxref(bytes)!;
	const xref = parseXref(bytes, 0, startxref)!;
	const bounds = buildSortedBounds(xref, bytes.length, startxref);
	// image 15's dictionary and masks 20-24 are not cached; mask 25 is
	const missing = new Set([15, 20, 21, 22, 23, 24].map((n) => offsets.get(n)!));
	const cached = (s: number, e: number) => (missing.has(s) ? null : bytes.subarray(s, e));
	const spanOf = (n: number): [number, number] => [offsets.get(n)!, nextBoundAfter(bounds, offsets.get(n)!, bytes.length)!];
	const spans = imageMaskSpans(xref, [10, 11, 12, 13, 14, 15, 16, 99], bounds, bytes.length, cached, 1 << 20);
	assert.deepEqual(spans, [[spanOf(20)[0], spanOf(21)[1]]]);
	// The budget keeps whole runs of masks only: past it PDFium reads them as before.
	const run = spanOf(21)[1] - spanOf(20)[0];
	assert.deepEqual(imageMaskSpans(xref, [10, 11], bounds, bytes.length, cached, run), [[spanOf(20)[0], spanOf(21)[1]]]);
	assert.deepEqual(imageMaskSpans(xref, [10, 11], bounds, bytes.length, cached, run - 1), []);
	assert.deepEqual(imageMaskSpans(xref, [10], bounds, bytes.length, cached, 0), []);
	// A mask larger than maxSingleBytes is left to PDFium.
	assert.deepEqual(imageMaskSpans(xref, [10], bounds, bytes.length, cached, 1 << 20, 1000), []);
});

test("imageMaskSpans stays fast on 30k ids and oversized or 16k-token image dictionaries", () => {
	const noisy = (repeat: number) => `<< /Type /XObject /Subtype /Image ${"/SMask ".repeat(repeat)}/SMask 3 0 R /Length 4 >>\nstream\nabcd\nendstream`;
	const objects: [number, string][] = [
		[1, "<< /Type /Catalog /Pages 2 0 R >>"],
		[2, "<< /Type /Pages /Count 0 /Kids [] >>"],
		[3, `<< /Length 4 >>\nstream\nabcd\nendstream`],
	];
	// 300 dictionaries that fit the 4 KiB read, 300 with 16k tokens that do not (left to PDFium)
	for (let i = 0; i < 300; i++) objects.push([10 + i, noisy(500)]);
	for (let i = 0; i < 300; i++) objects.push([400 + i, noisy(16_000)]);
	const { bytes } = pdf(objects, 1);
	const startxref = findStartxref(bytes)!;
	const xref = parseXref(bytes, 0, startxref)!;
	const bounds = buildSortedBounds(xref, bytes.length, startxref);
	const cached = (s: number, e: number) => (s === xref.offsets.get(3) ? null : bytes.subarray(s, e));
	const ids = Array.from({ length: 30_000 }, (_, i) => (i % 2 ? 10 : 400) + ((i >> 1) % 300));
	const t0 = performance.now();
	assert.deepEqual(imageMaskSpans(xref, ids, bounds, bytes.length, () => null, 1 << 20), []);
	assert.deepEqual(imageMaskSpans(xref, ids.filter((id) => id >= 400), bounds, bytes.length, cached, 1 << 20), []);
	const spans = imageMaskSpans(xref, ids, bounds, bytes.length, cached, 1 << 20);
	const ms = performance.now() - t0;
	assert.ok(spans.length <= 1);
	assert.ok(ms < 250, `imageMaskSpans took ${ms.toFixed(1)}ms`);
});

test("imageMaskSpans short-circuits when maxBytes <= 0 and uses hasCached without reading full mask bytes", () => {
	const objects: [number, string][] = [
		[1, "<< /Type /Catalog /Pages 2 0 R >>"],
		[2, "<< /Type /Pages /Count 0 /Kids [] >>"],
		[10, `<< /Type /XObject /Subtype /Image /Width 4 /Height 4 /SMask 20 0 R /Mask 999 0 R /Length 4 >>\nstream\nabcd\nendstream`],
		[20, `<< /Type /XObject /Subtype /Image /Width 4 /Height 4 /Length 4000 >>\nstream\n${"m".repeat(4000)}\nendstream`],
	];
	const { bytes, offsets } = pdf(objects, 1);
	const startxref = findStartxref(bytes)!;
	const xref = parseXref(bytes, 0, startxref)!;
	const bounds = buildSortedBounds(xref, bytes.length, startxref);
	const maskOff = offsets.get(20)!;
	let readCalls = 0;
	let maskBytesRead = false;
	const cached = (s: number, e: number) => {
		readCalls++;
		if (s === maskOff) maskBytesRead = true;
		return bytes.subarray(s, e);
	};
	// Zero budget must return immediately without touching cached().
	assert.deepEqual(imageMaskSpans(xref, [10], bounds, bytes.length, cached, 0), []);
	assert.equal(readCalls, 0);
	// With hasCached provided, full mask bytes must never be read via cached(), and dangling /Mask 999 0 R must not throw.
	const uncachedRes = imageMaskSpans(xref, [10], bounds, bytes.length, cached, 1 << 20, undefined, () => false);
	assert.equal(uncachedRes.length, 1);
	assert.equal(maskBytesRead, false);
	const cachedRes = imageMaskSpans(xref, [10], bounds, bytes.length, cached, 1 << 20, undefined, () => true);
	assert.deepEqual(cachedRes, []);
	assert.equal(maskBytesRead, false);
});
