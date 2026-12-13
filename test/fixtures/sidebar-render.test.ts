import { expect, mock, spyOn, test } from "bun:test"
import { testRender } from "@opentui/solid"
import fixture from "./sidebar-live.json"
import { createSignal } from "solid-js"
import { createStore, produce } from "solid-js/store"

let context: any
mock.module("@opencode/plugin/tui", () => ({ Plugin: { define: (plugin: any) => plugin }, usePlugin: () => context }))
const { default: plugin } = await import("../../dist/tui.js")

for (const mode of ["live", "nested", "recovering", "restarted", "planning", "queued", "incomplete", "edges", "empty", "roadmap", "roadmap-picker", "roadmap-unavailable", "roadmap-empty"]) for (const expanded of [false, true]) {
  test("sidebar renders " + mode + (expanded ? " expanded" : " collapsed"), async () => {
    const snapshot: any = structuredClone(fixture.output)
    const roadmap = { id: "spec-one", title: "Checkout spec", specRef: "spec.md", revision: 1, updatedAt: 1, milestones: ["verified", "implemented", "unstable", "blocked"].map(status => ({ id: status, title: "Milestone " + status, status, currentFailures: [], runIds: [] })) }
    roadmap.milestones.push({ id: "billing", title: "Billing", status: "in_progress", currentFailures: [], runIds: [] } as any)
    if (mode.startsWith("roadmap")) snapshot.runs = []
    const roadmapSnapshot = { enabled: mode.startsWith("roadmap"), selectedRoadmapId: mode === "roadmap" ? roadmap.id : undefined, roadmaps: mode === "roadmap-picker" ? [roadmap, { ...roadmap, id: "spec-two" }] : mode === "roadmap" ? [roadmap] : [] }
    if (mode === "recovering") {
      Object.assign(snapshot.runs[0], { state: "recovering", displayState: "recovering" })
      Object.assign(snapshot.runs[0].agents[1], { state: "dispatching", displayState: "recovering", startedAt: null, endedAt: null })
      snapshot.runs[0].agents[1].attempts[0].state = "prepared"
    }
    if (mode === "restarted") snapshot.runs = [{ id: "restarted", title: "Restarted workflow", state: "recovering", restartCount: 3, createdAt: Date.now(), updatedAt: Date.now(), phases: [], agents: [] }]
    if (mode === "planning") {
      snapshot.runs = [{ id: "planner", title: "Planner", state: "running", phases: [{ id: "p", name: "Planning", state: "running" }], agents: [{ agentId: "a", label: "Plan ordered milestones", role: "reader", phase: "p", state: "running", attempts: [] }] }]
    }
    if(mode === "nested") snapshot.runs = [{id:"nested",title:"Factory",state:"running",phases:[{id:"p",name:"Decompose",state:"running",children:[{id:"w",name:"prd-decompose",kind:"workflow",callIndex:1,state:"running",children:[{id:"m",name:"Merge",state:"running"}]}]}],agents:[{agentId:"a",label:"merge agent",phase:"m",state:"running",attempts:[]}]}]
    if (mode === "queued") snapshot.runs = [{ id: "queued", title: "Queued workflow", state: "running", displayState: "queued", createdAt: Date.now(), updatedAt: Date.now(), phases: [], agents: [] }]
    if (mode === "incomplete") snapshot.runs = [{ id: "partial", title: "Workflow", state: "awaiting_approval", displayState: "incomplete", displayReason: "Launch was not authorized; no workflow execution started.", createdAt: 1000, updatedAt: 2000, phases: [], agents: [] }]
    if (mode === "edges") {
      snapshot.runs = ["failed", "blocked", "paused", "running"].map(state => ({ id: "run-" + state, state, title: "Edge " + state, createdAt: null, updatedAt: null, progress: { agentsTotal: 0, agentsDone: 0, agentsRunning: 0, agentsFailed: 0 }, phases: null, agents: [] }))
      snapshot.runs.push({ id: "undefined", state: "running", title: "Undefined fields", agents: [], phases: undefined, progress: undefined })
    }
    const choices: any = {}
    choices["roadmap.compact.v2/test/spec-one"] = { expanded, seenAt: Date.now() }
    for (const item of snapshot.runs) {
      choices[item.id] = { expanded, seenAt: Date.now() }
      for (const phase of item.phases ?? []) choices[item.id + "/phase/" + phase.id] = { expanded, seenAt: Date.now() }
    }
    let slot: any
    const color = "#aaaaaa"
    context = {
      theme: { text: { base: color, muted: color }, status: { error: color, success: color, warning: color }, syntax: {}, accent: color },
      storage: { memory: () => [snapshot, (fn: any) => fn(snapshot)], store: () => [{ choices }, async (fn: any) => fn({ choices })] },
      client: { rpc: (definition: any) => definition.id === "ultracode.roadmaps" ? { list: async () => { if (mode === "roadmap-unavailable") throw Error("offline"); return roadmapSnapshot } } : { snapshot: async () => snapshot } },
      ui: { slot: (value: any) => { slot = value.render; return () => {} }, router: { current: () => ({ type: "session", sessionID: "test" }) }, toast: { show: () => {} } },
      keymap: { layer: () => {} }, data: { location: { default: () => ({}) }, listen: () => () => {} },
    }
    const cleanup = plugin.setup(context)
    let setup: Awaited<ReturnType<typeof testRender>> | undefined
    try {
      setup = await testRender(() => slot({ sessionID: "test" }), { width: 80, height: 100 })
      await setup.renderOnce()
      const text = setup.captureCharFrame()
      if (mode !== "empty") expect(text.length).toBeGreaterThan(0)
      expect(text).not.toContain("Resumed after restart")
      if (mode === "restarted") expect(text).toContain(" · restarts 3")
      else expect(text).not.toContain(" · restarts ")
      if (mode === "roadmap") {
        expect(text).toContain("Checkout spec")
        expect(text).toContain("1 verified · 1 in progress · 1 awaiting verification · 1 unresolved · 1 blocked")
        expect(text).not.toContain("Now · Billing")
        expect(text).not.toContain("%")
        if (expanded) { expect(text).toContain("Milestone unstable"); expect(text).not.toContain("[next]") }
        else expect(text).not.toContain("Milestone verified")
      }
      if (mode === "roadmap-picker") { expect(text.trim()).toBe(""); expect(text).not.toContain("Checkout spec") }
      if (mode === "roadmap-unavailable") expect(text).toContain("Roadmaps unavailable")
      if (mode === "roadmap-empty") { expect(text.trim()).toBe(""); expect(text).not.toContain("Choose roadmap (0)") }
      if (mode === "queued") {
        expect(text).toContain("○ queued")
        expect(text).not.toContain("Discovering subtasks")
        expect(text).not.toContain("● running")
        if (expanded) { expect(text).toContain("Waiting for workflow capacity"); expect(text).toContain("stop") }
      }
      if (mode === "recovering") expect(text).toContain("recovering")
      if (mode === "incomplete") {
        expect(text).toContain("Launch incomplete"); expect(text).not.toContain("Discovering subtasks"); expect(text).not.toContain("● running"); expect(text).not.toContain("failed")
        if (expanded) { expect(text).toContain("Launch was not authorized"); expect(text).toContain("no workflow execution started."); expect(text).toContain("[stop]"); for (const action of ["pause", "resume", "retry", "dismiss"]) expect(text).not.toContain("[" + action + "]") }
      }
      if (mode === "edges") expect(text).toContain("Edge running")
      if (mode === "edges" && expanded) { expect(text).toContain("Discovering subtasks"); expect(text).not.toContain("provider retry"); expect(text).toContain("[retry]"); expect(text).toContain("resume") }
      if (mode === "edges") expect(text).toContain("[dismiss]")
      if (mode === "recovering" && expanded) expect(text).toContain("Review and verify recovery")
      if(mode === "nested" && expanded) {expect(text).toContain("prd-decompose");expect(text).toContain("Merge");expect(text).toContain("merge agent");expect(text.match(/Decompose/g)).toHaveLength(1)}
      if (mode === "planning" && expanded) {
        expect(text.match(/Planning/g)).toHaveLength(1)
        expect(text).toContain("Plan ordered milestones")
        expect(text).toContain("Planner")
        expect(text).not.toContain("[]")
      }
    } finally { cleanup(); setup?.renderer.destroy() }
  })
}

