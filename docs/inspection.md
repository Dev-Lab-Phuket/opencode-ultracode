# Inspection

The project sidebar shows phases, agents, bounded tool activity, results, usage and errors, with pause/resume/stop controls.

Use `ultracode_control` with `runs`, `status` or `inspect` and full IDs. Listing is project-wide; inspection and mutation require the origin session family. Hidden reasoning is never exposed.

`NATIVE_INPUT_HISTORY_UNAVAILABLE` means Ultracode could not verify an agent’s inputs after compaction. The attempt’s result was not accepted, including when a restart erased the in-memory observation needed to verify it. See [compacted agent history](recovery.md#compacted-agent-history).

