// Resumable parallel uploader for the 1,000-PDF corpus to Cloudflare R2.
// Uploads pdfs/<sha256>.pdf, manifest.jsonl, summary.json, and splits/*.jsonl
// via `wrangler r2 object put --remote` with checkpointing.
//
// Usage:
//   node bench/corpus/upload-r2.mjs [--dir ~/.cache/lector-corpus] [--bucket lector-engine-corpus] [--concurrency 16] [--split all]

import { execFile } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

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
const BUCKET = arg("--bucket", "lector-engine-corpus");
const CONCURRENCY = parsePosInt(arg("--concurrency", "16"), 16);
const SPLIT = arg("--split", "all");
const MIN_TOTAL = parsePosInt(arg("--min-total", "1"), 1);
const DONE_LOG = join(CORPUS_DIR, `.r2-uploaded-${BUCKET}.log`);

const uploaded = new Set(existsSync(DONE_LOG) ? readFileSync(DONE_LOG, "utf8").split("\n").filter(Boolean) : []);

async function putObject(key, filePath, contentType, cacheControl) {
	let lastErr;
	for (let attempt = 1; attempt <= 3; attempt++) {
		try {
			await execFileAsync(
				"wrangler",
				[
					"r2",
					"object",
					"put",
					`${BUCKET}/${key}`,
					"--remote",
					"--file",
					filePath,
					"--content-type",
					contentType,
					"--cache-control",
					cacheControl,
				],
				{ maxBuffer: 10 * 1024 * 1024, timeout: 180000 },
			);
			return;
		} catch (err) {
			lastErr = err;
			if (attempt < 3) await new Promise((r) => setTimeout(r, 1000 * attempt));
		}
	}
	throw lastErr;
}

async function main() {
	const manifestPath = SPLIT === "all" ? join(CORPUS_DIR, "manifest.jsonl") : join(CORPUS_DIR, "splits", `${SPLIT}.jsonl`);
	if (!existsSync(manifestPath)) {
		console.error(`Missing ${manifestPath}. Run index.mjs first.`);
		process.exit(1);
	}
	const records = readFileSync(manifestPath, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((l) => JSON.parse(l));
	if (records.length < MIN_TOTAL) {
		console.error(`Refusing to publish: ${manifestPath} has ${records.length} records (< --min-total ${MIN_TOTAL}).`);
		process.exit(1);
	}
	for (const r of records) {
		if (typeof r.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(r.sha256) || r.r2Key !== `pdfs/${r.sha256}.pdf`) {
			console.error(`Refusing to publish: invalid sha256/r2Key in ${manifestPath}: sha256=${String(r.sha256)} r2Key=${String(r.r2Key)}`);
			process.exit(1);
		}
	}

	const todo = records.filter((r) => !uploaded.has(r.r2Key));
	console.log(`Uploading to R2 bucket "${BUCKET}": ${todo.length} PDFs remaining (${records.length - todo.length} already uploaded), concurrency=${CONCURRENCY}`);

	let idx = 0;
	let done = 0;
	let failed = 0;
	const t0 = Date.now();

	const worker = async () => {
		while (idx < todo.length) {
			const r = todo[idx++];
			const filePath = join(CORPUS_DIR, "pdfs", `${r.sha256}.pdf`);
			if (!existsSync(filePath)) {
				failed++;
				console.error(`  MISSING local file for ${r.r2Key}: ${filePath}`);
				continue;
			}
			try {
				await putObject(r.r2Key, filePath, "application/pdf", "private, max-age=31536000, immutable");
				uploaded.add(r.r2Key);
				appendFileSync(DONE_LOG, `${r.r2Key}\n`);
				done++;
				if (done % 25 === 0 || done === todo.length) {
					const sec = ((Date.now() - t0) / 1000).toFixed(0);
					console.log(`  uploaded ${done}/${todo.length} PDFs (failed=${failed}, ${sec}s)`);
				}
			} catch (err) {
				failed++;
				console.error(`  FAILED ${r.r2Key}: ${String(err.stderr || err.message).slice(0, 160)}`);
			}
		}
	};
	await Promise.all(Array.from({ length: Math.min(CONCURRENCY, Math.max(1, todo.length)) }, worker));

	// Never publish manifests/splits referencing objects that failed to upload.
	if (failed > 0) {
		console.error(`\nAborting metadata upload: ${failed} PDF upload(s) failed.`);
		process.exit(1);
	}

	const metaFiles =
		SPLIT === "all"
			? [
					["manifest.jsonl", join(CORPUS_DIR, "manifest.jsonl"), "application/x-ndjson"],
					["summary.json", join(CORPUS_DIR, "summary.json"), "application/json"],
					...["smoke", "dev-bench", "holdout-eval", "nightly-extra", "all"].map((s) => [`splits/${s}.jsonl`, join(CORPUS_DIR, "splits", `${s}.jsonl`), "application/x-ndjson"]),
				]
			: [[`splits/${SPLIT}.jsonl`, join(CORPUS_DIR, "splits", `${SPLIT}.jsonl`), "application/x-ndjson"]];

	for (const [key, path, ct] of metaFiles) {
		if (!existsSync(path)) continue;
		await putObject(key, path, ct, "private, max-age=60");
		console.log(`  uploaded ${key}`);
	}

	console.log(`\nR2 upload complete: ${records.length} PDFs uploaded/recorded in "${BUCKET}" (split=${SPLIT})`);
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