test("roadmap picker persists selection through the registered RPC and keeps stale data", async () => {
  const roadmap = { id: "selected", title: "Durable spec", specRef: "spec.md", revision: 1, createdAt: 1, updatedAt: 1, milestones: [], history: [] }
  let selectedRoadmapId: string | undefined
  let offline = false
  let commands: any[] = []
  let slot: any
  const writes: any[] = []
  const snapshot = { runs: [] }
  context = {
    theme: { text: { base: "#aaaaaa", muted: "#aaaaaa" } },
    storage: { memory: () => [snapshot, (fn: any) => fn(snapshot)], store: () => [{ choices: {} }, async () => {}] },
    client: { rpc: (definition: any) => {
      if (definition.id === "ultracode.roadmaps") return { list: async () => { if (offline) throw Error("offline"); return { enabled: true, roadmaps: [roadmap, { ...roadmap, id: "other" }], selectedRoadmapId } } }
      if (definition.id === "ultracode.roadmap") return { request: async (input: any) => { writes.push(input); selectedRoadmapId = input.roadmapId; return roadmap } }
      return { snapshot: async () => snapshot }
    } },
    ui: { slot: (value: any) => { slot = value.render; return () => {} }, router: { current: () => ({ type: "session", sessionID: "test" }) }, toast: { show: () => {} }, dialog: { select: async () => "selected" } },
    keymap: { layer: (value: any) => { commands.push(...value().commands) } }, data: { location: { default: () => ({}) }, listen: () => () => {} },
  }
  const cleanup = plugin.setup(context)
  const setup = await testRender(() => slot({ sessionID: "test" }), { width: 54, height: 20 })
  try {
    await setup.renderOnce()
    expect(setup.captureCharFrame().trim()).toBe("")
    await commands.find(command => command.id === "ultracode.roadmaps").run()
    expect(writes).toEqual([{ sessionId: "test", operation: "select", roadmapId: "selected" }])
    await setup.renderOnce()
    expect(setup.captureCharFrame()).toContain("Durable spec")
    offline = true
    await commands.find(command => command.id === "ultracode.roadmaps").run()
    await setup.renderOnce()
    expect(setup.captureCharFrame()).toContain("Stale · roadmap refresh unavailable")
    expect(setup.captureCharFrame()).toContain("Durable spec")
  } finally { cleanup(); setup.renderer.destroy() }
})


function roadmapContext(list: (input: any) => Promise<any>, choices: any = {}) {
  const snapshot = { runs: [] }
  const [stored, setStored] = createStore({ choices })
  let slot: any
  let dialog: any
  let commands: any[] = []
  const [session, setSession] = createSignal("a")
  context = {
    theme: { text: { base: "#aaaaaa", muted: "#aaaaaa" } },
    storage: { memory: () => [snapshot, (fn: any) => fn(snapshot)], store: () => [stored, async (fn: any) => setStored(produce(fn))] },
    client: { rpc: (definition: any) => definition.id === "ultracode.roadmaps" ? { list } : { snapshot: async () => snapshot } },
    ui: { slot: (value: any) => { slot = value.render; return () => {} }, router: { current: () => ({ type: "session", sessionID: session() }) }, toast: { show: () => {} }, dialog: { set: () => {}, show: (value: any) => { dialog = value } } },
    keymap: { layer: (value: any) => { commands.push(...value().commands) } }, data: { location: { default: () => ({}) }, listen: () => () => {} },
  }
  return { render: () => slot({ get sessionID() { return session() } }), setSession, dialog: () => dialog, commands: () => commands }
}
const largeRoadmap = () => ({ id: "one", title: "Roadmap title " + "very long ".repeat(15), specRef: "spec.md", revision: 1, updatedAt: 1, milestones: Array.from({ length: 31 }, (_, i) => ({ id: String(i), title: "Milestone " + i + " " + "long title ".repeat(20), status: "planned", currentFailures: [], runIds: [] })) })

