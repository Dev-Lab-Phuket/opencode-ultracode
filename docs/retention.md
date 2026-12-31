# Project-store retention

## Implemented: inspection expiry, family archives and Stage C reclamation

Reports are read-only. Confirmed apply and the shared-service scheduler expire inspection details and archive eligible workflow families. Apply reclaims proven obsolete artifact files and unchanged store-owned generated scripts after the archive transaction commits. Explicit idle-only compact runs in-place VACUUM; neither scheduling nor quota pressure ever triggers it. Native OpenCode history, workspaces and branches are never touched.

From a root/lead session in the same canonical project:

```js
ultracode_control({action:"retention",input:{operation:"report"}})
ultracode_control({action:"retention",input:{operation:"apply",confirm:true}})
// Explicit stable family IDs may also archive settled failed/stopped workflows.
ultracode_control({action:"retention",input:{operation:"apply",confirm:true,familyIds:["stable-run-id"]}})
```

`operation` defaults to `report`. `familyIds` selects 1–100 unique stable IDs, each 1–256 ASCII letters/digits/underscore/dot/hyphen; unknown IDs reject before mutation. Named reports use the same explicit classifier as named apply. Confirmation and native `permission.assert` for action `ultracode.maintenance`, resource `ultracode:project:maintenance`, are required for apply/compact. Owned children, nested sessions and foreign projects are denied. No maintenance RPC exists. Compact is independent of the scheduled policy off switch and requires the same authorization plus strict idle preflight: no active run, no unfinished run (including paused and awaiting approval), no undelivered result, and no reservation, call, attempt or uncertainty record that lacks a finished run. Unsettled and uncertain records of finished runs do not refuse, because VACUUM keeps every row.

Reports intentionally compute aggregate usage, but archive candidate classification is limited to the first 100 logical families (or the explicitly named families); eligibility is a sample, not a complete candidate count. `archive.coverage` exposes `scope` (`store` or `selected`), `examined`, `total`, `limit:100`, `complete`, `continuation` and `estimate` (`complete` or `lower-bound`). Eligible/skipped counts cover only the examined families; an incomplete zero is never an exact store-wide zero. Selected `familyIds` reports classify exactly all requested IDs within the 100-ID cap (unknown IDs reject). `inspection.coverage` describes the intentionally full physical-run inventory, including its resolved budget fences; categories and state counts are also intentionally full inventory. These expensive inventories remain manual/report-only, never part of each scheduler tick. `estimate.coverage` repeats both scopes, `complete` exposes archive sampling and `kind:lower-bound` marks incomplete coverage. `reclaimableLogicalBytes` uses the larger of the inspection/archive estimates rather than adding overlapping payloads; even complete coverage is an encoded-payload estimate, not exact filesystem savings. Reports contain row counts, encoded column bytes, archive/inspection eligibility and explicit safety skip reasons, references/reservations, bounded artifact-directory samples and SQLite allocated/free pages. Logical byte estimates exclude SQLite row/index overhead and are **not filesystem reclamation**. `archiveLogicalBytesFreed` measures actual before/after encoded payload bytes across the archived tables, delivery text and archive records. Artifact samples expose genuine current unreferenced candidate counts/bytes; they exclude references that a future archive could release and are not a whole-directory estimate. Shared references/reservations can overlap; directory and DB observations are not atomic.

## Policy

`retention` accepts `false` or an object; omitted fields use these defaults:

| Field | Unit | Default | Inclusive bounds |
| --- | --- | --- | --- |
| `inspectionDays` | days | 7 | 1–3650 |
| `successfulDays` | days | 30 | 1–3650 |
| `protectNewest` | stable workflows | 20 | 1–10000 |
| `intervalHours` | hours | 24 | 1–168 |
| `familyBatch` | physical inspection rows / archive families per batch | 25 | 1–100 |
| `artifactBatch` | directory entries per report / GC continuation | 100 | 1–1000 |
| `familyMembers` | physical revisions per family | 1000 | 1–10000 |
| `familyRows` | subrecords per family | 100000 | 1–1000000 |
| `familyBytes` | encoded column bytes per family | 67108864 (64 MiB) | 1–536870912 (512 MiB) |
| `familyArtifactBytes` | call outcome artifact bytes per family | 67108864 (64 MiB) | 1–536870912 (512 MiB) |

All values must be safe integers. Unknown fields, zero ages, null and true reject. `false` disables scheduling and apply mutations; reports and independently authorized explicit compact remain available. Shared plugin instances must agree on normalized policy (`RETENTION_POLICY_CONFLICT`).

