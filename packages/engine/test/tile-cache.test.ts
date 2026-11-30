import assert from "node:assert/strict";
import { test } from "node:test";
import { documentKey, TileCache, tileCacheSupported } from "../src/tile-cache.ts";

const bytes = (n: number, seed: number) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + seed) & 0xff);

test("document keys follow the content: same bytes match, an appended save or a different length does not", async () => {
	const a = bytes(600 * 1024, 1);
	const k1 = await documentKey(new Blob([a]));
	const k2 = await documentKey(new Blob([a.slice()]));
	assert.match(k1!, /^sha256:[0-9a-f]{64}$/);
	assert.equal(k1, k2);
	const tail = a.slice();
	tail[tail.length - 10] ^= 0xff;
	assert.notEqual(await documentKey(new Blob([tail])), k1);
	assert.notEqual(await documentKey(new Blob([a, bytes(10, 2)])), k1);
});

test("without IndexedDB the cache stays off and never answers", async () => {
	assert.equal(tileCacheSupported(), false);
	const cache = new TileCache("doc", 1024 * 1024);
	await cache.ready;
	assert.equal(cache.enabled, false);
	assert.equal(cache.has(0, 1, 1, 1), false);
	assert.equal(await cache.get(0, 1, 1, 1), null);
	cache.put(0, 1, new Uint8Array(4), 1, 1);
});

