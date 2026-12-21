# Saved workflow files

Runs use the invoking session directory, or the `workspace` given at launch (a subdirectory or linked worktree of the same repository). Check every agent result and explicit validation fields before continuing.

## Agent isolation lifecycle

Opt in per call with `agent(prompt, {isolation: "worktree"})`; the default remains the shared run workspace. Git must have a HEAD commit. Each isolated call gets a unique branch and detached child session in a private project-data worktree, starting from the run workspace HEAD (uncommitted run-workspace changes are not copied). Parallel calls never share their working copies. No branches are pushed or merged automatically.

`agent()` still returns text or the validated schema value unchanged. Run snapshots and `inspect` expose a separate `isolations` array containing `workspace`, `branch`, `base`, and `state` (`active`, `removed`, or `retained`), plus `reason` when cleanup is unsafe. Consolidated completion messages include `{result, isolations}` for isolated runs. After confirmed settlement, clean worktrees are removed with branches retained; uncommitted or untracked changes, changed branch/repository identity, and unknown effects keep worktrees for inspection. Resume/replay reuses the recorded isolated call and never allocates a second worktree.

Saved workflows are single JavaScript files, not source/JSON manifest pairs:

```js
export const meta = { name: "audit", description: "Audit selected paths", phases: ["Read"] };
return { paths: args.paths };
```

## Locations and precedence

- Project: `.opencode/workflows/*.js` in every directory from the invoking session directory up to the Git repository root. Closest wins.
- Personal: `~/.config/opencode/workflows/*.js`, overridden by `OPENCODE_CONFIG_DIR` (or `XDG_CONFIG_HOME/opencode`), and by the explicit `globalConfigDirectory` option. Project wins over personal.
- Non-Git sessions search their own directory and personal workflows only.
- Names use 1–64 lowercase letters, digits or hyphens and must match the filename.
- Slash commands follow added, edited or removed workflow files within about a second: file sizes and times are checked every second, and files are re-read only after a change. A new Git repository root is noticed within 30 seconds.

The first statement must be `export const meta = {...}` with required string `name` and `description`, optional `whenToUse` and `phases`. Metadata is statically parsed, never executed. Invalid files are reported by workflow list; an invalid closest definition does not fall back. Source is limited to 256 KiB.

## Running and commands

Each valid file registers `/<name>`. The command asks the lead to extract structured args from the user words and call `ultracode_run({workflow:"audit",args:{paths:["src"]}})`. File changes update or remove commands within about one second; polling stops on plugin close. Commands are scoped to the OpenCode location; execution resolves again from the invoking session directory.

`ultracode_run` accepts exactly one of source, scriptPath or workflow. Args are stored in the journal and exposed verbatim as global `args` (undefined when omitted, null when explicitly supplied). The metadata header is stripped before sandbox execution. Only the Claude-compatible globals are supported (see [script API](script-api.md)). Saved directories are also allowed for scriptPath, with confinement and no-symlink checks.

Prefer the Claude-compatible agent/parallel/pipeline/phase/log/budget globals. Agent defaults to writer: select reader for inspection and worktree isolation for parallel edits to overlapping files. Schema output is repaired up to twice within the same journaled child before returning null; check null and explicit gate fields. The packaged skill includes fan-out, bounded fix-loop and isolated-writer examples.

Every launch also writes an editable run script (project data by default, or .opencode/ultracode/runs with runScriptsDirectory: "project"). Inspect exposes scriptPath. After editing, launch with {scriptPath,resumeFromRunId,args}; only an unchanged prefix of successful agents is reused. The first changed or unsuccessful call and every call after it run again.

## Retrying a run

`resumeFromRunId` retries a finished run (succeeded, failed or stopped) as the next attempt of the same workflow. The run keeps its ID, so status, inspection, the sidebar card and completion digests continue under it. Without a title, the retry keeps the previous title. With only `resumeFromRunId`, the retry reuses the previous attempt's stored script, args and budget. A launch without `resumeFromRunId` whose title matches the latest workflow from the same session that needs a retry (failed, stopped, or finished with an unsuccessful agent) continues that workflow as its next attempt; disable this with `retryByTitle: false`.

