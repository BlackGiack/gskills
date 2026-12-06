# Changelog

## Unreleased

- Support Go workspace extraction and dependency discovery across in-repository modules.
- Collect Go coverage in disposable snapshots with optional setup commands and environment overrides.
- Use tracked working-tree inputs by default and support grouped test evidence with repeatable file globs.
- Discover a unique tracked Appedia with an accepted baseline outside the conventional site directory.
- Require a coverage delta for completed reviews and collect both Go profiles with `--collect-coverage`.
- Added a full-width changed-path map with folder rollups and direct file diff links.
- Added expandable Review topics and on-demand file diff rendering.
- Condensed the skill entrypoint and added a cached-review brief.

## 0.3.1 — 2026-11-09

* Evidence collection now retains hashes for non-UTF-8 files, warns and omits
  their source text instead of aborting. Unavailable current text is not replaced
  by baseline text. Regression coverage is shared with create-appedia.

## 0.3.0 — 2026-11-08

* Added a Tests tab with searchable feature assessments, behavior/layout/interaction
  scenarios, evidence methods, source/capture views, suggested tests, bidirectional
  flow links and a separate package statement-coverage view. Old content needs no
  migration. Shared validation/collection helpers support paired test sources,
  unchanged-test relevance, stale evidence and comparable Go profiles. Project-owned
  E2E tests are the preferred screenshot source; ad hoc checks are documented
  fallbacks. Builds never implicitly execute application tests.

* Added a Dependencies tab and package-manager-only direct dependency snapshots.
  Unknown versions display `?`; no web lookup fallback. Appediff suggests updates
  only for outdated dependencies imported in changed head package directories,
  with source paths and an honest unknown-version state. Initial appedia builds
  pass `--dependencies`; existing sites still open with an uncollected state.

## 0.2.0 — 2026-10-10

* Appedia seeding accepts `--appedia <dir>`, selects flows using shared direct,
  participant, supporting-source and changed-file indexes, and reports whether
  the baseline matches the change base/head or has unknown provenance.
* Added the standalone bundled impact helper and regression tests. The review
  coverage warning now separates participant-only mentions from direct refs.
* Appediff validates optional supporting source references and paths.

## 0.1.0

First version, forked from create-appedia 0.3.0.

* `scripts/appediff.mjs`: one command from a git range (or `--head WORKTREE`) to a site in
  `<repo>/tmp/appediff`: extracts base and head, merges them, lists the changed files, seeds
  `content.js` from the repo's appedia when there is one, builds. `--rebuild` while writing content.
* `scripts/merge.mjs`: the diff model, marking packages, types, functions, methods, fields,
  imports, relations, data flow and files as added, removed, changed or moved, with line diffs.
* `scripts/files.mjs`: every changed file's hunks, untracked files included in working-tree mode.
* Renderer: the Review landing page (pr format, `[[ref]]` links), the Files tab, change colours at
  every zoom level, diffs with Diff / Before / After, explanations from the review on the diffs it
  links, flows with new and dropped steps and Diff / Before / After views.
* Build: refuses a review left at TODO, unknown review links and packages without a role; warns
  about changed functions no flow or review link mentions.
