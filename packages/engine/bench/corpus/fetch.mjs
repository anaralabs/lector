// Resumable 1,000-PDF stratified production corpus fetcher.
// Sources publicly available open-access & regression PDFs across 9 buckets
// (OpenAlex/arXiv/EuropePMC papers, Internet Archive real scanned+OCR
// books/docs, textbooks, vector-heavy plots, slides/reports, multilingual CJK/RTL,
// IRS AcroForms, and Mozilla pdf.js regression PDFs).
//
// Usage:
//   node bench/corpus/fetch.mjs [--dir ~/.cache/lector-corpus] [--target 1000] [--concurrency 12]

import { createHash } from "node:crypto";
import { appendFileSync, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const args = process.argv.slice(2);
const arg = (flag, fallback) => {
	const i = args.indexOf(flag);
	return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const parsePosInt = (v, fallback) => {
	const n = Number(v);
	return Number.isFinite(n) && n >= 1 ? Math.floor(n) : fallback;
};

const CORPUS_DIR = resolve(arg("--dir", join(homedir(), ".cache", "lector-corpus")));
const PDF_DIR = join(CORPUS_DIR, "pdfs");
const META_PATH = join(CORPUS_DIR, "fetched.jsonl");
const TARGET_TOTAL = parsePosInt(arg("--target", "1000"), 1000);
const CONCURRENCY = parsePosInt(arg("--concurrency", "12"), 12);
const ALLOW_PARTIAL = args.includes("--allow-partial");
const MAX_BYTES = Number(arg("--max-mb", "65")) * 1024 * 1024;
const MIN_BYTES = 2 * 1024;
const UA = "lector-engine-corpus/1.0 (https://github.com/anaralabs/lector)";

mkdirSync(PDF_DIR, { recursive: true });

// Bucket targets calibrated to real-world document workloads with heavy-tail oversampling.
const SCALE = TARGET_TOTAL / 1000;
const TARGETS = {
	"arxiv-stem": Math.round(220 * SCALE),
	"pmc-biomed": Math.round(160 * SCALE),
	"scanned-ocr": Math.round(180 * SCALE),
	"textbook-long": Math.round(90 * SCALE),
	"vector-heavy": Math.round(90 * SCALE),
	"slides-reports": Math.round(80 * SCALE),
	multilingual: Math.round(80 * SCALE),
	"forms-links": Math.round(50 * SCALE),
	"edge-regression": Math.round(50 * SCALE),
};
// Ensure exact sum equals TARGET_TOTAL.
{
	const sum = Object.values(TARGETS).reduce((a, b) => a + b, 0);
	TARGETS["arxiv-stem"] += TARGET_TOTAL - sum;
}

/** Existing records keyed by sha256 & sourceUrl for resumability. */
const bySha = new Map();
const byUrl = new Set();
const bucketCounts = Object.fromEntries(Object.keys(TARGETS).map((k) => [k, 0]));

if (existsSync(META_PATH)) {
	for (const line of readFileSync(META_PATH, "utf8").split("\n")) {
		if (!line.trim()) continue;
		try {
			const rec = JSON.parse(line);
			const file = join(PDF_DIR, `${rec.sha256}.pdf`);
			if (!existsSync(file)) continue;
			bySha.set(rec.sha256, rec);
			if (rec.sourceUrl) byUrl.add(rec.sourceUrl);
			if (rec.bucket in bucketCounts) bucketCounts[rec.bucket]++;
		} catch {}
	}
}

function appendRecord(rec) {
	bySha.set(rec.sha256, rec);
	if (rec.sourceUrl) byUrl.add(rec.sourceUrl);
	if (rec.bucket in bucketCounts) bucketCounts[rec.bucket]++;
	appendFileSync(META_PATH, `${JSON.stringify(rec)}\n`);
}

function need(bucket) {
	return Math.max(0, (TARGETS[bucket] ?? 0) - (bucketCounts[bucket] ?? 0));
}

async function fetchJson(url, timeoutMs = 25000) {
	const res = await fetch(url, { headers: { "User-Agent": UA, Accept: "application/json" }, signal: AbortSignal.timeout(timeoutMs) });
	if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
	return res.json();
}

async function fetchText(url, timeoutMs = 25000) {
	const res = await fetch(url, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(timeoutMs) });
	if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
	return res.text();
}

/** Downloads one PDF to a temp file, validates %PDF- header + bounds, hashes, and moves into PDF_DIR. */
async function downloadPdf(candidate) {
	const { url, bucket, source, hint } = candidate;
	if (!url || byUrl.has(url) || need(bucket) <= 0) return null;
	byUrl.add(url);
	const tmp = join(PDF_DIR, `.tmp-${process.pid}-${Math.random().toString(36).slice(2)}.pdf`);
	try {
		const res = await fetch(url, {
			headers: { "User-Agent": UA, Accept: "application/pdf,*/*;q=0.8" },
			redirect: "follow",
			signal: AbortSignal.timeout(candidate.timeoutMs ?? 60000),
		});
		if (!res.ok || !res.body) return null;
		const cl = Number(res.headers.get("content-length") ?? 0);
		if (cl > MAX_BYTES) {
			void res.body.cancel().catch(() => {});
			return null;
		}
		if (candidate.minBytes && cl > 0 && cl < candidate.minBytes) {
			void res.body.cancel().catch(() => {});
			return null;
		}
		const hash = createHash("sha256");
		let total = 0;
		let head = Buffer.alloc(0);
		const out = createWriteStream(tmp);
		let outErr = null;
		out.on("error", (err) => {
			outErr = err;
		});
		const reader = res.body.getReader();
		let finished = false;
		try {
			for (;;) {
				if (outErr) throw outErr;
				const { done, value } = await reader.read();
				if (done) {
					finished = true;
					break;
				}
				const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
				total += chunk.length;
				if (total > MAX_BYTES) throw new Error("too large");
				if (head.length < 1024) {
					head = Buffer.concat([head, chunk]).subarray(0, 1024);
					if (head.length >= 1024 && !head.includes("%PDF-")) {
						// Allow late headers only in edge-regression bucket.
						if (bucket !== "edge-regression") throw new Error("not pdf");
					}
				}
				hash.update(chunk);
				if (outErr || out.destroyed) throw outErr ?? new Error("write stream closed");
				if (!out.write(chunk)) {
					await new Promise((resDrain, rejDrain) => {
						const cleanup = () => {
							out.off("drain", onDrain);
							out.off("error", onErr);
							out.off("close", onClose);
						};
						const onDrain = () => {
							cleanup();
							resDrain();
						};
						const onErr = (err) => {
							cleanup();
							rejDrain(err);
						};
						const onClose = () => {
							cleanup();
							rejDrain(outErr ?? new Error("write stream closed"));
						};
						out.once("drain", onDrain);
						out.once("error", onErr);
						out.once("close", onClose);
					});
				}
			}
		} finally {
			if (!finished) await reader.cancel().catch(() => {});
			reader.releaseLock();
			await new Promise((resEnd) => {
				if (outErr || out.destroyed) {
					out.destroy();
					resEnd();
					return;
				}
				out.once("error", resEnd);
				out.end(resEnd);
			});
		}
		if (outErr) throw outErr;
		if (total < (candidate.minBytes ?? MIN_BYTES)) {
			unlinkSync(tmp);
			return null;
		}
		if (!head.includes("%PDF-") && bucket !== "edge-regression") {
			unlinkSync(tmp);
			return null;
		}
		const sha256 = hash.digest("hex");
		const dest = join(PDF_DIR, `${sha256}.pdf`);
		if (bySha.has(sha256)) {
			unlinkSync(tmp);
			return null;
		}
		if (need(bucket) <= 0) {
			unlinkSync(tmp);
			return null;
		}
		renameSync(tmp, dest);
		const rec = { sha256, bucket, source, sourceUrl: url, bytes: total, hint: hint ?? null, fetchedAt: new Date().toISOString() };
		appendRecord(rec);
		return rec;
	} catch {
		try {
			if (existsSync(tmp)) unlinkSync(tmp);
		} catch {}
		return null;
	}
}

/** Runs async download tasks with bounded concurrency until bucket target is met or candidates run out. */
async function fillBucket(bucket, candidates, concurrency = CONCURRENCY) {
	let idx = 0;
	let ok = 0;
	let tried = 0;
	const start = Date.now();
	const worker = async () => {
		while (need(bucket) > 0) {
			const i = idx++;
			if (i >= candidates.length) return;
			tried++;
			const rec = await downloadPdf({ ...candidates[i], bucket });
			if (rec) {
				ok++;
				if (ok % 10 === 0 || need(bucket) === 0) {
					const total = bySha.size;
					console.log(`  [${bucket}] ${bucketCounts[bucket]}/${TARGETS[bucket]} (+${ok} ok / ${tried} tried, total ${total}/${TARGET_TOTAL}, ${((Date.now() - start) / 1000).toFixed(0)}s)`);
				}
			}
		}
	};
	await Promise.all(Array.from({ length: Math.min(concurrency, CONCURRENCY, Math.max(1, candidates.length)) }, worker));
}

// ------------------------------------------------------------ candidate harvesters

/** 1. Seed tracked repo fixture PDFs into edge-regression / forms-links. */
const REPO_DOC_FIXTURES = [
	"2506.13188v1.pdf",
	"anora.pdf",
	"attention-is-all-you-need.pdf",
	"brochure.pdf",
	"expensive.pdf",
	"form.pdf",
	"large.pdf",
	"links.pdf",
	"pathways.pdf",
];

function seedLocalRepoPdfs() {
	const docsPdfDir = resolve(import.meta.dirname, "../../../docs/public/pdf");
	if (!existsSync(docsPdfDir)) return;
	for (const name of REPO_DOC_FIXTURES) {
		const full = join(docsPdfDir, name);
		if (!existsSync(full)) continue;
		const buf = readFileSync(full);
		const sha256 = createHash("sha256").update(buf).digest("hex");
		if (bySha.has(sha256)) continue;
		const bucket = name === "form.pdf" ? "forms-links" : "edge-regression";
		if (need(bucket) <= 0) continue;
		writeFileSync(join(PDF_DIR, `${sha256}.pdf`), buf);
		appendRecord({ sha256, bucket, source: "repo-docs", sourceUrl: `repo://packages/docs/public/pdf/${name}`, bytes: buf.length, hint: name, fetchedAt: new Date().toISOString() });
	}
}

/** 2. Mozilla pdf.js official regression PDFs from GitHub (real edge cases!). */
async function harvestMozillaPdfJs() {
	const out = [];
	try {
		const list = await fetchJson("https://api.github.com/repos/mozilla/pdf.js/contents/test/pdfs");
		if (Array.isArray(list)) {
			for (const f of list) {
				if (f.type === "file" && f.name.endsWith(".pdf") && f.download_url && f.size >= MIN_BYTES && f.size <= MAX_BYTES) {
					out.push({ url: f.download_url, source: "mozilla-pdfjs", hint: f.name });
				}
			}
		}
	} catch (e) {
		console.warn("mozilla pdf.js harvest failed:", e.message);
	}
	// Shuffle deterministically-ish by name hash for variety.
	return out.sort((a, b) => createHash("md5").update(a.hint).digest("hex").localeCompare(createHash("md5").update(b.hint).digest("hex")));
}

/** 3. arXiv API harvester (real STEM + vector-heavy + book-length papers). */
async function harvestArxiv(queries, perQuery = 80, extra = {}) {
	const ids = new Set();
	const out = [];
	for (const q of queries) {
		try {
			const url = `https://export.arxiv.org/api/query?search_query=${encodeURIComponent(q)}&start=0&max_results=${perQuery}&sortBy=submittedDate&sortOrder=descending`;
			const xml = await fetchText(url, 30000);
			for (const m of xml.matchAll(/<id>https?:\/\/arxiv\.org\/abs\/([^<]+)<\/id>/g)) {
				const id = m[1].trim();
				if (ids.has(id)) continue;
				ids.add(id);
				out.push({ url: `https://arxiv.org/pdf/${id}.pdf`, source: "arxiv", hint: `${q}:${id}`, ...extra });
			}
			await new Promise((r) => setTimeout(r, 400));
		} catch (e) {
			console.warn(`arxiv query failed (${q}):`, e.message);
		}
	}
	return out;
}

/** 4. OpenAlex OA PDF harvester (Elsevier/Springer/Wiley/PLOS/MDPI/Frontiers/Nature/multilingual). */
async function harvestOpenAlex(filters, pages = 3, perPage = 100, extra = {}) {
	const out = [];
	const seen = new Set();
	for (const filter of filters) {
		for (let page = 1; page <= pages; page++) {
			try {
				const url = `https://api.openalex.org/works?filter=${encodeURIComponent(filter)}&per-page=${perPage}&page=${page}&select=id,doi,language,primary_location,best_oa_location,open_access`;
				const data = await fetchJson(url, 25000);
				for (const w of data.results ?? []) {
					const pdfUrl = w.best_oa_location?.pdf_url ?? w.primary_location?.pdf_url ?? w.open_access?.oa_url;
					if (!pdfUrl || !pdfUrl.startsWith("http") || seen.has(pdfUrl)) continue;
					// Skip HTML landing pages unless likely direct PDF.
					seen.add(pdfUrl);
					out.push({ url: pdfUrl, source: "openalex", hint: `${w.language ?? ""}:${w.doi ?? w.id}`, ...extra });
				}
			} catch (e) {
				console.warn(`openalex failed (${filter} p${page}):`, e.message);
				break;
			}
		}
	}
	return out;
}

/** 5. EuropePMC OA PDF harvester (biomedical papers with dense figures/tables). */
async function harvestEuropePmc(queries, pageSize = 100) {
	const out = [];
	const seen = new Set();
	for (const q of queries) {
		try {
			const url = `https://www.ebi.ac.uk/europepmc/webservices/rest/search?query=${encodeURIComponent(q)}&resultType=core&format=json&pageSize=${pageSize}`;
			const data = await fetchJson(url, 25000);
			for (const r of data.resultList?.result ?? []) {
				const pmcid = r.pmcid;
				if (!pmcid || seen.has(pmcid)) continue;
				seen.add(pmcid);
				// EuropePMC direct PDF render endpoint for OA PMC articles.
				out.push({ url: `https://europepmc.org/backend/ptpmcrender.fcgi?accid=${pmcid}&blobtype=pdf`, source: "europepmc", hint: pmcid });
			}
		} catch (e) {
			console.warn(`europepmc failed (${q}):`, e.message);
		}
	}
	return out;
}

/** 6. Internet Archive harvester — REAL scanned + OCR'd PDFs (books, journals, reports, multilingual scans)! */
async function harvestInternetArchive(queries, rows = 80, extra = {}) {
	const identifiers = new Set();
	const out = [];
	for (const q of queries) {
		try {
			const url = `https://archive.org/advancedsearch.php?q=${encodeURIComponent(q)}&fl[]=identifier&fl[]=format&fl[]=mediatype&sort[]=downloads+desc&rows=${rows}&page=1&output=json`;
			const data = await fetchJson(url, 30000);
			for (const doc of data.response?.docs ?? []) {
				const id = doc.identifier;
				if (!id || identifiers.has(id)) continue;
				identifiers.add(id);
			}
		} catch (e) {
			console.warn(`archive.org search failed (${q}):`, e.message);
		}
	}
	// Resolve actual PDF filenames via metadata API in parallel (fast, filters to <= MAX_BYTES & real scanned/text PDFs).
	const ids = [...identifiers];
	let idx = 0;
	const resolveOne = async () => {
		while (idx < ids.length) {
			const id = ids[idx++];
			try {
				const meta = await fetchJson(`https://archive.org/metadata/${encodeURIComponent(id)}/files`, 15000);
				const files = Array.isArray(meta.result) ? meta.result : [];
				// Prefer "Text PDF" (real scan + Abbyy/Tesseract OCR text layer!) or "Image Container PDF" or plain ".pdf".
				const pdfs = files
					.filter((f) => typeof f.name === "string" && f.name.toLowerCase().endsWith(".pdf") && !f.name.includes("_bw.pdf") && !f.name.includes("encrypted"))
					.map((f) => ({ name: f.name, size: Number(f.size ?? 0), format: String(f.format ?? "") }))
					.filter((f) => f.size >= (extra.minBytes ?? 150 * 1024) && f.size <= MAX_BYTES)
					.sort((a, b) => {
						const score = (x) => (x.format === "Text PDF" ? 0 : x.format === "Image Container PDF" ? 1 : 2);
						return score(a) - score(b) || a.size - b.size;
					});
				if (pdfs.length) {
					const pick = pdfs[0];
					const encodedName = pick.name.split("/").map(encodeURIComponent).join("/");
					out.push({
						url: `https://archive.org/download/${encodeURIComponent(id)}/${encodedName}`,
						source: "internet-archive",
						hint: `${id}|${pick.format}|${Math.round(pick.size / 1024)}KB`,
						...extra,
					});
				}
			} catch {}
		}
	};
	await Promise.all(Array.from({ length: 16 }, resolveOne));
	return out;
}

/** 7. Zenodo Open Access API harvester (slides, posters, vector figures, textbooks, reports!). */
async function harvestZenodo(paramList, size = 50, extra = {}) {
	const out = [];
	const seen = new Set();
	for (const params of paramList) {
		try {
			const url = `https://zenodo.org/api/records?${params}&size=${size}&sort=mostrecent`;
			const data = await fetchJson(url, 25000);
			for (const hit of data.hits?.hits ?? []) {
				for (const f of hit.files ?? []) {
					const key = String(f.key ?? "");
					const bytes = Number(f.size ?? 0);
					const dl = f.links?.self;
					if (!key.toLowerCase().endsWith(".pdf") || !dl || seen.has(dl)) continue;
					if (bytes < (extra.minBytes ?? MIN_BYTES) || bytes > MAX_BYTES) continue;
					seen.add(dl);
					out.push({ url: dl, source: "zenodo", hint: `${hit.id}:${key}`, ...extra });
					break;
				}
			}
			await new Promise((r) => setTimeout(r, 300));
		} catch (e) {
			console.warn(`zenodo failed (${params}):`, e.message);
		}
	}
	return out;
}

/** 8. Curated real IRS AcroForm PDFs + IETF/W3C/GNU manuals & OpenStax textbooks. */
function curatedFormsAndSpecs() {
	const irs = [
		"f1040", "f1040sa", "f1040sb", "f1040sc", "f1040sd", "f1040se", "f1040s1", "f1040s2", "f1040s3",
		"f1040es", "f1040v", "f1040x", "f1040nr", "fw2", "fw4", "fw4p", "fw4r", "fw7", "fw8ben", "fw8bene",
		"fw9", "f1099nec", "f1099misc", "f1099int", "f1099div", "f1099b", "f1099k", "f1098", "f1098t",
		"f1120", "f1120s", "f1065", "f941", "f940", "f4506t", "f4868", "f8822", "f8829", "f8889",
		"f8949", "f2848", "f2553", "f3903", "f5329", "f5695", "f6251", "f8283", "f8606", "f8863",
		"f8962", "fss4", "f4562", "f4797", "f7004", "f8832", "f8995", "i1040gi", "p17", "p334", "p501",
	];
	return irs.map((id) => ({ url: `https://www.irs.gov/pub/irs-pdf/${id}.pdf`, source: "irs-acroform", hint: id }));
}

function curatedTextbooks() {
	return [
		// GNU, PostgreSQL, Python, Linux, Rust, Open manuals & books (large 200-2000 pg real PDFs!)
		{ url: "https://www.postgresql.org/files/documentation/pdf/17/postgresql-17-US.pdf", source: "manual", hint: "postgresql-17-manual" },
		{ url: "https://www.postgresql.org/files/documentation/pdf/16/postgresql-16-A4.pdf", source: "manual", hint: "postgresql-16-manual" },
		{ url: "https://gcc.gnu.org/onlinedocs/gcc-14.2.0/gcc.pdf", source: "manual", hint: "gcc-14-manual" },
		{ url: "https://www.gnu.org/software/libc/manual/pdf/libc.pdf", source: "manual", hint: "glibc-manual" },
		{ url: "https://www.gnu.org/software/bash/manual/bash.pdf", source: "manual", hint: "bash-manual" },
		{ url: "https://www.gnu.org/software/emacs/manual/pdf/emacs.pdf", source: "manual", hint: "emacs-manual" },
		{ url: "https://www.gnu.org/software/make/manual/make.pdf", source: "manual", hint: "gnu-make-manual" },
		{ url: "https://www.gnu.org/software/gawk/manual/gawk.pdf", source: "manual", hint: "gawk-manual" },
		{ url: "https://www.gnu.org/software/gdb/documentation/gdb.pdf", source: "manual", hint: "gdb-manual" },
		{ url: "https://www.gnu.org/software/coreutils/manual/coreutils.pdf", source: "manual", hint: "coreutils-manual" },
		{ url: "https://www.gnu.org/software/octave/octave.pdf", source: "manual", hint: "octave-manual" },
		{ url: "https://cran.r-project.org/doc/manuals/r-release/fullrefman.pdf", source: "manual", hint: "r-fullrefman" },
		{ url: "https://cran.r-project.org/doc/manuals/r-release/R-intro.pdf", source: "manual", hint: "r-intro" },
		{ url: "https://cran.r-project.org/doc/manuals/r-release/R-exts.pdf", source: "manual", hint: "r-exts" },
		{ url: "https://git-scm.com/book/en/v2/Pro-Git.pdf", source: "manual", hint: "pro-git" },
		{ url: "https://web.stanford.edu/~boyd/cvxbook/bv_cvxbook.pdf", source: "textbook", hint: "boyd-cvxbook" },
		{ url: "https://www.statlearning.com/s/ISLRv2_corrected_June_2023.pdf", source: "textbook", hint: "islr-v2" },
		{ url: "https://hastie.su.domains/Papers/ESLII.pdf", source: "textbook", hint: "esl-ii" },
		{ url: "https://web.stanford.edu/class/cs224n/readings/cs224n-2019-notes01-wordvecs1.pdf", source: "textbook", hint: "cs224n-notes" },
		{ url: "https://www.cs.cmu.edu/~15451-f22/lectures/lect01-intro.pdf", source: "textbook", hint: "cmu-15451" },
		{ url: "https://pdfa.org/wp-content/uploads/2023/08/ISO-32000-2-2020-PDF-2.0.pdf", source: "spec", hint: "iso-32000-2" },
		{ url: "https://opensource.adobe.com/dc-acrobat-sdk-docs/pdfstandards/PDF32000_2008.pdf", source: "spec", hint: "pdf-1.7-spec" },
		{ url: "https://www.unicode.org/versions/Unicode15.1.0/UnicodeStandard-15.1.pdf", source: "spec", hint: "unicode-15.1" },
	];
}

async function main() {
	console.log(`Target: ${TARGET_TOTAL} PDFs in ${CORPUS_DIR} (already have ${bySha.size})`);
	console.log("Bucket targets:", TARGETS);

	seedLocalRepoPdfs();

	// 1. Edge-regression (Mozilla pdf.js corpus + repo PDFs)
	if (need("edge-regression") > 0) {
		console.log("\n--- Harvesting edge-regression (Mozilla pdf.js) ---");
		const cands = await harvestMozillaPdfJs();
		await fillBucket("edge-regression", cands, CONCURRENCY);
	}

	// 2. Forms & link-heavy specs (IRS AcroForms + W3C/Zenodo)
	if (need("forms-links") > 0) {
		console.log("\n--- Harvesting forms-links (IRS AcroForms) ---");
		await fillBucket("forms-links", curatedFormsAndSpecs(), 8);
	}

	// 3. Scanned & Scanned-OCR PDFs (Internet Archive Text PDFs & Image Container PDFs!)
	if (need("scanned-ocr") > 0) {
		console.log("\n--- Harvesting scanned-ocr (Internet Archive real scanned + OCR PDFs) ---");
		const iaCands = await harvestInternetArchive(
			[
				'mediatype:texts AND format:"Text PDF" AND collection:americana AND year:[1920 TO 1995]',
				'mediatype:texts AND format:"Text PDF" AND collection:opensource AND subject:(manual OR engineering OR science)',
				'mediatype:texts AND format:"Text PDF" AND collection:biodiversity',
				'mediatype:texts AND format:"Text PDF" AND collection:usgovernmentdocuments',
				'mediatype:texts AND format:"Text PDF" AND collection:medicalheritagelibrary',
				'mediatype:texts AND format:"Image Container PDF" AND year:[1950 TO 2010]',
				'mediatype:texts AND format:"Text PDF" AND collection:jstor',
				'mediatype:texts AND format:"Text PDF" AND subject:(mathematics OR physics OR chemistry) AND year:[1940 TO 2000]',
			],
			70,
			{ minBytes: 300 * 1024, timeoutMs: 90000 },
		);
		console.log(`  Resolved ${iaCands.length} Internet Archive scanned-OCR PDFs`);
		await fillBucket("scanned-ocr", iaCands, 10);
	}

	// 4. Large textbooks & manuals (curated + Internet Archive textbooks + arXiv monographs + Zenodo books)
	if (need("textbook-long") > 0) {
		console.log("\n--- Harvesting textbook-long (manuals, textbooks, theses) ---");
		await fillBucket("textbook-long", curatedTextbooks(), 6);
		if (need("textbook-long") > 0) {
			const zenBooks = await harvestZenodo(
				["type=publication&subtype=book&file_type=pdf", "type=publication&subtype=thesis&file_type=pdf"],
				80,
				{ minBytes: 2 * 1024 * 1024, timeoutMs: 90000 },
			);
			await fillBucket("textbook-long", zenBooks, 8);
		}
		if (need("textbook-long") > 0) {
			const iaBooks = await harvestInternetArchive(
				['mediatype:texts AND format:"Text PDF" AND subject:textbooks AND year:[2000 TO 2025]', 'mediatype:texts AND format:"Text PDF" AND collection:openstax'],
				80,
				{ minBytes: 4 * 1024 * 1024, timeoutMs: 90000 },
			);
			await fillBucket("textbook-long", iaBooks, 8);
		}
	}

	// 5. arXiv STEM born-digital papers
	if (need("arxiv-stem") > 0) {
		console.log("\n--- Harvesting arxiv-stem ---");
		const arxivCands = await harvestArxiv(
			["cat:cs.LG", "cat:cs.CL", "cat:cs.CV", "cat:math.PR", "cat:quant-ph", "cat:q-bio.NC", "cat:stat.ME", "cat:econ.EM"],
			55,
		);
		await fillBucket("arxiv-stem", arxivCands, 6);
	}

	// 6. Vector-heavy PDFs (astrophysics/fluid-dynamics/graphics/plots + Zenodo diagrams/maps)
	if (need("vector-heavy") > 0) {
		console.log("\n--- Harvesting vector-heavy ---");
		const vecArxiv = await harvestArxiv(["cat:astro-ph.GA", "cat:physics.flu-dyn", "cat:cs.GR", "cat:cond-mat.mtrl-sci"], 60, { minBytes: 2.5 * 1024 * 1024 });
		await fillBucket("vector-heavy", vecArxiv, 6);
		if (need("vector-heavy") > 0) {
			const vecZen = await harvestZenodo(["type=poster&file_type=pdf", "type=image&file_type=pdf", "q=schematic+OR+map+OR+diagram&file_type=pdf"], 60, { minBytes: 1 * 1024 * 1024 });
			await fillBucket("vector-heavy", vecZen, 8);
		}
	}

	// 7. PMC / OpenAlex biomedical & multi-publisher papers (Elsevier/Springer/Wiley/PLOS/Nature/MDPI/Frontiers)
	if (need("pmc-biomed") > 0) {
		console.log("\n--- Harvesting pmc-biomed (EuropePMC + OpenAlex) ---");
		const pmcCands = await harvestEuropePmc(
			["OPEN_ACCESS:y AND HAS_PDF:y AND cancer", "OPEN_ACCESS:y AND HAS_PDF:y AND neuroscience", "OPEN_ACCESS:y AND HAS_PDF:y AND genomics", "OPEN_ACCESS:y AND HAS_PDF:y AND clinical trial"],
			80,
		);
		await fillBucket("pmc-biomed", pmcCands, 8);
		if (need("pmc-biomed") > 0) {
			const oaCands = await harvestOpenAlex(
				[
					"is_oa:true,has_fulltext:true,type:article,publication_year:2024",
					"is_oa:true,has_fulltext:true,type:article,publication_year:2023",
				],
				3,
				100,
			);
			await fillBucket("pmc-biomed", oaCands, 10);
		}
	}

	// 8. Slides & photo-rich reports (Zenodo presentations & reports + OpenAlex reports + IA brochures)
	if (need("slides-reports") > 0) {
		console.log("\n--- Harvesting slides-reports (Zenodo presentations & reports) ---");
		const slideCands = await harvestZenodo(
			[
				"type=presentation&file_type=pdf",
				"type=publication&subtype=report&file_type=pdf",
				"type=poster&file_type=pdf",
				"type=lesson&file_type=pdf",
			],
			80,
			{ minBytes: 300 * 1024 },
		);
		await fillBucket("slides-reports", slideCands, 10);
		if (need("slides-reports") > 0) {
			const repOA = await harvestOpenAlex(
				[
					"is_oa:true,type:report,publication_year:2022-2025",
					"is_oa:true,type:book-chapter,publication_year:2023-2025",
				],
				3,
				100,
				{ minBytes: 400 * 1024 },
			);
			await fillBucket("slides-reports", repOA, 10);
		}
	}

	// 9. Multilingual (CJK, Arabic/Hebrew RTL, Cyrillic, accented European)
	if (need("multilingual") > 0) {
		console.log("\n--- Harvesting multilingual (CJK, Arabic, Hebrew, Cyrillic, French/German/Spanish) ---");
		const multiOA = await harvestOpenAlex(
			[
				"is_oa:true,language:ja,publication_year:2023-2025",
				"is_oa:true,language:zh,publication_year:2023-2025",
				"is_oa:true,language:ko,publication_year:2023-2025",
				"is_oa:true,language:ar,publication_year:2022-2025",
				"is_oa:true,language:he,publication_year:2020-2025",
				"is_oa:true,language:ru,publication_year:2023-2025",
				"is_oa:true,language:fr,publication_year:2024",
				"is_oa:true,language:de,publication_year:2024",
			],
			2,
			60,
		);
		await fillBucket("multilingual", multiOA, 10);
		if (need("multilingual") > 0) {
			const multiIA = await harvestInternetArchive(
				[
					'mediatype:texts AND format:"Text PDF" AND language:(Arabic OR Hebrew)',
					'mediatype:texts AND format:"Text PDF" AND language:(Japanese OR Chinese OR Korean)',
				],
				50,
				{ minBytes: 150 * 1024 },
			);
			await fillBucket("multilingual", multiIA, 8);
		}
	}

	// Backfill any small shortfall using bucket-appropriate queries so labels stay faithful.
	for (const bucket of Object.keys(TARGETS)) {
		if (need(bucket) <= 0) continue;
		console.log(`\n--- Backfilling ${bucket} (still need ${need(bucket)}) ---`);
		if (bucket === "scanned-ocr" || bucket === "textbook-long") {
			const extra = await harvestInternetArchive(
				[`mediatype:texts AND format:"Text PDF" AND downloads:[500 TO 50000] AND year:[1960 TO 2020]`],
				120,
				{ minBytes: bucket === "textbook-long" ? 3 * 1024 * 1024 : 200 * 1024, timeoutMs: 90000 },
			);
			await fillBucket(bucket, extra, 10);
		} else if (bucket === "vector-heavy") {
			const extra = await harvestZenodo(["type=poster&file_type=pdf", "q=diagram+OR+plot+OR+chart&file_type=pdf"], 100, { minBytes: 2 * 1024 * 1024 });
			await fillBucket(bucket, extra, 10);
		} else if (bucket === "slides-reports") {
			const extra = await harvestZenodo(["type=presentation&file_type=pdf", "type=publication&subtype=report&file_type=pdf"], 100, { minBytes: 300 * 1024 });
			await fillBucket(bucket, extra, 10);
		} else if (bucket === "arxiv-stem") {
			const extra = await harvestZenodo(["q=physics+OR+mathematics+OR+computer+science&type=publication&subtype=article&file_type=pdf"], 100, { minBytes: 100 * 1024 });
			await fillBucket(bucket, extra, 10);
		} else if (bucket === "pmc-biomed") {
			const extra = await harvestZenodo(["q=biomedical+OR+clinical+OR+genomics+OR+medicine&type=publication&subtype=article&file_type=pdf"], 100, { minBytes: 100 * 1024 });
			await fillBucket(bucket, extra, 10);
		}
	}

	const totalBytes = [...bySha.values()].reduce((s, r) => s + r.bytes, 0);
	console.log(`\nDone: ${bySha.size}/${TARGET_TOTAL} PDFs (${(totalBytes / 1073741824).toFixed(2)} GiB)`);
	console.log("Final bucket counts:", bucketCounts);
	if (bySha.size < TARGET_TOTAL && !ALLOW_PARTIAL) {
		console.error(`Shortfall: fetched ${bySha.size}/${TARGET_TOTAL} PDFs (pass --allow-partial to accept a partial corpus).`);
		process.exitCode = 1;
	}
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
