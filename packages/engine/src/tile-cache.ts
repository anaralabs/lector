// Persistent cache of base page bitmaps (IndexedDB, compressed), so a document
// opened again shows its pages without waiting for PDFium. Works on the main
// thread and in workers. Every failure (private mode, quota, blocked storage)
// turns the cache off for the session; the viewer renders as if it were absent.

const DB = "lector-engine-tiles";
/** bumped when rendering changes (PDFium, render flags): older bitmaps are never read */
const RENDER_VERSION = 3;
const STORE = "tiles";

interface Entry {
	doc: string;
	blob: Blob;
	w: number;
	h: number;
	size: number;
	at: number;
}

const req = <T>(r: IDBRequest<T>) =>
	new Promise<T>((resolve, reject) => {
		r.onsuccess = () => resolve(r.result);
		r.onerror = () => reject(r.error);
	});

const done = (tx: IDBTransaction) =>
	new Promise<void>((resolve, reject) => {
		tx.oncomplete = () => resolve();
		tx.onerror = tx.onabort = () => reject(tx.error ?? new Error("aborted"));
	});

let dbPromise: Promise<IDBDatabase> | null = null;
function openDb() {
	dbPromise ??= new Promise<IDBDatabase>((resolve, reject) => {
		const r = indexedDB.open(DB, 1);
		r.onupgradeneeded = () => {
			const store = r.result.createObjectStore(STORE);
			store.createIndex("at", "at");
		};
		r.onsuccess = () => resolve(r.result);
		r.onerror = () => reject(r.error);
		r.onblocked = () => reject(new Error("blocked"));
	}).catch((err) => {
		dbPromise = null;
		throw err;
	});
	return dbPromise;
}

/** Whether this context can encode, store and decode cached bitmaps. */
export function tileCacheSupported() {
	return typeof indexedDB !== "undefined" && typeof OffscreenCanvas !== "undefined" && typeof createImageBitmap === "function" && typeof OffscreenCanvas.prototype.convertToBlob === "function";
}

let encodeType: string | null = null;
async function encode(pixels: Uint8Array | ImageBitmap, w: number, h: number): Promise<Blob> {
	const canvas = new OffscreenCanvas(w, h);
	const ctx = canvas.getContext("2d");
	if (!ctx) throw new Error("no 2d context");
	if (pixels instanceof Uint8Array) ctx.putImageData(new ImageData(new Uint8ClampedArray(pixels.buffer as ArrayBuffer, pixels.byteOffset, w * h * 4), w, h), 0, 0);
	else ctx.drawImage(pixels, 0, 0);
	// WebP where the browser encodes it (Safari falls back to PNG: use JPEG there, pages are opaque).
	if (encodeType !== "image/jpeg") {
		const blob = await canvas.convertToBlob({ type: "image/webp", quality: 0.85 });
		encodeType = blob.type;
		if (blob.type === "image/webp") return blob;
		encodeType = "image/jpeg";
	}
	return canvas.convertToBlob({ type: "image/jpeg", quality: 0.85 });
}

export class TileCache {
	private db: IDBDatabase | null = null;
	/** `page|scale|w|h` of every bitmap stored for this document */
	private keys = new Set<string>();
	private writing = new Set<string>();
	private queue: { id: string; page: number; pixels: Uint8Array | ImageBitmap; w: number; h: number; ownBitmap?: boolean }[] = [];
	private busy = false;
	private off = false;
	/** shared metadata key in the same IDB store (no `at` field, so excluded from the `at` index) */
	private static readonly META_KEY = "__meta__";
	readonly ready: Promise<void>;

	private doc: string;
	private budgetBytes: number;
	private maxQueued: number;

	constructor(doc: string, budgetBytes: number, maxQueued = 4) {
		this.maxQueued = maxQueued;
		this.doc = `v${RENDER_VERSION}:${doc}`;
		this.budgetBytes = budgetBytes;
		this.ready = this.init().catch(() => this.disable());
	}

	private async init() {
		if (!tileCacheSupported()) throw new Error("unsupported");
		const db = await openDb();
		if (this.off) return;
		const prefix = `${this.doc}|`;
		const keys = await req(db.transaction(STORE).objectStore(STORE).getAllKeys(IDBKeyRange.bound(prefix, `${prefix}￿`)));
		if (this.off) return;
		for (const k of keys) this.keys.add(String(k).slice(prefix.length));
		this.db = db;
	}

