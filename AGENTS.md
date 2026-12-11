# AGENTS.md — opencode-ultracode

Rules for any agent working on this repository. Read this before you change code.

## What this project is

Ultracode is an OpenCode V2 plugin for background workflow orchestration with Claude Code Ultracode-compatible workflows, four per-call model tiers and a TUI sidebar.

Anyone can install this plugin with their own agents, models, permissions and plugins. Contributions must work across different user environments.

## Design rules

1. **Self-contained.** Never depend on, copy, or inherit from a specific user agent (`build`, `plan`, `orchestrator`, user-defined `explorer`/`fixer`/`oracle`, etc.), a specific plugin, a specific MCP server, or a contributor’s local config. If behavior would change depending on which agent the user happens to start from, the design is wrong.
2. **Plugin-owned general agent.** Ultracode registers one hidden `ultracode` agent with an empty system prompt. Four tiers select models per child call. Never generate user agent files or tier prompts.
3. **Model tiers, not behaviours.** All tiers are general-purpose agents with identical allow-all permissions plus universal delegation/task, question, Ultracode-tool and git-push denies. Workflow prompts define behaviour; users may add per-tier permission restrictions. User global rules remain authoritative. Origin permission inheritance is opt-in, never the default.
4. **No permission prompts Ultracode itself causes.** A registered agent without a catch-all allow makes OpenCode ask for every unlisted tool. Never ship that. Don't add synthetic prompts, approval steps, or "untrusted plugin" checks. OpenCode's native permissions are the only prompts.
5. **Automatic launch, quiet output.** The lead writes and launches workflows itself. Don't show workflow JSON, run IDs or revisions to the user by default. Deliver one consolidated result.
6. **Configurable, documented.** Every new behavior gets an option (with a sensible default) and an entry in `docs/configuration.md`. Defaults must work for a user with a minimal, unfamiliar setup.
7. **Sidebar is per-project.** It shows only the current project's workflows. Keep it compact and collapsible, with no tool noise. In `src/tui/index.tsx`, use `<span>` inside `<text>`; never nest `<text>`.
8. **Concurrency.** Primary use case: many sessions on one project, each in its own Git worktree, running unrelated workflows at the same time. Nothing may assume a single active run per repository.
9. **Milestone workflows never push.** Agents commit locally on ordered branches and record bounded autonomous amendments.
10. **Host compatibility.** Never pin an exact host version. Detect required capabilities and warn for optional omissions or untested versions; a host patch or minor release must not break the plugin. Support OpenCode >=2.3.0 <3.0.0, and never refuse production loading solely on version.

Before you design anything in these areas, check `docs/` for existing behavior and contracts.

## Before you call something done

- Ask: "Would this work unchanged for a stranger with different agents, models, MCPs and global permissions?" If not, fix the design. Local-only workarounds do not count.
- Add a regression test for each bug fix. Test permission and registration behavior on the installed host (`test/host`). A unit-test mock isn't proof.
- Run `bun run build && bun run check`. Everything must pass.
- For runtime changes, verify a real workflow in a disposable OpenCode host without unexpected prompts or errors. Report when live verification is unavailable.
- Report remaining gaps honestly. Never call partial work complete.

## Packaging

1. Update `version` in `package.json` when preparing a release.
2. Run `bun run build && bun run check`.
3. Pack only after the build finishes: `bun pm pack --filename opencode-ultracode-<version>.tgz`. A stale build fails with `BINARY_PROVENANCE`.
4. Test the extracted package in an isolated directory with the shipped dependency lock and `bun run verify:install`; see [installation](docs/installation.md).
5. Never modify a contributor’s OpenCode configuration or restart a running service as part of tests.

## Working rules for agents

- Do not modify user configuration or restart services unless explicitly requested.
- When the user says stop, stop right away and cancel running subagents.
- Use one fresh subagent per task with a clear title. Don't reuse an old session for unrelated work, because the user can't follow its progress.
- Commit finished, validated work to a feature branch and push it, so changes don't pile up uncommitted. Never push directly to `master`. No paid provider calls in tests.
- Make small, targeted edits and run commands from the repository root.
- Talk to the user in short, plain sentences: what changed, what was verified, what's still open.

## Key files

- `src/server.ts`: plugin setup, tools, RPC, commands
- `src/host/configuration.ts`: `roles` resolution, agent registration
- `src/host/adapter.ts`: child sessions, identity checks, tool hooks
- `src/host/policy.ts`: permission layers and intersection
- `src/agents/profiles.ts`: role defaults and denials
- `src/control/actions.ts`: workflow inspection and lifecycle actions
- `src/tui/index.tsx`: sidebar
- `skills/ultracode/SKILL.md`, `src/activation/skill.ts`: packaged lead guidance and automatic skill registration
- `docs/configuration.md`, `docs/security.md`: user-facing reference
