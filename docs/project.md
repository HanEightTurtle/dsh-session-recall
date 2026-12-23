# Project-level description

## Purpose

`dsh-session-recall` is a host-only DeepSeek Harness (DSH) bundle that registers one read-only tool, `session_recall`. It opens the current session or an authorized same-project session as a searchable, line-addressed document: `open` selects history or a checkpoint, `outline` and `find` browse or search the open window, `read_range` reads numbered lines and continuation cursors, and `list` returns metadata-only session listings. Optional `group_by: "turn"` navigation folds native turn boundaries onto the same rendered lines.

The plugin never writes session history, triggers compaction, injects context automatically, makes model or network requests, or adds a database or global text index. Session log content is untrusted data, not instructions.

## Current state and host baseline

- Package version `0.1.0` (`package.json`); runtime code exports no version.
- Host baseline DSH `>=0.3.0-rc.3 <0.4.0-0` (`engines.dsh`), Node.js `>=22.0.0`. The package has no runtime dependencies and imports no host package; it uses only injected `ctx` services.
- Host-only bundle: `dsh.bundle.patch` inserts one `session-recall` row with empty config; there is no `dsh.client` half. `locale/en.json` and `locale/zh.json` supply Plugin Manager metadata, and the package README is the detail fallback.
- Default branch is `main`. The repository is distributed directly from GitHub; the package is marked private and is not published to npm.
- `icon.svg` is the Plugin Manager icon.

## Scope and constraints

- The current session is always readable. Other sessions require an exact, nonempty match between the original immutable `SessionHeader.cwd` values on both sides; missing and unauthorized targets share one failure message. Cached reads revalidate the target.
- `compact` (the default without `session_id`, or with `scope: "compact"`) selects native summaries, their replaced inputs and prune originals. `all` is the default with an explicit `session_id`; `checkpoint_seq` opens one checkpoint without recursively expanding older checkpoints. `list` is metadata-only and cannot search message bodies.
- Public calls accept only the arguments used by their action; `scope` accepts only `compact`, `group_by` only `turn`, and source sequence bounds are internal to issued cursors.
- `doc_id` values and cursors are in-memory, bounded and expiring, and belong to the calling Agent and session. Docs and cursors are reclaimed without touching source logs. Public callers follow only the returned `{"cursor":"…"}` object or pass `doc_id` for a fresh document-local action.
- Default rendering skips reasoning, instructions, boilerplate context, images/files (as placeholders) and historical `session_recall` calls/results. Other tool calls and results remain evidence, with message status tokens `current`, `shadowed`, `compact` and `pruned`.
- Unknown config fields and invalid values fail plugin load. `response_length` clamps one call's output budgets (`short` default, `medium`, `long`) while retaining the configured ceilings for `long`.
- The plugin stores no files. Machine-specific notes, credentials, session material and drafts stay outside the public repository in ignored local paths.

## Development and verification

1. **Modify.** Update runtime code, tests and the owning documentation level together.
2. **Check.** Run `npm run check` and `npm test`. The repository check validates package boundaries, exports, bundle patch, locale metadata, icon, documentation files, runtime boundaries and JavaScript syntax.
3. **Test scope.** The test suite runs offline with synthetic sessions and injected fake contexts; it never reads real session logs or profile state.

## Repository layout

| Path | Content |
| --- | --- |
| `index.js` | Plugin exports and runtime registration |
| `lib/` | Config, sources, surface replay, rendering, windows, cursors, turns, actions, runtime and tool schema |
| `test/` | Offline `node:test` suite with synthetic sessions and injected fake contexts |
| `scripts/check-manifest.mjs` | Dependency-free repository check for manifest, metadata, icon, documentation and syntax |
| `cordis.patch.yml`, `locale/*.json`, `icon.svg` | Bundle patch and Plugin Manager metadata |
| `docs/` | Current project, architecture and documentation index |
| `README.md`, `LICENSE` | User-facing contract and MIT license |
| `temp/`, `.local/`, `AGENTS.md` | Ignored local working files and machine notes; not part of the repository |
