import assert from "node:assert/strict";
import { test } from "node:test";
import { deflateSync } from "node:zlib";
import { BlockCache } from "../src/blocks.ts";
import { RasterPool } from "../src/raster-pool.ts";
import { pagePathResources, parseXref, parseXrefAsyncDetailed } from "../src/xref.ts";

class FakePort {
	sent: Record<string, unknown>[] = [];
	onmessage: ((ev: MessageEvent) => void) | null = null;
	postMessage(msg: Record<string, unknown>) {
		this.sent.push(msg);
	}
	reply(data: Record<string, unknown>) {
		this.onmessage?.({ data } as MessageEvent);
	}
	close() {}
}

function readBytes(cache: BlockCache, offset: number, length: number): Uint8Array {
	const out = new Uint8Array(length);
	assert.equal(cache.read(offset, length, out), true);
	return out;
}

test("BlockCache extends read-ahead across clustered forward misses past sub-block cached islands", () => {
	const G = 16 * 1024;
	const B = 256 * 1024;
	const bigLen = 4 * 1024 * 1024;
	const big = Uint8Array.from({ length: bigLen }, (_, i) => (i * 11 + (i >> 9)) & 0xff);
	const calls: [number, number][] = [];
	const cache = new BlockCache(
		bigLen,
		{
			size: () => B,
			fetch: (s, e) => {
				calls.push([s, e]);
				return big.slice(s, e);
			},
		},
		{ granule: G, maxRun: 4, max: 4 * 1024 * 1024 },
	);
	cache.seed(B, big.slice(B, B + G));
	assert.deepEqual(readBytes(cache, 0, 64), big.subarray(0, 64));
	assert.deepEqual(readBytes(cache, B + G + 10, 64), big.subarray(B + G + 10, B + G + 74));
	assert.equal(calls.length, 2);
	assert.equal(calls[0]![1] - calls[0]![0], B);
	assert.ok(
		calls[1]![1] - calls[1]![0] >= 2 * B - G,
		`clustered forward miss past a 16 KiB seed must grow read-ahead to ~2 blocks, got ${calls[1]![1] - calls[1]![0]}`,
	);
});

test("RasterPool holds sibling-page jobs off secondary lanes while remote eager first paint is active", () => {
	const ports = Array.from({ length: 3 }, () => new FakePort());
	const pool = new RasterPool(ports as unknown as MessagePort[]);
	try {
		pool.affinity = true;
		const baseWasm = 20 * 1024 * 1024;
		ports[0]!.reply({
			t: "opened",
			pageCount: 10,
			sizes: [
				[0, 612, 792],
				[1, 612, 792],
			],
			info: { pageCount: 10, encrypted: false, hasForm: false },
			eager: { page: 0, scale: 1, w: 256, h: 256, baked: false, bakeTag: "" },
			heap: baseWasm,
			wasmBytes: baseWasm,
			cacheBytes: 0,
		});
		ports[1]!.reply({ t: "opened", pageCount: 10, sizes: [], info: { pageCount: 10, encrypted: false, hasForm: false }, heap: baseWasm, wasmBytes: baseWasm, cacheBytes: 0 });
		ports[2]!.reply({ t: "opened", pageCount: 10, sizes: [], info: { pageCount: 10, encrypted: false, hasForm: false }, heap: baseWasm, wasmBytes: baseWasm, cacheBytes: 0 });

		pool.request("p1-base", 10, { t: "tile", page: 1, scale: 1, x: 0, y: 0, w: 256, h: 256 }, () => {}, 1);
		pool.request("p2-base", 15, { t: "tile", page: 2, scale: 1, x: 0, y: 0, w: 256, h: 256 }, () => {}, 1);
		pool.pump();
		assert.equal(ports[1]!.sent.length, 0, "lane 1 must stay idle while lane 0 remote eager tile renders");
		assert.equal(ports[2]!.sent.length, 0, "lane 2 must stay idle while lane 0 remote eager tile renders");
	} finally {
		pool.dispose();
	}
});