test("TileCache enforces shared budget across concurrent instances and closes owned bitmaps on dispose", async () => {
	// Minimal synchronous-microtask fake IndexedDB + OffscreenCanvas + ImageBitmap to test write/evict/dispose.
	const storeData = new Map<string, Record<string, unknown>>();
	const makeReq = <T>(getVal: () => T) => {
		const r: { result?: T; onsuccess?: () => void; onerror?: () => void } = {};
		queueMicrotask(() => {
			r.result = getVal();
			r.onsuccess?.();
		});
		return r;
	};
	const fakeDb = {
		objectStoreNames: { contains: () => true },
		createObjectStore: () => ({ createIndex: () => {} }),
		transaction: () => {
			const tx: { oncomplete?: () => void; onerror?: () => void; objectStore: () => unknown } = {
				objectStore: () => ({
					get: (k: string) => makeReq(() => storeData.get(k)),
					put: (v: Record<string, unknown>, k: string) => {
						storeData.set(k, v);
						return makeReq(() => k);
					},
					delete: (k: string) => {
						storeData.delete(k);
						return makeReq(() => undefined);
					},
					getAllKeys: (range?: { lower?: string; upper?: string }) =>
						makeReq(() =>
							[...storeData.keys()].filter((k) => (!range?.lower || k >= range.lower) && (!range?.upper || k <= range.upper)),
						),
					index: () => ({
						openCursor: () => {
							const rows = [...storeData.entries()]
								.filter(([, v]) => typeof v.at === "number")
								.sort((a, b) => (a[1].at as number) - (b[1].at as number));
							let idx = 0;
							const cReq: { result?: unknown; onsuccess?: () => void } = {};
							const step = () => {
								queueMicrotask(() => {
									if (idx >= rows.length) {
										cReq.result = null;
										cReq.onsuccess?.();
										return;
									}
									const [primaryKey, value] = rows[idx++]!;
									cReq.result = { primaryKey, value, continue: step };
									cReq.onsuccess?.();
								});
							};
							step();
							return cReq;
						},
					}),
				}),
			};
			setTimeout(() => tx.oncomplete?.(), 5);
			return tx;
		},
	};
	const origIdb = (globalThis as Record<string, unknown>).indexedDB;
	const origRange = (globalThis as Record<string, unknown>).IDBKeyRange;
	const origOC = (globalThis as Record<string, unknown>).OffscreenCanvas;
	const origIB = (globalThis as Record<string, unknown>).ImageBitmap;
	const origCreateIB = (globalThis as Record<string, unknown>).createImageBitmap;
	class FakeBitmap {
		width = 4;
		height = 4;
		closed = 0;
		close() {
			this.closed++;
		}
	}
	class FakeOC {
		getContext() {
			return { putImageData: () => {}, drawImage: () => {} };
		}
		async convertToBlob() {
			return new Blob([new Uint8Array(60)]);
		}
	}
	let onDecode: (() => void) | null = null;
	(globalThis as Record<string, unknown>).indexedDB = {
		open: () => makeReq(() => fakeDb),
	};
	(globalThis as Record<string, unknown>).IDBKeyRange = {
		bound: (lower: string, upper: string) => ({ lower, upper }),
	};
	(globalThis as Record<string, unknown>).OffscreenCanvas = FakeOC;
	(globalThis as Record<string, unknown>).ImageBitmap = FakeBitmap;
	(globalThis as Record<string, unknown>).createImageBitmap = async () => {
		onDecode?.();
		return new FakeBitmap();
	};
	const tileBytes = () =>
		[...storeData.entries()]
			.filter(([k]) => k !== "__meta__")
			.reduce((s, [, v]) => s + ((v.size as number) || 0), 0);
	try {
		// Budget 150 bytes: two separate TileCache instances each write 60-byte entries (total 240 > 150).
		const a = new TileCache("docA", 150, 8);
		const b = new TileCache("docB", 150, 8);
		await Promise.all([a.ready, b.ready]);
		assert.equal(a.enabled, true, "cache A must be enabled in fake IDB environment");
		assert.equal(b.enabled, true, "cache B must be enabled in fake IDB environment");
		a.put(0, 1, new FakeBitmap() as unknown as ImageBitmap, 4, 4, "", true);
		b.put(0, 1, new FakeBitmap() as unknown as ImageBitmap, 4, 4, "", true);
		a.put(1, 1, new FakeBitmap() as unknown as ImageBitmap, 4, 4, "", true);
		b.put(1, 1, new FakeBitmap() as unknown as ImageBitmap, 4, 4, "", true);
		await a.writeNext();
		await b.writeNext();
		assert.equal(tileBytes(), 120, "two writes persisted 120 bytes");
		await a.writeNext();
		// Right after A's second write (3rd write total = 180 > 150), shared __meta__ must already have triggered eviction.
		assert.ok(tileBytes() > 0 && tileBytes() <= 150, `after 3rd write combined IDB bytes (${tileBytes()}) must already respect shared budget 150`);
		await b.writeNext();
		assert.ok(tileBytes() > 0 && tileBytes() <= 150, `after 4th write combined IDB bytes (${tileBytes()}) must respect shared budget 150`);

		// Hourly LRU refresh in get() must never resurrect an entry evicted concurrently while decoding.
		const targetKey = [...storeData.keys()].find((k) => k.startsWith("v3:docA|"))!;
		assert.ok(targetKey, "docA has a persisted tile");
		storeData.get(targetKey)!.at = Date.now() - 7_200_000;
		const [, rest] = targetKey.split("|");
		const page = Number(rest);
		onDecode = () => {
			// Simulate Tab B evicting this entry while Tab A awaits createImageBitmap.
			storeData.delete(targetKey);
		};
		const bmp = await a.get(page, 1, 4, 4, "");
		assert.ok(bmp, "get() returned decoded bitmap");
		bmp.close();
		await new Promise((r) => setTimeout(r, 15));
		assert.equal(storeData.has(targetKey), false, "LRU refresh did not resurrect concurrently evicted entry");
		onDecode = null;

		// Disposing closes queued owned bitmaps once (and leaves them open until dispose).
		const owned = new FakeBitmap();
		a.put(2, 1, owned as unknown as ImageBitmap, 4, 4, "", true);
		assert.equal(owned.closed, 0, "owned bitmap stays open while queued");
		a.dispose();
		b.dispose();
		assert.equal(owned.closed, 1);
	} finally {
		(globalThis as Record<string, unknown>).indexedDB = origIdb;
		(globalThis as Record<string, unknown>).IDBKeyRange = origRange;
		(globalThis as Record<string, unknown>).OffscreenCanvas = origOC;
		(globalThis as Record<string, unknown>).ImageBitmap = origIB;
		(globalThis as Record<string, unknown>).createImageBitmap = origCreateIB;
	}
});
