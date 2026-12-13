# Digests and Unit sessions — contract v1

Every automated Unit session has `metadata.workflow.unitId` equal to its durable attempt ID, replacing inherited `workflow` metadata. Attached Units retain `parentID`, including Units of a run in another linked worktree once its run session was moved there; isolated Units remain detached. Immutable identity checks cover `metadata.ultracode` independently.

## Files and front matter

Terminal runs write private deterministic Markdown to `<project-store>/digests/run-<stableRunId>.md`. The conductor is an ordinary run and uses the same format. Files are retained indefinitely and atomically replaced when changed. On reconnect, only missing files are regenerated; existing files are not re-rendered. Failures record `DigestWriteFailed` without delaying execution or delivery.

Front matter contains `ultracode: 1`, `id`, `kind: "run"`, `repo` (canonical repository root), `project`, `runId`, `state`, `branch`, `commit` (nullable) and ISO-8601 `updatedAt`.

Bodies contain bounded goal, provenance, state/timing, optional Git evidence, Unit outcomes, errors and decisions (summary below 10,000 characters). Timing uses journaled creation and settlement, except that the frozen success delivery ends at result finalization just before settlement. Duration is omitted when those times are unavailable or inconsistent. Every explicit failing-check receipt `{command,exitCode,outputExcerpt}` found recursively in workflow returns or agent final JSON is journaled as `VerificationFailed`, included as `verificationFailures` in inspect and the stored run result, and rendered in a dedicated failing-check section (summarized in completion deliveries, see below). Each excerpt is capped at 4,096 characters; this section is not dropped to fit the summary budget. JSON strings in final results are decoded; prose alone cannot supply reliable exit codes and must not replace receipts. Rendering calls no model; credential redaction excludes secrets from digest excerpts. Git evidence is optional, limited to 30 files and two-second commands.

## Durable completion delivery

Deliveries include a readable digest, a short checkpoint reminder and canonical JSON. A failed or stopped workflow or an unsuccessful agent also gets an in-place retry reminder; standing guidance lives in the Ultracode skill. To keep the lead's context small, a delivery lists only the latest failing receipt per command (at most 8, excerpts cut to 500 characters, with a count of omitted receipts) and shortens the returned JSON to `completionResultChars` (default 8,000) with a note pointing to `inspect`. Digest files and `inspect` keep every receipt and the full result. Agents that ran in the attempt with prompts above `promptWarningChars` (default 20,000) are named in a "Large agent prompts" section. They reach the lead as the run session's single completed subagent report; runs without a run session use a synthetic lead message instead. The `delivery_texts` table freezes exact text by delivery ID so retries remain byte-identical. Missing text is an error, not a legacy fallback. Canonical idempotency checks remain mandatory. Journal schema 6 rejects older stores with `SCHEMA_RESET_REQUIRED`; there is no migration.

`digests: false` disables files only, not completion digests.