	private releaseJob(job: { pixels: Uint8Array | ImageBitmap; ownBitmap?: boolean }) {
		if (job.ownBitmap && typeof ImageBitmap !== "undefined" && job.pixels instanceof ImageBitmap) job.pixels.close();
	}

	private disable() {
		this.off = true;
		this.db = null;
		this.keys.clear();
		for (const job of this.queue) this.releaseJob(job);
		this.queue = [];
		this.writing.clear();
	}

	dispose() {
		this.disable();
	}

	get enabled() {
		return !this.off && this.db !== null;
	}

	/** `variant` tells baked bitmaps (2D compositor: gamma, dark tone) from raw ones */
	has(page: number, scale: number, w: number, h: number, variant = "") {
		return this.enabled && this.keys.has(`${page}|${scale}|${w}|${h}${variant}`);
	}

	/** The stored bitmap, or null (missing, evicted meanwhile, or storage failed: then it renders as usual). */
	async get(page: number, scale: number, w: number, h: number, variant = ""): Promise<ImageBitmap | null> {
		const db = this.db;
		if (!db || this.off) return null;
		const key = `${page}|${scale}|${w}|${h}${variant}`;
		const id = `${this.doc}|${key}`;
		try {
			const entry = await req<Entry | undefined>(db.transaction(STORE).objectStore(STORE).get(id));
			const bitmap = entry && (await createImageBitmap(entry.blob, { premultiplyAlpha: "none", colorSpaceConversion: "none" }));
			if (!entry || !bitmap || bitmap.width !== entry.w || bitmap.height !== entry.h) {
				bitmap?.close();
				this.keys.delete(key);
				return null;
			}
			// LRU order only needs to be rough: refresh an entry's time at most hourly (a put rewrites the blob).
			// Re-check inside the readwrite tx so a concurrent eviction in another tab is never resurrected.
			if (Date.now() - entry.at > 3600_000 && !this.off) {
				const tx = db.transaction(STORE, "readwrite");
				const store = tx.objectStore(STORE);
				const check = store.get(id);
				check.onsuccess = () => {
					const live = check.result as Entry | undefined;
					if (live) store.put({ ...live, at: Date.now() }, id);
					else this.keys.delete(key);
				};
				done(tx).catch(() => {});
			}
			return bitmap;
		} catch {
			this.keys.delete(key);
			return null;
		}
	}

	/** page in view: queued bitmaps nearest to it are written first and dropped last */
	focus = 0;

	/** Queues a base bitmap for `writeNext` (a few wait; the farthest from `focus` are dropped). `pixels` must not be reused by the caller. */
	put(page: number, scale: number, pixels: Uint8Array | ImageBitmap, w: number, h: number, variant = "", ownBitmap = false) {
		const key = `${page}|${scale}|${w}|${h}${variant}`;
		// queued while the database opens too; `disable` drops the queue if it never does
		// (pixels that do not fill w x h would throw in `encode` and switch the cache off)
		if (this.off || this.keys.has(key) || this.writing.has(key) || (pixels instanceof Uint8Array && pixels.byteLength !== w * h * 4)) {
			if (ownBitmap && typeof ImageBitmap !== "undefined" && pixels instanceof ImageBitmap) pixels.close();
			return;
		}
		this.writing.add(key);
		this.queue.push({ id: key, page, pixels, w, h, ownBitmap });
		while (this.queue.length > this.maxQueued) {
			const dropped = this.queue.splice(this.pick(Math.max), 1)[0]!;
			this.writing.delete(dropped.id);
			this.releaseJob(dropped);
		}
	}

	/** Index of the queued bitmap nearest to (Math.min) or farthest from (Math.max) the focus; the first pages count as near (a document without a saved position reopens there). */
	private pick(best: (...xs: number[]) => number) {
		const dist = (q: { page: number }) => (q.page < 2 ? 0 : Math.abs(q.page - this.focus));
		const target = best(...this.queue.map(dist));
		return this.queue.findIndex((q) => dist(q) === target);
	}