test("roadmap polling stops on owned-child rejection but retries on the next tab after an outage", async () => {
  const requests: string[] = []
  const harness = roadmapContext(async ({ sessionId }) => {
    requests.push(sessionId)
    if (sessionId === "a") throw { type: "action.rejected", data: { code: "ACTION_OWNED_CHILD_DENIED" } }
    if (requests.length === 2) throw { type: "rpc.unavailable", message: "HTTP 503" }
    return { enabled: true, roadmaps: [{ ...largeRoadmap(), title: "Recovered spec", milestones: [] }], selectedRoadmapId: "one" }
  })
  const showToast = mock(() => {})
  const select = mock(async () => undefined)
  context.ui.toast.show = showToast
  context.ui.dialog.select = select
  const timers = new Map<ReturnType<typeof setTimeout>, () => void>()
  const schedule = globalThis.setTimeout, cancel = globalThis.clearTimeout
  const timeout = spyOn(globalThis, "setTimeout").mockImplementation((fn, ms, ...args) => {
    const id = schedule(fn, ms, ...args)
    if (ms === 10_000) timers.set(id, fn as () => void)
    return id
  })
  const clear = spyOn(globalThis, "clearTimeout").mockImplementation(id => { timers.delete(id as ReturnType<typeof setTimeout>); cancel(id) })
  const cleanup = plugin.setup(context)
  const setup = await testRender(harness.render, { width: 46, height: 20 })
  try {
    await setup.renderOnce()
    expect(requests).toEqual(["a"])
    expect(timers.size).toBe(0)
    expect(setup.captureCharFrame().trim()).toBe("")
    expect(showToast).not.toHaveBeenCalled()
    await harness.commands().find(command => command.id === "ultracode.roadmaps").run()
    expect(showToast).toHaveBeenCalledTimes(1)
    expect(showToast).toHaveBeenCalledWith({ message: "Roadmaps belong to the lead session.", variant: "error" })
    expect(select).not.toHaveBeenCalled()
    expect(requests).toEqual(["a"])
    harness.setSession("b")
    await setup.renderOnce()
    expect(requests).toEqual(["a", "b"])
    expect(setup.captureCharFrame()).toContain("Roadmaps unavailable")
    expect(timers.size).toBe(1)
    const [id, tick] = timers.entries().next().value!
    clearTimeout(id); tick()
    await setup.renderOnce()
    expect(requests).toEqual(["a", "b", "b"])
    expect(setup.captureCharFrame()).toContain("Recovered spec")
    expect(timers.size).toBe(1)
  } finally { cleanup(); setup.renderer.destroy(); timeout.mockRestore(); clear.mockRestore() }
})

test("same-project unrelated tabs never show an unselected sole roadmap, including stale A-B-A responses", async () => {
  const roadmap = largeRoadmap()
  const requests: { sessionId: string; resolve: (value: any) => void }[] = []
  const harness = roadmapContext(({ sessionId }) => new Promise(resolve => requests.push({ sessionId, resolve })))
  const cleanup = plugin.setup(context)
  const setup = await testRender(harness.render, { width: 46, height: 40 })
  const answer = (index: number, selectedRoadmapId?: string) => requests[index]!.resolve({ enabled: true, roadmaps: [roadmap], selectedRoadmapId })
  try {
    await setup.renderOnce()
    answer(0, "one")
    await setup.renderOnce()
    expect(setup.captureCharFrame()).toContain("Roadmap")
    harness.setSession("b")
    await setup.renderOnce()
    expect(setup.captureCharFrame().trim()).toBe("")
    answer(1)
    await setup.renderOnce()
    expect(setup.captureCharFrame().trim()).toBe("")
    // Returning to A shows its own last accepted roadmap at once, before the fresh response arrives.
    harness.setSession("a")
    await setup.renderOnce()
    expect(setup.captureCharFrame()).toContain("Roadmap")
    harness.setSession("b")
    await setup.renderOnce()
    expect(setup.captureCharFrame().trim()).toBe("") // B's cached snapshot has no selection; A's never leaks into B.
    harness.setSession("a")
    await setup.renderOnce()
    expect(setup.captureCharFrame()).toContain("Roadmap")
    answer(4) // Fresh response for A clears its selection and replaces the cached copy.
    await setup.renderOnce()
    expect(setup.captureCharFrame().trim()).toBe("")
    answer(2, "one") // Superseded request for the same session must not revive its old selection.
    await setup.renderOnce()
    expect(setup.captureCharFrame().trim()).toBe("")
    answer(3, "one") // Other tab must not overwrite the active tab either.
    await setup.renderOnce()
    expect(setup.captureCharFrame().trim()).toBe("")
    harness.setSession("b")
    await setup.renderOnce()
    expect(setup.captureCharFrame().trim()).toBe("") // B's late "one" was never accepted, so it was never cached.
    harness.setSession("a")
    await setup.renderOnce()
    expect(setup.captureCharFrame().trim()).toBe("") // A's cache holds the fresh unselected response, not the superseded one.
  } finally { cleanup(); setup.renderer.destroy() }
})

