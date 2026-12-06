// Byte blocks for PDFium's synchronous GetBlock callback, through a small LRU.
// Missing blocks next to each other are fetched in one request, and reads that
// keep going forward fetch further ahead each time (a parser walking a stream).
// Bytes are kept in small granules, so seeds can be finer than a request.
// No runtime imports: tests load this file directly in Node.

export interface BlockFetch {
	/** the least one request fetches, aligned to it; may change while `fetch` runs (range fallback) */
	size(): number;
	/** bytes [start, end) */
	fetch(start: number, end: number): Uint8Array;
}

export interface BlockCacheOptions {
	/** cache cap in bytes */
	max?: number;
	/** largest single request, in blocks (read-ahead grows up to it) */
	maxRun?: number;
	/** unit the cache stores and accepts seeds in; divides every block size */
	granule?: number;
	/** called with the bytes of every request (not seeds), e.g. to share them; `owned` is true when `data.buffer` is unaliased by the cache and safe to transfer */
	onFetched?: (start: number, data: Uint8Array, owned: boolean) => void;
}

export class BlockCache {
	/** granule start offset -> bytes, in LRU order */
	private blocks = new Map<number, Uint8Array>();
	bytes = 0;
	/** bytes fetched from the source (not seeded) */
	fetched = 0;
	requests = 0;
	readonly length: number;
	private source: BlockFetch;
	private max: number;
	private maxRun: number;
	private granule: number;
	private onFetched?: (start: number, data: Uint8Array, owned: boolean) => void;
	/** where the last fetch ended, and how many blocks the next miss there reads */
	private nextSequential = -1;
	private ahead = 0;

	constructor(length: number, source: BlockFetch, options: BlockCacheOptions | number = {}) {
		const o = typeof options === "number" ? { max: options } : options;
		this.length = length;
		this.source = source;
		this.max = o.max ?? 24 * 1024 * 1024;
		this.maxRun = o.maxRun ?? 64;
		this.granule = o.granule ?? 16 * 1024;
		this.onFetched = o.onFetched;
	}

	clear() {
		this.blocks.clear();
		this.bytes = 0;
		this.nextSequential = -1;
		this.ahead = 0;
	}

	/** Updates the cache byte cap and evicts immediately if over it. */
	setMax(max: number) {
		this.max = max;
		this.trim();
	}

	/** Evicts oldest entries down to `targetBytes` without lowering `this.max`. */
	trimTo(targetBytes: number) {
		const minSize = targetBytes > 0 ? 1 : 0;
		while (this.bytes > targetBytes && this.blocks.size > minSize) {
			const [k, v] = this.blocks.entries().next().value as [number, Uint8Array];
			this.blocks.delete(k);
			this.bytes -= v.length;
		}
	}

	has(start: number) {
		return this.blocks.has(start);
	}

	/** Adds bytes [start, start + data.length) that arrived another way: whole aligned granules only. */
	seed(start: number, data: Uint8Array) {
		this.store(start, data);
		this.trim();
	}

	private store(start: number, data: Uint8Array): boolean {
		const g = this.granule;
		const end = start + data.length;
		const first = Math.ceil(start / g) * g;
		if (first >= end) return false;
		// When a single read exceeds the cache cap, only copy the trailing granules that survive trim().
		const maxGranules = Math.max(1, Math.floor(this.max / g));
		const lastFull = Math.floor((end - 1) / g) * g;
		const last = Math.min(this.length, lastFull + g) <= end ? lastFull : lastFull - g;
		if (last < first) return false;
		const begin = Math.max(first, last - (maxGranules - 1) * g);
		// Slice granules out of multi-granule backing buffers so one surviving granule never pins a 256KB-1MB ArrayBuffer.
		const copy = data.buffer.byteLength > g;
		let aliased = false;
		for (let s = begin; s <= last; s += g) {
			const e = Math.min(this.length, s + g);
			if (e > end || this.blocks.has(s)) continue;
			const off = s - start;
			const to = e - start;
			this.blocks.set(s, copy ? data.slice(off, to) : data.subarray(off, to));
			if (!copy) aliased = true;
			this.bytes += e - s;
		}
		return aliased;
	}

	private trim() {
		while (this.bytes > this.max && this.blocks.size > 1) {
			const [k, v] = this.blocks.entries().next().value as [number, Uint8Array];
			this.blocks.delete(k);
			this.bytes -= v.length;
		}
	}

	private hit(start: number): Uint8Array | null {
		const hit = this.blocks.get(start);
		if (!hit || hit.length !== Math.min(this.granule, this.length - start)) return null;
		this.blocks.delete(start);
		this.blocks.set(start, hit);
		return hit;
	}

	/** Copies bytes [pos, pos + n) into `out` at `at`; false when out of range. */
	read(pos: number, n: number, out: Uint8Array, at: number): boolean {
		if (pos < 0 || pos + n > this.length) return false;
		const g = this.granule;
		while (n > 0) {
			const granule = Math.floor(pos / g) * g;
			const hit = this.hit(granule);
			if (hit) {
				const k = Math.min(n, hit.length - (pos - granule));
				if (k <= 0) return false;
				out.set(hit.subarray(pos - granule, pos - granule + k), at);
				pos += k;
				at += k;
				n -= k;
				continue;
			}
			// One request through what this read needs (a few cached granules in the way cost less than a round trip), plus read-ahead.
			const size = this.source.size();
			const blockStart = Math.floor(pos / size) * size;
			let start = blockStart;
			while (start < granule && this.blocks.has(start)) start += g;
			const sequential = this.nextSequential >= 0 && start >= this.nextSequential && start < this.nextSequential + size;
			this.ahead = sequential ? Math.min(this.maxRun, Math.max(2, this.ahead * 2)) : 1;
			const needed = Math.min(this.length, Math.ceil((pos + n) / g) * g);
			const limit = Math.min(this.length, Math.max(Math.ceil((pos + n) / size) * size, blockStart + this.ahead * size));
			let end = start + g;
			while (end < limit) {
				if (!this.blocks.has(end)) {
					end += g;
					continue;
				}
				if (end >= needed) break;
				let cached = end;
				while (cached < needed && this.blocks.has(cached) && cached - end < size) cached += g;
				if (cached - end >= size) break;
				end = cached;
			}
			end = Math.min(end, this.length);
			const data = this.source.fetch(start, end);
			this.requests++;
			this.fetched += data.length;
			this.nextSequential = end;
			if (data.length !== end - start) return false;
			const aliased = this.store(start, data);
			const k = Math.min(n, end - pos);
			out.set(data.subarray(pos - start, pos - start + k), at);
			pos += k;
			at += k;
			n -= k;
			const owned = !aliased && data.buffer instanceof ArrayBuffer && data.byteOffset === 0 && data.byteLength === data.buffer.byteLength;
			this.onFetched?.(start, data, owned);
			this.trim();
		}
		return true;
	}
}
