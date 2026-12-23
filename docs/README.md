# Documentation

| Level | Document | Records |
| --- | --- | --- |
| Project | [../README.md](../README.md) | User-facing tool contract, scope, permissions, configuration and install steps |
| Project | [project.md](project.md) | Purpose, version and host baseline, scope/non-goals, data rules, repository layout and verification |
| Architecture | [architecture.md](architecture.md) | Module split, surface replay, native compaction selection, authorization and document lifecycle |

## Documentation checks

- Changing the package version, host baseline or manifest metadata updates [project.md](project.md), [../README.md](../README.md), `package.json` and `scripts/check-manifest.mjs`.
- Changing scope selection, windowing, rendering, turn grouping or authorization updates [architecture.md](architecture.md) and the matching offline tests under `test/`.
- Verification is offline: run `npm run check` and `npm test`; tests use synthetic sessions and never read real session logs.
- Machine-specific details, local maintenance notes and session drafts belong in the ignored `AGENTS.md`, `.local/` and `temp/` directories.
