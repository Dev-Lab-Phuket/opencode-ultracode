/** Presentation-only snapshot. Never fetch or render assistant reasoning. */
export interface Usage { inputTokens?: number; outputTokens?: number; cost?: number }
export interface Presentation { displayState?: string; displayReason?: string; actions?: string[]; restartCount?: number; retryCount?: number }
export interface Presentation {limitWait?:{resetAt:number;waitNumber:number;reason:string}|null;limitWaitCount?:number;providerRetry?:{at:number;attempt:number;reason:string}|null}
export function displayState(item: { state?: string; displayState?: string }) { return item.displayState ?? item.state ?? "pending" }
export function badge(item: { state?: string; displayState?: string }, attempts?: number) {
  const state = displayState(item)
  if (state === "incomplete") return "○ Launch incomplete"
  if (state === "recovering") return "↻ recovering" + (attempts === undefined ? "" : " " + attempts)
  if (state === "paused") return "Ⅱ paused"
  if (state === "blocked") return "■ blocked"
  if (stateKind(state) === "done") return "✓ done"
  if (stateKind(state) === "failed") return "× " + state
  return (stateKind(state) === "running" ? "● " : "○ ") + state
}
export function completion(done: number, total: number) {
  const size = Math.max(1, Math.min(10, total || 5))
  const filled = total > 0 ? Math.max(0, Math.min(size, Math.floor(done / total * size))) : 0
  return { text: total ? done + " of " + total + " done" : "Discovering subtasks", bar: "[" + "■".repeat(filled) + "·".repeat(size - filled) + "]" }
}

