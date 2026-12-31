# Automatic recovery

Authorized workflows reconstruct automatically after restart, replaying completed results from the unchanged agent-call prefix rather than executing those calls again. Interrupted agents continue in their existing native session where possible. The restart counter records recovery requests, not proof that an agent has resumed useful work.

## Compacted agent history

Ultracode can verify a compacted transcript when it observed that exact compaction marker while it was still running. If the marker was missed or the adapter holding the in-memory observation was replaced, the attempt reports `NATIVE_INPUT_HISTORY_UNAVAILABLE` with `outcomeCertainty: unknown`. Ultracode cannot verify which inputs the agent received, so it refuses further tools before they run and does not accept the result or rerun the attempt automatically. Check for effects already applied before retrying the workflow in place, which reruns this agent.

## Interrupted native tools

With `resumeInterruptedTools: true` (the default), restart recovery checks whether the owned child still has active native execution before continuing an interrupted tool turn. A confirmed inactive child receives a durable continuation in the **same session and attempt**, carrying its existing transcript and instructions to inspect uncertain effects before continuing. OpenCode resumes the conversation and terminalizes orphaned tool records; Ultracode never directly invokes the old tool or rewrites its result. Completed sibling calls are retained.

Continuation identity is tied to the interrupted turn, not the number of service restarts. Recovery reuses an already recorded continuation after another interruption instead of creating duplicate inputs for unchanged evidence. An unchanged recovery observation retains its original `stallMs` deadline in the journal across restarts. Native inactivity is checked through the public idle-wait capability, not by interrupting a potentially active tool to see what happens. Hosts without usable inactivity evidence fail with explicit uncertainty rather than authorizing replay. Pending native permissions, provider retries, live execution, changed ownership, pause and stop remain authoritative. Missing or contradictory evidence does not authorize blind replacement.

Tool calls during a restart continuation are authorized against the current unfinished assistant step and its journaled input, not the previous turn’s outcome. If an older host reports an outcome without enough timing evidence to show it belongs to the prior turn, Ultracode still refuses the tool call.

