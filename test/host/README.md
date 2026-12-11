# Native host tests

Run `bun test test/host` after `bun install --frozen-lockfile` and `bun run build`. Use a supported installed OpenCode executable; `ULTRACODE_OPENCODE_BIN` overrides `opencode` on PATH. No paid provider is used.

Tests create an owned stdio server with an allowlisted environment, isolated HOME/XDG/config/database and disposable fixtures. Only owned child processes are stopped. Managed service discovery, restarts and user configuration edits are never used. Host-generated SQLite, caches and logs remain under the owned temporary root.

A deterministic loopback provider emits OpenAI-compatible responses and native tool calls. Assertions check actual responses, permission prompts, writer effects and positive controls, not just a successful model loop. Fixture roles and inspection tools are test-only.

Crash tests kill and restart only the disposable host and reuse its owned database. Recovery relies on projected session/message history, not the experimental event log, which may not persist payloads. Process-exit tests do not establish exactly-once external effects or power-loss durability. See [compatibility](../../docs/compatibility.md), [permission recovery](../../docs/permission-recovery.md) and [security](../../docs/security.md).