/** Agent membership is evaluated on every snapshot so completed phases can reopen. */
export interface PhaseView extends Phase { displayState: string; agents: Agent[]; children: PhaseView[] }
export function workflowSteps(run: Run) {
  const assigned = new Map<string, Agent[]>()
  const unphased: Agent[] = []
  const byID = new Map<string, PhaseView>()
  for (const agent of run.agents ?? []) {
    const id = agent.phase
    if (!id) unphased.push(agent)
    else {
      const members = assigned.get(id)
      if (members) members.push(agent)
      else assigned.set(id, [agent])
    }
  }
  const visit = (phase: Phase): PhaseView => {
    const agents = assigned.get(phase.id) ?? []
    const children = (phase.children ?? []).map(visit)
    const states = [...agents.map(agent => displayState(agent)), ...children.map(child => child.displayState)]
    const state = children.some(child => stateKind(child.displayState) === "running") || (phase.kind === "workflow" && phase.state === "running") ? "running" : phase.displayState ?? (
      states.some(state => stateKind(state) === "running") ? "running" :
      states.some(state => stateKind(state) === "failed" || state === "blocked") ? "failed" :
      phase.kind === "workflow" && stateKind(phase.state) === "failed" ? "failed" : phase.kind === "workflow" && phase.state === "done" ? "done" :
      states.length && states.every(state => stateKind(state) === "done") ? "done" : "pending")
    const view = { ...phase, displayState: state, agents, children }
    byID.set(phase.id, view)
    return view
  }
  return { phases: (run.phases ?? []).map(visit), agents: unphased, byID }
}
export function workflowPhases(run: Run): PhaseView[] { return workflowSteps(run).phases }
export function unphasedAgents(run: Run) { return (run.agents ?? []).filter(agent => !agent.phase) }
export function phaseDisclosureID(runID: string, phaseID: string) { return runID + "/phase/" + phaseID }
export function phaseIcon(state: string) {
  return stateKind(state) === "done" ? "✓" : stateKind(state) === "running" ? "●" : stateKind(state) === "failed" || state === "blocked" ? "✕" : "○"
}
export interface Attempt { error?: { code: string; message: string; output?: string }; previousRun?: boolean; attemptId: string; sessionID: string; state: string; tools: { tool: string; state: string; title?: string }[]; toolsTotal?: number; usage: Usage | null }
export interface Agent extends Presentation { effort?:string|null;effortNote?:string|null;resolvedModel?:{providerID:string;id:string;variant?:string}|null; startedAt?: number | null; endedAt?: number | null; usage?: Usage | null; agentId: string; label: string; role: string; phase?: string; state: string; sessionID?: string | null; current?: string | null; attempts: Attempt[] }
export interface Phase extends Presentation { id: string; name: string; state: string; kind?: "workflow"; callIndex?: number; children?: Phase[] }
export interface Run extends Presentation { replayAvailable?:boolean;archivedAt?:number; id: string; title: string; state: string; createdAt: number; updatedAt: number; originSessionID?: string; originTitle?: string; progress?: { agentsTotal: number; agentsDone: number; agentsRunning: number; agentsFailed: number }; error?: string; result?: unknown; resultText?: string; logs?:string[]; phases: Phase[]; agents: Agent[] }
export function stateKind(state: string): "running" | "done" | "failed" | "waiting" {
  if (["completed", "succeeded", "settled", "done", "success"].includes(state)) return "done"
  if (["failed", "error", "cancelled", "canceled", "interrupted", "aborted", "stopped"].includes(state)) return "failed"
  if (["running", "dispatching", "recovering", "pausing", "active", "starting", "executing", "stopping"].includes(state)) return "running"
  return "waiting"
}
export function isActive(run: Run) { const state = displayState(run); return !["incomplete", "blocked", "paused", "proposed", "draft", "awaiting_approval"].includes(state) && !["done", "failed"].includes(stateKind(state)) }
export function counts(agents: Agent[]) {
  const result = { running: 0, done: 0, failed: 0, waiting: 0 }
  for (const agent of agents) result[stateKind(displayState(agent))]++
  return result
}
export function elapsed(run: Run, now = Date.now()) {
  const seconds = Math.max(0, Math.floor(((isActive(run) ? now : run.updatedAt) - run.createdAt) / 1000))
  if (!Number.isFinite(seconds)) return "unavailable"
  return seconds < 60 ? seconds + "s" : seconds < 3600 ? Math.floor(seconds / 60) + "m " + seconds % 60 + "s" : Math.floor(seconds / 3600) + "h " + Math.floor(seconds % 3600 / 60) + "m"
}
export function usageText(usage: Usage | null) {
  const value = (n: number | undefined) => n === undefined || !Number.isFinite(n) ? "unavailable" : String(n)
  return "Input " + value(usage?.inputTokens) + " · Output " + value(usage?.outputTokens) + " · Cost " + (usage?.cost === undefined ? "unavailable" : "$" + value(usage.cost))
}
/** Strip terminal controls; only explicitly public strings enter the view. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: Deliberately strips terminal control characters.
export function plain(value: string) { return value.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "") }
export const RECENT_MS = 30_000
/** A settled failure is superseded once the same session started another workflow after it failed: the lead has moved on. */
export function supersededFailure(run: Run, runs: Run[]) {
  if (isActive(run) || stateKind(displayState(run)) !== "failed") return false
  return runs.some(other => other.id !== run.id && (other.originSessionID ?? null) === (run.originSessionID ?? null) && (other.createdAt ?? 0) > (run.updatedAt ?? 0))
}
/** Sidebar cards; the picker passes `superseded: true` so it still lists every failure until dismissed. */
export function sidebarRuns(runs: Run[], now = Date.now(), options: { superseded?: boolean } = {}) {
  return runs.filter(run => isActive(run) || (needsAttention(run) && (options.superseded || !supersededFailure(run, runs))) || ["paused", "incomplete"].includes(displayState(run)) || (["done", "failed"].includes(stateKind(displayState(run))) && now - run.updatedAt < RECENT_MS))
    .sort((a, b) => Number(isActive(b)) - Number(isActive(a)) || b.updatedAt - a.updatedAt)
}
export function progress(run: Run) {
  const fallback = counts(run.agents ?? [])
  const supplied = run.progress
  const total = supplied?.agentsTotal ?? (run.agents ?? []).length
  const done = supplied?.agentsDone ?? fallback.done
  const failed = supplied?.agentsFailed ?? fallback.failed
  const running = supplied?.agentsRunning ?? fallback.running
  if (displayState(run) === "queued") return { total, done, failed, running, bar: "", text: "Waiting for workflow capacity" }
  if (displayState(run) === "incomplete") return { total, done, failed, running, bar: "", text: run.displayReason ?? "Launch was not authorized; no workflow execution started." }
  return { total, done, failed, running, ...completion(done + failed, total), text: total ? (done + failed) + " of " + total + " agents finished" : "Discovering subtasks" }
}
export function agentSession(agent: Agent) { return agent.sessionID ?? agent.attempts?.at(-1)?.sessionID }
export function toolSummary(agent: Agent) {
  const attempts = agent.attempts ?? []
  const total = attempts.reduce((sum, attempt) => sum + (attempt.toolsTotal ?? attempt.tools?.length ?? 0), 0)
  return total + (total === 1 ? " tool call" : " tool calls")
}
export function activity(agent: Agent) {
  if (agent.current?.trim() && !/^execute(?:\s*\[completed\])?$/i.test(agent.current.trim())) return plain(agent.current)
  const latest = agent.attempts?.at(-1)
  const tools = latest?.tools ?? []
  const tool = [...tools].reverse().find(item => item.title && !/^execute$/i.test(item.title)) ?? [...tools].reverse().find(item => item.tool !== "execute")
  if (tool) return plain(tool.title || tool.tool)
  if (stateKind(agent.state) === "done") return "Finished"
  if (stateKind(agent.state) === "failed") return "Needs attention"
  return "starting…"
}
export function activeAgents(run: Run) { return (run.agents ?? []).filter(agent => stateKind(displayState(agent)) === "running") }
export function publicResult(run: Run) { return run.resultText !== undefined ? plain(run.resultText) : typeof run.result === "string" ? plain(run.result) : undefined }
/** Hydrate children absent from the project list before the host resolves their route/family. */
export async function openSession(data: { sync(id: string): Promise<void> }, router: { navigate(route: {type: "session"; sessionID: string}): void }, sessionID: string) {
  await data.sync(sessionID)
  router.navigate({type: "session", sessionID})
}

