# Host compatibility

Ultracode supports OpenCode >=2.3.0 <3.0.0. Workflow run sessions rely on the 2.3 host's subagent reports and in-process provider hooks, so earlier hosts load with an untested-version warning and are not supported. Loading checks public API capabilities rather than an exact version. A capable host outside the range loads with a warning. Missing required APIs fail with their names and the detected version. Preflight reports required and optional capabilities. See [configuration](configuration.md) for the required API list. Missing optional `skill.transform` skips skill registration with a warning; `registerSkill: false` disables it explicitly.

## Native runtime

The native runtime currently requires macOS on Apple Silicon, Bun 1.4.3 or newer, and Apple Clang 21 or newer. Toolchain versions are minimums, never exact pins: the build records the compiler it used, and provenance checks compare source and binary hashes, so a Command Line Tools update does not invalidate an installed build. Linux, Windows, and other toolchains are unsupported. Diagnostic binaries use ASan/UBSan and require the matching Apple sanitizer runtime. See [installation](installation.md).

## Session contract

- Creating an existing session ID returns that session. Ultracode verifies its identity, workspace, model and authority before dispatch.
- Prompt admission is not completion. Stable message IDs deduplicate admission, not arbitrary tool effects. Each physical attempt owns a child session and correlated input.
- Child sessions request execution on the first prompt. OpenCode 2.6.5 can leave a queued prompt idle when the same ID is submitted again with `resume:true`. Ultracode checks the canonical input and session permissions before releasing model context.
- When the host exposes execution events, the relay also listens for interrupted turns. A matching interrupted idle record confirms the stop even if the provider stream received no cancellation.
- Native completion does not guarantee tool success or schema-valid output; output is validated separately.
- Each workflow attempt owns one run session, a child of the launching lead that uses the plugin's in-process `ultracode-relay/relay` model. Its single turn stays open while the workflow runs; units are children of the run session, so the host's per-child `<subagent>` reports go to the run session, never the lead. When the workflow finishes, that turn answers with the consolidated result and the host reports it to the lead once.
- OpenCode 2.7 delays a subagent report while the subagent or its descendants have background commands. Before the result is reported, Ultracode stops commands its agents left running through the host's `opencode_session_interrupt` tool, without a permission prompt; an explicit deny for that permission still wins. A finished agent whose command was stopped records one refused turn (`WORKFLOW_FINISHED`), which makes no model request. Commands started with `persistent: true` neither delay the report nor get stopped, but they also protect the same agent's other commands, which can still delay it. Agents started before a service restart keep their commands too. Hosts whose shell tool has no `persistent` option do not delay reports, so Ultracode leaves every command running there. See [`stopLeftoverCommands`](configuration.md#supported-options).
- Interrupting the run session stops the workflow. Host shutdown or plugin reload does not; after restart Ultracode prompts the run session again and the workflow continues.
- Runs created before run sessions, and runs on a host where the relay model is unavailable when the run starts, keep units under the lead and deliver a synthetic completion to the lead.
- Parent-linked children use the parent location. A run whose `workspace` is another linked worktree moves its run session into that worktree (host `session.move`) before its first agent starts, so its agents are attached children of the run session and work in the worktree. The move keeps the run session a child of the lead. Runs started before this behaviour or with `attachWorktreeAgents: false`, runs whose move or session read is unavailable or fails before the first agent, and isolated worktree agents use detached sessions with explicit durable ownership. A layout recorded for a run never changes mid-run.
- Interruption does not undo edits or guarantee that detached external effects stopped. Unknown outcomes fail the affected run but do not exclude other workspace users.
- Client disconnect preserves a live host permission request. Host restart loses its in-memory executor; continuation requests permissions afresh. See [permission recovery](permission-recovery.md).
- Recovery uses recorded session/message history, not an experimental event-log replay guarantee. Exactly-once arbitrary filesystem or external effects are not promised.

## Validation

Run `bun test test/host` against an installed supported executable, selected with `ULTRACODE_OPENCODE_BIN` or `opencode` on PATH. Tests use an owned stdio host, isolated configuration/data and a loopback mock provider. They do not restart managed services, edit user configuration or make paid provider requests. See [host test guidance](../test/host/README.md). Deterministic process-exit tests do not establish power-loss safety or an OS sandbox.
