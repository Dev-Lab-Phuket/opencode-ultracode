# Workflow pattern language

Adapted from hesreallyhim/ultracode-workflows (MIT, Copyright 2026 Really Him); license: ../../../workflows/catalog/LICENSE. Read the nearest shipped scripts before inventing a topology.

| Pattern | Invariant and example |
|---|---|
| Pipeline by default | Each item advances independently; use opts.phase, not racing global phase(). docs-drift-audit. |
| Concurrent by default | Agents run 15–30 minutes each, so a chain of them waiting on one another takes a day. Every set of independent work runs at the same time: units with disjoint files through parallel() or pipeline() (feature-factory groups tickets into disjoint modules for this), review angles as one concurrent fan-out instead of repeated passes, and re-reviews of only the changed files. A loop that awaits agent() per item needs a reason: put `// sequential: <reason>` above it (shared files, each step consumes the previous result). Launches warn about loops without one. Across milestones: one run per milestone, never several milestones in one script; launch every ready independent milestone as its own run in its own worktree. |
| Barrier by argument | Defend every parallel barrier in a comment: global dedupe, ranking, full-field judging or a genuine join. deep-code-review. |
| Loop-until-dry | Dedup against seen (including refuted), rotate lenses; stop after consecutive empty rounds, cap or budget. Return dry and stopReason. bug-hunt. |
| Waves with early abort | Unanimously blocked wave means bad instructions; abort and return unprocessed waves. api-migration. |
| Bounded fix loops with honest exits | Verify → cluster by root cause → parallel scoped fixers → re-verify remaining regressions, at most N rounds inside the workflow (dependency-upgrade caps at 3); pass exact commands, exit codes and bounded output. Return unstable and surviving failures, never fake green. dependency-upgrade. |
| Adversarial verification | Independent refutation: single skeptic, severity-scaled panel, 2-of-3 majority, or fresh-eyes re-verification after producer self-checks. |
| Asymmetric-risk bias | Default refuted for speculative findings, but keep for deletion: false deletion costs more than retained dead code. dead-code-sweep. |
| Falsification assignment | One dedicated falsifier per hypothesis with checkable predictions; avoid a single favorite-picker. incident-investigation. |
| Evidence before hypothesis | Story-free collectors pool facts first; empirical failures before diagnosis. incident-investigation, flaky-test-hunt. |
| Bidirectional fact-check | Claim → source prevents invention; source → claim prevents omission. release-notes, prd-decompose. |
| Structural confidence | Compute from outcome shape: one survivor with rivals falsified = high, multiple = split with discriminating evidence, zero = none; primary sources and critic residue matter, not self-ratings. |
| Charters and anti-charters (Charters with anti-charters) | Give each specialist a precise territory and exclusions owned by siblings; prevent decorative fan-out. |
| Multi-modal sweep | Independent methods (static, dynamic, history, consumers) find different failure classes; not synonyms of one prompt. dead-code-sweep. |
| Forced diversity via identities | Assign incompatible philosophies as identities, not hedged balance, or rotate round-indexed lenses deterministically. design-tournament. |
| Judge panels | Independent judges score all anonymized candidates against a fixed rubric; tally mechanically, surface dissent and graft useful minority ideas. design-tournament. |
| Manifest sharding | Inventory explicit refs, partition disjointly, prove coverage arithmetically and return unread refs. feedback-synthesis. |
| Calibrate-then-shard | Fix shared taxonomy on a sample before sharded classification; retain other/emergent buckets. feedback-synthesis. |
| Recon-then-sweep | Cheap scope map makes specialists concrete and avoids repeated discovery. security-audit. |
| Leads-then-reads | Cheap discovery → dedupe/rank → top-N expensive reads; primary evidence first, remainder explicit. research-synthesis. |
| No silent caps | Log dropped work AND return it; top-N is not completeness. |
| Budget-aware scaling | Guard budget.total first, then remaining(); absent target means Infinity. Scale widths and stop launches honestly. |
| Judgment in agents, mechanics in code | Code counts, slices, ranks, votes and dedupes natural keys; semantic identity needs an agent. |
| Effort tiering | Low for inventory/tagging/mechanics, high for skeptics/judges/diagnosis; otherwise inherit. Avoid model overrides. When output looks shallow, raise effort before adding prompt rules; emphatic wording (capitals, "IMPORTANT") is an uncalibrated effort signal that adds cost. |
| Lead-owned judgment | Tier models may be weaker than the lead. Agents return evidence, candidate fixes and open questions in structured fields; the lead decides scope, deferrals, accepted limits and whether evidence is enough at each checkpoint. Keep agent tasks narrow, with exact paths, commands and acceptance, instead of asking an agent to judge a whole plan. |
| Problem reports | Agents cannot ask questions. They report broken setup, credentials, tools or contradictory instructions with `report_problem`; the completion lists the reports. Fix the cause before a retry, because rerunning against the same broken environment repeats the failure. |
| Prompt specialists vs. model tiers | Portable prompt charters define behavior; the four tiers select models and user permission restrictions. |
| Worktree isolation: the decision rule | Only for inherently overlapping concurrent writers; disjoint sharding beats merge machinery. |
| Destructive-action funnel | apply/fix false by default; opt-in deletion through one sequential writer, then global build/tests. |
| Completeness critic + bounded repair | Fresh eyes emit executable gap repairs, not scores; repair top-K once, return remainder. |
| The conductor | workflow(name, args) composes structured leaf returns, one level only; guard null and trust already verified findings. feature-factory. |
| Session-level chaining | Run roadmap-plan once; full checks on the base commit once establish a recorded baseline (SHA, commands, failures), reused unless the base changes. Branch by dependsOn: from the dependency's branch, the base, or a local no-ff merge of several verified dependency branches; independent chains run as parallel tracks in linked worktrees via `workspace` (2-3 by default). Run unmodified feature-factory, judge regressions plus milestone acceptance, commit locally; never push. Pre-existing failures go in commit/report, never block or consume retries. Carry downstream notes and the baseline in brief files (see Brief files, lean prompts), not in every prompt. |
| The checkpoint pattern | Return decisions, contested evidence, assumptions and failing check receipts `{command,exitCode,outputExcerpt}` in final JSON; plugin journals evidence for inspect/digests. The lead has no fixed retry count: relaunch targeted fix workflows while each makes progress; once one stops making progress preserve an unstable checkpoint and repair the earliest unresolved prerequisite; dependent milestones remain gated. Independent verified-ready tracks may continue unless verification-first is active. Never weaken dependencies or reclassify plan regressions as baseline failures to make progress. Ask for credentials, unauthorized external/irreversible effects or irreconcilable spec contradictions; ordinary fixes remain autonomous. |
| Proportionate repair | Fix critical/high findings that have a concrete, plausible trigger; for medium/low prefer safe refusal, an existing stronger downstream check or a documented known limit, returned as deferred. A fix that adds a protocol, locking or multiplied I/O first needs a simpler boundary invariant. Spec constraints and accepted limits outrank reviewer findings: a finding the spec accepts is deferred, not fixed. Follow the codebase's existing patterns (for example idempotency keys plus a unique constraint where the codebase does that), never operation journals, leases or reconciliation jobs a spec did not ask for. Rewrite a contradicted brief from current code instead of appending corrections; planned removals don't count. |
| Cutting pass | Review and fix loops only add code (see [proportionate code](proportionate-code.md) for the brief, red flags and review rules). Before a milestone is verified, one writer compares the diff with the spec and deletes what neither the spec nor its acceptance tests need (unrequested options, layers, duplicate helpers, guards for cases the spec accepts), keeps the suite green, and reports added code and test lines against the spec's size budget. Exceeding the budget is reported, not silently accepted. Branches with several milestones or a plan change get one whole-branch cut before handoff. |
| Brief files, lean prompts | Every agent re-reads its whole prompt on every turn, so pasted context costs tokens many times over. Before launch, write context shared by several agents (spec excerpts, contract, baseline, validation receipts, shell/tool rules, unit lists, earlier milestone notes) to one brief file per run or milestone, e.g. `.opencode/briefs/<slug>.md`, and reference it by path with the sections to read. The prompt keeps the task, charter, upstream JSON this agent needs and acceptance; pass notes from earlier milestones as a short summary plus file paths, never the full history. Keep prompts under about 20,000 characters; completion reports list agents above the threshold. |
| Generated children | Agent writes/reviews a bespoke script, then workflow({scriptPath}); still one nesting level, null-safe and harder to audit. |

## Shape decision guide

| Task | Shape | Reference |
|---|---|---|
| Review bounded artifact | Charter fan-out → adversarial verify | deep-code-review, security-audit |
| Find all X, unknown population | Loop-until-dry + rotating lenses | bug-hunt |
| Transform many sites | Discover → disjoint shards → global verify | api-migration |
| Understand something big | Survey → deep-read → synthesis → critic | codebase-atlas |
| Decide approaches | Forced diversity → judges → graft synthesis | design-tournament |
| Explain failure | Evidence → hypotheses → falsifiers | incident-investigation |
| Digest large corpus | Manifest → calibration → taggers → code aggregation | feedback-synthesis |
| Research question | Multi-modal leads → ranked reads → cited synthesis → critic | research-synthesis |