	/** bitmaps are waiting for `writeNext` */
	get queued() {
		return this.enabled && this.queue.length > 0 && !this.busy;
	}

	/** Encodes and stores one queued bitmap; the owner calls it when idle (encoding costs a few ms of this thread). */
	async writeNext() {
		if (this.busy || !this.enabled) return;
		if (!this.queue.length) return;
		const job = this.queue.splice(this.pick(Math.min), 1)[0]!;
		this.busy = true;
		try {
			await this.write(job.id, await encode(job.pixels, job.w, job.h), job.w, job.h);
		} catch (err) {
			// Quota or storage failure: stop caching rather than retrying every page.
			if ((err as Error)?.name !== "EncodingError") this.disable();
		} finally {
			this.releaseJob(job);
			this.writing.delete(job.id);
			this.busy = false;
		}
	}

	private async write(key: string, blob: Blob, w: number, h: number) {
		const db = this.db;
		if (!db || this.off) return;
		const id = `${this.doc}|${key}`;
		const tx = db.transaction(STORE, "readwrite");
		const store = tx.objectStore(STORE);
		let needsEvict = false;
		const metaReq = store.get(TileCache.META_KEY);
		const prevReq = store.get(id);
		let metaDone = false;
		let prevDone = false;
		const finishWrite = () => {
			if (!metaDone || !prevDone) return;
			const meta = metaReq.result as { total: number } | undefined;
			const prev = prevReq.result as Entry | undefined;
			store.put({ doc: this.doc, blob, w, h, size: blob.size, at: Date.now() } satisfies Entry, id);
			if (meta && Number.isFinite(meta.total)) {
				const nextTotal = Math.max(0, meta.total - (prev?.size ?? 0) + blob.size);
				store.put({ total: nextTotal }, TileCache.META_KEY);
				needsEvict = nextTotal > this.budgetBytes;
			} else {
				needsEvict = true;
			}
		};
		metaReq.onsuccess = () => {
			metaDone = true;
			finishWrite();
		};
		prevReq.onsuccess = () => {
			prevDone = true;
			finishWrite();
		};
		await done(tx);
		if (!this.off) this.keys.add(key);
		if (needsEvict) await this.evict(db);
	}

	/** Deletes the least recently used bitmaps (any document) until the store fits 85% of the budget. */
	private evict(db: IDBDatabase) {
		const tx = db.transaction(STORE, "readwrite");
		const store = tx.objectStore(STORE);
		const rows: { key: IDBValidKey; size: number }[] = [];
		let total = 0;
		const cursor = store.index("at").openCursor();
		cursor.onsuccess = () => {
			const c = cursor.result;
			if (c) {
				const size = (c.value as Entry).size;
				rows.push({ key: c.primaryKey, size });
				total += size;
				c.continue();
				return;
			}
			// Still inside the request callback, so the transaction is active for the deletes.
			if (total > this.budgetBytes) {
				const prefix = `${this.doc}|`;
				for (const row of rows) {
					if (total <= this.budgetBytes * 0.85) break;
					store.delete(row.key);
					total -= row.size;
					const k = String(row.key);
					if (k.startsWith(prefix)) this.keys.delete(k.slice(prefix.length));
				}
			}
			store.put({ total }, TileCache.META_KEY);
		};
		return done(tx);
	}
}

/**
 * A key for documents given as bytes: SHA-256 of the length and the first and
 * last 256KB (an incremental save rewrites the tail). Null without WebCrypto.
 */
export async function documentKey(blob: Blob): Promise<string | null> {
	try {
		if (typeof crypto === "undefined" || !crypto.subtle) return null;
		const span = 256 * 1024;
		const head = new Uint8Array(await blob.slice(0, span).arrayBuffer());
		const tail = new Uint8Array(await blob.slice(Math.max(0, blob.size - span)).arrayBuffer());
		const len = new TextEncoder().encode(`${blob.size}:`);
		const all = new Uint8Array(len.length + head.length + tail.length);
		all.set(len);
		all.set(head, len.length);
		all.set(tail, len.length + head.length);
		const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", all));
		return `sha256:${Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("")}`;
	} catch {
		return null;
	}
}
