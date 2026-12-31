# Persistent roadmap checkpoints

For multi-milestone specifications, run roadmap-plan once and record stable milestone IDs, goals, exact acceptance criteria and dependencies before execution. Dependencies decide which milestones can run as [parallel tracks](#parallel-tracks). Never infer the active spec from titles or the latest roadmap. Roadmaps describe outcomes, not a second execution engine; when tracking is disabled, continue ordinary workflows.

## Plan and bind at launch

Keep read-only plan runs unbound (no `roadmapPlan`, `roadmapId` or `milestoneId`), even when a roadmap is selected. After the lead approves or trims the plan, the first writing run can create, bind and select the roadmap atomically:

```js
ultracode_run({
  workflow: "feature-factory", args: {stage: "build", approvedPlan},
  roadmapPlan: {
    title: "Checkout redesign", specRef: "docs/checkout-spec.md",
    milestones: [
      { id: "api", title: "Checkout API", goal: "Implement checkout",
        acceptance: ["Checkout rejects an empty cart"], dependsOn: [] },
      { id: "ui", title: "Checkout UI", goal: "Expose checkout",
        acceptance: ["Checkout displays API errors"], dependsOn: ["api"] }
    ],
    reason: "Approved specification"
  },
  milestoneId: "api"
});
```

`roadmapPlan` takes `title`, optional `specRef`, `milestones:[{id,title,goal,acceptance,dependsOn}]` and optional `reason`, and requires `milestoneId`. Later launches use `milestoneId` alone to bind the current session selection. Explicit `roadmapId` plus `milestoneId` binds that roadmap and selects it only when the session has no selection; it never replaces an existing selection. Retries retain the original stable run binding. No roadmap inputs means no roadmap binding, even when a roadmap is selected. There is no automatic per-run roadmap creation. All plans use the normal roadmap limits.

Use `ultracode_control` with `action:"roadmap"` and `input.operation` `list`, `get`, `create`, `select`, `update`, `milestone-update`, `link-run` or `history` for explicit maintenance. Updates require the latest `expectedRevision` and a reason; reconcile conflicts instead of overwriting. Responses are compact to save context. `get` returns per-milestone summaries: status, readiness and blockers, branch/commit, latest outcome and verification, and current failures, but no goals, acceptance criteria or evidence. Call `get` with `milestoneId` before you need a milestone's goal, acceptance or full evidence; it pages evidence with `before`/`limit`. `list` returns roadmap headers only. Writes return the new revision and the affected milestone's summary. Page revision history with `history` (`before`, `limit`). Evidence counts against each roadmap's 1 MiB `storage` limit: manual summaries must be under 1024 characters, so reference run IDs, commits and files instead of pasting logs or repeating earlier evidence. Checkpoints warn above 75% of that limit. Launch replies name the roadmap title and milestone in a human-readable sentence, not a metadata object. Use `get` to read the current acceptance criteria and revision when needed.

## Keep milestones proportionate

Use the [engineering brief](proportionate-code.md) as the contract. If migrations ship first, review the schema against the brief before the migration ships: every column must serve code the spec needs. Bind any cutting-pass writer to the same `milestoneId`.

## Keep the roadmap in sync

- **Bind milestone work, not planning.** Pass `milestoneId` on build, repair, review and final verification runs. Unbound planning or probes are not recorded; a selected roadmap's launch reply says "Not tracked on roadmap". Use `link-run` for milestone work accidentally launched unbound, not for plan-only runs.
- **Verify only final acceptance.** A successful build alone marks a milestone implemented, not verified; a plan run does neither. When work is done and the final candidate passes acceptance, return top-level `roadmapVerification` with that evidence. Automatic verification needs the run workspace to be the clean, attached Git checkout that holds the milestone commit, so pass the code repository or worktree as `workspace` when it differs from the session directory. When that cannot apply (dirty root checkout, nested repository, multiple repositories), record the verification yourself with `milestone-update` and `verification_passed` evidence carrying the acceptance and zero-exit check receipts.
- **Only `dependsOn` gates a milestone.** A milestone may start once its transitive `dependsOn` prerequisites are verified (and any verification-first targets are met). Milestone order, sibling tracks and unrelated unresolved milestones never block it, so give each milestone only its real prerequisites and leave independent tracks without edges between them. Verification is acceptance plus passing check receipts, not review outcomes: a review finding you disputed or deferred is not a failing check, so record it in the verification summary rather than leaving the milestone unresolved. Only failing check commands keep a milestone unstable. Never skip a roadmap or launch unbound because you expect review gates or parallel tracks to block progress.
- **Close prerequisites before advancing.** Read implemented, unstable and blocked milestones, not just successful runs. Recording why an item is open is not permission to continue its dependents. Repair and verify its exact source candidate first. Never delete dependency edges, downgrade the gate or launch milestone work unbound to evade a rejection.

## Durable progression policy

Roadmap creation, `roadmapPlan`, and `update.patch.progression` accept `{dependencyPolicy:"verified",verifyExistingFirst:[],repairTargets:[]}`. Defaults require verified transitive prerequisites; there is no unchecked mode. The policy is saved with revision history, so restart and retries cannot forget it.

When the user says **verify existing work first**, read the roadmap and persist the IDs of existing unresolved work before launching anything else:

```js
ultracode_control({action:"roadmap",input:{
  operation:"update",roadmapId,expectedRevision,
  reason:"User requested verification of existing work before new implementation",
  patch:{progression:{verifyExistingFirst:["a1","a2"],repairTargets:[]}}
}});
```

Choose actual existing-work targets, not every untouched planned item. Pending targets block new implementation across the roadmap, including independent tracks. Verifying only some targets does not release the constraint. Unresolved targets cannot be removed to evade it; scope changes do not count as verification.

`ultracode_run` defaults to `roadmapIntent:"implementation"`. For existing verification work use `roadmapIntent:"verification"`; for a prerequisite fix use `"repair"`, always bound to the milestone being repaired, never its downstream consumer. Recovery requires an unresolved prerequisite, verification-first target or explicitly designated `repairTargets` entry; the service additionally limits unrelated recovery during verification-first. An explicit repair target is for a real corrective task with a recorded reason, not blanket permission to advance. Retries preserve intent; create a new appropriately bound recovery run when changing purpose. These declarations constrain admission, not the filesystem or semantic contents of arbitrary scripts.

Reworking an already verified milestone is rejected before launch with `ROADMAP_IMPLEMENTATION_TARGET_VERIFIED`; explicitly reopen it with a reason, then launch appropriately scoped repair or verification. An implementation rejection names `ROADMAP_DEPENDENCIES_UNVERIFIED` or `ROADMAP_VERIFY_EXISTING_FIRST` blockers. Repair the named prerequisite and supply honest evidence; never remove binding to retry as an untracked run. At queued/recovered dispatch, a newly blocked run pauses recoverably rather than losing completed work; already-started effects are reconciled before pausing. Historical `link-run` remains available for recording evidence, not authorizing new downstream work.

## Report final verification

Linked launches and outcomes update progress automatically; do not add a second status call as completion bookkeeping. The latest attempt determines the run outcome, while all earlier attempts and evidence remain inspectable. A successful workflow without complete verification is implemented/awaiting verification; outstanding explicit check failures remain unstable. Agent-output command scraping does not affect roadmap checks: only the workflow's explicit final top-level `roadmapVerification` or manual verification-failure evidence adds failures. Never fabricate checks.

Return a final object with one `roadmapVerification` for the bound milestone, not prose or a nested agent result. Required fields are `summary`, `acceptance` and `checks`; `roadmapId`, `milestoneId`, `scopeKey`, `branch` and `commit` are optional, but must match the binding, current scope and workspace when supplied:

```js
return { roadmapVerification: {
  summary: "Checkout rejects empty carts; API checks passed",
  acceptance: ["Checkout rejects an empty cart"],
  checks: [{ command: "bun test test/checkout-api.test.ts", exitCode: 0 }],
  retires: [{ command: "bun test test/legacy-checkout.test.ts",
    reason: "Legacy suite replaced by the checkout API acceptance suite" }]
} };
```

`acceptance` lists the milestone's exact criteria text. `{criterion, passed:true}` objects are accepted as their `criterion`; any `passed:false` item rejects. Checks keep only `command` and `exitCode`, so extra fields such as `outputExcerpt` are dropped. When a receipt cannot be recorded, the completion starts with **Roadmap verification rejected** and names the field or cause. Fix that cause and verify again on the same roadmap; never create a new roadmap to get around a rejection.

`retires:[{command,reason}]` is optional passing-verification evidence that explicitly retires obsolete failing commands without deleting history. Do not retire a still-applicable failure to claim success. Otherwise each outstanding identical command needs a later integer zero-exit receipt. Command identity trims surrounding whitespace only; internal whitespace and quoted arguments remain distinct. Conflicting receipts in one envelope retain failure. Different commands, prose, partial coverage and generic success cannot verify.

The launch's durable `RoadmapBound` event captures scope. Completion rejects scope changes since launch even if the envelope omits `scopeKey`; supplying a new key cannot bypass this check. Scope covers spec reference, milestone title/goal/acceptance/dependencies and recorded branch/commit, not status/evidence revisions. Pass exact current acceptance into workflow args and cover every criterion with actual checks. The newest linked attempt must have succeeded, and the runtime corroborates source against a clean, attached Git workspace HEAD. Non-Git, dirty/detached or unavailable workspaces cannot auto-verify.

Complete, fresh acceptance and passing receipts use the same conservative gate as manual verified updates. Passing evidence, source and verified status are saved atomically before delivery. A valid envelope with failing checks records `verification_failed` evidence and marks the milestone `unstable`, plus a `RoadmapCompletionRejected` event with reason `ROADMAP_COMPLETION_FAILED_CHECKS`. Invalid envelopes record a bounded `RoadmapCompletionRejected` reason without blocking delivery; reconciliation does not duplicate evidence or replay processed receipts. A later attempt can supply fresh verification. Receipt validation cannot prove an agent truthfully executed a command. Manual `milestone-update` verification remains supported.

Record additions, splits, deferrals and reopened milestones with reasons before proceeding; never silently drop unfinished work. Scope or recorded branch/commit changes reopen verification without deleting history. After restart reconcile linked execution and workspace evidence. Report verified counts and unresolved failures, not invented percentages or completion dates.

## Parallel tracks

Derive execution order from the recorded `dependsOn` edges, not from milestone order or a plan's preference for one sequential stack. Check each milestone's real dependencies in the code before relying on them; if a hidden dependency appears, record it with a roadmap `update` and a reason before launching.

- **Start point.** A milestone with no dependencies starts from the base branch. A milestone with one dependency starts from that dependency's verified branch/commit. A milestone with several dependencies waits until every dependency and ancestor is verified, then starts from a local merge of their verified branches: `git merge --no-ff` of each dependency branch onto a new branch made from the first. Never rebase or squash committed milestone work; the merge keeps verified commits unchanged. Resolve conflicts on the merge branch and record them in the milestone report.
- **Tracks.** Each independent chain runs in its own linked worktree created from its start point (`git worktree add -b <branch> <path> <start>`), prepared as described below, and every launch for it passes that path as `ultracode_run` `workspace`. Runs then edit, display and auto-verify against that worktree's branch and HEAD. A retry keeps its original workspace. The current checkout can host one track.
- **Concurrency.** Run 2-3 tracks at once by default. Use fewer when checks share a scarce resource (a local cluster, database, device or port range), since parallel runs there cause flaky failures rather than speed. Each completion arrives separately; start the next ready milestone only after its dependencies and ancestors are verified and any verification-first constraint is satisfied.
- **Unstable dependencies.** An unstable commit is a recovery checkpoint, not an acceptable dependency. Fix and verify the prerequisite; never carry a regression introduced by this plan into a downstream baseline to unblock progress. Work that fixes a prerequisite belongs to that prerequisite's milestone, even when the repair touches another branch. Preserve unresolved evidence until the correction is integrated and verified on the actual candidate.
- **Sequential work.** Keep milestones in one track when they edit the same files heavily or when the user requires serial work.

## Incremental delivery

A verified milestone is not automatically safe to deploy: its prerequisite closure, source identity and deployment constraints must also be satisfied. Report the exact candidate branch and commit, unresolved ancestors, acceptance receipts and any integration or operational checks still needed. A correction on a separate repair branch does not verify the original candidate until integrated and checked there. Keep schema-before-code ordering explicit. Never mark an original commit verified using evidence that belongs to a later, different commit.

Deliver bounded, independently reviewable milestone branches so the user can merge and deploy completed slices without waiting for the entire specification. User authorization for merging or deployment remains separate from verification. Do not automatically push, merge into the default branch or deploy.

## Pull requests

Milestones size work for building and verification; they are not a pull-request plan. When the user asks for pull requests, open the fewest that the deploy order needs. Each one is a merge and deploy the user has to run, and every extra PR in a stack is another rebase and conflict to resolve.

- **Group by deploy step, not by milestone.** A step is a set of changes that must merge and deploy before the next one can: schema migrations before the code that uses them, a backend API before the client that calls it, a client before the server enforcement that assumes it. Open one PR per repository per step, and follow repository rules such as migrations in their own PR.
- **Combine milestones within a step.** Consecutive milestones on one chain already stack, so the PR head is the step's last milestone branch and its commits keep milestone boundaries. Milestones from parallel tracks in the same step join on a local `git merge --no-ff` branch; never squash or rebase verified work.
- **Split further only for a stated reason**, such as a repository size limit, separate code owners, or a user request. A milestone count is not a reason.
- **Report the plan with the PRs:** each PR, the milestones it contains, its deploy order and why it is separate from its neighbours.

## Worktree preparation

Use repository-root `.worktreeinclude` with `.gitignore` syntax. Copy matching gitignored setup only, preserving relative paths and modes; never overwrite existing files or follow escaping symlinks. For leading `**/` inside wholly ignored directories, the directory must match or contain the first name after `**/`; otherwise name it explicitly. Run documented setup before launch. Without an include file, copy only needed ignored setup from the main checkout and retry. Missing example configuration is not a user blocker; reuse local setup, never invent secrets.

## Worktree cleanup

Ultracode removes only the worktrees it creates for `isolation:"worktree"` agents. Worktrees you create stay on disk, often with gigabytes of build output, until you remove them.

- **When.** Remove a track's worktree as soon as its commits are in another branch that stays, such as the integration or pull-request branch, and no remaining milestone needs that worktree. Before the final roadmap report, run `git worktree list` and handle any you missed, including worktrees no workflow ran in.
- **Only remove your own.** Remove worktrees that you or an agent you launched created for this work. Leave the user's worktrees, other sessions' worktrees and any checkout in use. If you can't tell who created one, report it instead.
- **Check first.** All of these must hold:
  - No run using it is active, paused, awaiting approval or still to be retried; a retry needs its original workspace.
  - `git status --porcelain` in the worktree prints nothing.
  - `git merge-base --is-ancestor <track-branch> <kept-branch>` succeeds.
  - `git status --porcelain --ignored` lists only files you copied in unchanged or can rebuild. Removal deletes ignored files too.
- **How.** Stop processes you started there, then run `git worktree remove <path>` from another checkout, never `--force` or a manual folder delete. Keep the branch. If Git refuses, leave the worktree in place.
- **Report.** Name each worktree you leave behind, with its path and the reason.