export function agentMeta(agent: Agent, now = Date.now()) {
  const parts: string[] = []
  if (typeof agent.startedAt === "number") parts.push(elapsed({ state: agent.endedAt == null ? "running" : "done", createdAt: agent.startedAt, updatedAt: agent.endedAt ?? now } as Run, now))
  const usage = agent.usage
  if (usage?.cost !== undefined && Number.isFinite(usage.cost)) parts.push("$" + usage.cost.toFixed(3))
  if (usage?.inputTokens !== undefined && usage?.outputTokens !== undefined) { const total = usage.inputTokens + usage.outputTokens; parts.push((total >= 1000 ? (total / 1000).toFixed(1) + "k" : String(total)) + " tokens") }
  return parts.join(" · ")
}
export function controlActions(item: Presentation & { state?: string;replayAvailable?:boolean }) {
  if (displayState(item) === "incomplete") return ["stop"]
  if(item.replayAvailable===false)return ['dismiss'];
  const state = item.state ?? displayState(item)
  if (state === "paused") return ["resume", "stop"]
  if (stateKind(state) === "running") return ["pause", "stop"]
  // A finished workflow that failed or was stopped can be retried in place from its first unsuccessful agent.
  const retry = ["failed", "stopped"].includes(state) || ["failed", "stopped"].includes(displayState(item)) ? ["retry"] : []
  return [...retry, ...(["succeeded", "failed", "stopped", "cancelled", "superseded"].includes(state) ? ["dismiss"] : [])]
}

/** The open session is the caller; only non-session routes fall back to the target origin. */
export function actionSession(route: { type: string; sessionID?: string }, originSessionID?: string) { return route.type === "session" ? route.sessionID : originSessionID }

export function themeColors<Color>(theme: { text: { base: Color; muted?: Color; action?: { primary?: { base?: Color } }; feedback?: Partial<Record<"info" | "success" | "warning" | "error", { base?: Color }>> } }, item: {state?: string; displayState?: string}) {
  const text = theme.text
  const state = displayState(item)
  const muted = text.muted ?? text.base
  const accent = text.action?.primary?.base ?? text.feedback?.info?.base ?? text.base
  const kind = needsAttention(item) ? "error" : state === "recovering" ? "warning" : stateKind(state) === "done" ? "success" : stateKind(state) === "running" ? "info" : undefined
  return { base: text.base, muted, accent, state: kind ? text.feedback?.[kind]?.base ?? (kind === "info" ? accent : text.base) : muted }
}