One deferred, unref'd timer belongs to the shared ControlService. Durable independent inspection and archive cursors advance past protected rows, wrap at sweep completion and survive restart. While either cursor has backlog, subsequent ticks continue after **one second**, not another day; there is no busy loop. Scheduled ticks run beside live workflows on the shared server, so the inspection and archive phases each stop after about 100 ms, once at least one item is done, and the next tick continues from the cursor. A single large family, the artifact batch and the once-per-sweep saved-workflow source collection can take longer. Manual apply processes its whole batch. At completed sweep the normal interval applies. File and script continuations also bypass the interval gate, including when both SQL cursors are zero. Busy readers preserve continuation and retry after 30 seconds (including interval-gated ticks); repeated reads cannot postpone work for a full day, and no reader collision triggers a one-second spin. Errors back off to the normal interval, expose bounded codes and close artifact/script scans; direct ticks honor that deadline too. Closing the final service stops and awaits scheduling and closes process-local scans.

## Family eligibility and safety anchors

Maintenance uses an additive indexed family cursor table, backfilled once on store upgrade and maintained by run/revision triggers. Stable sequence cursors do not move when retries appear; the separate newest index protects recent retries using SQL LIMIT. `remaining` and `archiveRemaining` are bounded backlog indicators (0/1), not aggregate counts. Each cycle tracks completed SQL phases separately from zero cursors; file-only continuations do not rescan exhausted histories.

A family is protected with `FAMILY_TOO_LARGE` before parsing or pruning if it exceeds the resolved `familyMembers`, `familyRows`, `familyBytes` or `familyArtifactBytes` ceiling (defaults above). These are per-family maintenance ceilings, not workflow lifetime limits; oversized families retain every member and artifact atomically. Indexed row-length probes stop at the first exceeded budget; estimates exclude SQLite overhead and do not promise a wall-clock deadline. The supported path for a larger protected family is to raise the finite policy ceilings consistently across shared instances, review a selected-ID report, then use the existing confirmed, native-authorized apply. No lineage, pending-effect, delivery or other safety fence is bypassed. Higher limits increase synchronous event-loop work, memory and artifact IO; use only what the family needs. Candidate discovery, report, apply and physical-run inspection expiry all use the same resolved policy. Cheap already-archived, unsuccessful-latest and newest-protected denials do not scan payload budgets. Terminal summaries use the newest durable `ServiceBlocked` or `RunSettled` event (sequence order), bounded to 1,024 characters after shared export redaction; unrelated prose cannot replace a failure reason.

A family is every `proposal_revisions` row with the same stable `run_id`, ordered by revision; a run without revisions is standalone. All members archive in one owner-fenced synchronous transaction. Multiple retries are not a permanent exclusion.

- Automatic archival requires latest succeeded, accepted latest completion, no unsuccessful/unknown latest call outcomes, settlement age at least `successfulDays` for every member, and a family outside newest `protectNewest`.
- Explicit IDs bypass age/newest and successful-latest guards only. Failed/stopped terminal families may be explicitly archived. They never bypass lineage, delivery, effect, call evidence, reservations, provider continuation, isolation or roadmap safety.
- Every physical member must be terminal (`succeeded`, `failed`, `stopped`); pending/unknown calls and attempts, reservations and unaccepted deliveries protect the whole family. Calls are checked against checksum/size-validated durable artifact `ok` outcomes, not just raw `settled` state. Missing/unreadable/unknown outcome evidence protects; explicitly cancelled calls count as failed. Older failed outcomes in a successful retry family remain accurately failed in their own summaries.
- Parent or child dependencies conservatively skip `DEPENDENT_LINEAGE`; neither side is pruned. Uncertainty events remain conservative blockers even if later evidence might resolve them. Nonremoved worktree records protect. Pending provider continuations protect. Linked roadmap work must be verified; unresolved replay work stays live.
- `src/storage/archives.ts:classifyArchive` is the shared report/apply classifier. `src/supervisor/limit-waits.ts:pendingLimitWaits` defines pending continuations. `src/workspaces/agent-isolation.ts` defines removed versus retained worktrees. `src/control/service.ts:observeRoadmapDetails` and `src/roadmap/store.ts:complete` own roadmap completion; archival never substitutes raw run success for roadmap acceptance.
- `retention_runs` records terminal settlement once, from lifecycle events. Legacy terminal rows receive first-seen-now grace only in maintenance, never reports. Polling `view_times` and file mtimes are not age clocks.

## Archive representation and pruning