When any agent did not succeed, the completion delivered to the lead starts with a `WARNING:` line naming those agents, flags lost outcomes (changes may be partly applied) and gives the exact retry call. Every completion and digest includes a `## Receipt` section: agent counts, tokens, cost, workflow attempt, restarts, stall restarts, replayed agents, and base and head commits. Retrying a run that is still active, or one already being retried, is rejected with `RETRY_RUN_ACTIVE`. Older attempts stay in the journal. The sidebar shows the latest attempt with a `retry N` marker; an agent that failed in an earlier attempt is labelled `(retry N)` and lists the earlier failure in its details. Paused runs use resume instead, which continues the same attempt.

## Retention inventory

Use `ultracode_control({action:"retention",input:{operation:"report"}})` from a project root/lead session for read-only inventory and eligibility. Confirmed native-authorized apply and the scheduler expire inspection details and archive safe settled families, preserving roadmap history/proof and stable revisions. Archives explicitly lose replay/source/detail access; retry rejects `REPLAY_UNAVAILABLE`. Same-title automatic retry skips archives: provide fresh source to start a new workflow. Explicit `familyIds` can archive settled failed/stopped families only after safety checks. Digest regeneration exports compact persisted outcomes, never deleted detail. Artifact-file GC and compact remain unavailable. See [retention](retention.md).

## Dismissing finished runs

Use `ultracode_control({action:"dismiss",id:"<run-id>"})` to hide a finished workflow card, and `action:"undismiss"` with the same ID to restore it (normal session/recent-run display rules still apply). The sidebar action RPC also accepts `dismiss` and `undismiss`. Dismissal is idempotent, saved in the project journal and restricted to the origin session family. Only `succeeded`, `failed`, `stopped`, `cancelled` and `superseded` runs may be dismissed; paused, blocked, needs-attention and all other nonterminal states reject with `DISMISS_REQUIRES_TERMINAL`.

Dismissal never deletes runs, attempts, artifacts, worktrees, branches or roadmap evidence. Status and inspection by ID remain available. A retry under the same stable run ID is visible as a new attempt, and a recovered active attempt is never hidden. There is no bulk dismissal, automatic dismissal or cleanup side effect.

## Workflow catalog

Use `ultracode_control` actions `list`, `explain`, `export` and `lint` to discover and export reference workflows. Write project or personal workflow files directly to save reusable scripts.

The package ships 26 MIT-licensed workflows in `workflows/catalog`, including its LICENSE. Project and personal workflows override built-ins. Export a built-in to the invoking project before editing.

### Plan, then build

