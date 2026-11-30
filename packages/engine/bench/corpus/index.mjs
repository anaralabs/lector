// Static structural indexer & stratified 4-way splitter for the 1,000-PDF corpus.
// Inspects every downloaded PDF using MuPDF + raw byte markers (no browser needed)
// to emit manifest.jsonl, splits/{smoke,dev-bench,holdout-eval,nightly-extra,all}.jsonl,
// and summary.json.
//
// Usage:
//   node bench/corpus/index.mjs [--dir ~/.cache/lector-corpus] [--bucket lector-engine-corpus]

import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import * as mupdf from "mupdf";

export function sizeBucket(bytes) {
	if (bytes < 1024 * 1024) return "<1MiB";
	if (bytes < 8 * 1024 * 1024) return "1-8MiB";
	if (bytes < 25 * 1024 * 1024) return "8-25MiB";
	return ">=25MiB";
}

/** Fast raw-byte inspection of head (8 KB), tail (64 KB), and the `startxref` offset for PDF syntax markers. */
export function inspectRawBytes(filePath, size) {
	const fd = openSync(filePath, "r");
	try {
		const headLen = Math.min(8192, size);
		const headBuf = Buffer.alloc(headLen);
		readSync(fd, headBuf, 0, headLen, 0);
		const head = headBuf.toString("latin1");

		const tailLen = Math.min(65536, size);
		const tailBuf = Buffer.alloc(tailLen);
		readSync(fd, tailBuf, 0, tailLen, Math.max(0, size - tailLen));
		const tail = tailBuf.toString("latin1");

		const verMatch = /%PDF-(\d+\.\d+)/.exec(head);
		const headerOffset = head.indexOf("%PDF-");
		const linearized = /\/Linearized\s+[\d.]+/.test(head.slice(0, 2048));

		// Locate the authoritative xref via the last `startxref <offset>` in the tail so large tables > 64 KiB from EOF classify accurately.
		let xrefSlice = "";
		let startXref = -1;
		for (const m of tail.matchAll(/startxref\s+(\d+)/g)) startXref = Number(m[1]);
		if (startXref >= 0 && startXref < size) {
			const xLen = Math.min(4096, size - startXref);
			const xBuf = Buffer.alloc(xLen);
			readSync(fd, xBuf, 0, xLen, startXref);
			xrefSlice = xBuf.toString("latin1");
		}

		const startsWithClassicXref = /^\s*xref\b/.test(xrefSlice);
		const startsWithXrefStream = /\/Type\s*\/XRef\b/.test(xrefSlice);
		const hasHybridXRefStm = /\/XRefStm\s+\d+/.test(tail);
		const hasClassicXref = startsWithClassicXref || /\bxref\s*\r?\n\d+\s+\d+/.test(tail);
		const hasXrefStream = startsWithXrefStream || hasHybridXRefStm || /\/Type\s*\/XRef\b/.test(tail) || /\/Type\s*\/XRef\b/.test(head);
		const xrefKind =
			hasHybridXRefStm || (hasClassicXref && hasXrefStream)
				? "hybrid"
				: startsWithXrefStream
					? "stream"
					: startsWithClassicXref
						? "table"
						: hasXrefStream
							? "stream"
							: hasClassicXref
								? "table"
								: "unknown";
		const hasObjStm = /\/Type\s*\/ObjStm\b/.test(tail) || /\/Type\s*\/ObjStm\b/.test(head);
		const trailerIdx = tail.lastIndexOf("trailer");
		const trailerSlice = trailerIdx >= 0 ? tail.slice(trailerIdx) : "";
		const hasPrev = /\/Prev\s+\d+\b(?!\s+\d+\s+R\b)/.test(trailerSlice) || /\/Prev\s+\d+\b(?!\s+\d+\s+R\b)/.test(xrefSlice);
		const truncated = !tail.slice(-2048).includes("%%EOF");

		// Quick codec sniff across head+tail.
		const codecs = new Set();
		const sniff = (s) => {
			if (s.includes("/DCTDecode")) codecs.add("DCTDecode");
			if (s.includes("/JPXDecode")) codecs.add("JPXDecode");
			if (s.includes("/JBIG2Decode")) codecs.add("JBIG2Decode");
			if (s.includes("/CCITTFaxDecode")) codecs.add("CCITTFaxDecode");
			if (s.includes("/FlateDecode")) codecs.add("FlateDecode");
		};
		sniff(head);
		sniff(tail);

		return {
			pdfVersion: verMatch?.[1] ?? null,
			headerOffset,
			linearized,
			xrefKind,
			hasObjStm,
			hasPrev,
			truncated,
			codecs: [...codecs],
		};
	} finally {
		closeSync(fd);
	}
}

