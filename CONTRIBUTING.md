# Contributing

## Set up a checkout

Check the [installation requirements](docs/installation.md). Clone the repository and install its dependencies:

```sh
git clone https://github.com/Dev-Lab-Phuket/opencode-ultracode.git
cd opencode-ultracode
bun install --frozen-lockfile
```

Read [AGENTS.md](AGENTS.md) for the design rules and the checklist for changes.

## Run checks

- Run `bun run check:fast` while you work.
- Run `bun run build && bun run check` before opening a pull request.
- Add a regression test for every bug fix. Test permission and registration changes on an installed OpenCode host in `test/host`.
- Set `ULTRACODE_OPENCODE_BIN` to your installed OpenCode executable, or make sure `opencode` is on your `PATH`. Host tests use a loopback mock provider. Do not call paid providers in tests.

See the [testing guide](docs/testing.md) for details.

## Open a pull request

Keep pull requests small and focused. Target `master`. Describe what changed, why, and what you checked.

Contributions are licensed under the [MIT License](LICENSE).