for (const width of [26, 46]) test("all milestones render fully below running workflows without nested scrolling at width " + width, async () => {
 const roadmap = largeRoadmap()
 const reason = "Validation needs the complete recorded explanation " + "with relevant context ".repeat(8) + "REASON END"
 roadmap.title += " ROADMAP END"
 const statuses = ["verified", "in_progress", "implemented", "unstable", "blocked", "planned"]
 roadmap.milestones = Array.from({ length: 34 }, (_, i) => ({ ...roadmap.milestones[0]!, id: String(i), title: "M" + String(i).padStart(2, "0") + " Milestone " + (i === 33 ? "long title ".repeat(20) + "TITLE END" : ""), status: i === 33 ? "unstable" : statuses[i % 6]!, currentFailures: i === 33 ? [{ kind: "verification_failed", summary: reason + "\n    at hidden stack trace", at: 1 }] as any : [] }))
 const harness = roadmapContext(async () => ({ enabled: true, roadmaps: [roadmap], selectedRoadmapId: "one" }), { "roadmap.compact.v2/a/one": { expanded: true, seenAt: Date.now() } })
 const snapshot = { runs: [{ id: "active", title: "Running workflow first", state: "running", agents: [], phases: [], createdAt: Date.now(), updatedAt: Date.now() }] }
 context.storage.memory = () => [snapshot, (fn: any) => fn(snapshot)]
 const rpc = context.client.rpc
 context.client.rpc = (definition: any) => definition.id === "ultracode.view.v1" ? { snapshot: async () => snapshot } : rpc(definition)
 const cleanup = plugin.setup(context)
 const setup = await testRender(harness.render, { width, height: 600 })
 try {
  await setup.renderOnce()
  const text = setup.captureCharFrame()
  const compact = text.replace(/\s+/g, " ")
  expect(text.indexOf("Running workflow first")).toBeLessThan(text.indexOf("Roadmap"))
  expect(compact).toContain("ROADMAP END")
  expect(compact).toContain("TITLE END")
  expect(compact).not.toContain("REASON END")
  expect(text).toContain("Validation")
  expect([...text.matchAll(/M[0-9]{2} Milestone/g)].map(match => match[0])).toEqual(roadmap.milestones.map(item => item.title.slice(0, 13)))
  for (const label of ["✓ verified", "● in progress", "◇ awaiting verification", "! unresolved", "■ blocked", "○ pending"]) expect(text).toContain(label)
  for (const forbidden of ["Secret goal", "Secret acceptance", "Evidence", "[next]", "[prev]", "hidden stack trace"]) expect(text).not.toContain(forbidden)
  expect(harness.dialog()).toBeUndefined()
 } finally { cleanup(); setup.renderer.destroy() }
})

for (const width of [30, 80]) for (const mode of ["both", "roadmap-only", "unselected", "disabled"]) test(`roadmap spacing ${mode} at width ${width}`, async () => {
 const roadmap = { ...largeRoadmap(), title: "Selected spec", milestones: [] }
 const selectedRoadmapId = mode === "unselected" || mode === "disabled" ? undefined : roadmap.id
 const harness = roadmapContext(async () => ({ enabled: mode !== "disabled", roadmaps: [roadmap], selectedRoadmapId }), { active: { expanded: true, seenAt: Date.now() } })
 const snapshot = { runs: mode === "roadmap-only" ? [] : [{ id: "active", title: "Workflow", state: "running", originSessionID: "a", agents: [], phases: [], createdAt: Date.now(), updatedAt: Date.now() }] }
 context.storage.memory = () => [snapshot, (fn: any) => fn(snapshot)]
 const rpc = context.client.rpc
 context.client.rpc = (definition: any) => definition.id === "ultracode.view.v1" ? { snapshot: async () => snapshot } : rpc(definition)
 const cleanup = plugin.setup(context)
 const setup = await testRender(harness.render, { width, height: 30 })
 try {
  await setup.renderOnce()
  const rows = setup.captureCharFrame().split("\n").map(row => row.trim())
  const controls = rows.findIndex(row => row.includes("[pause]") && row.includes("[stop]"))
  const heading = rows.findIndex(row => row.includes("Roadmap"))
  if (mode === "both") {
   expect(controls).toBeGreaterThanOrEqual(0)
   expect(rows[controls + 1]).toBe("")
   expect(heading).toBe(controls + 2)
  } else if (mode === "roadmap-only") {
   expect(controls).toBe(-1)
   expect(heading).toBe(0)
  } else {
   expect(heading).toBe(-1)
   expect(controls).toBeGreaterThanOrEqual(0)
   expect(setup.renderer.root.getChildren()[0]!.height).toBe(controls + 1)
  }
 } finally { cleanup(); setup.renderer.destroy() }
})

test("roadmap keeps keyboard collapse and selection controls without scroll-only key handling", async () => {
 const roadmap = largeRoadmap()
 roadmap.title = "Keyboard roadmap"
 roadmap.milestones.forEach((item, index) => { item.title = "Milestone " + index })
 const harness = roadmapContext(async () => ({ enabled: true, roadmaps: [roadmap], selectedRoadmapId: "one" }), { "roadmap.compact.v2/a/one": { expanded: false, seenAt: Date.now() } })
 const cleanup = plugin.setup(context)
 const setup = await testRender(harness.render, { width: 30, height: 150 })
 try {
  await setup.renderOnce()
  expect(setup.captureCharFrame()).not.toContain("Milestone 30")
  harness.commands().find(command => command.id === "ultracode.roadmap-focus").run()
  await setup.mockInput.pressKey("\r")
  await setup.renderOnce()
  expect(setup.captureCharFrame()).toContain("Milestone 30")
  await setup.mockInput.pressKey("\r")
  await setup.renderOnce()
  expect(setup.captureCharFrame()).not.toContain("Milestone 30")
  expect(harness.dialog()).toBeUndefined()
  setup.mockInput.pressEscape()
 } finally { cleanup(); setup.renderer.destroy() }
})


