# Ultracode workflow sidebar

The compact sidebar shows workflows launched by the viewed session family, never unrelated project sessions. The `/workflows` picker (Ctrl+Alt+W) can toggle **All in project** with Ctrl+A. Milestone conductors appear as ordinary workflows, not separate cards.

## Progress and navigation

Cards show title, state, elapsed time and agent progress. Expanded cards group agents by phase in creation order; repeated names use distinct IDs. Phase state is recomputed from its agents and can reopen when new work arrives. Pending, running, failed and done use both icons and semantic theme colors. Only running phases expose running child agents; agents without a phase appear directly beneath the workflow. Tools, commands and per-agent usage are not shown.

Roadmap verification describes the individual milestone, not deployment readiness. A verified row with unverified ancestors shows **Prerequisites not verified**; incomplete recorded branch/commit evidence shows **Source evidence incomplete**. These warnings do not rewrite status or pretend to inspect Git merge safety.

The `restarts N` suffix counts restart recovery requests; it does not claim that a child has resumed useful work. Recovery normally reuses the existing child session, so a successful restart need not create a new subagent.

Click disclosure arrows to expand or collapse; click titles to open origin sessions and agent names to open child sessions. Missing sessions show an unavailable toast. Disclosure choices persist by workflow/phase ID and unseen IDs expire after one day.

Workflows waiting for the server-wide workflow limit show `○ queued`, not running. Expanded cards, picker descriptions and details say **Waiting for workflow capacity** rather than **Discovering subtasks**. They remain visible and controllable while waiting; normal progress resumes when admitted. The limit is configured with `maxConcurrentWorkflows`; see [configuration](configuration.md).

## Controls and details

Cards and the picker offer failure details, pause, resume, stop and retry according to current state. Stop and retry ask for confirmation. Retry (Ctrl+T in the picker) is offered for failed or stopped workflows: it relaunches the stored script as the next attempt of the same workflow, reuses agents that succeeded and resumes at the first agent that did not. The card keeps its place and shows `retry N`; agents retried after an earlier failure show `(retry N)`. Details show bounded public errors, rejected output, attempt history and public string results, never assistant reasoning.

Actions use `ultracode.actions.v1.request({sessionID, action, id})`. Native authorization remains authoritative. RPC failures show error toasts; unavailable RPC disables controls. See [controls](controls.md) and the [status RPC contract](tui-contract.md).

## Lifecycle and build

Session-scoped snapshots use a shared memory cache and poll active workflows about every 2 seconds. Returning to a tab shows that session's last workflow cards and roadmap at once while fresh snapshots load; only responses accepted for the current tab visit are cached, so another tab's or a superseded response is never shown. Session events only wake an idle sidebar, at most every 2 seconds, so streaming workflow agents do not trigger extra refreshes. Unchanged snapshots skip re-rendering. The service reuses a live agent's view for up to 2 seconds and reads superseded attempts once, so several tabs polling the same workflow do not multiply transcript reads. Transient errors preserve the previous snapshot. Finished/stopped cards expire after 30 seconds. Failed cards remain visible for inspection until the same origin session starts another workflow after the failure; once the lead has moved on, the sidebar hides the superseded failure. Blocked runs and failures without newer work stay visible. The `/workflows` picker still lists every failure until it is dismissed, and inspect/status keep full history.

Theme tokens use semantic text and feedback colors with base-text fallbacks. No state relies on color alone. Build with `bun run build:tui`; validate with `bun run typecheck:tui` and the sidebar unit/host suites. Building never registers the plugin in user configuration.