`run_archives` stores one versioned bounded summary per physical revision: unchanged identity digest, stable/physical IDs and revision order, source SHA-256, title, exact origin/workspace, state, actual agent success/failure counts, retry/restart counts, born/settled/archive times, delivery outcome, bounded error summary and roadmap binding references. `archivedAt` and `replayAvailable:false` are explicit. Full prompts, schema specs and outputs are not archive content.

The transaction writes summaries before deleting call specs, attempts/results, inspections, rejected calls, accepted delivery payload pointers/text, replay/CPU budgets and workflow approvals. It removes heavy events but preserves compact roadmap events. Minimal `runs` and all `proposal_revisions` remain; the snapshot is a **marked archive envelope**, not original executable source. Identity is never recomputed from that envelope. Roadmaps, evidence/history, observations, identifiers, worktree records and compact retention audit remain unchanged.

Obsolete owner references are released transactionally only after pointer-bearing rows and replay payloads are removed. Historical Stage B archives undergo the same idempotent release when their family cursor is visited, without re-archiving or appending duplicate audit. Registered ownership roots and pending pointers remain protected; see the root audit below. Compact archive/audit/ownership/proof metadata grows slowly and is not automatically deleted to meet a count cap.

`owned_sessions` independently retains minimal child IDs and physical run ownership. Store migration backfills both calls and superseded attempts; triggers retain new/replaced call and attempt sessions before pruning. `src/host/ownership.ts:installOwnershipBoundary`, action-family and native/library activation checks use this durable mapping. Restart cannot turn an archived child into a lead. Existing strict native metadata/identity hooks remain in force.

## Consumers and reader coordination

Status/inspect/snapshot/export retain truthful outcomes and explicitly disclose unavailable detail. Archived failed counts never become green because calls disappeared. Snapshot does not consult old completion/transcript caches for an archive. Source and retry reject `REPLAY_UNAVAILABLE` before source parsing; same-title auto-retry skips archives, so an explicit new source launch is fresh. Sidebar archives expose dismiss, never retry. Digest regeneration renders persisted compact archive content without deleted calls/events/artifacts; preexisting digest files remain valid until intentionally regenerated with this compact representation.

`Store.withRetentionRead<T>(() => Promise<T>)` is the store-local async lease; nested/concurrent readers remain allowed. Snapshot, inspect, inspection refresh, receipt/digest work, roadmap observation, proposal admission and individual artifact reads and writes use it. Workflow execution holds no lease, because a run can last days and would block maintenance of its whole project. `Store.runActive(id)` protects the run instead: until its delivery and roadmap report are done, archival and inspection expiry skip it with `RUN_ACTIVE`, even when it is named explicitly or already settled. Other finished workflows stay eligible. `Store.withMaintenance<T>(() => T)` refuses `RETENTION_BUSY` while any lease is held, asserts owner and releases exclusion in finally. `Store.maintenanceBusy` lets scheduling defer without error. Maintenance is synchronous with no await or native/model work under exclusion; readers starting afterward see compact data. Independent projects have independent exclusion. Stage C can reuse this interface for GC/compaction.

Inspection expiry still shrinks optional details to bounded identity/model/usage metadata and blocks transcript fallback/refresh. Cache keys include store owner and expiry generation. All mutations remain owner-fenced and transactional. Ordinary quota admission remains strict. Only the closed `Store.retention` deletion plan may commit above capacity, and only if both physical page count and accounted artifact bytes do not increase from its baseline. It uses the existing transaction/savepoint/poison engine. Under the normal budget, metadata initialization may grow within that budget. Above capacity, metadata requiring new pages refuses `RETENTION_GROWTH_REFUSED` (or SQLite capacity failure), rolling back the batch; no arbitrary caller callback receives quota relief.

## Interfaces and Stage C

- `archivedRun(store, physicalId)`, `assertReplayAvailable(store, physicalId)`.
- `archiveFamilies(store)`, `classifyArchive(store, family, policy, now, explicit=false)`, `archiveEligibility(store, policy, now, familyIds?)`.
- `archiveLogicalSize(store, physicalId)`, `writeArchive(store, archive)` (inside the maintenance transaction only), `archiveTables(store)` (additive setup/backfill).
- `runRetentionMaintenance(store, setting?, clock?, familyIds?)` remains the single manual/scheduler runner; `inspectionSkip`, `inspectionEligibility`, `inspectionExpiredAt`, `recordSettlement`, `RetentionScheduler.tick` remain Stage A seams.

## Stage C root audit and filesystem boundary

