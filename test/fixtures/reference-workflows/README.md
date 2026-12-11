# Reference workflow corpus

- Source: https://github.com/hesreallyhim/ultracode-workflows
- Commit: `9b5404d11b885b28380d3eb17471ef7b17601b5e` (`9b5404d`).
- Original directory: `plugins/ultracode-workflows/workflows/`.
- All 26 `.js` files are byte-for-byte copies, including header comments and metadata exports. Do not normalize or adapt them to make the test pass.
- License: MIT, copyright (c) 2026 Really Him. The complete upstream notice is included in `LICENSE`.

Run from the repository root:

```sh
bun test test/reference/corpus.test.ts
```

The corpus runs unconditionally through the real runtime with a schema-aware `FakeAdapter`; no user configuration, services, models or external providers are touched. Each workflow emits a `REFERENCE_CORPUS` JSON measurement; the aggregate assertion requires 26 completions. Sibling sources are supplied through the runtime saved-workflow registry. Schema outputs contain required properties only, first enum choices and one array item; this measures execution compatibility, not semantic correctness or exhaustive branch coverage.

Use these fixtures to check that upstream workflows still run without changes.