/** Structural inspection via MuPDF: page count, producer, encryption, forms, rotations, scan/OCR detection, links, outline. */
function inspectMuPdf(filePath, rawCodecs) {
	const out = {
		openOk: false,
		pages: 0,
		producer: null,
		encrypted: false,
		hasForm: false,
		rotations: [],
		isScan: false,
		hasOcrText: false,
		avgCharsSample: 0,
		outlineCount: 0,
		linkCountPage0: 0,
		imageCodecs: [...rawCodecs],
		page0Size: null,
		error: null,
	};
	let doc = null;
	try {
		const buf = readFileSync(filePath);
		doc = mupdf.Document.openDocument(buf, "application/pdf");
		out.encrypted = Boolean(doc.needsPassword?.());
		if (out.encrypted) {
			out.openOk = true;
			return out;
		}
		out.openOk = true;
		out.pages = doc.countPages();
		out.producer = doc.getMetaData(mupdf.Document.META_INFO_PRODUCER) || doc.getMetaData(mupdf.Document.META_INFO_CREATOR) || null;
		if (out.producer && out.producer.length > 120) out.producer = out.producer.slice(0, 120);

		const pdfDoc = doc.asPDF?.();
		if (pdfDoc) {
			try {
				const root = pdfDoc.getTrailer()?.get("Root");
				out.hasForm = Boolean(root?.get("AcroForm") && root.get("AcroForm").get("Fields")?.length > 0);
			} catch {}
		}

		// Outline count (capped at 2000 for speed).
		try {
			const countOutline = (items, acc = { n: 0 }) => {
				for (const item of items ?? []) {
					if (++acc.n >= 2000) return acc.n;
					if (item.down) countOutline(item.down, acc);
				}
				return acc.n;
			};
			out.outlineCount = countOutline(doc.loadOutline());
		} catch {}

		// Sample up to 3 representative pages (0, mid, last) to detect rotations, scans, OCR layers, and codecs.
		const samplePages = [...new Set([0, Math.floor(out.pages / 2), Math.max(0, out.pages - 1)].filter((p) => p < out.pages))];
		const rots = new Set();
		const codecs = new Set(rawCodecs);
		let scanVotes = 0;
		let ocrVotes = 0;
		let totalChars = 0;

		for (const pIdx of samplePages) {
			const page = doc.loadPage(pIdx);
			let st = null;
			try {
				const bounds = page.getBounds();
				const pw = Math.max(1, bounds[2] - bounds[0]);
				const ph = Math.max(1, bounds[3] - bounds[1]);
				if (pIdx === 0) {
					out.page0Size = [Math.round(pw), Math.round(ph)];
					try {
						out.linkCountPage0 = page.getLinks()?.length ?? 0;
					} catch {}
				}
				// Check PDF page /Rotate (including inherited /Pages /Rotate) & image XObject coverage/codecs.
				let pageHasFullImage = false;
				if (pdfDoc) {
					try {
						const pObj = pdfDoc.findPage(pIdx);
						const rot = Number((pObj?.getInheritable?.("Rotate") ?? pObj?.get("Rotate"))?.asNumber?.() ?? 0);
						rots.add(((rot % 360) + 360) % 360);
						const xobjs = (pObj?.getInheritable?.("Resources") ?? pObj?.get("Resources"))?.get("XObject");
						if (xobjs && xobjs.isDictionary?.()) {
							xobjs.forEach((val) => {
								try {
									if (val?.get("Subtype")?.asName?.() !== "Image") return;
									const filter = val.get("Filter");
									const addFilter = (f) => {
										const name = f?.asName?.();
										if (name) codecs.add(name);
									};
									if (filter?.isArray?.()) {
										for (let k = 0; k < filter.length; k++) addFilter(filter.get(k));
									} else addFilter(filter);
									const iw = Number(val.get("Width")?.asNumber?.() ?? 0);
									const ih = Number(val.get("Height")?.asNumber?.() ?? 0);
									if (iw >= 600 && ih >= 600) pageHasFullImage = true;
								} catch {}
							});
						}
					} catch {}
				}

				st = page.toStructuredText("preserve-whitespace,preserve-images");
				const text = st.asText().trim();
				totalChars += text.length;

				// Check if text is rendered in invisible mode (Tr 3 = classic OCR layer) or scan-sized image covers page.
				let hasInvisibleText = false;
				if (pdfDoc && pageHasFullImage) {
					try {
						const pObj = pdfDoc.findPage(pIdx);
						const contents = pObj?.get("Contents");
						const inspectStream = (obj) => {
							if (!obj?.isStream?.()) return false;
							const streamBuf = obj.readStream();
							try {
								const s = Buffer.from(streamBuf.asUint8Array()).toString("latin1");
								return /\b3\s+Tr\b/.test(s);
							} finally {
								streamBuf.destroy();
							}
						};
						if (contents?.isArray?.()) {
							for (let k = 0; k < Math.min(4, contents.length); k++) {
								if (inspectStream(contents.get(k))) {
									hasInvisibleText = true;
									break;
								}
							}
						} else if (inspectStream(contents)) hasInvisibleText = true;
					} catch {}
				}

				if (pageHasFullImage && (text.length < 40 || hasInvisibleText)) {
					scanVotes++;
					if (text.length >= 20 && hasInvisibleText) ocrVotes++;
				} else if (pageHasFullImage && text.length >= 40) {
					// Many Internet Archive / Abbyy PDFs put full-page JPEG/JP2 behind text.
					try {
						const json = JSON.parse(st.asJSON());
						const blocks = json.blocks ?? [];
						const imgBlocks = blocks.filter((b) => b.type === "image" && b.bbox);
						const maxImgCover = imgBlocks.reduce((m, b) => Math.max(m, (b.bbox.w * b.bbox.h) / (pw * ph)), 0);
						if (maxImgCover >= 0.7) {
							scanVotes++;
							ocrVotes++;
						}
					} catch {}
				}
			} finally {
				try {
					st?.destroy();
				} catch {}
				page.destroy();
			}
		}

		out.rotations = [...rots].sort((a, b) => a - b);
		out.imageCodecs = [...codecs].sort();
		out.avgCharsSample = samplePages.length ? Math.round(totalChars / samplePages.length) : 0;
		out.isScan = scanVotes > 0 && scanVotes >= Math.ceil(samplePages.length / 2);
		out.hasOcrText = out.isScan && (ocrVotes > 0 || out.avgCharsSample >= 20);
	} catch (err) {
		out.error = String(err?.message ?? err).slice(0, 200);
	} finally {
		try {
			doc?.destroy();
		} catch {}
	}
	return out;
}

