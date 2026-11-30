# `@anaralabs/lector-engine` 1,000-PDF Production Corpus (Cloudflare R2)

Stratified 1,000-PDF benchmark & regression corpus stored in the private Cloudflare R2 bucket **`lector-engine-corpus`** (requires authenticated `wrangler` access), covering born-digital STEM/biomedical open-access papers, real scanned & scanned-OCR PDFs (Internet Archive Abbyy/Tesseract OCR + image-only scans), large textbooks/manuals, vector-heavy plots, slides/reports, multilingual CJK/RTL docs, IRS AcroForms, and Mozilla `pdf.js` regression PDFs.

## Splits (stratified across all 9 buckets & size classes)
- `splits/smoke.jsonl` (**25 PDFs**): fast PR gate
- `splits/dev-bench.jsonl` (**175 PDFs**): tuning set
- `splits/holdout-eval.jsonl` (**200 PDFs**): blind validation set
- `splits/nightly-extra.jsonl` (**600 PDFs**): combined with above = all **1,000 PDFs** (`splits/all.jsonl`)

## Commands
```bash
# Sync a split locally from R2 (~/.cache/lector-corpus)
node bench/corpus/sync.mjs --split smoke

# Run real-Chromium RAM + throttled Range benchmark over a split
pnpm --filter @anaralabs/lector-engine build
node bench/corpus/run.mjs --split smoke --mode both --mbit 25 --rtt 50

# Rebuild / expand corpus & upload to R2
node bench/corpus/fetch.mjs --target 1000
node bench/corpus/index.mjs
node bench/corpus/upload-r2.mjs
```
