# Proportionate code

Agent-built features grow far past what their spec needs. Every extra guard looks careful and every missing one looks like a gap, so implementers, reviewers and fixers all add code and nobody removes it. Read this before you plan, launch, review or repair any feature work, and quote the brief below to every implementer, reviewer and fixer.

What it prevents, from a real run: a 428-line product spec for a self-serve cancellation flow became about 12,000 lines of application code and 33,000 lines of tests. That is about 3.5 times all of the codebase's existing billing services combined. Most of it was crash-recovery machinery nobody asked for: operation journals, leases, write intents, provenance re-checks and reconciliation workers around every payment-provider call. The spec's only requirement on the topic was one line: retries must not double-apply. It came from four habits:

- An implementation contract derived from the spec decided the machinery. Later audits graded the code against that contract, which approved it.
- An external review tool was a hard gate. Every finding about a rare race was fixed with more code, and each fix invited the next finding.
- Migrations shipped first, so the machinery's columns were already in production before anyone questioned them.
- The first simplification attempt kept the schema and the review gate, so it could only trim about a fifth.

## Engineering brief, before any code

For non-routine catalog or custom work, first run a read-only plan. Ask for the base commit, smallest working path, reuse and additions with reasons, deliberate exclusions and what happens instead, acceptance with spec references, disjoint file ownership and a size estimate. Derived tickets are suggestions. Approve or trim the proposal, then pass it in the build run's args and the shared brief before any code is written. For routine work, skip the plan run and pass a short charter with ownership and checks.

- **House style.** Name two or three existing modules the feature should look like, and the codebase's existing answer for each recurring concern. Example: "retries use a provider idempotency key plus a unique index, as `ChargeService` does". New code follows those patterns. A new pattern needs a stated reason in the brief.
- **Accepted limits.** List the failures that are deliberately not handled in code, and what happens instead: the user sees the normal error, support fixes it by hand, last write wins. Accepted limits give agents permission not to build something. Without the list, every reviewer finding becomes a requirement.
- **Size estimate.** Estimate added application, test and generated lines separately, using similar code as a guide. Compare the size receipt with the estimate at completion. Investigate overruns and new persistence or coordination; line counts are neither a quality score nor a gate.
- **Sources of truth.** The product spec and the lead-approved plan govern scope. Agent-written proposals and review findings are not binding. Give writers, reviewers, skeptics and fixers the current brief and exact acceptance.

## Red flags

Stop and reassess when you see any of these. Do not patch on top:

- A new module is several times larger than its closest existing equivalent.
- A layer does what the codebase already does a simpler way, for example a recovery or state-machine layer where existing code uses idempotency keys and unique constraints.
- Defensive vocabulary keeps growing: journal, lease, intent, provenance, reconcile, acknowledgement, receipt, preflight, fence.
- Review-fix commits outnumber feature commits, or one fix keeps triggering the next finding.
- Tests are more than about twice the code, or test crash windows, thread interleavings or a provider failing partway through a sequence.
- Schema columns exist only to support recovery machinery.

When one appears, write down the simpler design and the accepted limits it relies on, then rebuild the area to that design. Do not keep adding guards.

## Review and repair

- Repair automatically only with verified evidence of an approved requirement or acceptance violation, or concrete harm the plan clearly forbids, when the smallest fix fits the approved design and the owner's files. Severity alone does not authorize a repair.
- Refuted, unassigned or unverified findings never dispatch repairs. Report unverified findings as unresolved. For other confirmed findings and open choices, build only the simplest approved version and return `decisionsNeeded: [{summary, evidence, recommend, blocks}]` through normal completion. Use an exact file:line or check receipt plus the concrete outcome; recommend `fix`, `decline` or `replan`, and use a boolean `blocks`.
- The lead records what to fix or decline and why. A broader fix needs a revised brief first. Prefer existing safeguards or a recorded limit over a new lock, journal or recovery protocol the plan does not require.

## Cutting pass

Before each milestone is verified, one writer compares the diff with the spec and the brief and deletes:

- options, layers, helpers and abstractions nobody asked for;
- guards for accepted limits;
- tests of removed machinery (delete them, never rewrite their stubs).

Keep the suite green. Report measured added application, test and generated lines against the estimate. Explain overruns without treating them as failures.

## Whole-branch cutting pass

A milestone's cutting pass sees only that milestone's diff. It misses code an earlier milestone needed and a later plan change made obsolete, tests duplicated across milestones, and unrelated fixes picked up along the way.

- When the plan changes materially (a requirement dropped or replaced, or a design replaced), rewrite the brief: what stays, what is superseded and must go, and the current accepted limits. Give the new brief to every later writer, reviewer and fixer, and stop workflows that serve the old design. The new brief governs even while superseded code remains, until the whole-branch cut removes it.
- Before you hand off a branch that has several milestones or a material plan change, run the cutting pass once over the whole branch diff from its base against the current brief. It replaces the last milestone's cut. Besides the items above, it deletes code, tests and unshipped schema for superseded work, and tests that repeat other tests. It moves unrelated fixes to their own branch and removes one-off scripts. Then rerun the full checks and the last milestone's acceptance checks on the final commit and record the milestone's verification against that commit.
- Skip it for one milestone with an unchanged plan: that milestone's cut already covered the whole branch.

## Simplifying existing work

When the user says the code is overcomplicated, agree on the target design first and then rebuild to it. Trimming the current design keeps its assumptions.

- Unmerged code, and recently added tables or columns nothing on the default branch reads yet, are open to change. Ask before you treat the schema as fixed.
- Stop running repair or review workflows that serve the old design; wasted work is acceptable.
- Measure lines against the default branch, and compare with existing modules of the same kind.
