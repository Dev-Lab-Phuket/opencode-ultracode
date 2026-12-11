# Development checks

- `bun run check:fast`: typechecks, lint, and affected unit/integration files from tracked changes against HEAD plus untracked files. Follows relative imports transitively and test names; falls back to all unit tests when no mapping exists. This is a developer loop, not a release gate. Broad shared-module changes can select most integration tests.
- `bun run build && bun run check`: full gate, including real disposable OpenCode hosts and release/packed-install tests. No paid providers.
- `bun run test:integration` / `bun run test:host`: build native once, then run isolated files in parallel. Artifact-replacement scenarios and the legacy resource-sensitive execution probe run exclusively afterwards.
- `bun test test/host/example.test.ts`: direct single-file debugging remains supported. Build first.

## Offline release-test cache

Release tests install the shipped lockfile into a clean directory with `--offline`; an existing `node_modules` tree does not establish that the package-manager cache is complete. If they report `is not in the cache`, populate the cache from a disposable directory without changing the checkout's dependencies:

```sh
cache_seed=$(mktemp -d)
cp package.json bun.lock "$cache_seed/"
bun install --cwd "$cache_seed" --frozen-lockfile --ignore-scripts
```

After a successful install, remove only that disposable directory (`rm -rf "$cache_seed"`), then rerun `bun run build && bun run check`. Keep the release tests offline; do not skip them or remove `--offline` to hide a missing cache.

## Parallelism and isolation

`ULTRACODE_TEST_WORKERS` selects 1–64 workers; default is half the available CPU parallelism, capped at four. Use `1` to diagnose scheduling sensitivity or on memory-constrained machines. Files run in separate Bun globals/process workers; tests within a file remain serial. Each disposable host owns a random temporary root, database, credentials, loopback port, and HOME/XDG directories. The runner warms an empty host once and copies only its stopped cache into each fresh host; databases and configuration are never shared. Restart tests keep their own existing root instead. Tests with mutable provider instructions or host-global mutations retain private hosts.

The gate runs independent static checks and unit tests concurrently after verifying the existing native artifact (or building if absent/stale). Native-heavy integration hooks use a test-only build helper; production build/provenance behavior is unchanged. Tests that intentionally rebuild still do so, outside concurrent readers. Release tests continue to build extracted packages to exercise genuine offline installation and rebuild behavior. Security runs separately because its real CPU/watchdog bounds are sensitive to competing compiler load.

Mock-provider child instructions exclude resumed lead completion turns (even though those turns have tools). Keep requests correlated with the child operation, wait for the state being asserted rather than a provider count alone, and stop the disposable host before opening its journal for final offline assertions: terminal workflow state can precede digest/delivery writes.

## Profiling

- `ULTRACODE_TEST_PROFILE=1` prints startup/shutdown milliseconds for every PrivateHost.
- `ULTRACODE_TEST_TIMING_DIR=<directory>` writes Bun per-file timings for suite runners.
- `ULTRACODE_TIMING_DIR=<directory> bun scripts/test-baseline.ts` measures the original sequential stages with per-file JSON and logs.
- `ULTRACODE_TIMING_DIR=<directory> bun scripts/test-profile.ts` runs and records `build` then the full gate.

Internal runner flags `ULTRACODE_TEST_NATIVE_READY` and `ULTRACODE_TEST_HOST_TEMPLATE` are test coordination only; do not set them manually. No production timing defaults or user OpenCode configuration are changed. `ULTRACODE_OPENCODE_BIN` selects the installed host executable.