for (const expanded of [false, true]) test("terminal dismiss calls the authorized RPC and follows refreshed visibility " + expanded, async () => {
 const failed = { id: "failed-one", title: "Failed workflow", state: "failed", originSessionID: "origin", agents: [], phases: [], createdAt: Date.now(), updatedAt: Date.now() }
 const active = { ...failed, id: "active-one", title: "Active workflow", state: "running" }
 let backendRuns = [failed, active]
 const [snapshot, update] = createStore({ runs: backendRuns })
 const writes: any[] = []
 let refreshes = 0
 let dismissed = false
 let slot: any
 context = {
  theme: { text: { base: "#aaaaaa", muted: "#aaaaaa" } },
  storage: { memory: () => [snapshot, (fn: any) => update(produce(fn))], store: () => [{ choices: { "failed-one": { expanded, seenAt: Date.now() } } }, async () => {}] },
  client: { rpc: (definition: any) => {
   if (definition.id === "ultracode.roadmaps") return { list: async () => ({ enabled: false, roadmaps: [] }) }
   if (definition.id === "ultracode.actions.v1") {
    expect(definition.methods.request.input.properties.action.enum).toContain("dismiss")
    return { request: async (input: any) => { writes.push(input); dismissed = true; return { text: "Workflow dismissed" } } }
   }
   return { snapshot: async () => { refreshes++; if (dismissed) backendRuns = [active]; return { runs: backendRuns } } }
  } },
  ui: { slot: (value: any) => { slot = value.render; return () => {} }, router: { current: () => ({ type: "session", sessionID: "caller" }) }, toast: { show: () => {} } },
  keymap: { layer: () => {} }, data: { location: { default: () => ({}) }, listen: () => () => {} },
 }
 const cleanup = plugin.setup(context)
 const setup = await testRender(() => slot({ sessionID: "caller" }), { width: 70, height: 30 })
 try {
  await setup.renderOnce()
  const lines = setup.captureCharFrame().split("\n")
  const row = lines.findIndex(line => line.includes("[dismiss]"))
  expect(row).toBeGreaterThanOrEqual(0)
  expect(lines.filter(line => line.includes("[dismiss]"))).toHaveLength(1)
  const before = refreshes
  await setup.mockMouse.click(lines[row]!.indexOf("[dismiss]") + 2, row)
  await setup.renderOnce()
  expect(writes).toEqual([{ sessionID: "caller", action: "dismiss", id: "failed-one" }])
  expect(refreshes).toBeGreaterThan(before)
  expect(setup.captureCharFrame()).not.toContain("Failed workflow")
  expect(setup.captureCharFrame()).toContain("Active workflow")
 } finally { cleanup(); setup.renderer.destroy() }
})


for (const width of [18, 26, 80]) test("roadmap failure overview bounds each reason to one row at width " + width, async () => {
 const command = "bun test /private/workspace/" + "RAW_COMMAND_SENTINEL".repeat(120) + "\n\u001b[31mlog dump\u001b[0m"
 const checks = Array.from({ length: 7 }, () => ({ command, exitCode: 1 }))
 const summaries = [
  { summary: "Generated failure", checks },
  { summary: checks.map(check => check.command + " (exit 1)").join("; ") },
  { summary: "Verification evidence unavailable: " + command },
  { summary: "\u001b[31mMissing credentials\u001b[0m\nStack trace" },
  { summary: "LONG_TOKEN_SENTINEL".repeat(150) },
  { summary: "Waiting for review of the requested changes and confirmation from the service owner before continuing work" },
 ]
 const roadmap = { ...largeRoadmap(), title: "Spec", milestones: summaries.map((failure, index) => ({ id: String(index), title: "R0" + (index + 1), status: index === 3 ? "blocked" : "unstable", currentFailures: [{ kind: "verification_failed", at: 1, ...failure }], runIds: [] })) }
 const harness = roadmapContext(async () => ({ enabled: true, selectedRoadmapId: "one", roadmaps: [roadmap] }), { "roadmap.compact.v2/a/one": { expanded: true, seenAt: Date.now() } })
 const cleanup = plugin.setup(context)
 const setup = await testRender(harness.render, { width, height: 70 })
 try {
  await setup.renderOnce()
  const text = setup.captureCharFrame()
  const lines = text.split("\n")
  for (const forbidden of ["RAW_COMMAND", "LONG_TOKEN", "bun test", "/private", "exit 1", "log dump", "Stack trace", "Generated failure"]) expect(text).not.toContain(forbidden)
  expect(text).toContain("7 checks failed")
  expect(lines.filter(line => line.includes("! unresolved"))).toHaveLength(5)
  expect(text).toContain("■ blocked")
  const positions = roadmap.milestones.map(item => lines.findIndex(line => line.trim() === item.title))
  expect(positions.every(row => row >= 0)).toBe(true)
  for (let index = 1; index < positions.length; index++) expect(positions[index]! - positions[index - 1]!).toBe(4)
  // Title, status, one clipped reason, then the existing blank separator.
  for (const row of positions) { expect(lines[row + 2]!.trim()).not.toBe(""); expect(lines[row + 3]!.trim()).toBe("") }
  if (width === 80) { expect(text).toContain("Verification unavailable"); expect(text).toContain("Missing credentials"); expect(text).toContain("Waiting for review") }
 } finally { cleanup(); setup.renderer.destroy() }
})

