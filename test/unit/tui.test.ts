import { describe, expect, test } from "bun:test"
import { activity, activeAgents, agentSession, counts, elapsed, isActive, plain, progress, publicResult, sidebarRuns, stateKind, toolSummary, usageText, type Run, type Agent } from "../../src/tui/model.ts"
import { actionSession, agentMeta, badge, completion, controlActions } from "../../src/tui/model.ts"
import { errorMessage, retainAttention, runDetails, stepIcon, stepSession, themeColors } from "../../src/tui/model.ts"
import { defaultExpanded, disclosureExpanded, seenDisclosures, DISCLOSURE_TTL } from "../../src/tui/model.ts"
import { workflowPhases, workflowSteps, unphasedAgents, phaseDisclosureID, phaseIcon } from "../../src/tui/model.ts"
test("nested workflows keep parent active, isolate names, and count agents", () => {
 const value=run();value.phases=[{id:"parent",name:"Decompose",state:"done",displayState:"done",children:[{id:"child",name:"prd-decompose",kind:"workflow",callIndex:1,state:"running",children:[{id:"inner",name:"Decompose",state:"done"},{id:"merge",name:"Merge",state:"pending"}]}]}];
 value.agents=[{...agent("done"),phase:"inner"}];
 expect(workflowPhases(value)).toHaveLength(1);
 expect(workflowPhases(value)[0]!.displayState).toBe("running");
 expect(workflowPhases(value)[0]!.agents).toEqual([]);
 expect(workflowPhases(value)[0]!.children[0]!.children[0]!.agents).toHaveLength(1);
 value.agents.push({...agent("running"),phase:"merge"});
 expect(progress(value).text).toBe("1 of 2 agents finished");
 value.agents[1]!.state="done";value.phases[0]!.children![0]!.state="done";
 const child=workflowPhases(value)[0]!.children[0]!;
 expect(child.displayState).toBe("done");
 expect(disclosureExpanded({},phaseDisclosureID(value.id,child.id),stateKind(child.displayState)==="running")).toBe(false);
})
test("phase assignment reads each agent once across nested phases", () => {
 let reads = 0
 const value = run()
 value.phases = Array.from({ length: 20 }, (_, i) => ({ id: "p" + i, name: "Parent", state: "done", children: [{ id: "child" + i, name: "Child", state: "done" }] }))
 value.agents = Array.from({ length: 100 }, (_, i) => ({ ...agent("done"), agentId: String(i), get phase() { reads++; return i === 0 ? undefined : "child" + i % 20 } }))
 const steps = workflowSteps(value)
 expect(reads).toBe(100)
 expect(steps.agents).toEqual([value.agents[0]!])
 expect(steps.byID.size).toBe(40)
 expect(steps.phases.flatMap(phase => phase.children[0]!.agents)).toHaveLength(99)
})
test("sidebar refresh scopes requests to the viewed session with sidebar fallback", async () => {
  const source = await Bun.file(new URL("../../src/tui/index.tsx", import.meta.url)).text()
  expect(source).toContain('route.type === "session" && route.sessionID ? route.sessionID : sidebarSession')
  expect(source).toContain("const sessionID = viewedSession()")
  expect(source).toContain('rpc.snapshot({ scope: "session", sessionID, view: "sidebar" }')
  expect(source).toContain("sessionID !== viewedSession()")
  const refresh = source.slice(source.indexOf("async function refresh()"), source.indexOf("async function details("))
  expect(refresh).toContain('scope: "session"')
  expect(refresh).not.toContain('scope: "all"')
})
test("tab switches show the cached session snapshot at once and never wait behind another tab's request", async () => {
  const source = await Bun.file(new URL("../../src/tui/index.tsx", import.meta.url)).text()
  expect(source).toContain("setRuns(sessionRuns.get(sessionID) ?? [])")
  expect(source).not.toContain("setRuns([]) } sidebarSession = sessionID")
  const refresh = source.slice(source.indexOf("async function refresh()"), source.indexOf("async function details("))
  expect(refresh).toContain("if (pendingFor === sessionID) return")
  expect(refresh.indexOf("remember(sessionID, next)")).toBeLessThan(refresh.indexOf("if (sessionID !== viewedSession()) return"))
  expect(refresh).toContain("if (pendingFor === sessionID) pendingFor = undefined")
})
test("expanded current milestone phases retain completed agents in the render path", async () => {
  const completed = { ...agent("completed"), agentId: "done-agent", label: "Completed implementation", phase: "implement", sessionID: "done-child" }
  const value = { ...run(), id: "milestone-run", phases: [{ id: "implement", name: "Implement", state: "done" }], agents: [completed, { ...agent("running"), phase: "verify" }] }
  expect(workflowPhases(value)[0]?.agents).toContainEqual(completed)
  expect(agentSession(completed)).toBe("done-child")
  const source = await Bun.file(new URL("../../src/tui/index.tsx", import.meta.url)).text()
  expect(source).toContain("agents={members(view().agents)}")
  expect(source).toContain('props.runningOnly ? agents.filter(agent => stateKind(displayState(agent)) === "running") : agents')
})
test("phase state derives from live agents, not stale recorded state", () => {
  const value = run()
  value.phases = [{id: "understand", name: "Understand", state: "running"}, {id: "verify", name: "Verify", state: "done"}, {id: "fix", name: "Fix", state: "running"}]
  value.agents = [{...agent("done"), phase: "understand"}, {...agent("running"), phase: "verify"}, {...agent("failed"), phase: "verify"}]
  expect(workflowPhases(value).map(phase => phase.displayState)).toEqual(["done", "running", "pending"])
  value.agents[1]!.state = "done"
  expect(workflowPhases(value)[1]?.displayState).toBe("failed")
  value.agents[2]!.displayState = "done"
  expect(workflowPhases(value)[1]?.displayState).toBe("done")
  value.phases[1]!.displayState = "recovering"
  expect(workflowPhases(value)[1]?.displayState).toBe("recovering")
  value.phases[1]!.displayState = "done"
  value.agents.push({...agent("running"), phase: "verify"})
  expect(workflowPhases(value)[1]?.displayState).toBe("done") // authoritative server display state
  expect(["done", "running", "failed", "pending"].map(phaseIcon)).toEqual(["✓", "●", "✕", "○"])
})
test("phases reopen with new agents and preserve repeated names and creation order", () => {
  const value = run()
  value.phases = [{id: "fix-1", name: "Fix", state: "done"}, {id: "review", name: "Review", state: "done"}, {id: "fix-2", name: "Fix", state: "pending"}]
  value.agents = [{...agent("done"), phase: "fix-1"}]
  expect(workflowPhases(value)[0]?.displayState).toBe("done")
  value.agents.push({...agent("running"), phase: "fix-1"})
  expect(workflowPhases(value)[0]?.displayState).toBe("running")
  expect(workflowPhases(value).map(phase => phase.id)).toEqual(["fix-1", "review", "fix-2"])
  expect(workflowPhases(value).map(phase => phase.name)).toEqual(["Fix", "Review", "Fix"])
  const key = phaseDisclosureID(value.id, "fix-1")
  expect(disclosureExpanded({}, key, defaultExpanded(workflowPhases(value)[0]!, 1, true))).toBe(true)
  expect(disclosureExpanded({[key]: {expanded: false, seenAt: 1}}, key, true)).toBe(false)
  expect(phaseDisclosureID(value.id, "fix-2")).not.toBe(key)
})
test("agents without a phase stay direct children without duplication", () => {
  const value = run()
  const direct = agent("running")
  value.phases = [{id: "p", name: "Build", state: "pending"}]
  value.agents = [direct, {...agent("done"), phase: "p"}]
  expect(unphasedAgents(value)).toEqual([direct])
  expect(workflowPhases(value)[0]?.agents).toEqual([value.agents[1]!])
  value.phases = []
  expect(workflowPhases(value)).toEqual([])
  expect(unphasedAgents({...value, agents: [direct]})).toEqual([direct])
})
test("disclosure defaults prioritize running work and attention without crowding", () => {
  for (const state of ["running", "recovering", "blocked", "failed"]) expect(defaultExpanded({state})).toBe(true)
  for (const state of ["done", "pending", "paused"]) expect(defaultExpanded({state})).toBe(false)
  for (const state of ["blocked", "failed", "done", "pending"]) expect(defaultExpanded({state}, 4)).toBe(false)
  expect(defaultExpanded({state: "running"}, 4)).toBe(true)
  expect(defaultExpanded({state: "done", displayState: "running"}, 4)).toBe(true)
  expect(defaultExpanded({state: "running"}, 1, true)).toBe(true)
  for (const state of ["done", "pending", "blocked"]) expect(defaultExpanded({state}, 1, true)).toBe(false)
})
test("disclosure choices survive JSON reloads, remount defaults, and prune after a day", () => {
  const now = DISCLOSURE_TTL * 2
  const stored = { card: { expanded: false, seenAt: now - 10 }, stale: { expanded: true, seenAt: now - DISCLOSURE_TTL }, step: {expanded: true, seenAt: now - 20} }
  const reloaded = JSON.parse(JSON.stringify(stored))
  const refreshed = seenDisclosures(reloaded, ["card", "new"], now)
  expect(disclosureExpanded(refreshed, "card", true)).toBe(false)
  expect(disclosureExpanded(refreshed, "step", false)).toBe(true)
  expect(disclosureExpanded(refreshed, "new", true)).toBe(true)
  expect(refreshed.card?.seenAt).toBe(now - 10)
  expect(refreshed.stale).toBeUndefined()
  expect(stored.card.seenAt).toBe(now - 10)
  expect(seenDisclosures(refreshed, [], now + DISCLOSURE_TTL)).toEqual({})
})
test("semantic render colors safely fall back to base text", () => {
  for (const state of ["running", "done", "recovering", "blocked", "failed", "paused", "pending"]) {
    expect(() => themeColors({ text: { base: "base" } }, { state })).not.toThrow()
    expect(themeColors({ text: { base: "base" } }, { state }).state).toBe("base")
  }
  const theme = { text: { base: "base", muted: "muted", feedback: { success: { base: "green" }, error: { base: "red" } } } }
  expect(themeColors(theme, { state: "done" }).state).toBe("green")
  expect(themeColors(theme, { state: "blocked" }).state).toBe("red")
  expect(themeColors(theme, { state: "pending" }).state).toBe("muted")
})
test("actions use the open caller session, otherwise the target origin", () => {
  expect(actionSession({ type: "session", sessionID: "current" }, "origin")).toBe("current")
  expect(actionSession({ type: "home" }, "origin")).toBe("origin")
  expect(actionSession({ type: "plugin" }, "origin")).toBe("origin")
  expect(actionSession({ type: "home" })).toBeUndefined()
})
const run = (state = "running"): Run => ({ id: "r", title: "Build", state, createdAt: 1000, updatedAt: 62000, phases: [], agents: [] })
const agent = (state: string): Agent => ({ agentId: state, label: state, role: "builder", state, attempts: [] })
test("compact failure details, clickable step sessions and retained attention", () => {
  const failed = run("failed"); const child = agent("running")
  child.sessionID = "child"; failed.originSessionID = "origin"; failed.agents.push(child)
  child.attempts.push({ attemptId: "hidden", sessionID: "child", state: "failed", tools: [], usage: null, error: { code: "OUTPUT_INVALID", message: "bad JSON", output: "not json" } })
  expect(stepSession({ runId: "r" }, [failed])).toBe("child")
  child.state = "completed"
  expect(stepSession({ runId: "r" }, [failed])).toBe("origin")
  expect(stepIcon({ state: "succeeded" })).toBe("✓")
  expect(errorMessage("TASK_NOT_PERFORMED")).toContain("couldn't do the task")
  expect(runDetails(failed)).toContain("wasn't valid JSON")
  expect(runDetails(failed)).toContain("Rejected output:\nnot json")
  expect(runDetails(failed)).not.toContain("hidden")
  expect(retainAttention([failed], [])).toEqual([failed])
  expect(sidebarRuns([failed], 999999)).toEqual([failed])
  expect(retainAttention([failed], [{ ...failed, state: "stopped" }])[0]?.state).toBe("stopped")
})
describe("TUI presentation", () => {
  test("derives states without claiming unknown states are done", () => {
    expect(stateKind("succeeded")).toBe("done")
    expect(stateKind("settled")).toBe("done")
    for (const state of ["dispatching", "recovering", "pausing"]) expect(stateKind(state)).toBe("running")
    expect(stateKind("failed")).toBe("failed")
    expect(stateKind("queued")).toBe("waiting")
    expect(isActive(run("queued"))).toBe(true)
    expect(isActive(run("cancelled"))).toBe(false)
    for (const state of ["paused", "proposed", "stopped"]) expect(isActive(run(state))).toBe(false)
  })
  test("elapsed time freezes on terminal state and clamps clock skew", () => {
    expect(elapsed(run(), 66000)).toBe("1m 5s")
    expect(elapsed(run("succeeded"), 999000)).toBe("1m 1s")
    expect(elapsed(run(), 0)).toBe("0s")
    expect(elapsed(run(), 3601000)).toBe("1h 0m")
  })
  test("counts running, done, failed and waiting agents", () => {
    expect(counts([agent("running"), agent("completed"), agent("failed"), agent("queued")])).toEqual({ running: 1, done: 1, failed: 1, waiting: 1 })
  })
  test("progress grows with dynamic agents and prefers server totals", () => {
    const value = run()
    expect(progress(value).text).toBe("Discovering subtasks")
    value.agents.push(agent("completed"), agent("running"))
    expect(progress(value).text).toBe("1 of 2 agents finished")
    expect(activeAgents(value)).toHaveLength(1)
    value.progress = { agentsTotal: 5, agentsDone: 3, agentsRunning: 1, agentsFailed: 1 }
    expect(progress(value)).toMatchObject({ text: "4 of 5 agents finished", bar: "[■■■■·]", failed: 1 })
  })
  test("current activity ignores completed execute noise and uses live tool titles", () => {
    const child = agent("running")
    child.attempts.push({ attemptId: "private-uuid", sessionID: "s", state: "running", usage: null, toolsTotal: 12, tools: [{ tool: "execute", state: "completed" }, { tool: "read", title: "Reading sidebar.tsx", state: "running" }] })
    expect(activity(child)).toBe("Reading sidebar.tsx")
    expect(toolSummary(child)).toBe("12 tool calls")
    expect(agentSession(child)).toBe("s")
    child.sessionID = "new-session"
    child.current = "Checking responsive layout"
    expect(activity(child)).toBe("Checking responsive layout")
    expect(agentSession(child)).toBe("new-session")
    child.current = "execute [completed]"
    child.attempts[0]!.tools.pop()
    expect(activity(child)).toBe("starting…")
    expect(activity(child)).not.toContain("private-uuid")
  })
  test("collapses repeated tools and supports older snapshots", () => {
    const child = agent("completed")
    child.attempts.push({ attemptId: "a", sessionID: "s", state: "completed", usage: null, tools: Array.from({ length: 20 }, () => ({ tool: "execute", state: "completed" })) })
    expect(toolSummary(child)).toBe("20 tool calls")
    expect(activity(child)).toBe("Finished")
    child.attempts[0]!.toolsTotal = 120
    expect(toolSummary(child)).toBe("120 tool calls")
  })
  test("all active runs precede recent terminal runs and old finished runs disappear", () => {
    const active = run(); active.id = "active"
    const recent = run("completed"); recent.id = "recent"; recent.updatedAt = 90000
    const old = run("completed"); old.id = "old"; old.updatedAt = 1000
    const paused = run("paused")
    expect(sidebarRuns([recent, old, active, paused], 100000).map(item => item.id)).toEqual(["active", "recent", "r"])
    expect(sidebarRuns([recent], 120000)).toHaveLength(0)
    expect(sidebarRuns([], 0)).toHaveLength(0)
  })
  test("a failure stays visible until its session starts newer work; the picker still lists it", () => {
    const failed = run("failed"); failed.id = "failed"; failed.originSessionID = "lead"; failed.createdAt = 100; failed.updatedAt = 200
    const earlier = run("completed"); earlier.id = "earlier"; earlier.originSessionID = "lead"; earlier.createdAt = 50; earlier.updatedAt = 150
    expect(sidebarRuns([failed, earlier], 999999).map(item => item.id)).toEqual(["failed"])
    const next = run(); next.id = "next"; next.originSessionID = "lead"; next.createdAt = 300; next.updatedAt = 300
    expect(sidebarRuns([failed, next], 999999).map(item => item.id)).toEqual(["next"])
    expect(sidebarRuns([failed, next], 999999, { superseded: true }).map(item => item.id)).toEqual(["next", "failed"])
    // Newer work in another session, or a blocked run needing a decision, never hides it.
    const other = { ...next, id: "other", originSessionID: "elsewhere" }
    expect(sidebarRuns([failed, other], 999999).map(item => item.id)).toContain("failed")
    const blocked = { ...failed, id: "blocked", state: "blocked" }
    expect(sidebarRuns([blocked, next], 999999).map(item => item.id)).toContain("blocked")
  })
  test("unknown usage is unavailable, not a fabricated zero", () => {
    expect(usageText(null)).toBe("Input unavailable · Output unavailable · Cost unavailable")
    expect(usageText({ inputTokens: 0 })).toBe("Input 0 · Output unavailable · Cost unavailable")
    expect(usageText({ inputTokens: 12, outputTokens: 8, cost: 0 })).toBe("Input 12 · Output 8 · Cost $0")
  })
  test("does not stringify private result metadata", () => {
    const value = run("completed")
    value.result = { reasoning: "secret" }
    expect(publicResult(value)).toBeUndefined()
    value.resultText = "Explicit public summary"
    expect(publicResult(value)).toBe("Explicit public summary")
    delete value.resultText
    value.result = "Public result"
    value.error = "Public error"
    expect(publicResult(value)).toBe("Public result")
    expect(value.error).toBe("Public error")
    expect(plain("hello\u001b[2J")).toBe("hello[2J")
  })
})