export function stepIcon(item: {state?: string; displayState?: string}) { return ["pending", "queued"].includes(item.state ?? "") ? "○" : badge(item).split(" ")[0] }

export function needsAttention(item: {state?: string; displayState?: string}) { return ["blocked", "failed", "error"].includes(displayState(item)) }
export function stepSession(item: {runId?:string} , runs: Run[]) {
  const run = runs.find(run => run.id === item.runId)
  return run ? agentSession(activeAgents(run)[0] ?? { attempts: [] } as unknown as Agent) ?? run.originSessionID : undefined
}
export function errorMessage(value: string) {
  const messages: Record<string, string> = {
    OUTPUT_INVALID: "Agent returned output that wasn't valid JSON",
    TASK_NOT_PERFORMED: "Agent reported it couldn't do the task",
  }
  for (const [code, message] of Object.entries(messages)) if (value.includes(code)) return message + (value === code ? "" : "\n" + plain(value))
  return plain(value)
}
export function runDetails(run: Run) {
  const lines = [plain(run.title) + " — " + badge(run)]
  if (displayState(run) === "queued") lines.push("Waiting for workflow capacity")
  if (displayState(run) === "incomplete") lines.push(run.displayReason ?? "Launch was not authorized; no workflow execution started.")
  if (run.error) lines.push(errorMessage(run.error))
  if(run.logs?.length)lines.push("Narration:\n" + run.logs.map(plain).join("\n"))
  for (const agent of run.agents ?? []) {
    lines.push(plain(agent.label + " · " + agent.role) + " — " + badge(agent))
    if(agent.effort||agent.effortNote)lines.push("Effort: "+(agent.effort??"none")+(agent.effortNote?" · "+agent.effortNote:"")+(agent.resolvedModel?" · "+agent.resolvedModel.providerID+"/"+agent.resolvedModel.id+(agent.resolvedModel.variant?"#"+agent.resolvedModel.variant:""):""))
    let index = 0
    for (const attempt of agent.attempts ?? []) {
      lines.push((attempt.previousRun ? "Previous workflow attempt" : index ? "Recovery attempt " + index : "Initial attempt") + " — " + plain(attempt.state))
      if (!attempt.previousRun) index++
      if (attempt.error) lines.push(errorMessage(attempt.error.code + ": " + attempt.error.message) + (attempt.error.output === undefined ? "" : "\nRejected output:\n" + plain(attempt.error.output)))
    }
  }
  const result = publicResult(run)
  if (result) lines.push("Result: " + result)
  return lines.join("\n\n")
}
export function retainAttention<T extends {id: string; state?: string; displayState?: string}>(previous: T[], incoming: T[]) {
  const ids = new Set(incoming.map(item => item.id))
  return [...incoming, ...previous.filter(item => !ids.has(item.id) && needsAttention(item))]
}

export type DisclosureChoices = Record<string, { expanded?: boolean; seenAt: number }>
export const DISCLOSURE_TTL = 86_400_000
export function defaultExpanded(item: { state?: string; displayState?: string }, count = 1, phase = false) {
  const state = displayState(item)
  const running = stateKind(state) === "running"
  return phase ? running : running || (count <= 3 && needsAttention(item))
}
export function disclosureExpanded(choices: DisclosureChoices, id: string, fallback: boolean) {
  return choices[id]?.expanded ?? fallback
}
/** Refresh newly seen/expired IDs, preserving identity when nothing needs persistence. */
export function seenDisclosures(choices: DisclosureChoices, ids: string[], now = Date.now()): DisclosureChoices {
  const present = new Set(ids)
  const next: DisclosureChoices = {}
  let changed = false
  for (const [id, entry] of Object.entries(choices)) {
    if (now - entry.seenAt < DISCLOSURE_TTL) next[id] = entry
    else if (present.has(id)) { next[id] = { ...entry, seenAt: now }; changed = true }
    else changed = true
  }
  for (const id of ids) if (!next[id]) { next[id] = { seenAt: now }; changed = true }
  return changed ? next : choices
}