If the final continuation made tool calls and every call was verifiably refused, the attempt fails with `AGENT_TOOLS_REFUSED` rather than succeeding on the agent’s text alone. It is not retried automatically. Ultracode keeps refusals by its own tool guard only in memory. If the plugin reloads after the guard refuses a call but before the turn ends, the check no longer counts that refusal, so the turn can still count as a success. See [`failOnRefusedTools`](configuration.md#supported-options).

This is not an exactly-once guarantee for external actions: a tool may have applied effects before its result was lost, and detached external work can outlive a native session. The agent must reconcile those effects before repeating actions. The installed-host regression uses a real tool that records an effect before a crash and verifies that continuation does not invoke it again; deterministic model responses do not prove that every model will make the same decision.

Set `resumeInterruptedTools: false` to retain conservative unresolved-tool handling instead of same-session tool recovery. This option does not disable ordinary restart reconstruction.

After the plugin loads, unconfirmed completion results are checked in the background and retried only when delivery is known to be absent. If compaction hid a relay’s delivery evidence, delivery stays unknown and the full result is not sent again. Before that, the same background task records roadmap outcomes of runs that settled while no service ran, so a resent result carries any roadmap rejection notice. Plugin setup never waits for them: OpenCode 2.4 holds session prompts until the location finishes loading, and a resend that blocked setup also kept the host from shutting down. Shutdown abandons an unfinished resend, and the next start retries it.

Workspace changes are retained automatically. Inspect recovery metadata for possibly applied effects before editing. Shared workspaces remain concurrent across runs; use disjoint paths or explicit worktree isolation.

## Loaded checkout hosts

All loaded checkouts of a repository share its journal and control service, but not a permanently captured OpenCode location context. Launch proposals use the invoking location’s live agents, models and permissions. Adapters and deliveries prefer the live location matching the run workspace, falling back to the most recently registered live location.

When a location unloads, only runs bound to that host are suspended and reconstructed on a remaining live host. `HostMigrated` records the source and destination directories; this is not a restart and does not inject a restart continuation. Still-live native sessions remain on their single attempt, with the normal stall window as backstop. Other hosts’ runs are untouched. Unloading the last location performs the normal full shutdown and subsequent restart recovery. When several locations unload together, for example during a plugin upgrade, a handover can find no live host. Those runs stay `recovering`, and the next location that loads for the project resumes every approved active run that no task drives, recording `AutoResumed`.

## Plugin updates

OpenCode loads an updated plugin per location, so locations that stay open can keep running the older version. With `serviceHandover: true` (the default), a location that loads a newer version takes the project over when the running service supports safe request forwarding. Pending requests defer takeover until they finish:

- The old service stops driving its runs, records `ShutdownSuspended`, finishes or abandons an in-flight completion resend (at most 15 seconds) and releases the project.
- The new version opens the project with the next owner epoch and continues those runs. Their agent sessions keep running, so this records `ServiceHandedOver` with both versions: it isn't a restart, doesn't count toward the restart limit and injects no restart continuation. Other approved active runs nobody drives resume as after a restart (`AutoResumed`).
- Forwarding-aware locations route launches, controls and views to the current project service while retaining the invoking location's permissions and session identity. A request already admitted finishes on its original service before takeover; it is never replayed just because the service changed. Pending native approval can defer the upgrade rather than discard or duplicate the request. Child-session ownership checks still follow the new owner.
- An older version never takes over from a newer one. Equal versions share one service.

## Silent agents

After `stallMs` without changed assistant content, tool state, usage, or native idle/outcome, a silent session is interrupted best effort with a bounded wait and the original prompt starts in a fresh child session without the stalled transcript. Existing file changes remain; usage from stalled attempts stays in the call and run total. Active running native tools and pending native permission/provider waits suspend the window. Stop and pause prohibit stall recovery.

A running tool marker is not proof of active execution once a matching terminal session outcome and native idle follow the latest input and assistant step. Such unfinished records still prohibit success, but no longer suppress `stallMs`. After an unchanged window without native permission/provider waits, Ultracode fails visibly with `NATIVE_TOOL_OUTCOME_UNKNOWN` and `outcomeCertainty:unknown`: tool effects may have occurred and require reconciliation before retrying. Outside the confirmed-inactive restart continuation described above, this failure path takes precedence over read-only rerun and output repair; it never retries, edits tool records, invokes old tools, or allocates a replacement child. An idle interruption acknowledgement proves only no native loop, not known tool effects; unconfirmed interruption fails with `INTERRUPTION_UNCONFIRMED`. A legitimately completed later correlated turn separated by idle can settle despite historical markers; usage still includes all turns. Completed turns do not require exact timestamp equality. Unfinished tools with missing or mismatched idle timing remain unresolved; timestamps alone cannot authorize recovery. Restart recovery needs independent native inactivity evidence, and never uses an uncertain marker to authorize fresh-session replay or replacement. Contradictory terminal outcomes that persist after fresh reads fail with the same uncertainty code both during live observation and restart reconciliation.

Because running tools suspend the stall window, an agent that keeps calling tools without finishing is bounded separately by `maxToolCalls` (default 3000, nested Code Mode calls included): the next call is refused and the session is interrupted with `TOOL_CALL_LIMIT`. This is not a stall and is not restarted. See [configuration](configuration.md).

Each call allows five ordinary stall restarts (six attempts total). Exhaustion reports `agent stalled on all 6 attempts`. Durable `AgentStalled` events preserve counts and reasons across replay and service restarts; inspect and digests report them. Reconciliation never assumes an unsettled native session has a live loop: an interrupted turn normally receives a restart continuation, an already admitted continuation is scheduled again (the host ignores this while a loop is live), and the stall window remains the backstop. Uncertain idle tool outcomes require the confirmed-inactive same-session recovery path above; they never authorize a fresh-session replay.

If the old session’s interruption cannot be confirmed, the run fails promptly with `INTERRUPTION_UNCONFIRMED` and the lead receives the error. Other runs remain admissible; the old session may still affect shared files, so reconcile overlapping work before retrying.

Scripts must handle null results. Script errors, including unjoined work, fail normally. A run whose script tolerates failed agents still settles as succeeded and keeps its returned result; the sidebar marks it failed and offers retry in place. Native transcripts of any size are observed without the journal's 1 MiB value limit. A bounded crash-loop guard fails repeatedly crashing runs clearly. Manual recovery, adoption tokens and native-artifact import are removed; native artifacts for current-version runs are retained automatically.

## Provider limits

OpenCode retries rate limits and overload itself first (OpenCode 2.1.4: about ten attempts, honouring `retry-after` up to 15 minutes each). While such a native retry is pending, the agent counts as waiting, never as stalled; inspection (`providerRetry`) and the sidebar ("provider retry at HH:MM") show the next attempt time. Quota and usage limits are not retried by the host.

After the host exhausts its own retries, rate limits, quota limits and temporary provider overload (502/503/529) wait for the reported reset. Reset selection uses retry-after milliseconds, JSON reset fields, an ISO timestamp in the message, then one minute for the first wait and five minutes thereafter. New agents of that run wait too; already running agents and unrelated runs continue.

`LimitWait` journals the reset and run-wide wait number. After reset plus a three-second margin, a durable continuation resumes the same attempt and child session. Restart preserves the original deadline and count. Wait time never consumes the stall window. Pause and stop interrupt waits promptly; resume continues an expired wait immediately. Inspection, digests and the sidebar expose current waits.

After `limitWaits` waits (default two), or when reset exceeds `limitHorizonMs` (default 24 hours), the call fails with `usage limit` naming the provider, model and provider message. Direct awaits fail; `parallel` and `pipeline` receive `null`.