- `artifact_refs(hash)` and `artifact_reservations(hash)` are explicit ownership/publication roots. Shared hashes survive until every owner and reservation is gone. Each project has a distinct private hashed store/artifact directory; GC never enumerates siblings.
- `host_calls(blob,bytes)`, `attempt_results(blob,bytes)` and `completion_deliveries(blob,bytes)` are direct download pointers even without an ownership row. Consumers are controller replay/delivery/retry, inspect/snapshot, roadmap completion verification and digest/receipt rendering. Archive removes these pointers before releasing its owner refs. Accepted `delivery_texts` are deleted with their delivery; huge obsolete delivery text is not retained.
- The closed root registry is exactly the five tables above. No snapshot/spec/event/roadmap/prose regex inventory is performed. Events `AttemptSettled` duplicate the corresponding attempt/call pointer; `NotificationPrepared` is compared against the completion row to validate provenance, never dereferenced itself. Retry snapshots name a prior run, whose `host_calls` supply hash+bytes; they do not embed downloadable artifact references.
- `run_archives.sourceHash` is the original source digest (also used to verify generated script bytes), not an artifact download pointer; `identity` is immutable snapshot identity. Roadmap `scopeKey`, Git commits, operation hashes, logs, source and message IDs identify evidence/operations or prose, not downloads. Random hash-shaped strings cannot pin artifact GC. Unknown journal schemas remain refused by `Store` (only 9/10 supported); any new artifact-reading schema/consumer must explicitly extend this registry and its reader audit/tests, not silently rely on hash resemblance.
- `RoadmapCompletionVerified` proof is self-contained compact evidence, independently retained alongside roadmaps/observations. Source is not needed to interpret accepted proof. Source/retry of an archive explicitly fails before old replay consumers run.
- GC accepts only exact lowercase 64-hex regular leaves in the private artifact directory. `.owned-*` temps, malformed names, symlinks and directories are preserved. Directory identity/ownership/mode are checked before/after; native `fstatat(...,AT_SYMLINK_NOFOLLOW)` and `unlinkat` use the pinned descriptor, avoiding parent-path deletion TOCTOU. Hostile same-UID code remains outside the existing publication threat model.
- Publication reserves synchronously before its first await and now holds a reader lease throughout; direct artifact reads also hold leases. Final reference checks and descriptor-relative unlink are synchronous under owner-fenced maintenance exclusion. Failed deletes are counted and retried by later sweeps; missing files are idempotent. A crash before unlink leaves a safe orphan; after unlink no live pointer existed. No filename guessing deletes owned temp files.
- Directory traversal uses a bounded streaming cursor retained per Store and closed on Store shutdown; restart restarts a safe bounded sweep. This cursor is not durable and may rescan protected entries after restart. Independent SQL family/inspection cursors remain durable. Each bounded batch is synchronous. Root checks perform at most five indexed existence probes per candidate, repeated immediately before unlink (at most ten total); they select only `1`, never arbitrary retained payload bytes. Hash indexes cover all five roots, independently of owner-first primary keys. Large retained history does not disable collection; the deterministic 40 MiB fixture retains eight >4 MiB payloads, proves zero arbitrary payload text reads, checks indexed query plans and bounded probes, and reports diagnostic elapsed time rather than asserting a fragile time limit. Focused local measurement: 41,953,936 retained bytes, eight payloads, 22 candidates, 203 root probes, zero payload bytes read, 20 orphan files deleted in 3.80 ms (diagnostic only; hardware dependent). Script scans use bounded SQL keyset batches. A live process advances past protected directory prefixes; repeated restarts may rescan them.

### Exact artifact read-root audit

Audit covers every production `readArtifact` call and direct artifact open/stat in `src/`:

| Function / path | Origin of hash + bytes / registered root | Lifetime |
| --- | --- | --- |
| `Controller.execute`, `src/supervisor/controller.ts` (history validation, current replay, prior-run successful replay) | `Store.calls/call` → current/prior `host_calls.blob,bytes`; prior snapshot only supplies run ID | Until family archive deletes calls; inspection expiry does not remove them |
| `Controller.agentFailureNotice` | `host_calls.blob,bytes` | Same |
| `Controller.deliver` | `completion_deliveries.blob,bytes` created by `Store.artifact` + `reference` in notification preparation | Until accepted delivery is archived; pending deliveries block archive |
| `ControlService.needsRetry`, `inspectDetails`, `src/control/service.ts` | `host_calls.blob,bytes` | Until archive; archived retry/source explicitly reject `REPLAY_UNAVAILABLE` |
| `ControlService.observeRoadmapDetails` | `completion_deliveries.blob,bytes`; `NotificationPrepared.hash,bytes` only compare to this row | Until archive; verified roadmap proof is independently self-contained |
| `completionView`, `src/control/snapshot.ts` (including direct artifact `lstat`) | Completion row passed by `viewSnapshotDetails`; cache key is not another root | Until archive; archive branch never reads old cache |
| `viewSnapshotDetails` (prior failures, attempt error, current outcome) | Prior/current `host_calls`; `attempt_results.blob,bytes` with current-call fallback | Until archive; expired inspection still supports retries/results |
| `units`, `receiptDetails`, `src/storage/digests.ts` | `host_calls.blob,bytes` | Until archive; compact archive digest bypasses artifacts |
| `outcome`, `src/storage/archives.ts` (synchronous direct open + checksum/size validation) | Each `host_calls.blob,bytes` passed by `classifyArchive` | Under synchronous owner/maintenance exclusion until call pruning |
| `Store.artifactDetails`, `src/storage/store.ts` (publication collision/final validation) | Fresh canonical bytes → SHA-256 + byte length; `artifact_reservations` inserted synchronously before first await, or existing owner `artifact_refs` | Reservation survives failures until explicit ownership publication; whole publication holds reader lease |
| `Store.readArtifactDetails` (only general direct artifact open) | Ref supplied by the audited callers above | Whole read holds reader lease |
| `Store.reference` | Publisher's `BlobRef`; inserts owner `artifact_refs`, removes matching reservation | Release only for archived owner after its typed pointers disappear in same archive transaction; other owners remain |

No event/snapshot hash is independently downloaded: `AttemptSettled` is duplicate audit data, `CallReplayed` identifies ordinal/prior run, and `NotificationPrepared` validates delivery provenance. Roadmap proofs, continuation/worktree evidence, sourceHash and identity are interpreted or compared, never passed as artifact refs. GC and reports enumerate/stat files but do not open artifact contents. Direct script reads validate generated scripts, not artifact downloads.

## Scripts, digests and residual growth

Generated scripts are collectible only immediately beneath this Store's `runs` directory, with the recorded physical UUID filename and exact recorded source SHA-256. Open uses no-follow, regular-file/inode checks and a pinned directory; source reads are capped at 2 MiB. Missing is idempotent. Edited, external, project `.opencode`, symlink and unknown files are preserved with precise skip counts. Caller scripts/workspaces are never deleted. Existing archives are eligible for this cleanup without audit mutation.

Saved-workflow catalogs attached to a launch for nested `workflow()` calls are stored once per Store in `workflow_sources`, keyed by SHA-256 content hash. Run snapshots keep only `policy.workflowRefs` (`{name,hash}`); execution reloads each source and fails closed with `HISTORY_CORRUPT` when it is missing or its hash differs. A run's identity hashes the snapshot as launched, with references expanded to their sources, so it covers every source byte and matches the identity of an inline launch. After a pass that archives families, sources no remaining run snapshot references are deleted.

Older journals with inline `policy.workflows` still load unchanged. On start, the owning service migrates settled runs in the background: batches of 20, yielding between batches and retrying while readers or retention hold the store. Each rewrite must reproduce the stored identity exactly. Runs that are not settled, whose identity does not verify, or whose catalog entries carry extra fields stay inline. Rewrites only shrink snapshots, so the migration may run over capacity but never grows the journal. Freed pages are reused for new writes; the file itself shrinks only after an explicit `compact`.

Reports provide bounded `runs`/`digests` file-class samples, not a claim of globally bounded bytes. Compact/redacted digest files remain observational history; previous files may be larger where failing-check evidence was included. Archive/proof/audit/ownership/digest metadata grows slowly with history. Arbitrarily large edited/external scripts are deliberately unbounded and are not counted as reclaimed.

## Explicit compaction

```js
ultracode_control({action:"retention",input:{operation:"compact",confirm:true}})
```

The same maintenance exclusion spans all synchronous preflight and VACUUM. Refuses open transactions, active tasks (including queued/recovering tasks), every nonterminal/recoverable/paused record, pending deliveries, reservations, unsettled calls/attempts, uncertainty events and readers/publication/digests holding a lease. Admission/inspection starting outside that critical section sees either before or after; same-project asynchronous proposal/execution leases block compact, while other projects have independent stores. Native maintenance permission, root session and canonical project checks happen before entry.

Compaction checks integrity before/after, available disk on store and SQLite temp filesystems (conservatively twice database bytes plus 1 MiB), then issues in-place `VACUUM` without replacing an open live DB. Receipts include actual exit code, DB bytes, allocated/free pages before/after and `reclaimedBytes`; all user-table counts must remain identical. No success is inferred merely from rows deleted. No production store testing or automatic compact is authorized.
