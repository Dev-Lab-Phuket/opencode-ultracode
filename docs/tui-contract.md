# Ultracode status RPC v1

RPC id `ultracode.view.v1`, method `snapshot`. Read-only; no connect/capability token required. Poll while visible (recommended 2000 ms; live agent views may be up to 2 seconds old); no plugin event is published. Existing session requests and response fields remain supported.

Phases expose `displayState: "pending" | "running" | "failed" | "done"` while preserving raw state. Recomputed on each snapshot: any active agent makes the phase running; latest failed agent with no newer active work makes failed; all agents settled successfully makes done; no agents makes pending. Phase IDs are reusable: adding a new agent reopens a previously done phase.

## Display states and controls

Raw state fields remain unchanged. Run and agent expose `displayState: "running" | "recovering" | "blocked" | "paused" | "done" | "failed"`. Runs additionally expose `displayState: "queued"` while awaiting a server-wide workflow slot; this comes from admission tracking, never from an empty agent list. Queued runs retain pause/stop controls and clear the queued display on admission or interruption. Recovery is shown only while an actual recovery attempt is active; replay/reconciliation with active work is running. Agents expose `startedAt: number | null`, `endedAt: number | null` (Unix ms), and `usage: {inputTokens?,outputTokens?,cost?} | null`. Unknown timing/usage stays null, not fabricated zero.

Runs additionally expose `displayState: "incomplete"` and `displayReason: "Launch was not authorized; no workflow execution started."` only when raw state is `awaiting_approval`, with no durable workflow authorization or prior authorization event, zero persisted call/attempt counters, and no call/attempt rows. Inconsistent execution evidence is not classified as incomplete. An authorized prelaunch transition remains runnable/queued; zero calls alone does not imply an incomplete launch. Sidebar and picker show **Launch incomplete**, keep it visible, freeze elapsed time at `updatedAt`, and offer stop only (not pause, resume, retry or dismissal). It does not trigger active polling. Normal stop followed by terminal dismissal preserves the journal; no automatic authorization, resumption or deletion occurs.

TUI controls use RPC `ultracode.actions.v1`, method `request`, input `{sessionID:string, action:"pause"|"resume"|"stop"|"retry", id:string}`, output `{text:string}`. Caller and target must belong to the same project and origin session family. Caller-supplied scope never grants authority. Stop uses normal controller settlement. Retry relaunches a failed or stopped run as the next attempt under the same run ID (`RETRY_RUN_ACTIVE` while it is active or already retrying); its result is delivered to the origin session.

Runs expose `retryCount` (earlier attempts of the same workflow). Run `id` stays stable across retries; the snapshot shows only the latest attempt. Agents that failed in earlier attempts list those first in `attempts` with `previousRun: true` and their error, and the label gains `(retry N)`.



Input: { sessionID?: string, scope?: "session" | "all", view?: "sidebar" | "full" }.
- scope defaults to session: sessionID is required; include runs originating in that session or its root session, excluding sibling origins. No cap or age filter in session scope with the default `view: "full"`.
- `view: "sidebar"` returns only the runs the sidebar shows (active, attention-needing and recently settled runs, the TUI `sidebarRuns` rule), so frequent polling stays small. The sidebar sends it; the picker uses the full view.
- Run headers (state, origin, workspace) come from a covering index; listing and filtering never parse run snapshots. Views of settled attempts are reused until their journal, view time, retention generation or inspection expiry changes. Results are never kept in that view cache.
- Invalid scope or view, or absent sessionID in session scope, rejects.
- all: sessionID is optional and ignored for filtering. Include project-store active runs (running, pausing, recovering, stopping, awaiting_approval, prepared, awaiting_work) plus terminal runs (succeeded, failed, stopped, superseded) updated within the last 600000 ms. Paused runs are not active. Newest createdAt first, maximum 20.

Output: `{ runs: Run[] }`. Agents/phases appear dynamically. Timestamps are Unix milliseconds. Titles come from ultracode_run title or saved workflow name, falling back to Workflow.


```ts
type Run = {
  id: string; title: string; state: string; createdAt: number; updatedAt: number;
  displayState: string; admissionState: "queued" | "running" | null; queueReason: string | null;
  originSessionID: string; originTitle: string | null;
  progress: { agentsTotal: number; agentsDone: number; agentsRunning: number; agentsFailed: number };
  error?: string; result?: unknown;
  phases: { id: string; name: string; state: string }[];
  agents: {
    agentId: string; label: string; role: string; phase?: string; state: string;
    sessionID: string | null; current: string | null;
    attempts: {
      attemptId: string; sessionID: string; state: string;
      tools: { tool: string; state: string; title?: string }[];
      toolsTotal: number;
      usage: { inputTokens?: number; outputTokens?: number; cost?: number } | null;
    }[];
  }[];
};
```

originTitle is the native originating session title (null if unavailable). Agent sessionID selects its current physical attempt child. current selects the latest running tool with a native title, otherwise latest completed tool title, otherwise null. Native titles are trimmed and limited to 240 characters; prompts, inputs, outputs and hidden reasoning are never used to construct activity.

Each attempt returns only its latest 20 tools; toolsTotal counts all observed entries before truncation. Code Mode execute expands native metadata.toolCalls into inner names/statuses/titles when exposed; absent metadata retains execute. No input parsing or source inspection infers names or titles. Missing usage is null. Run/agent/attempt state fields retain persisted states. Progress uses durable result ok flags to distinguish successful/failed settled agents; unsettled dispatching/running/recovering/pausing/stopping agents count as running, failure/cancelled/unknown states as failed; prepared/waiting agents only contribute to total.

Run also includes `workspace:string`, `worktree:string` (directory basename), `branch:string|null`. Scope all aggregates all worktrees sharing the canonical project journal; display the worktree/branch label alongside the title. No source/prompt data is added.