/**
 * Stratified deterministic 4-way split assignment:
 *   smoke (25), dev-bench (175), holdout-eval (200), nightly-extra (rest).
 * Guarantees every present bucket is represented in `smoke` (when smoke >= buckets)
 * and proportionally stratifies every `(bucket, sizeBucket)` stratum across all splits.
 */
export function assignSplits(records) {
	const total = records.length;
	if (total === 0) return [];
	const smokeTarget = Math.min(25, Math.max(1, Math.round(total * 0.025)));
	const devTarget = Math.min(175, Math.max(0, Math.min(total - smokeTarget, Math.round(total * 0.175))));
	const holdoutTarget = Math.min(200, Math.max(0, Math.min(total - smokeTarget - devTarget, Math.round(total * 0.2))));
	const nightlyTarget = Math.max(0, total - smokeTarget - devTarget - holdoutTarget);

	// Group by (bucket, sizeBucket) with deterministic sha256 order inside each stratum.
	const strata = new Map();
	const buckets = new Map();
	for (const r of records) {
		const k = `${r.bucket}|${r.sizeBucket}`;
		if (!strata.has(k)) strata.set(k, []);
		strata.get(k).push(r);
		if (!buckets.has(r.bucket)) buckets.set(r.bucket, new Set());
		buckets.get(r.bucket).add(k);
	}
	for (const g of strata.values()) g.sort((a, b) => a.sha256.localeCompare(b.sha256));

	const result = [];
	const smokeByStratum = new Map();
	const origSizes = new Map([...strata.entries()].map(([k, g]) => [k, g.length]));
	const assign = (rec, split, stratumKey = null) => {
		rec.split = split;
		if (split === "smoke" && stratumKey) smokeByStratum.set(stratumKey, (smokeByStratum.get(stratumKey) ?? 0) + 1);
		result.push(rec);
	};

	// Phase 1: Smoke split — guarantee every present bucket gets at least one entry, rotating through sizeBuckets.
	const sizeOrder = ["<1MiB", "1-8MiB", "8-25MiB", ">=25MiB"];
	const sortedBuckets = [...buckets.keys()].sort();
	let smokeCount = 0;
	for (let bi = 0; bi < sortedBuckets.length && smokeCount < smokeTarget; bi++) {
		const b = sortedBuckets[bi];
		// Prefer rotating size classes so smoke spans every size class as well as every bucket.
		let picked = null;
		let pickedKey = null;
		for (let offset = 0; offset < sizeOrder.length && !picked; offset++) {
			const sb = sizeOrder[(bi + offset) % sizeOrder.length];
			const k = `${b}|${sb}`;
			const g = strata.get(k);
			if (g?.length) {
				picked = g.shift();
				pickedKey = k;
			}
		}
		if (!picked) {
			for (const k of [...buckets.get(b)].sort()) {
				const g = strata.get(k);
				if (g?.length) {
					picked = g.shift();
					pickedKey = k;
					break;
				}
			}
		}
		if (picked) {
			assign(picked, "smoke", pickedKey);
			smokeCount++;
		}
	}

	// Fill remaining smoke slots proportionally by original stratum weight (D'Hondt / quota ratio).
	const allStratumKeys = [...strata.keys()].sort();
	while (smokeCount < smokeTarget) {
		let bestKey = null;
		let bestRatio = Infinity;
		for (const k of allStratumKeys) {
			const g = strata.get(k);
			if (!g?.length) continue;
			const quota = (origSizes.get(k) / total) * smokeTarget;
			const ratio = ((smokeByStratum.get(k) ?? 0) + 0.5) / Math.max(quota, 1e-9);
			if (ratio < bestRatio) {
				bestRatio = ratio;
				bestKey = k;
			}
		}
		if (!bestKey) break;
		assign(strata.get(bestKey).shift(), "smoke", bestKey);
		smokeCount++;
	}

	// Phase 2: Interleave remaining records across all strata and distribute proportionally across dev-bench, holdout-eval, nightly-extra.
	const restOrdered = [];
	const remainingKeys = [...strata.keys()].sort();
	let more = true;
	while (more) {
		more = false;
		for (const k of remainingKeys) {
			const g = strata.get(k);
			if (g.length > 0) {
				restOrdered.push(g.shift());
				more = true;
			}
		}
	}

	const restSplits = [
		{ name: "dev-bench", target: devTarget, count: 0 },
		{ name: "holdout-eval", target: holdoutTarget, count: 0 },
		{ name: "nightly-extra", target: nightlyTarget, count: 0 },
	];
	for (const rec of restOrdered) {
		let best = null;
		let bestRatio = Infinity;
		for (const s of restSplits) {
			if (s.count >= s.target) continue;
			const ratio = (s.count + 0.5) / s.target;
			if (ratio < bestRatio) {
				bestRatio = ratio;
				best = s;
			}
		}
		if (!best) best = restSplits[restSplits.length - 1];
		best.count++;
		assign(rec, best.name);
	}

	return result;
}