test("readability: completed fractions, display overrides and optional metadata", () => {
  expect(completion(1, 2)).toEqual({ text: "1 of 2 done", bar: "[■·]" })
  expect(badge({ state: "running", displayState: "paused" })).toBe("Ⅱ paused")
  const child = agent("running")
  expect(agentMeta(child, 10000)).toBe("")
  child.startedAt = 1000; child.usage = { cost: 0.023 }
  expect(agentMeta(child, 10000)).toBe("9s · $0.023")
  child.endedAt = 6000
  expect(agentMeta(child, 10000)).toBe("5s · $0.023")
  child.displayState = "done"
  expect(activeAgents({ ...run(), agents: [child] })).toEqual([])
  expect(controlActions({})).toEqual([])
  expect(controlActions({ state: "running" })).toEqual(["pause", "stop"])
  expect(controlActions({ displayState: "paused" })).toEqual(["resume", "stop"])
  expect(controlActions({ displayState: "failed" })).toEqual(["retry", "dismiss"])
  expect(controlActions({ state: "succeeded", displayState: "failed" })).toEqual(["retry", "dismiss"])
  expect(controlActions({ state: "stopped" })).toEqual(["retry", "dismiss"])
  expect(controlActions({ state: "succeeded", displayState: "done" })).toEqual(["dismiss"])
  for (const state of ["cancelled", "superseded"]) expect(controlActions({ state })).toEqual(["dismiss"])
  for (const state of ["running", "recovering", "paused", "blocked", "pending", "waiting"]) expect(controlActions({ state, displayState: "failed" })).not.toContain("dismiss")
})
test("details label earlier workflow attempts separately from recovery attempts", () => {
  const retried = run("running"); const step = agent("running")
  step.attempts.push({ attemptId: "old", sessionID: "s0", state: "failed", previousRun: true, tools: [], usage: null, error: { code: "NATIVE_FAILED", message: "boom" } })
  step.attempts.push({ attemptId: "new", sessionID: "s1", state: "dispatching", tools: [], usage: null })
  retried.agents.push(step)
  const text = runDetails(retried)
  expect(text).toContain("Previous workflow attempt — failed")
  expect(text).toContain("NATIVE_FAILED: boom")
  expect(text).toContain("Initial attempt — dispatching")
  expect(text).not.toContain("Recovery attempt")
})
