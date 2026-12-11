import type { SidebarRoadmap, SidebarRoadmapList } from "../roadmap/views.ts"
import { plain, displayState, stateKind, type Run } from "./model.ts"

export type RoadmapMilestone = SidebarRoadmap["milestones"][number]
export type RoadmapSnapshot = SidebarRoadmapList
export function selectedRoadmap(snapshot: RoadmapSnapshot) {
  return snapshot.selectedRoadmapId ? snapshot.roadmaps.find(item => item.id === snapshot.selectedRoadmapId) : undefined
}
export function milestoneLabel(status: RoadmapMilestone["status"]) {
  return ({ planned: "○ pending", in_progress: "● in progress", implemented: "◇ awaiting verification", verified: "✓ verified", unstable: "! unresolved", blocked: "■ blocked" })[status]
}
export function roadmapSummary(roadmap: SidebarRoadmap) {
  const counts = new Map<string, number>()
  for (const item of roadmap.milestones) counts.set(item.status, (counts.get(item.status) ?? 0) + 1)
  return (["verified", "in_progress", "implemented", "unstable", "blocked", "planned"] as const)
    .filter(status => counts.has(status)).map(status => counts.get(status) + " " + milestoneLabel(status).slice(2)).join(" · ") || "No milestones yet"
}
export const roadmapDisclosureID = (sessionId: string, id: string) => "roadmap.compact.v2/" + sessionId + "/" + id

/** Server-folded failures preserve verification semantics without transferring evidence. */
export function milestoneReason(item: RoadmapMilestone, runs: Run[] = []) {
  if (item.status === "verified" && item.readiness) {
    if (!item.readiness.dependenciesVerified) return "Prerequisites not verified"
    if (!item.readiness.sourceEvidenceReady) return "Source evidence incomplete"
  }
  if (item.status !== "unstable" && item.status !== "blocked") return undefined
  const failure = item.currentFailures.at(-1)
  const resolvedAt = item.lastVerifiedAt ?? -Infinity
  // Public errors must belong to the failed receipt's run, not an unrelated success.
  const eligible = runs.filter(run => item.runIds.includes(run.id) && (failure?.runId ? run.id === failure.runId : !failure) && run.updatedAt > resolvedAt && run.updatedAt >= (failure?.at ?? -Infinity) && (stateKind(displayState(run)) === "failed" || displayState(run) === "blocked" || displayState(run) === "needs_attention"))
    .sort((a, b) => b.updatedAt - a.updatedAt)
  const run = eligible.find(run => run.error?.trim())
  const failed = failure?.checks?.filter(check => check.exitCode !== 0).length ?? 0
  if (failed) return failed + (failed === 1 ? " check failed" : " checks failed")
  const value = run?.error || failure?.summary
  if (!value?.trim()) return "Reason not recorded"
  const clean = plain(value)
  if (/verification (?:evidence )?unavailable/i.test(clean)) return "Verification unavailable"
  // Old journals can contain generated command dumps without a checks array.
  // Sidebar prose is optional: prefer an honest short fallback over internal evidence.
  const fallback = failure?.kind === "verification_failed" ? "Verification failed" : item.status === "blocked" ? "Needs attention" : "Workflow failed"
  if (/(?:\(exit\s+-?\d+\)|[\/\\`|;&]|\b[0-9a-f]{8}-[0-9a-f-]{27,}\b|\S{33,}|^\s*(?:bun|npm|npx|pnpm|yarn|git|bash|sh|curl|node|python3?)\b|Workflow attempt\b)/im.test(clean)) return fallback
  const line = (clean.split(/\r?\n/).find(line => line.trim()) ?? "").replace(/\s+/g, " ").trim()
  return line.length > 72 ? line.slice(0, 71).trimEnd() + "…" : line || "Reason not recorded"
}
