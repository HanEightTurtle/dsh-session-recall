# Documentation

| Level | Document | Records |
| --- | --- | --- |
| Project | [../README.md](../README.md) | User-facing tool contract, scope, permissions, configuration and install steps |
| Project | [project.md](project.md) | Purpose, version and host baseline, scope/non-goals, data rules, repository layout and verification |
| Architecture | [architecture.md](architecture.md) | Module split, surface replay, native compaction selection, access and document lifecycle |

## Documentation checks

- Changing the package version updates `package.json`, [../README.md](../README.md) and [project.md](project.md); changing the host baseline or manifest fields also updates `scripts/check-manifest.mjs` and, for description changes, `locale/*.json`.
- Changing scope selection, windowing, rendering, turn grouping or access updates [architecture.md](architecture.md) and the matching offline tests under `test/`.
- Verification is offline: run `npm run check` and `npm test`; tests use synthetic sessions and never read real session logs.
- Machine-specific details, local maintenance notes and session drafts belong in the ignored `AGENTS.md`, `.local/` and `temp/` directories.