test("changed workflow snapshots retain keyed rows and update reactive content and membership", async () => {
 const timestamp = Date.now()
 const agent = (agentId: string, phase?: string) => ({ agentId, label: "Agent " + agentId, role: "reader", phase, state: "running", attempts: [{ attemptId: agentId, sessionID: "child-" + agentId, state: "running", tools: [], usage: null }] })
 let backend: any[] = [{ id: "one", title: "Workflow one", state: "running", createdAt: timestamp - 1000, updatedAt: timestamp, phases: [{ id: "p", name: "Phase p", state: "running", children: [{ id: "nested", name: "Nested", state: "running" }] }, { id: "q", name: "Phase q", state: "running" }], agents: [agent("a", "p"), agent("b", "p"), agent("c", "q"), agent("loose")] }, { id: "two", title: "Workflow two", state: "running", createdAt: timestamp, updatedAt: timestamp, phases: [], agents: [] }]
 const initial = backend
 const [snapshot, update] = createStore<{ runs: any[] }>({ runs: [] })
 const [stored, setStored] = createStore({ choices: Object.fromEntries(["one", "two", "one/phase/p", "one/phase/q", "one/phase/nested"].map(id => [id, { expanded: true, seenAt: timestamp }])) })
 let slot: any
 let commands: any[] = []
 const navigated: string[] = []
 context = {
  theme: { text: { base: "#aaaaaa", muted: "#aaaaaa" } },
  storage: { memory: () => [snapshot, (fn: any) => update(produce(fn))], store: () => [stored, async (fn: any) => setStored(produce(fn))] },
  client: { rpc: (definition: any) => definition.id === "ultracode.roadmaps" ? { list: async () => ({ enabled: false, roadmaps: [] }) } : { snapshot: async () => ({ runs: backend }) } },
  ui: { slot: (value: any) => { slot = value.render; return () => {} }, router: { current: () => ({ type: "session", sessionID: "a" }), navigate: ({ sessionID }: any) => navigated.push(sessionID) }, toast: { show: () => {} }, dialog: { select: async () => undefined } },
  keymap: { layer: (value: any) => { commands.push(...value().commands) } }, data: { session: { sync: async () => {} }, location: { default: () => ({}) }, listen: () => () => {} },
 }
 const cleanup = plugin.setup(context)
 const setup = await testRender(() => slot({ sessionID: "a" }), { width: 100, height: 60 })
 const refresh = async () => { await commands.find(command => command.id === "ultracode.workflows").run(); await setup.renderOnce() }
 const nodeIDs = () => { const ids = new Set<number>(); const visit = (node: any) => { ids.add(node.num); for (const child of node.getChildren?.() ?? []) visit(child) }; visit(setup.renderer.root); return ids }
 try {
  await setup.renderOnce()
  const run = snapshot.runs[0]!
  const other = snapshot.runs[1]!
  const [a, b, c] = run.agents
  const [p, q] = run.phases
  const nested = p.children[0]
  const before = nodeIDs()
  backend = structuredClone(backend)
  Object.assign(backend[0], { title: "Renamed workflow", updatedAt: timestamp + 1000, progress: { agentsTotal: 4, agentsDone: 1, agentsRunning: 3, agentsFailed: 0 } })
  Object.assign(backend[0].agents[0], { label: "Changed agent", state: "done", current: "New tool", startedAt: timestamp - 2000, endedAt: timestamp, sessionID: "new-child" })
  backend[0].agents[0].attempts[0].tools = [{ tool: "read", state: "done", title: "Updated tool" }]
  backend[0].phases[0].name = "Renamed phase"
  await refresh()
  expect(snapshot.runs[0]).toBe(run)
  expect(snapshot.runs[1]).toBe(other)
  expect(run.agents[0]).toBe(a)
  expect(run.phases[0]).toBe(p)
  expect(run.phases[0].children[0]).toBe(nested)
  expect([...nodeIDs()].every(id => before.has(id))).toBe(true)
  expect(a.current).toBe("New tool")
  expect(a.endedAt).toBe(timestamp)
  expect(a.attempts[0].tools[0].title).toBe("Updated tool")
  expect(initial[0].agents[0].label).toBe("Agent a")
  let frame = setup.captureCharFrame()
  for (const text of ["Renamed workflow", "Renamed phase", "Changed agent", "1 of 4 agents finished"]) expect(frame).toContain(text)
  const row = frame.split(String.fromCharCode(10)).findIndex(line => line.includes("Changed agent"))
  await setup.mockMouse.click(8, row)
  expect(navigated).toEqual(["new-child"])
  backend = structuredClone(backend)
  backend[0].agents = [backend[0].agents[1], backend[0].agents[0], agent("new", "p"), backend[0].agents[2]]
  backend[0].phases.reverse()
  backend.reverse()
  await refresh()
  expect(snapshot.runs[0]).toBe(other)
  expect(snapshot.runs[1]).toBe(run)
  expect(run.agents.slice(0, 2)).toEqual([b, a])
  expect(run.agents[0]).toBe(b)
  expect(run.agents[1]).toBe(a)
  expect(run.agents[3]).toBe(c)
  expect(run.phases[0]).toBe(q)
  expect(run.phases[1]).toBe(p)
  frame = setup.captureCharFrame()
  expect(frame.indexOf("Agent b")).toBeLessThan(frame.indexOf("Changed agent"))
  expect(frame).toContain("Agent new")
  expect(frame).not.toContain("Agent loose")
  backend = structuredClone(backend)
  const next = backend.find(run => run.id === "one")
  next.agents.find((agent: any) => agent.agentId === "b").phase = "q"
  next.phases[1].children = []
  delete next.agents.find((agent: any) => agent.agentId === "a").current
  await refresh()
  expect(a.current).toBeUndefined()
  frame = setup.captureCharFrame()
  expect(frame).not.toContain("Nested")
  expect(frame.indexOf("Agent b")).toBeLessThan(frame.indexOf("Renamed phase"))
  const phaseRow = frame.split(String.fromCharCode(10)).findIndex(line => line.includes("Renamed phase"))
  await setup.mockMouse.click(0, phaseRow)
  await setup.renderOnce()
  expect(setup.captureCharFrame()).not.toContain("Changed agent")
  await refresh()
  expect(setup.captureCharFrame()).not.toContain("Changed agent")
  await setup.mockMouse.click(0, phaseRow)
  await setup.renderOnce()
  backend = structuredClone(backend)
  const latest = backend.find(run => run.id === "one")
  latest.phases.push({ id: "added", name: "Added phase", state: "running" })
  latest.agents.push(agent("added", "added"))
  latest.agents = latest.agents.filter((agent: any) => agent.agentId !== "c")
  latest.phases = latest.phases.filter((phase: any) => phase.id !== "q")
  backend = [latest]
  await refresh()
  expect(snapshot.runs).toHaveLength(1)
  expect(snapshot.runs[0]).toBe(run)
  expect(run.phases[0]).toBe(p)
  frame = setup.captureCharFrame()
  expect(frame).toContain("Added phase")
  expect(frame).toContain("Agent added")
  expect(frame).not.toContain("Phase q")
  expect(frame).not.toContain("Agent c")
  expect(frame).not.toContain("Workflow two")
 } finally { cleanup(); setup.renderer.destroy() }
})