function main() {
	const args = process.argv.slice(2);
	const arg = (flag, fallback) => {
		const i = args.indexOf(flag);
		return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
	};

	const CORPUS_DIR = resolve(arg("--dir", join(homedir(), ".cache", "lector-corpus")));
	const PDF_DIR = join(CORPUS_DIR, "pdfs");
	const FETCHED_PATH = join(CORPUS_DIR, "fetched.jsonl");
	const R2_BUCKET = arg("--bucket", "lector-engine-corpus");
	const SPLITS_DIR = join(CORPUS_DIR, "splits");

	mkdirSync(SPLITS_DIR, { recursive: true });

	if (!existsSync(FETCHED_PATH)) {
		console.error(`Missing ${FETCHED_PATH}. Run fetch.mjs first.`);
		process.exit(1);
	}
	const raw = [];
	const seen = new Set();
	for (const line of readFileSync(FETCHED_PATH, "utf8").split("\n")) {
		if (!line.trim()) continue;
		let r;
		try {
			r = JSON.parse(line);
		} catch {
			continue;
		}
		if (!r?.sha256 || seen.has(r.sha256)) continue;
		const filePath = join(PDF_DIR, `${r.sha256}.pdf`);
		if (!existsSync(filePath)) continue;
		seen.add(r.sha256);
		raw.push({ ...r, filePath, bytes: statSync(filePath).size });
	}
	console.log(`Indexing ${raw.length} PDFs in ${CORPUS_DIR}...`);

	const records = [];
	for (let i = 0; i < raw.length; i++) {
		const r = raw[i];
		const rawMeta = inspectRawBytes(r.filePath, r.bytes);
		const mu = inspectMuPdf(r.filePath, rawMeta.codecs);
		records.push({
			id: r.sha256.slice(0, 16),
			sha256: r.sha256,
			r2Key: `pdfs/${r.sha256}.pdf`,
			r2Bucket: R2_BUCKET,
			split: "nightly-extra",
			bucket: r.bucket,
			source: r.source,
			sourceUrl: r.sourceUrl,
			hint: r.hint,
			bytes: r.bytes,
			sizeBucket: sizeBucket(r.bytes),
			openOk: mu.openOk,
			pages: mu.pages,
			page0Size: mu.page0Size,
			pdfVersion: rawMeta.pdfVersion,
			headerOffset: rawMeta.headerOffset,
			producer: mu.producer,
			linearized: rawMeta.linearized,
			xrefKind: rawMeta.xrefKind,
			hasObjStm: rawMeta.hasObjStm,
			hasPrev: rawMeta.hasPrev,
			truncated: rawMeta.truncated,
			encrypted: mu.encrypted,
			hasForm: mu.hasForm,
			rotations: mu.rotations,
			imageCodecs: mu.imageCodecs,
			isScan: mu.isScan,
			hasOcrText: mu.hasOcrText,
			avgCharsSample: mu.avgCharsSample,
			outlineCount: mu.outlineCount,
			linkCountPage0: mu.linkCountPage0,
			...(mu.error ? { error: mu.error } : {}),
		});
		if ((i + 1) % 100 === 0 || i === raw.length - 1) console.log(`  indexed ${i + 1}/${raw.length}`);
	}

	const splitRecords = assignSplits(records);
	const toJsonl = (arr) => arr.map((x) => JSON.stringify(x)).join("\n") + "\n";

	writeFileSync(join(CORPUS_DIR, "manifest.jsonl"), toJsonl(splitRecords));
	writeFileSync(join(SPLITS_DIR, "all.jsonl"), toJsonl(splitRecords));
	for (const s of ["smoke", "dev-bench", "holdout-eval", "nightly-extra"]) {
		writeFileSync(join(SPLITS_DIR, `${s}.jsonl`), toJsonl(splitRecords.filter((r) => r.split === s)));
	}

	const tally = (fn) => {
		const m = {};
		for (const r of splitRecords) {
			const k = String(fn(r));
			m[k] = (m[k] ?? 0) + 1;
		}
		return m;
	};
	const summary = {
		generatedAt: new Date().toISOString(),
		r2Bucket: R2_BUCKET,
		totalPdfs: splitRecords.length,
		totalGiB: Number((splitRecords.reduce((s, r) => s + r.bytes, 0) / 1073741824).toFixed(3)),
		openOkCount: splitRecords.filter((r) => r.openOk).length,
		bySplit: tally((r) => r.split),
		byBucket: tally((r) => r.bucket),
		bySizeBucket: tally((r) => r.sizeBucket),
		byXrefKind: tally((r) => r.xrefKind),
		linearizedCount: splitRecords.filter((r) => r.linearized).length,
		hasObjStmCount: splitRecords.filter((r) => r.hasObjStm).length,
		isScanCount: splitRecords.filter((r) => r.isScan).length,
		hasOcrTextCount: splitRecords.filter((r) => r.hasOcrText).length,
		hasFormCount: splitRecords.filter((r) => r.hasForm).length,
		encryptedCount: splitRecords.filter((r) => r.encrypted).length,
		rotatedCount: splitRecords.filter((r) => r.rotations.some((rot) => rot !== 0)).length,
		codecs: (() => {
			const c = {};
			for (const r of splitRecords) for (const k of r.imageCodecs) c[k] = (c[k] ?? 0) + 1;
			return c;
		})(),
	};
	writeFileSync(join(CORPUS_DIR, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
	console.log("\nCorpus Summary:\n" + JSON.stringify(summary, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	main();
}