For non-routine work, use two runs whether the workflow is built-in or custom. For `feature-factory`, launch with `{prd}` (`stage:"plan"` by default). The read-only run returns `needs_plan_decision`, a `proposedPlan` and `decisionsNeeded`; derived tickets are suggestions. Approve or trim it against the spec, then launch separately with `{stage:"build", approvedPlan}`. Routine work skips planning and passes a short charter with ownership and checks. A bare retry reuses old args; it is not approval. See [catalog arguments](configuration.md#catalog-workflow-arguments).

The approved plan is the contract. Build only its rows and follow the [repair and decision request rules](../skills/ultracode/references/proportionate-code.md#review-and-repair). This is a workflow convention, not runtime enforcement or authenticated approval.

`feature-factory` `review` controls breadth, not authority: `"per-module"` (default), `"final"` (one whole-change review) or `"none"` (skip review, keep global verification). `deep-code-review` can carry the approved contract to reviewers and the skeptic. `sdlc-orchestrator` forwards `stage` and `approvedPlan` to the feature-factory handoff. Feed a plan result back as `completed.implement` to get an `implement` checkpoint with reason `handoff`, the proposed plan and its decisions, without marking implementation complete.

`dependency-upgrade` returns `unstable` with `stopReason: "no_progress"` when consecutive verifications see both the same candidate and the same normalized failures. It re-verifies after the final fix; `rounds` counts repair rounds and `remaining` reflects the last verification. Use the same [stop rule](../skills/ultracode/references/patterns.md) in custom repairs.

Native role permissions, launch checks, model selection, durable completion and concurrent-worktree behavior are unchanged. See [Configuration](configuration.md) and [Controls](controls.md).

## Multi-milestone implementation

Run roadmap-plan once. Milestone `dependsOn` edges, checked against the code, decide the order. Keep plan-only runs unbound; bind the approved build and any repairs to `milestoneId`. Commit locally (lead or writer agent); never push. Only final acceptance evidence verifies a milestone. Stop relaunching when both the candidate and normalized failures repeat; one recheck is fine after a specific recorded environment fix. Preserve an unstable checkpoint and close the unresolved prerequisite before dependent work. Only independent ready tracks can continue; a verification-first request also fences those until the selected backlog is verified.

- **Start point.** The base branch for a milestone with no dependencies; its dependency's verified branch/commit for one dependency; and for several, a local `--no-ff` merge of every verified dependency branch. All transitive prerequisites must be verified before a dependent launch. Verified commits are never rebased or squashed.
- **Parallel tracks.** Independent chains run at the same time, each in its own prepared linked worktree passed to `ultracode_run` as `workspace`, so each run edits and verifies its own branch. The lead runs 2-3 tracks by default and fewer when checks share scarce local resources. Milestones that heavily edit the same files stay in one track.

Milestone implementation launches enforce verified transitive prerequisites. Persist a user request to verify existing work first with roadmap `progression.verifyExistingFirst`; do not keep it only in conversation. Pending targets block further implementation across independent tracks too. Bound `roadmapIntent:"verification"` and `"repair"` allow eligible corrective work without granting downstream implementation permission. See [durable progression policy](../skills/ultracode/references/roadmaps.md#durable-progression-policy).

Individual verification remains separate from prerequisite and recorded-source readiness: a verified milestone can still have an unverified ancestor. Roadmap responses expose readiness blockers; the sidebar labels such verified items “Prerequisites not verified” or “Source evidence incomplete”. Neither verification nor readiness authorizes merge or deployment, or proves current Git ancestry. Deliver exact branch/commit candidates for independent review rather than accumulating an unverified spec-wide stack.

## Persistent spec roadmaps

A roadmap records a specification's outcomes above individual workflow runs, not another scheduler. Multiple roadmaps can coexist; selection belongs to the current session. Plans, attempts, evidence and scope history survive workflow-card expiry and host restarts.

For the first milestone, pass `roadmapPlan:{title,specRef?,milestones:[{id,title,goal,acceptance,dependsOn}],reason?}` plus `milestoneId` to `ultracode_run`: creation, binding and selection are atomic. Later launches can pass `milestoneId` alone to bind the current selection. Explicit `roadmapId` plus `milestoneId` binds that roadmap and selects it only if the session has no selection. Retries keep the original stable run binding. No roadmap inputs means no roadmap binding, even when a plan is selected. There is no automatic per-run roadmap creation. All plans use the normal roadmap limits. See the [launch example](../skills/ultracode/references/roadmaps.md#plan-and-bind-at-launch).

Use `ultracode_control({action:"roadmap",input:{operation:...}})` for explicit maintenance: `list`, `get`, `create`, `select`, `update`, `milestone-update`, `link-run` and read-only `history`, which pages revision history. Responses are compact: `get` summarizes each milestone, `get` with `milestoneId` returns its goal, acceptance and paged evidence, `list` returns headers, and writes return the affected milestone summary (see [configuration](configuration.md)). Creation takes a title, optional spec reference, reason and milestones with stable `id`, `title`, `goal`, `acceptance` and `dependsOn`. Updates require the latest `expectedRevision` and a reason; concurrent edits fail rather than overwrite progress.

Milestone states are `planned`, `in_progress`, `implemented`, `verified`, `unstable` and `blocked`. Linked launches and outcomes update progress automatically, so completion needs no second status call. The latest attempt determines each linked run's outcome, not a permanent failure from an older attempt; earlier attempts and evidence remain inspectable. A successful workflow without complete verification is implemented, displayed as **awaiting verification**. Outstanding explicit check failures remain unstable until resolved or retired.

Roadmap checks come only from the explicit final top-level `roadmapVerification` envelope or manual verification-failure evidence. Command receipts scraped from agent output do not affect roadmap checks. A later passing receipt resolves the identical command after trimming surrounding whitespace only; internal whitespace and quoted arguments remain distinct. Conflicting receipts in one envelope retain failure. Passing `retires:[{command,reason}]` explicitly retires obsolete failing commands without erasing history; it must not hide still-applicable failures. Prose, generic success, partial acceptance and old receipts alone cannot verify. Automatic and manual verified updates require fresh exact acceptance coverage, actual integer zero-exit receipts and no unsafe latest linked attempt. Manual `milestone-update` still accepts `status:"verified"` with fresh `verification_passed` evidence.

### Structured workflow completion

Pass the bound milestone's exact acceptance criteria into workflow args. Return one final top-level object, not prose or a nested agent result. The envelope requires `summary`, `acceptance` and `checks`. Optional `roadmapId`, `milestoneId`, `scopeKey`, `branch` and `commit` must match the binding, current scope and workspace when supplied; they need not be repeated just to verify:

```js
return { roadmapVerification: {
  summary: "Checkout rejects empty carts; API checks passed",
  acceptance: ["Checkout rejects an empty cart"],
  checks: [{ command: "bun test test/checkout-api.test.ts", exitCode: 0 }],
  retires: [{ command: "bun test test/legacy-checkout.test.ts",
    reason: "Legacy suite replaced by the checkout API acceptance suite" }]
} };
```

`acceptance` items are the exact criteria strings. An item shaped `{criterion, passed:true}` (or `{text}`) counts as its criterion text; `passed:false` rejects the envelope. Check receipts keep only `command` and `exitCode`; extra fields such as `outputExcerpt` are dropped. The same normalization applies to manual `milestone-update` evidence. Shape errors name the field and the expected format, for example `ROADMAP_VERIFICATION_SHAPE: roadmapVerification.acceptance[0] must be a string; got number`.

When a bound run's envelope cannot be recorded, its completion text starts with a **Roadmap verification rejected** section that names the milestone and the cause: a shape error, missing or extra acceptance criteria, nonzero check exit codes, or a later rejection such as a dirty workspace or stale scope. Rejections found after the text was prepared are recorded together with the notice, and every delivery attempt repairs a missing cause first. A distinct later cause is added to an existing notice as an additional cause. Text that was already sent is never changed.

`retires` is optional and belongs to passing verification evidence. Every outstanding command must otherwise have a passing identical-command receipt. The durable launch `RoadmapBound` event captures scope, so scope changes since launch reject completion even with no `scopeKey`; supplying a new key cannot bypass that guard. Scope covers spec reference, milestone title/goal/acceptance/dependencies and recorded branch/commit, not status/evidence revisions.

The newest linked physical attempt must have succeeded. The runtime corroborates source against a clean, attached Git workspace HEAD and atomically saves passing evidence, source and verified status before delivery. Non-Git, dirty/detached, inaccessible or stale workspaces cannot auto-verify; manual evidence remains supported. A valid envelope with failing checks records `verification_failed` evidence and marks the milestone `unstable`, plus a `RoadmapCompletionRejected` event with reason `ROADMAP_COMPLETION_FAILED_CHECKS`. Invalid envelopes record a bounded `RoadmapCompletionRejected` reason without crashing delivery or turning green. Reconciliation/restart does not duplicate processed evidence or reapply it after later failures or scope changes; a later attempt may supply fresh evidence. Changing scope or recorded branch/commit reopens verification without deleting history. Validation establishes structure and freshness, not that an agent truthfully executed a command.

When the session has a selected roadmap, a launch without roadmap inputs still runs untracked, and its reply says "Not tracked on roadmap" and names `milestoneId` and `link-run`. Completion checkpoints add a **Roadmap awaiting verification** section listing up to 12 selected-roadmap milestones that are implemented but not verified, including the delivering run's own milestone when it succeeded without a `roadmapVerification` envelope. Nothing is bound or verified automatically; the lead verifies with an envelope or `milestone-update`. Automatic verification checks the run workspace, so a run whose code lives in a nested repository or linked worktree should name it as `workspace`.

The sidebar shows verified milestones out of the total, unresolved states, current work and last update time. Expand it for milestones and open a milestone for criteria, evidence, linked workflow IDs and history. A failed refresh retains the previous view with a stale warning. Counts describe milestone outcomes, not percentages of effort or estimated completion dates. Set `roadmaps:false` to disable tracking and display without deleting existing records.
