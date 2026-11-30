// Syncs a corpus split from Cloudflare R2 (`lector-engine-corpus`) into local cache
// with atomic temp-file downloads and sha256 verification.
//
// Usage:
//   node bench/corpus/sync.mjs --split smoke|dev-bench|holdout-eval|nightly-extra|all [--dir ~/.cache/lector-corpus] [--bucket lector-engine-corpus] [--concurrency 12] [--verify]

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync } from "node:fs";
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

const SPLIT = arg("--split", "smoke");
const CORPUS_DIR = resolve(arg("--dir", join(homedir(), ".cache", "lector-corpus")));
const BUCKET = arg("--bucket", "lector-engine-corpus");
const CONCURRENCY = parsePosInt(arg("--concurrency", "12"), 12);
const VERIFY = args.includes("--verify");
const PDF_DIR = join(CORPUS_DIR, "pdfs");
const SPLITS_DIR = join(CORPUS_DIR, "splits");

mkdirSync(PDF_DIR, { recursive: true });
mkdirSync(SPLITS_DIR, { recursive: true });

function sha256File(filePath) {
	return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

async function getObjectAtomic(key, dest, expectedSha = null) {
	let lastErr;
	for (let attempt = 1; attempt <= 3; attempt++) {
		const tmp = `${dest}.tmp-${process.pid}-${attempt}-${Math.random().toString(36).slice(2)}`;
		try {
			await execFileAsync("wrangler", ["r2", "object", "get", `${BUCKET}/${key}`, "--remote", "--file", tmp], {
				maxBuffer: 10 * 1024 * 1024,
				timeout: 180000,
			});
			if (expectedSha) {
				const sha = sha256File(tmp);
				if (sha !== expectedSha) throw new Error(`sha256 mismatch for ${key}: expected ${expectedSha}, got ${sha}`);
			}
			renameSync(tmp, dest);
			return;
		} catch (err) {
			lastErr = err;
			try {
				if (existsSync(tmp)) unlinkSync(tmp);
			} catch {}
			if (attempt < 3) await new Promise((r) => setTimeout(r, 1000 * attempt));
		}
	}
	throw lastErr;
}

async function main() {
	const splitKey = `splits/${SPLIT}.jsonl`;
	const splitPath = join(SPLITS_DIR, `${SPLIT}.jsonl`);
	console.log(`Fetching ${BUCKET}/${splitKey}...`);
	await getObjectAtomic(splitKey, splitPath);
	await getObjectAtomic("summary.json", join(CORPUS_DIR, "summary.json")).catch(() => {});

	const records = readFileSync(splitPath, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((l) => JSON.parse(l));
	for (const r of records) {
		if (typeof r.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(r.sha256)) {
			throw new Error(`Invalid sha256 in ${splitKey}: ${String(r.sha256)}`);
		}
	}

	const missing = records.filter((r) => {
		const dest = join(PDF_DIR, `${r.sha256}.pdf`);
		if (!existsSync(dest)) return true;
		if (VERIFY && sha256File(dest) !== r.sha256) return true;
		return false;
	});
	console.log(`Split "${SPLIT}": ${records.length} PDFs total, ${missing.length} to download${VERIFY ? " (--verify)" : ""}`);

	let idx = 0;
	let ok = 0;
	const worker = async () => {
		while (idx < missing.length) {
			const r = missing[idx++];
			const dest = join(PDF_DIR, `${r.sha256}.pdf`);
			await getObjectAtomic(r.r2Key, dest, r.sha256);
			ok++;
			if (ok % 10 === 0 || ok === missing.length) console.log(`  synced ${ok}/${missing.length}`);
		}
	};
	await Promise.all(Array.from({ length: Math.min(CONCURRENCY, Math.max(1, missing.length)) }, worker));
	console.log(`Synced split "${SPLIT}" (${records.length} PDFs) to ${CORPUS_DIR}`);
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
