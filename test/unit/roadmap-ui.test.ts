import { expect, test } from "bun:test"
import type { Roadmap, Milestone, Evidence } from "../../src/roadmap/types.ts"
import type { Run } from "../../src/tui/model.ts"
import { milestoneReason as sidebarMilestoneReason, milestoneLabel, roadmapSummary, selectedRoadmap, roadmapDisclosureID } from "../../src/tui/roadmap.ts"
import { sidebarRoadmapList } from "../../src/roadmap/views.ts"
const milestone = (status: Milestone["status"]): Milestone => ({ id: status, title: status, goal: "Deliver checkout", acceptance: ["Handles errors"], dependsOn: [], status, evidence: [], runIds: [] })
const roadmap = (): Roadmap => ({ id: "one", title: "Checkout", specRef: "spec.md", revision: 1, createdAt: 1, updatedAt: 1, milestones: ["verified", "in_progress", "implemented", "unstable", "blocked", "planned"].map(status => milestone(status as Milestone["status"])), history: [] })
const receipt = (kind: Evidence["kind"], at: number, summary: string = kind): Evidence => ({ kind, at, summary })
const run = (id: string, state: string, error: string, updatedAt = 20): Run => ({ id, state, error, title: id, createdAt: 1, updatedAt, agents: [], phases: [] })
// Keep evidence scenarios while exercising only the DTO actually delivered to the TUI.
const sidebar = (value: Roadmap) => sidebarRoadmapList({ enabled: true, roadmaps: [value] }).roadmaps[0]!
const milestoneReason = (item: Milestone, runs: Run[] = []) => { const snapshot = sidebar({ ...roadmap(), milestones: [item] }); snapshot.milestones[0]!.readiness = item.readiness ? { dependenciesVerified: item.readiness.dependenciesVerified, sourceEvidenceReady: item.readiness.sourceEvidenceReady } : { dependenciesVerified: true, sourceEvidenceReady: true }; return sidebarMilestoneReason(snapshot.milestones[0]!, runs) }
test("roadmap selection remains explicit and disclosure session scoped", () => {
 const one = sidebar(roadmap()), two = { ...sidebar(roadmap()), id: "two" }
 expect(selectedRoadmap({ enabled: true, roadmaps: [one] })).toBeUndefined()
 expect(selectedRoadmap({ enabled: true, roadmaps: [one, two] })).toBeUndefined()
 expect(selectedRoadmap({ enabled: true, roadmaps: [one, two], selectedRoadmapId: "two" })).toBe(two)
 expect(selectedRoadmap({ enabled: true, roadmaps: [one], selectedRoadmapId: "missing" })).toBeUndefined()
 expect(roadmapDisclosureID("a", "one")).not.toBe(roadmapDisclosureID("b", "one"))
})
test("all persisted states have truthful concise labels and summary counts", () => {
 expect(roadmap().milestones.map(item => milestoneLabel(item.status))).toEqual(["✓ verified", "● in progress", "◇ awaiting verification", "! unresolved", "■ blocked", "○ pending"])
 expect(roadmapSummary(sidebar(roadmap()))).toBe("1 verified · 1 in progress · 1 awaiting verification · 1 unresolved · 1 blocked · 1 pending")
 expect(roadmapSummary({ ...sidebar(roadmap()), milestones: [] })).toBe("No milestones yet")
 for (const status of ["planned", "in_progress", "implemented", "verified"] as const) expect(milestoneReason(milestone(status))).toBeUndefined()
})
test("individual verification does not hide dependency or source-readiness blockers", () => {
 const item = milestone("verified")
 item.readiness = { individuallyVerified: true, dependenciesVerified: false, sourceEvidenceReady: false, implementationAllowed: false, dependencyBlockers: ["a1"], verifyFirstBlockers: [], sourceBlockers: ["a1"], deployReadiness: "not_assessed" }
 expect(milestoneReason(item)).toBe("Prerequisites not verified")
 item.readiness.dependenciesVerified = true
 expect(milestoneReason(item)).toBe("Source evidence incomplete")
 item.readiness.sourceEvidenceReady = true
 expect(milestoneReason(item)).toBeUndefined()
})
test("reasons select the latest unresolved failure, never notes or unrelated successes", () => {
 const item = milestone("unstable")
 item.runIds = ["failed", "other"]
 item.evidence = [receipt("verification_failed", 1, "Old failure"), { ...receipt("verification_passed", 2), verifiedRevision: 2 }, receipt("note", 3, "Not a blocker")]
 expect(milestoneReason(item)).toBe("Reason not recorded")
 expect(milestoneReason(item, [run("failed", "failed", "Stale error", 1)])).toBe("Reason not recorded")
 item.evidence.push({ ...receipt("run_failed", 4, "Current failure"), runId: "failed" }, receipt("run_succeeded", 5, "Unrelated success"), receipt("note", 6, "Unrelated note"))
 expect(milestoneReason(item)).toBe("Reason not recorded")
 item.evidence.push({ ...receipt("run_failed", 7, "Current failure"), runId: "failed" })
 expect(milestoneReason(item, [run("failed", "failed", "Prior attempt error", 3)])).toBe("Current failure")
 expect(milestoneReason(item, [run("other", "failed", "Wrong run")])).toBe("Current failure")
 expect(milestoneReason(item, [run("failed", "succeeded", "Stale error")])).toBe("Current failure")
 expect(milestoneReason(item, [run("failed", "failed", "Actual public error")])).toBe("Actual public error")
 item.evidence.push(receipt("verification_failed", 7, "Latest verification failed"))
 expect(milestoneReason(item, [run("failed", "failed", "Older run error")])).toBe("Latest verification failed")
})
test("blocked reasons keep concise prose but bound long or internal details", () => {
 const item = { ...milestone("blocked"), runIds: ["blocked"] }
 expect(milestoneReason(item)).toBe("Reason not recorded")
 expect(milestoneReason(item, [run("blocked", "blocked", "Missing credentials\n    at stack trace")])).toBe("Missing credentials")
 expect(milestoneReason(item, [run("blocked", "needs_attention", "x".repeat(150))])).toBe("Needs attention")
 item.evidence = [receipt("run_stopped", 1, "\nStopped\nStack trace")]
 expect(milestoneReason(item)).toBe("Stopped")
 item.evidence = [receipt("verification_failed", 1, "Unsafe\u0007 message")]
 expect(milestoneReason(item)).toBe("Unsafe message")
})
test("attempt supersession leaves unrelated failures current and shows short check counts", () => {
 const item = milestone("unstable")
 item.evidence = [{ ...receipt("run_failed", 1, "Workflow attempt a: succeeded (failing verification or agent evidence)"), runId: "run", checks: [{ command: "bun test", exitCode: 1 }] }, receipt("verification_failed", 2, "Lead failure"), { ...receipt("run_succeeded", 3), runId: "run", attemptId: "a", supersedes: "a" }]
 expect(milestoneReason(item)).toBe("Lead failure")
 item.evidence.push({ ...receipt("run_failed", 4, "Generic UUID"), checks: [{ command: "bun check", exitCode: 2 }] })
 expect(milestoneReason(item)).toBe("1 check failed")
})

test("overview never exposes commands, old generated dumps, paths or identifiers", () => {
 const item = milestone("unstable")
 const command = "bun test /private/workspace/" + "very-long-command".repeat(100)
 item.evidence = [{ ...receipt("verification_failed", 1), checks: Array.from({ length: 7 }, () => ({ command, exitCode: 1 })) }]
 expect(milestoneReason(item)).toBe("7 checks failed")
 for (const summary of [command + " (exit 1)", "Check failed (exit 1); " + command, "Failed in /private/workspace/test.ts", "Workflow attempt 00000000-0000-0000-0000-000000000000: failed", "x".repeat(300)]) {
  item.evidence = [receipt("verification_failed", 1, summary)]
  expect(milestoneReason(item)).toBe("Verification failed")
 }
 item.evidence = [receipt("verification_failed", 1, "Verification evidence unavailable: " + command)]
 expect(milestoneReason(item)).toBe("Verification unavailable")
 item.evidence = [receipt("verification_failed", 1, "Waiting for review of the requested changes and confirmation from the service owner before continuing work")]
 expect(milestoneReason(item)?.length).toBe(72)
 expect(milestoneReason(item)).toEndWith("…")
})
