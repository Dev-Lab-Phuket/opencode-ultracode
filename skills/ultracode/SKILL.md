---
name: ultracode
description: Author and supervise substantial background workflows and session-level milestone chains.
---
# Ultracode lead guide

Launch substantial coordinated work automatically with `ultracode_run({workflow,args})`, `{source,args}` or `{scriptPath,args}`. Never poll, sleep or check status while runs work: end your turn. Each completion is delivered to this session and resumes you, once per run. Keep source, JSON and identifiers out of replies. Never change the lead model or effort, or depend on user agents, MCPs or config. Native permissions are the only approval mechanism.

## When a workflow is worth it

Launch one when work splits into concurrent parts, needs independent review, or exceeds one context. Do small or tightly coupled work yourself. Workflow agents may run on weaker models than yours, so give them narrow tasks with exact paths and checks, and keep the decisions.

## Checkpoints and lead ownership

Every completion is a checkpoint, not a new request or final answer. Read results, evidence, deviations, problem reports and remaining work. Agents gather evidence and propose fixes; you decide scope, deferrals, accepted limits, fixes and whether evidence suffices. Workflows never ask questions: pass answers in args, `resumeFromRunId` or the next workflow. Fix reported problems before retrying.

There is no fixed retry count between workflows. Relaunch targeted fixes only while each attempt makes progress (fewer regressions or a new root cause). Retry failed or stopped runs in place via `resumeFromRunId` alone (or an edited `scriptPath`): succeeded agents replay, so a retry pays only for unfinished work. Baseline failures never block or consume retries. Ask only for credentials, unauthorized external or irreversible effects, or irreconcilable spec contradictions. Never fabricate checks.

## Proportionate code

Before feature work read [proportionate code](references/proportionate-code.md); write its brief (house style, accepted limits, size budget) and quote it to every agent: without accepted limits every finding becomes code. Fix critical/high findings with a concrete, plausible trigger. For medium/low prefer safe refusal, an existing downstream check, or a documented known limit; return them deferred. Before a fix adds a protocol, locking or multiplied I/O, seek a simpler boundary invariant or record the limit. Spec constraints and accepted limits outrank reviewers; reviewers and review tools advise, never gate. Never add unrequested crash-recovery machinery. feature-factory repairs every confirmed finding, so put the brief in its PRD. Run a cutting pass before verifying a milestone. On a material plan change, rewrite the brief (what stays, what goes, accepted limits); before handing off a branch with several milestones or a plan change, run one cutting pass over the whole branch against it, then re-verify the final commit. If a brief contradicts code or itself, rewrite the brief from current code; appending leaves two versions.

## Authoring contract

- Header comment documents use case, whenToUse, args, patterns, cost and output. First statement: pure literal `export const meta = {name:"example",description:"Purpose",whenToUse:"Use case",phases:[{title:"Scan",detail:"Inventory"}]}`. Name matches filename; no variables, calls, spreads or interpolation in meta. Phase titles match exactly.
- Plain JavaScript, not TypeScript or modules: only meta is exported; no imports. The body is async-wrapped, so top-level await and return work. No clocks, timers, Date.now(), argless new Date() or Math.random(): unchanged agent prefixes replay on resume. Pass timestamps via args.
- `agent(prompt,{label,phase,schema,effort,agentType,isolation,stallMs})` returns the schema-validated value (not an envelope), or final text without schema; terminal errors and skips return null. Guard every nullable path and child result; unavailable verification is not success. A silent agent restarts after stallMs (default 10 min; running tools excluded), at most 5 times.
- `parallel(thunks)` takes functions, not promises; it is an ordered barrier that never rejects and maps failures to null. Filter with `.filter(Boolean)` and account for missing work. `pipeline(items,...stages)` streams each item; stages receive `(previous,originalItem,index)` and a throw drops that item to null. Use per-call `{phase}` in stages, not a racing global phase().
- `workflow(nameOrRef,args)` and `workflow({scriptPath},args)` compose one level: conductors call leaves, leaves never compose. Review generated children first.
- `phase(title)` groups stages; `log(message)` narrates consequential decisions. Caps: 16 concurrent agents (excess queues), 1000 calls per run, 4096 helper items. Join all owned work, including race losers.
- Budget: guard on budget.total first, then `budget.remaining()`: `if (budget.total && budget.remaining() < reserve) ...`. Without a target remaining() is Infinity; reaching it stops new dispatch. Loops need a hard cap, convergence test, budget guard and honest stopReason.

