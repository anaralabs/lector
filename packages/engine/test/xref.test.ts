import assert from "node:assert/strict";
import { test } from "node:test";
import { deflateSync } from "node:zlib";
import { findStartxref, pagePathObjects, parseXref, parseXrefAsync } from "../src/xref.ts";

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

test("nested tree: only the subtree holding the target is walked", async () => {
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
	assert.ok(path.includes(offsets.get(11)!));
	for (let i = 30; i <= 36; i++) assert.ok(path.includes(offsets.get(i)!), `page object ${i}`);
	for (let i = 20; i < 30; i++) assert.ok(!path.includes(offsets.get(i)!), `skipped subtree object ${i}`);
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
