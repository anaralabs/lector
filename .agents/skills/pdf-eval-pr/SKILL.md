---
name: pdf-eval-pr
description: End-to-end speed benchmarking, accuracy evaluation, and visual-first PR workflow for @anaralabs/lector-engine PDF rendering, range loading, WASM memory, text selection, annotations, and figure/table detection. Covers stratified public corpus testing (dev-bench vs sealed holdout-eval), interleaved Chrome Metal GPU A/B benchmarks, before/after PDF page overlay PNGs (bench/visual-diff.mjs), performance charts/waterfalls (visual-pr/scripts/chart.py), and attaching verified visuals to PRs without committing media. Use whenever changing packages/engine/src/.
---

# PDF Eval, Speed & Visual PR Workflow

Every non-trivial change to `@anaralabs/lector-engine` should be verified against real stratified PDFs, checked for latency/memory/accuracy regressions across dev and sealed holdout splits, and explained visually in the PR body before a reviewer reads the code.

Combine this skill with `.agents/skills/visual-pr/SKILL.md` for PR structure, media budgets, and image attachment.

## 1. Use the stratified public corpus (never commit raw PDFs to git)

Raw PDFs live outside git in `~/.cache/lector-corpus/` (synced via `packages/engine/bench/corpus/sync.mjs` from public manifests). Never commit PDFs or PNGs to the repo.

| Split | Size | Purpose |
|---|---|---|
| `smoke` | 25 PDFs | Fast sanity & regression gate covering all 9 buckets (`arxiv-stem`, `pmc-biomed`, `vector-heavy`, `scanned-ocr`, `forms-annots`, `multilingual`, `slides-reports`, `textbook-long`, `corrupt-edge`) |
| `dev-bench` | 175 PDFs | Development tuning & diagnostic set for heuristics, range prefetch, and memory policies |
| `holdout-eval` | 200 PDFs | **Sealed unseen evaluation set.** Never inspect or tune heuristics on `holdout-eval` PDFs; run it only after freezing the patch and report **dev vs holdout** separately |
| `nightly-extra` | 600 PDFs | Extended long-tail stress corpus |

```bash
# Hydrate corpus splits locally (public open-access PDFs)
node packages/engine/bench/corpus/sync.mjs --split smoke --split dev-bench

# Run Chromium GPU benchmark on a split (RAM + throttled 25 Mbps / 50 ms RTT Range)
pnpm --filter @anaralabs/lector-engine run build
node packages/engine/bench/corpus/run.mjs --split smoke --mode both --mbit 25 --rtt 50
```

### Privacy & public-repo safety
`anaralabs/lector` is a **public** repository. Only public open-access PDFs (arXiv, OpenAlex/PMC OA, public government/standard fixtures) or minimal synthetic PDFs built in `packages/engine/test/` may appear in PR screenshots, overlays, or benchmark tables. `packages/engine/bench/visual-diff.mjs` refuses `0600` or `/private/`/`/prod_failure/` paths by default.

## 2. Run interleaved A/B speed & memory benchmarks

Before reporting any speedup or memory reduction:

1. **Build both sides in production mode:** build `origin/main` in a detached temporary worktree (`/tmp/lector-main-wt`) and your branch in the working checkout, serving both `dist/` directories from the same local HTTP/2 `bench/serve.mjs` instance.
2. **Interleave every run (`main`, `branch`, `branch`, `main`, ...):** run at least 3 alternating pairs on targeted tail PDFs (and full `smoke` for regression checks) so CPU/GPU thermal drift and background load affect both sides equally. Report medians, min–max ranges, and the measured limiter.
3. **Verify real work happened & zero regressions:** check `errs === 0`, `pageFailed.length === 0`, and non-zero `page0Chars` (for text PDFs) on every run.
4. **Keep dev vs holdout clean:** for heuristic changes (figure/table detection, text ordering, scan classification), run dev first, freeze the patch, then evaluate sealed `holdout-eval` and report both side-by-side. If holdout regresses while dev improves, generalize or revert.

## 3. Generate before/after visuals (overlays + charts)

Store generated PNGs in a temporary scratch directory (never inside git).

### A. Before/after PDF page overlays (for figure, table, layout, annotation, or render changes)

Use `packages/engine/bench/visual-diff.mjs` to dump figure/table boxes from both `main` and your branch, then render crisp side-by-side PNG comparisons directly on top of the PDFium-rendered page:

```bash
# 1. Dump figure detections on main (from temporary worktree) and on this branch
node packages/engine/bench/visual-diff.mjs dump \
  --engine /tmp/lector-main-wt/packages/engine/src/figures.ts \
  --pdf ~/.cache/lector-corpus/pdfs/<sha256>.pdf \
  --pages 0,10 --out /tmp/figs-main.json

node packages/engine/bench/visual-diff.mjs dump \
  --pdf ~/.cache/lector-corpus/pdfs/<sha256>.pdf \
  --pages 0,10 --out /tmp/figs-branch.json

# 2. Render side-by-side annotated PNG (main on left, branch on right)
node packages/engine/bench/visual-diff.mjs compare \
  --pdf ~/.cache/lector-corpus/pdfs/<sha256>.pdf --page 0 \
  --before /tmp/figs-main.json --after /tmp/figs-branch.json \
  --before-label "main" --after-label "this branch" \
  --out /tmp/pr-media/figure-compare.png
```

### B. Speed, waterfall & memory charts (for range, worker, or WASM changes)

Use `.agents/skills/visual-pr/scripts/chart.py` (supports `spans` HTTP/worker waterfalls on one shared time axis, `dist` latency ECDFs with p50/p95/p99, and `series` memory traces) and `.agents/skills/visual-pr/scripts/compare.py` (for composing multi-panel stills or frame strips):

```bash
# Shared-scale HTTP request waterfall (main vs branch)
python3 .agents/skills/visual-pr/scripts/chart.py spans \
  -o /tmp/pr-media/waterfall.png \
  "main: 63 reqs, 34.0 MB, 12.0 s" /tmp/spans-main.json \
  "this branch: 3 reqs, 9.0 MB, 3.1 s" /tmp/spans-branch.json

# Latency ECDF
python3 .agents/skills/visual-pr/scripts/chart.py dist --unit ms \
  -o /tmp/pr-media/latency-ecdf.png \
  "main" /tmp/main-ms.txt "this branch" /tmp/branch-ms.txt
```

## 4. Visually inspect every PNG, then attach to the PR

Follow `.agents/skills/visual-pr/SKILL.md`:

1. **Inspect every generated PNG yourself** with your image-reading tool before attaching it. Confirm labels are legible, boxes align cleanly with page ink, axes share one scale across `main` vs `branch`, and the image genuinely proves the PR's claim.
2. **Write the PR body to a temp file next to the PNGs:**
   - ≤120-word plain-language summary (what failed / was slow, what changed).
   - `## Before and after` with relative Markdown image links (`![alt](./file.png)`) and bold 2–5 word titles + one-sentence captions naming the fixture, delta, and where to look.
   - `## Edge cases` table (`Case | How checked | Result`).
   - `## How`, `## Verification` (exact commands, unit test counts, dev vs holdout metrics, and interleaved benchmark medians/ranges), and `## Not in this PR`.
3. **Attach without committing media:**
   ```bash
   cd /tmp/pr-media
   gh pr edit <pr-number> --body-file ./body.md --attach ./fig1.png --attach ./fig2.png
   ```
4. **Verify every attachment loads:**
   ```bash
   .agents/skills/visual-pr/scripts/check-body.sh <pr-number>
   ```