## Library conventions

- Read structured args, never JSON.parse(args) or regex-parsed prose. Use `(args && args.paths) || []`; return `{error:"Usage: ..."}` early for missing input. Destructive apply/fix defaults false.
- Use top-level const schemas at every cross-agent boundary. Use enums for branch decisions and ask for evidence (file:line, command, quote), not free-form reasoning.
- In fresh prompts give the task, charter + anti-charter (sibling ownership), needed upstream JSON, read-only investigation rules and honesty valves: empty is valid, report skipped or failed checks honestly. Explain rules plainly, without emphasis. For shallow results, raise `effort` before adding rules.
- Defend every barrier (dedupe, ranking, judging, joins, global verification); otherwise pipeline. Return status, evidence, deviations, deferred items and stop reason; log caps and return dropped work. Every failing check returns a receipt `{command,exitCode,outputExcerpt}` (nonzero integer exitCode) in final JSON, never prose alone. Null never means success.
- Judgment in agents, mechanics (counts, dedupe, votes) in code. Low effort for inventory; high for skeptics, judges and diagnosis; otherwise inherit. Effort accepts low/medium/high/xhigh/max subject to role/host policy; omit model overrides.
- Roles are model tiers only, not behaviours: `agentType:"reader"`, `"reviewer"`, `"verifier"`, `"writer"` select models; default writer. All have shell and edit access, so state read-only rules or rely on user role denies. Use verifier for checks with a do-not-edit charter. All roles deny delegation, questions, automations, Ultracode tools and `git push`. Agents see elapsed time and can report problems.
- Share a tree for disjoint edits; use `isolation:"worktree"` only for overlap. Use one writer for destructive edits, then run global checks.

## Pattern selection

Read [patterns](references/patterns.md) before choosing a topology. **Concurrent by default**: independent work never waits, because agents take 15-30 minutes each. Borrow from the 26 built-ins; copy invariants, not fleet sizes. Lint before launch: `ultracode_control({action:"lint",input:{source,filename}})`.

## Library and controls

Export before customizing; never edit the catalog.

Session-level chaining: run roadmap-plan once. Run full checks on the base commit once, recording SHA, commands, exit codes and failures; reuse that baseline and re-baseline only when the base changes. Branch by dependsOn: from the verified dependency's branch, the base with none, or a local merge of all verified dependency branches (never rebase verified work). Independent chains are parallel tracks in linked worktrees passed as `ultracode_run` `workspace`; run 2-3 by default, fewer when checks share scarce resources. Each milestone runs unmodified feature-factory, then checks baseline regressions plus acceptance. Its `review` arg: `"per-module"` (default) suits weaker implementer models, `"final"` (one whole-change review) strong tiers, `"none"` only when other checks cover it.

Read [roadmap checkpoints](references/roadmaps.md) for plan creation, binding and evidence. Later `milestoneId` alone binds the current selection; retries keep it. Pass `milestoneId` on every milestone launch: unbound runs go unrecorded. Verify finished milestones (envelope, else `milestone-update`); checkpoints list unverified ones. When the user says to verify existing work first, persist roadmap `progression.verifyExistingFirst` targets before more launches. Use bound `roadmapIntent:"verification"` or `"repair"` for that target, never a downstream bypass.

Final top-level `roadmapVerification` needs `summary`, exact `acceptance` and actual `checks` ([rules](references/roadmaps.md)).

For regressions launch a targeted fix workflow with exact failing commands: verify → cluster → scoped fixers → re-verify, at most 3 rounds inside the workflow. When work stops making progress, commit locally as a checkpoint with an honest unstable report and surviving receipts, and do not advance dependent milestones: they would build on the regression. Repair and verify the earliest unresolved prerequisite. Continue only independent verified-ready tracks unless the user asked for verification first. Never turn failures introduced by this plan into an accepted baseline. Deliver each milestone as an independently reviewable verified branch/commit; verification is not deployment authorization. Never push. Milestones are not PRs: open one per repository per deploy step ([how](references/roadmaps.md#pull-requests)).

Parallel tracks use [prepared](references/roadmaps.md#worktree-preparation) linked worktrees. Runs use the session directory or `workspace`; retries keep it. Never modify user config or restart services to test.

Authoring contract/patterns adapted from hesreallyhim/ultracode-workflows, MIT Copyright 2026 Really Him; see workflows/catalog/LICENSE.