test("pagePathResources seeds sibling page offsets, /ColorSpace /ExtGState /Annots /AcroForm /Info, and parses >4 KiB /XRef dicts", async () => {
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
	const reader = {
		read: async (_num: number, off: number) => bytes.subarray(off, Math.min(bytes.length, off + 4096)),
	};
	const res = await pagePathResources(xref, 0, reader, { fileLength: bytes.length, completeXref: true, xrefOffset: xrefAt, coalesceGap: 0 });
	assert.ok(res, "skip=0 must succeed despite missing distant kid 999");
	assert.ok(res.offsets.includes(offs.get(4)!), "seeds sibling page 1 offset for hintedPages()");
	assert.ok(res.offsets.includes(offs.get(5)!), "seeds sibling page 2 offset for hintedPages()");
	const covers = (id: number) => res.spans.some(([s, e]) => s <= offs.get(id)! && e > offs.get(id)!);
	assert.ok(covers(20), "covers /ColorSpace ICC stream");
	assert.ok(covers(21), "covers /ExtGState");
	assert.ok(covers(22), "covers /Annots entry");
	assert.ok(covers(30), "covers /AcroForm");
	assert.ok(covers(31), "covers trailer /Info");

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
	const headBytes = new TextEncoder().encode(bigDict);
	const tailBytes = new TextEncoder().encode("\nendstream\nendobj\n");
	const bigXrefBuf = new Uint8Array(headBytes.length + deflated.length + tailBytes.length);
	bigXrefBuf.set(headBytes, 0);
	bigXrefBuf.set(deflated, headBytes.length);
	bigXrefBuf.set(tailBytes, headBytes.length + deflated.length);
	const bigParsed = await parseXrefAsyncDetailed(bigXrefBuf, 0, 0);
	assert.equal(bigParsed.status, "ok", ">4 KiB /XRef stream dict must parse instead of returning invalid");
	assert.equal(bigParsed.xref?.offsets.size, entryCount);
});

test("pagePathResources prioritizes /ColorSpace and /ExtGState over 40+ page /Annots", async () => {
	const annotIds = Array.from({ length: 40 }, (_, i) => 100 + i);
	const objs: [number, string][] = [
		[1, "<< /Type /Catalog /Pages 2 0 R >>"],
		[2, "<< /Type /Pages /Count 1 /Kids [10 0 R] >>"],
		[10, `<< /Type /Page /Parent 2 0 R /Contents 11 0 R /Resources 12 0 R /Annots [${annotIds.map((id) => `${id} 0 R`).join(" ")}] >>`],
		[11, "<< /Length 8 >>\nstream\nBT ET\n\n\nendstream"],
		[12, "<< /ColorSpace << /CS0 20 0 R >> /ExtGState << /GS0 21 0 R >> >>"],
		[20, "<< /N 3 /Length 64 >>\nstream\n" + "i".repeat(64) + "\nendstream"],
		[21, "<< /Type /ExtGState /ca 0.8 >>"],
		...annotIds.map((id): [number, string] => [id, "<< /Type /Annot /Subtype /Link /Rect [0 0 10 10] >>"]),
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
	raw += `trailer\n<< /Size ${maxObj + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
	const bytes = new TextEncoder().encode(raw);
	const xref = parseXref(bytes, 0, xrefAt)!;
	const reader = { read: async (_num: number, off: number) => bytes.subarray(off, Math.min(bytes.length, off + 4096)) };
	const res = await pagePathResources(xref, 0, reader, { fileLength: bytes.length, completeXref: true, xrefOffset: xrefAt, coalesceGap: 0 });
	assert.ok(res);
	const covers = (id: number) => res.spans.some(([s, e]) => s <= offs.get(id)! && e > offs.get(id)!);
	assert.ok(covers(20), "40 /Annots must not starve /ColorSpace ICC prefetch");
	assert.ok(covers(21), "40 /Annots must not starve /ExtGState prefetch");
});
