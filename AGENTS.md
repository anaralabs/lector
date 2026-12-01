# AGENTS.md

Guidelines for contributors and coding agents working in `anaralabs/lector`.

## Packages

- `packages/lector` — React PDF viewer primitives.
- `packages/engine` (`@anaralabs/lector-engine`) — WebGL2 / Canvas 2D + PDFium WASM PDF engine (progressive HTTP range loading, tiled rendering, text selection, annotations, form fill, figure/table detection).

## Verification commands (`packages/engine`)

```bash
pnpm --filter @anaralabs/lector-engine run build
pnpm --filter @anaralabs/lector-engine run test:types
pnpm --filter @anaralabs/lector-engine run test:unit
pnpm --filter @anaralabs/lector-engine run test:package
```

## Skills & Visual PR Workflow

Before shipping rendering, range-loading, memory, text-selection, annotation, or figure-detection PRs in `packages/engine`, follow the repo skills under `.agents/skills/`:

- **`.agents/skills/pdf-eval-pr/SKILL.md`** — evaluate against the stratified public corpus (`packages/engine/bench/corpus/`: `smoke`, `dev-bench`, sealed `holdout-eval`), run interleaved Chrome GPU A/B benchmarks (RAM + 25 Mbps / 50 ms RTT Range + scroll memory), and render before/after PDF page overlays with `packages/engine/bench/visual-diff.mjs`.
- **`.agents/skills/visual-pr/SKILL.md`** — write visual-first PR descriptions (≤120-word summary, `## Before and after` attached PNGs/charts, `## Edge cases`, `## How`, `## Verification`, `## Not in this PR`), attach generated media via `gh pr create/edit --attach` (never commit PNGs or raw PDFs), and verify links with `.agents/skills/visual-pr/scripts/check-body.sh <pr-number>`.

## Public repository hygiene

`anaralabs/lector` is a public open-source repository. Never commit raw PDFs, benchmark media PNGs, credentials, or private/internal URLs. Only public open-access PDFs (arXiv, OpenAlex/PMC OA, public fixtures) or synthetic fixtures may appear in PR visuals and tables.