// Opt-in, bounded diagnostic: timings are observations, never pass/fail thresholds.
if (process.env.ULTRACODE_SIDEBAR_PERF === "1") for (const expanded of [false, true]) test("frontend performance diagnostic " + (expanded ? "expanded" : "collapsed"), async () => {
 const runCount = Number(process.env.ULTRACODE_SIDEBAR_PERF_RUNS ?? 10)
 const agentCount = Number(process.env.ULTRACODE_SIDEBAR_PERF_AGENTS ?? 100)
 const phaseCount = Number(process.env.ULTRACODE_SIDEBAR_PERF_PHASES ?? 20)
 expect(runCount).toBeGreaterThan(0)
 expect(runCount).toBeLessThanOrEqual(30)
 expect(agentCount).toBeGreaterThan(0)
 expect(agentCount).toBeLessThanOrEqual(1000)
 expect(phaseCount).toBeGreaterThan(0)
 expect(phaseCount).toBeLessThanOrEqual(100)
 const timestamp = Date.now()
 const makeRuns = (session: string) => Array.from({ length: runCount }, (_, r) => ({
  id: session + "-" + r, title: "Workflow " + session + " " + r, originSessionID: session, state: "running", createdAt: timestamp - 3600000, updatedAt: timestamp,
  phases: Array.from({ length: phaseCount }, (_, p) => ({ id: "p" + p, name: "Phase " + p, state: "running" })),
  agents: Array.from({ length: agentCount }, (_, a) => ({ agentId: "a" + a, label: "Agent " + a, role: "reader", phase: "p" + (a % phaseCount), state: a === 0 ? "running" : "done", attempts: [{ attemptId: "attempt-" + a, sessionID: "child-" + a, state: "done", tools: [], usage: null }] })),
 }))
 const sessions = { a: makeRuns("a"), b: makeRuns("b") }
 const payload = "Recorded evidence ".repeat(64)
 const roadmap: any = { id: "perf", title: "Performance roadmap", specRef: "spec.md", revision: 1, updatedAt: timestamp,
  milestones: Array.from({ length: 100 }, (_, i) => ({ id: "m" + i, title: "Milestone " + String(i).padStart(3, "0"), status: i % 2 ? "verified" : "unstable", runIds: [], currentFailures: Array.from({ length: 20 }, (_, e) => ({ kind: "verification_failed", at: e, summary: payload.slice(0, 280), checks: [{ command: "bun test " + payload, exitCode: 1 }] })) })),
 }
 const roadmapSnapshot = { enabled: true, selectedRoadmapId: "perf", roadmaps: [roadmap] }
 const choices: any = {}
 for (const [session, runs] of Object.entries(sessions)) {
  choices["roadmap.compact.v2/" + session + "/perf"] = { expanded, seenAt: timestamp }
  for (const run of runs) {
   choices[run.id] = { expanded, seenAt: timestamp }
   for (const phase of run.phases) choices[run.id + "/phase/" + phase.id] = { expanded, seenAt: timestamp }
  }
 }
 const [snapshot, update] = createStore<{ runs: any[] }>({ runs: [] })
 const [stored, setStored] = createStore({ choices })
 const [session, setSession] = createSignal("a")
 const pending: { sessionID: "a" | "b"; resolve: (value: any) => void }[] = []
 let slot: any
 let storeWrites = 0
 let commands: any[] = []
 context = {
  theme: { text: { base: "#aaaaaa", muted: "#aaaaaa" } },
  storage: { memory: () => [snapshot, (fn: any) => { storeWrites++; update(produce(fn)) }], store: () => [stored, async (fn: any) => setStored(produce(fn))] },
  client: { rpc: (definition: any) => definition.id === "ultracode.roadmaps" ? { list: async () => roadmapSnapshot } : { snapshot: ({ sessionID, view }: any) => view === "full" ? Promise.resolve({ runs: snapshot.runs }) : new Promise(resolve => pending.push({ sessionID, resolve })) } },
  ui: { slot: (value: any) => { slot = value.render; return () => {} }, router: { current: () => ({ type: "session", sessionID: session() }) }, toast: { show: () => {} }, dialog: { select: async () => undefined } },
  keymap: { layer: (value: any) => { commands.push(...value().commands) } }, data: { location: { default: () => ({}) }, listen: () => () => {} },
 }
 const stringify = JSON.stringify
 const serialization: { workflow: number; roadmap: number; calls: number } = { workflow: 0, roadmap: 0, calls: 0 }
 JSON.stringify = function(value: any, ...args: any[]) {
  const kind = Array.isArray(value) && value[0]?.agents ? "workflow" : value?.roadmaps ? "roadmap" : undefined
  const start = performance.now()
  try { return (stringify as any)(value, ...args) }
  finally { if (kind) { serialization[kind] += performance.now() - start; serialization.calls++ } }
 } as typeof JSON.stringify
 const measure = async (name: string, operation: () => void | Promise<void>) => {
  const before = { ...serialization }
  const writes = storeWrites
  const start = performance.now()
  await operation()
  await setup.renderOnce()
  const ms = performance.now() - start
  return { name, ms: +ms.toFixed(2), workflowEqualityMs: +(serialization.workflow - before.workflow).toFixed(2), roadmapEqualityMs: +(serialization.roadmap - before.roadmap).toFixed(2), stringifyCalls: serialization.calls - before.calls, storeWrites: storeWrites - writes }
 }
 const nodeIDs = () => {
  const ids = new Set<number>()
  const visit = (node: any) => { ids.add(node.num); for (const child of node.getChildren?.() ?? []) visit(child) }
  visit(setup.renderer.root)
  return ids
 }
 const answer = (runs?: any[]) => { const request = pending.shift(); expect(request).toBeDefined(); request!.resolve({ runs: runs ?? sessions[request!.sessionID] }) }
 const cleanup = plugin.setup(context)
 const initialStart = performance.now()
 const setup = await testRender(() => slot({ get sessionID() { return session() } }), { width: 80, height: 60 })
 try {
  const initial = await measure("initial response + render", () => answer())
  const initialMountMs = performance.now() - initialStart
  const nodesBefore = nodeIDs()
  // Trigger a refresh through the public command, but resolve only after its RPC is pending.
  // The timed part includes the picker's option derivation, not dialog interaction or RPC latency.
  const next = structuredClone(sessions.a)
  next[0]!.agents[0]!.label = "Updated one agent"
  const refresh = commands.find(command => command.id === "ultracode.workflows").run()
  const updateTiming = await measure("same-session one-agent response + render + picker derivation", async () => { answer(next); await refresh })
  const nodesAfter = nodeIDs()
  const retained = [...nodesAfter].filter(id => nodesBefore.has(id)).length
  const unchangedRefresh = commands.find(command => command.id === "ultracode.workflows").run()
  const unchanged = await measure("unchanged response + render + picker derivation", async () => { answer(next); await unchangedRefresh })
  const toB = await measure("A->B cached/empty mount before RPC", () => setSession("b"))
  const bResponse = await measure("B response + render", () => answer())
  const toA = await measure("B->A cached mount before RPC", () => setSession("a"))
  const aResponse = await measure("A refresh response + render", () => answer(next))
  const roadmapRefresh = await measure("unchanged full roadmap equality + render", () => commands.find(command => command.id === "ultracode.roadmaps").run())
  expect(roadmap.milestones).toHaveLength(100)
  expect(sessions.a.flatMap(run => run.agents)).toHaveLength(runCount * agentCount)
  expect(nodesBefore.size).toBeGreaterThan(1)
  console.log("SIDEBAR_PERF " + stringify({ expanded, runCount, agents: runCount * agentCount, phases: runCount * phaseCount, milestones: 100, workflowBytes: stringify(sessions.a).length, roadmapBytes: stringify(roadmapSnapshot).length, initialMountMs: +initialMountMs.toFixed(2), nodeChurn: { before: nodesBefore.size, after: nodesAfter.size, retained, created: nodesAfter.size - retained }, timings: [initial, updateTiming, unchanged, toB, bResponse, toA, aResponse, roadmapRefresh] }))
 } finally { JSON.stringify = stringify; cleanup(); setup.renderer.destroy() }
}, 60000)

