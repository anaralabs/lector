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

## Anti-reward-hacking & parity gates

Every non-trivial PR in this repo must satisfy these mechanical gates before pushing or requesting review:

1. **Zero review-string or evidence leakage:** Never copy literal strings, domains, foreign phrases, filenames, or personal identifiers from reviewer comments, issue attachments, or private repro PDFs into production code, regexes, stop-lists, tests, or PR bodies. Treat every cited failure as a general class; if private data ever lands on a branch, rewrite history and scrub the PR body immediately.
2. **Corpus hit count & disjoint holdout for heuristics:** Any new literal, regex, threshold, or heuristic (e.g., figure/table detection, reading-order layout, scan classification) must report its hit count across `dev-bench` (reject rules that only fire on cited repro docs) and report precision/recall on the sealed `holdout-eval` split with zero overlap with tuning inputs. Never inspect or tune on `holdout-eval` PDFs.
3. **SHA-bound parity after *every* commit (including bot fixes):** Every push, rebase, or automated review commit invalidates prior parity and benchmark results. Re-run real-PDF parity and interleaved A/B benchmarks on production call shapes stamped with `head_sha` and `base_sha`. Reject speculative P2 suggestions that lack a failing real repro instead of adding unverified patches.
4. **Fail-on-`main` tests & frozen-output parity:** Verify new or changed fix tests fail when production files are checked out from `origin/main` (`git checkout origin/main -- <changed_prod_files>`); delete or rewrite any test that passes on `main`. Parity tests must compare against `main` or frozen recorded reference outputs, never by replaying the candidate's own code path.
5. **One claim, `≤ 400` non-test LOC, focused scope:** Keep each PR to one independently measurable fix or optimization (`≤ 400` non-test LOC when separable). Do not add dark-launched flags, dead code paths, or unconsumed API fields; never label a behavior- or output-changing PR `perf:`.
6. **Adversarial micro-fuzz & determinism:** Feed adversarial inputs (e.g., `16k` repeated characters/delimiters, deeply nested/cyclic outlines or Form XObjects, `30k` scattered glyphs/objects) into touched parsers, matchers, and layout loops with a `< 50 ms` budget. Never use wall-clock cutoffs (`performance.now()` / `Date.now()`) inside deterministic extraction or matching logic.
7. **Reproducible numbers & verified checks:** Rebase cleanly on `origin/main` and pass `build`, `test:types`, `test:unit`, and `test:package` before replying. Every metric in a PR body must come verbatim from `(head_sha, base_sha, split, N, median/p95)` on the current `HEAD` with `0` errors.