if (process.env.ULTRACODE_SIDEBAR_PERF === "1") test("frontend phase derivation complexity diagnostic", async () => {
 const { workflowSteps } = await import("../../src/tui/model.ts")
 let reads = 0
 const agents = Array.from({ length: 100 }, (_, i) => ({ agentId: String(i), label: "Agent", role: "reader", state: "done", attempts: [], get phase() { reads++; return "p" + i % 20 } }))
 const run: any = { id: "counted", agents, phases: Array.from({ length: 20 }, (_, p) => ({ id: "p" + p, name: "Phase", state: "done" })) }
 const first = workflowSteps(run)
 expect(reads).toBe(100)
 const second = workflowSteps(run)
 expect(reads).toBe(2 * 100)
 expect(first.phases[0]).not.toBe(second.phases[0])
 console.log("SIDEBAR_COMPLEXITY " + JSON.stringify({ agents: 100, phases: 20, agentPhaseReadsPerDerivation: reads / 2, freshPhaseObjectsEveryDerivation: true }))
})


test("incomplete picker and details expose safe stop without active polling", async () => {
  const run = { id: "partial", title: "Workflow", state: "awaiting_approval", displayState: "incomplete", displayReason: "Launch was not authorized; no workflow execution started.", createdAt: 1000, updatedAt: 2000, phases: [], agents: [] }
  const snapshot = { runs: [run] }, timers: number[] = [], commands: any[] = [], views: string[] = []
  let slot: any, selected: any, detail: any
  const original = globalThis.setTimeout
  globalThis.setTimeout = ((handler: any, delay: number, ...args: any[]) => { timers.push(delay); return original(handler, delay, ...args) }) as typeof setTimeout
  context = {
    theme: { text: { base: "#aaaaaa", muted: "#aaaaaa" } },
    storage: { memory: () => [snapshot, (fn: any) => fn(snapshot)], store: () => [{ choices: {} }, async () => {}] },
    client: { rpc: (definition: any) => definition.id === "ultracode.roadmaps" ? { list: async () => ({ enabled: false, roadmaps: [] }) } : { snapshot: async ({ view }: { view: string }) => { views.push(view); return view === "full" ? { runs: [{ ...run, logs: ["Full detail"] }] } : snapshot } } },
    ui: { slot: (value: any) => { slot = value.render; return () => {} }, router: { current: () => ({ type: "session", sessionID: "test" }) }, toast: { show: () => {} }, dialog: { select: async (value: any) => { selected = value }, set: () => {}, clear: () => {}, show: (value: any) => { detail = value } } },
    keymap: { layer: (value: any) => commands.push(...value().commands) }, data: { location: { default: () => ({}) }, listen: () => () => {} },
  }
  const cleanup = plugin.setup(context)
  const setup = await testRender(() => slot({ sessionID: "test" }), { width: 100, height: 30 })
  let details: Awaited<ReturnType<typeof testRender>> | undefined
  try {
    await setup.renderOnce()
    await commands.find(command => command.id === "ultracode.workflows").run()
    expect(selected.options[0].title).toContain("Launch incomplete")
    expect(selected.options[0].description).toContain(run.displayReason)
    expect(selected.actions.filter((action: any) => ["pause", "resume", "stop", "retry"].includes(action.title)).map((action: any) => action.title)).toEqual(["stop"])
    selected.actions.find((action: any) => action.title === "Details").onTrigger(run.id)
    details = await testRender(() => detail(), { width: 100, height: 30 }); await details.renderOnce()
    const text = details.captureCharFrame(); expect(text).toContain("Launch incomplete"); expect(text).toContain(run.displayReason); expect(text).toContain("[stop]"); expect(text).not.toContain("Discovering subtasks")
    expect(text).toContain("Full detail")
    expect(views).toContain("sidebar"); expect(views.filter(view => view === "full")).toEqual(["full"])
    expect(timers).not.toContain(2000)
  } finally { cleanup(); setup.renderer.destroy(); details?.renderer.destroy(); globalThis.setTimeout = original }
})
