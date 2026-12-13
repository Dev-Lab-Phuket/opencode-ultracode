import { Plugin, usePlugin } from "@opencode/plugin/tui"
import { For, Show, createEffect, createMemo, createSignal, untrack } from "solid-js"
import { reconcile, unwrap } from "solid-js/store"
import { openSession, activity, activeAgents, agentSession, elapsed, isActive, plain, progress, RECENT_MS, sidebarRuns, stateKind, type Run } from "./model.ts"
import { actionSession, badge, controlActions, displayState } from "./model.ts"
import { errorMessage, needsAttention, runDetails, stepIcon, stepSession, themeColors } from "./model.ts"
import { defaultExpanded, disclosureExpanded, seenDisclosures, type DisclosureChoices } from "./model.ts"
import { workflowSteps, phaseDisclosureID, phaseIcon, type Agent, type Phase } from "./model.ts"
import { rpcErrorMessage } from "./errors.ts"
import { actionErrors } from "../control/action-rpc.ts"
import { RoadmapPanel } from "./roadmap-panel.tsx"
import { roadmapSummary, roadmapDisclosureID, type RoadmapSnapshot } from "./roadmap.ts"

/** Sidebar refresh cadence while a workflow runs, and the minimum gap before an idle sidebar reacts to events. */
const ACTIVE_POLL_MS = 2000
const IDLE_EVENT_MS = 2000

const view = { id: "ultracode.view.v1", methods: { snapshot: {
  input: { type: "object", properties: { sessionID: { type: "string" }, scope: { type: "string", enum: ["session", "all"] }, view: { type: "string", enum: ["sidebar", "full"] } }, additionalProperties: false },
  output: { type: "object", properties: { runs: { type: "array", items: { type: "object" } } }, required: ["runs"] },
} }, events: {} } as const

export default Plugin.define({
  id: "ultracode.tui",
  setup(context) {
    const [cache, updateCache] = context.storage.memory<{ runs: Run[] }>("sidebar.snapshot", { initial: { runs: [] } })
    const runs = () => cache.runs
    const setRuns = (next: Run[]) => updateCache(draft => {
      const previous = new Map(draft.runs.map(run => [run.id, run]))
      const incoming = next.map(value => {
        const current = previous.get(value.id)
        // Compare raw values, not proxies: untouched runs need no cloning or reconciliation.
        if (current && JSON.stringify(unwrap(current)) === JSON.stringify(value)) return unwrap(current)
        // The bounded session cache stays immutable, separate from live store state.
        const run = structuredClone(value)
        if (current) {
          current.agents = reconcile(run.agents, { key: "agentId", merge: true })(current.agents)
          // Reconcile other fields by id without rematching agents by position.
          run.agents = unwrap(current.agents)
        }
        return run
      })
      draft.runs = reconcile(incoming, { key: "id", merge: true })(draft.runs)
    })
    const [disclosure, saveDisclosure] = context.storage.store<{ choices: DisclosureChoices }>("sidebar.disclosure.v1", { initial: { choices: {} } })
    const persist = (mutation: (draft: { choices: DisclosureChoices }) => void) => {
      void saveDisclosure(mutation).catch(() => context.ui.toast.show({ message: "Could not save sidebar choices.", variant: "error" }))
    }
    const cardCount = () => visible().length
    const expanded = (item: Run) => disclosureExpanded(disclosure.choices, item.id, defaultExpanded(item, cardCount()))
    function choose(id: string, value: boolean) {
      persist(draft => { draft.choices[id] = { expanded: value, seenAt: Date.now() } })
    }
    function chooseAll(value: boolean) {
      const flatten = (nodes: Run["phases"]): Run["phases"] => (nodes ?? []).flatMap(node => [node, ...flatten(node.children ?? [])])
      persist(draft => {
        for (const item of visible()) draft.choices[item.id] = { expanded: value, seenAt: Date.now() }
        for (const run of runs()) for (const phase of flatten(run.phases)) draft.choices[phaseDisclosureID(run.id, phase.id)] = { expanded: value, seenAt: Date.now() }
      })
    }
    const [now, setNow] = createSignal(Date.now())
    const [error, setError] = createSignal("")
    const known = new Map<string, string>()
    const notified = new Set<string>()
    const abort = new AbortController()
    const rpc = context.client.rpc(view)
    const roadmapRead = context.client.rpc({ id: "ultracode.roadmaps", methods: { list: { input: { type: "object", properties: { sessionId: { type: "string" } }, additionalProperties: false }, output: { type: "object" }, errors: actionErrors } }, events: {} } as const)
    const roadmapWrite = context.client.rpc({ id: "ultracode.roadmap", methods: { request: { input: { type: "object", properties: { sessionId: { type: "string" }, operation: { type: "string", enum: ["select"] }, roadmapId: { type: "string" } }, required: ["sessionId", "operation"], additionalProperties: false }, output: { type: "object" } } }, events: {} } as const)
    const [roadmaps, setRoadmaps] = createSignal<RoadmapSnapshot>({ roadmaps: [], enabled: false })
    const [roadmapError, setRoadmapError] = createSignal("")
    let roadmapGeneration = 0
    // A tab visit is a new generation: even a late A→B→A response cannot revive an old selection.
    const roadmapPending = new Map<string, object>()
    // Last current-generation snapshot per session, shown at once on a tab switch while the fresh one loads.
    // Only accepted responses are cached, so a superseded or other-tab response can never be revived.
    const sessionRoadmaps = new Map<string, RoadmapSnapshot>()
    const rememberRoadmaps = (sessionID: string, next: RoadmapSnapshot) => { sessionRoadmaps.delete(sessionID); sessionRoadmaps.set(sessionID, next); if (sessionRoadmaps.size > 32) sessionRoadmaps.delete(sessionRoadmaps.keys().next().value!) }
    let roadmapTimer: ReturnType<typeof setTimeout> | undefined
    let roadmapDeniedFor: string | undefined
    const currentRoadmapVisit = (sessionId: string, generation: number) => !disposed && generation === roadmapGeneration && sessionId === viewedSession()
    function clearRoadmapTimer() {
      if (roadmapTimer) clearTimeout(roadmapTimer)
      roadmapTimer = undefined
    }
    async function refreshRoadmaps() {
      const sessionId = viewedSession()
      if (disposed || !sessionId || sessionId === roadmapDeniedFor || roadmapPending.has(sessionId)) return
      const generation = roadmapGeneration
      const request = {}
      roadmapPending.set(sessionId, request)
      try {
        const value = await roadmapRead.list({ sessionId }, { location: context.location ?? context.data.location.default(), signal: abort.signal }) as RoadmapSnapshot
        if (!Array.isArray(value.roadmaps) || typeof value.enabled !== "boolean") throw Error("Invalid roadmap snapshot")
        if (currentRoadmapVisit(sessionId, generation)) { rememberRoadmaps(sessionId, value); setRoadmaps(previous => JSON.stringify(previous) === JSON.stringify(value) ? previous : value); setRoadmapError(""); setNow(Date.now()) }
      } catch (error) {
        if (!currentRoadmapVisit(sessionId, generation)) return
        const rejection = error as { type?: unknown; data?: { code?: unknown } } | null | undefined
        if (rejection?.type === "action.rejected" && rejection.data?.code === "ACTION_OWNED_CHILD_DENIED") {
          roadmapDeniedFor = sessionId
          clearRoadmapTimer()
          sessionRoadmaps.delete(sessionId)
          setRoadmaps({ roadmaps: [], enabled: false })
          setRoadmapError("")
        } else setRoadmapError(roadmaps().roadmaps.length ? "Stale · roadmap refresh unavailable" : "Roadmaps unavailable")
      } finally {
        if (roadmapPending.get(sessionId) === request) roadmapPending.delete(sessionId)
        if (currentRoadmapVisit(sessionId, generation) && sessionId !== roadmapDeniedFor && !roadmapTimer) roadmapTimer = setTimeout(() => { roadmapTimer = undefined; void refreshRoadmaps() }, 10_000)
      }
    }
    async function roadmapPicker() {
      const sessionId = viewedSession()
      const generation = roadmapGeneration
      await refreshRoadmaps()
      if (disposed || generation !== roadmapGeneration || sessionId !== viewedSession()) return
      if (sessionId && sessionId === roadmapDeniedFor) { context.ui.toast.show({ message: "Roadmaps belong to the lead session.", variant: "error" }); return }
      if (!sessionId || !roadmaps().roadmaps.length) { context.ui.toast.show({ message: roadmapError() || "No project roadmaps yet." }); return }
      const chosen = await context.ui.dialog.select({ title: "Project roadmaps · select for this session", options: roadmaps().roadmaps.map(item => ({ title: plain(item.title), value: item.id, description: roadmapSummary(item) })) })
      if (!chosen || generation !== roadmapGeneration || sessionId !== viewedSession()) return
      try {
        await roadmapWrite.request({ sessionId, operation: "select", roadmapId: chosen }, { location: context.location ?? context.data.location.default(), signal: abort.signal })
        if (generation !== roadmapGeneration || sessionId !== viewedSession()) return
        roadmapGeneration++
        roadmapPending.delete(sessionId)
        await refreshRoadmaps()
      } catch (error) { context.ui.toast.show({ message: rpcErrorMessage(error), variant: "error" }) }
    }
    const control = context.client.rpc({ id: "ultracode.actions.v1", methods: { request: { input: { type: "object", properties: { sessionID: { type: "string" }, action: { type: "string", enum: ["pause", "resume", "stop", "retry", "dismiss", "undismiss"] }, id: { type: "string" } }, required: ["sessionID", "action", "id"], additionalProperties: false }, output: { type: "object", properties: { text: { type: "string" } }, required: ["text"] }, errors: actionErrors } }, events: {} } as const)
    const [actionsAvailable, setActionsAvailable] = createSignal(true)
    const [mutating, setMutating] = createSignal(false)
    function available(item: Run) {
      if (!actionsAvailable() || !actionSession(context.ui.router.current(), item.originSessionID) || mutating()) return []
      return controlActions(item)
    }
    async function mutate(item: Run, action: string) {
      if (!available(item).includes(action)) return
      if (action === "stop" && !await context.ui.dialog.confirm({ title: "Stop workflow?", message: "Stop " + plain(item.title ?? "Workflow") + "?" })) return
      if (action === "retry" && !await context.ui.dialog.confirm({ title: "Retry workflow?", message: "Retry " + plain(item.title ?? "Workflow") + " from its first unsuccessful agent? Agents that succeeded are reused." })) return
      const sessionID = actionSession(context.ui.router.current(), item.originSessionID)
      setMutating(true)
      try {
        const response = await control.request({ sessionID, action, id: item.id }, { location: context.location ?? context.data.location.default(), signal: abort.signal })
        context.ui.toast.show({ message: plain((response as { text: string }).text) })
        // Visibility comes from the authorized snapshot, including durable dismissal.
        await refresh()
      } catch (error) { const message = rpcErrorMessage(error); if (/rpc\.(unavailable|method_not_found)/.test(message)) setActionsAvailable(false); context.ui.toast.show({ message, variant: "error" }) }
      finally { setMutating(false) }
    }
    function Controls(props: { item: Run; dismissOnly?: boolean }) {
      const { theme } = usePlugin()
      return <Show when={available(props.item).length}><box flexDirection="row" gap={2}>
        <For each={available(props.item).filter(action => !props.dismissOnly || action === "dismiss")}>{action =>
          /* biome-ignore lint/a11y/noStaticElementInteractions: OpenTUI renderable. */
          <text fg={themeColors(theme, props.item).muted} onMouseUp={() => { void mutate(props.item, action) }}>[<span style={{ fg: themeColors(theme, props.item).accent }}>{action}</span>]</text>
        }</For>
      </box></Show>
    }
    let disposed = false
    // In-flight snapshot per viewed session: a tab switch never waits behind the previous tab's request.
    let pendingFor: string | undefined
    // Last snapshot per session, shown at once on a tab switch while the fresh one loads.
    const sessionRuns = new Map<string, Run[]>()
    const remember = (sessionID: string, next: Run[]) => { sessionRuns.delete(sessionID); sessionRuns.set(sessionID, next); if (sessionRuns.size > 32) sessionRuns.delete(sessionRuns.keys().next().value!) }
    let timer: ReturnType<typeof setTimeout> | undefined
    let expiry: ReturnType<typeof setTimeout> | undefined
    let lastFetch = 0
    let lastSnapshot = ""
    let lastSnapshotSession: string | undefined
    // Show only workflows launched from the viewed session (or its parent family), never other sessions' runs.
    let sidebarSession: string | undefined
    const viewedSession = () => { const route = context.ui.router.current(); return route.type === "session" && route.sessionID ? route.sessionID : sidebarSession }
    const visible = () => sidebarRuns(runs(), now())
    const navigate = async (sessionID?: string | null) => {
      if (!sessionID) { context.ui.toast.show({ message: "Session unavailable for this workflow." }); return }
      try { await openSession(context.data.session, context.ui.router, sessionID) }
      catch (error) { context.ui.toast.show({ message: rpcErrorMessage(error), variant: "error" }) }
    }
    function schedule() {
      if (disposed) return
      if ((runs().some(isActive)) && !timer) timer = setTimeout(() => { timer = undefined; void refresh() }, ACTIVE_POLL_MS)
      if (expiry) clearTimeout(expiry)
      const ends = runs().filter(run => !isActive(run) && run.updatedAt + RECENT_MS > Date.now()).map(run => run.updatedAt + RECENT_MS)
      if (ends.length) expiry = setTimeout(() => { setNow(Date.now()); schedule() }, Math.max(1, Math.min(...ends) - Date.now() + 1))
    }
    async function refresh() {
      if (disposed) return
      const sessionID = viewedSession()
      if (!sessionID) { setRuns([]); setError(""); return }
      if (pendingFor === sessionID) return
      pendingFor = sessionID
      lastFetch = Date.now()
      try {
        const response = await rpc.snapshot({ scope: "session", sessionID, view: "sidebar" }, { location: context.location ?? context.data.location.default(), signal: abort.signal })
        if (disposed) return
        const next = (response as { runs: Run[] }).runs
        if (!Array.isArray(next)) throw new Error("Invalid workflow snapshot")
        remember(sessionID, next)
        if (sessionID !== viewedSession()) return
        for (const run of next) {
          const previous = known.get(run.id)
          const terminal = ["done", "failed"].includes(stateKind(run.state))
          // A retried workflow keeps its ID, so a new attempt must be able to notify again.
          if (!terminal) notified.delete(run.id)
          if (previous && !["done", "failed"].includes(stateKind(previous)) && terminal && !notified.has(run.id)) {
            notified.add(run.id)
            context.ui.toast.show({ title: "Ultracode", message: plain(run.title + ": " + run.state), variant: stateKind(run.state) === "failed" ? "error" : "success", sessionID: run.originSessionID })
          }
          known.set(run.id, run.state)
        }
        // Unchanged snapshots skip the store update, so an idle poll re-renders nothing.
        const fingerprint = JSON.stringify(next)
        if (fingerprint !== lastSnapshot || sessionID !== lastSnapshotSession) { lastSnapshot = fingerprint; lastSnapshotSession = sessionID; setRuns(next) }
        setError("")
        setNow(Date.now())
        const phaseIDs = (run: Run, nodes: Run["phases"]): string[] => (nodes ?? []).flatMap(phase => [phaseDisclosureID(run.id, phase.id), ...phaseIDs(run, phase.children ?? [])])
        const ids = runs().flatMap(item => [item.id, ...phaseIDs(item, item.phases)])
        if (seenDisclosures(disclosure.choices, ids) !== disclosure.choices) persist(draft => { draft.choices = seenDisclosures(draft.choices, ids) })
      } catch {
        if (!disposed && sessionID === viewedSession()) setError("Status unavailable · /workflows to retry")
      } finally { if (pendingFor === sessionID) pendingFor = undefined; schedule() }
    }
    async function details(id: string, selected?: Run) {
      let item = selected ?? runs().find(item => item.id === id)
      const sessionID = viewedSession()
      if (!selected && sessionID) {
        try { const response = await rpc.snapshot({ scope: "session", sessionID, view: "full" }, { location: context.location ?? context.data.location.default(), signal: abort.signal }) as { runs: Run[] }; item = response.runs.find(run => run.id === id) ?? item } catch { /* Keep journal details if the full view is unavailable. */ }
      }
      if (!item || disposed || sessionID !== viewedSession()) return
      const message = runDetails(item)
      context.ui.dialog.set({ size: "large" })
      context.ui.dialog.show(() => <box flexDirection="column" padding={1}>
        <text fg={context.theme.text.base}><b>{plain(item.title ?? "Workflow")}</b></text>
        <scrollbox maxHeight={24}><text fg={context.theme.text.base}>{message}</text></scrollbox>
        <Controls item={item} />
        {/* biome-ignore lint/a11y/noStaticElementInteractions: OpenTUI renderable. */}
        <text fg={themeColors(context.theme, item).accent} onMouseUp={() => { context.ui.dialog.clear(); navigate(item.originSessionID) }}>[open session]</text>
      </box>)
    }
    async function picker(scope: "session" | "all" = "session") {
      const sessionID = viewedSession()
      await refresh()
      if (disposed || sessionID !== viewedSession()) return
      let pickerRuns = runs()
      try {
        const response = await rpc.snapshot({ scope, ...(scope === "session" && sessionID ? { sessionID } : {}), view: "full" }, { location: context.location ?? context.data.location.default(), signal: abort.signal }) as { runs: Run[] }
        pickerRuns = response.runs
      } catch { if (scope === "all") { context.ui.toast.show({ message: "Project workflows unavailable.", variant: "error" }); return } }
      if (disposed || sessionID !== viewedSession()) return
      const items = sidebarRuns(pickerRuns, now(), { superseded: true })
      const allRuns = items
      const origin = (item: Run) => scope === "all" ? " · " + plain(item.originTitle ?? item.originSessionID ?? "Session unavailable") : ""
      const options = [
          ...items.flatMap(run => [
          { title: plain(run.title) + " · " + badge(run), value: run.id, description: progress(run).text + " · " + elapsed(run, now()) + origin(run), category: "Workflows" },
          ...activeAgents(run).map(agent => ({ title: "  " + plain(agent.label), value: run.id + "/" + agent.agentId, description: activity(agent), category: plain(run.title) })),
        ]),
      ]
      const selectedItem = (value: string) => allRuns.find(item => value === item.id || value.startsWith(item.id + "/"))
      function pickerDisclosure(value: string, target?: boolean) {
          const item = selectedItem(value)
          if (item) choose(item.id, target ?? !expanded(item))
      }
      const actionBindings = [{ action: "pause", bind: "ctrl+u" }, { action: "resume", bind: "ctrl+r" }, { action: "stop", bind: "ctrl+x" }, { action: "retry", bind: "ctrl+t" }].filter(binding => allRuns.some(item => available(item).includes(binding.action)))
      const chosen = await context.ui.dialog.select({ title: scope === "all" ? "Ultracode · All in project" : "Ultracode workflows", options, actions: [
        { bind: "ctrl+a", title: scope === "all" ? "This session" : "All in project", onTrigger: () => { context.ui.dialog.clear(); void picker(scope === "all" ? "session" : "all") } },
        { bind: "ctrl+d", title: "Details", onTrigger: value => { context.ui.dialog.clear(); const item = selectedItem(value); if (item) void details(item.id, item) } },
        { bind: "space", title: "Toggle steps", onTrigger: value => pickerDisclosure(value) },
        { bind: "right", title: "Expand", onTrigger: value => pickerDisclosure(value, true) },
        { bind: "left", title: "Collapse", onTrigger: value => pickerDisclosure(value, false) },
        { bind: "ctrl+e", title: "Expand all", onTrigger: () => chooseAll(true) },
        { bind: "ctrl+l", title: "Collapse all", onTrigger: () => chooseAll(false) },
        ...actionBindings.map(binding => ({ bind: binding.bind, title: binding.action, onTrigger: (value: string) => { const item = selectedItem(value); if (item) { context.ui.dialog.clear(); void mutate(item, binding.action) } } })),
      ] })
      if (!chosen) return
      if (scope === "all") { await navigate(selectedItem(chosen)?.originSessionID); return }
      for (const run of items) {
        if (chosen === run.id) { navigate(run.originSessionID); return }
        const agent = run.agents.find(agent => chosen === run.id + "/" + agent.agentId)
        if (agent) { navigate(agentSession(agent)); return }
      }
    }
    function AgentRows(props: {agents: Agent[]; run: Run; indent: number; bullets?: boolean}) {
      const { theme } = usePlugin()
      return <For each={props.agents}>{agent =>
        /* biome-ignore lint/a11y/noStaticElementInteractions: OpenTUI terminal renderable. */
        <text fg={stateKind(displayState(agent)) === "done" ? themeColors(theme, agent).muted : theme.text.base} onMouseUp={() => navigate(agentSession(agent) ?? props.run.originSessionID)}>{" ".repeat(props.indent)}<span style={{ fg: props.bullets ? themeColors(theme, agent).accent : themeColors(theme, agent).state }}>{props.bullets ? "›" : stepIcon(agent)}</span> {plain(agent.label)}</text>
      }</For>
    }
    function WorkflowSteps(props: {run: Run; indent?: number; runningOnly?: boolean}) {
      // Owned by this run component: no cross-session cache or memo keyed by mutable proxy identity.
      const steps = createMemo(() => workflowSteps(props.run))
      const { theme } = usePlugin()
      const phaseOpen = (id: string, state: string) => disclosureExpanded(disclosure.choices, phaseDisclosureID(props.run.id, id), stateKind(state) === "running")
      const members = (agents: Agent[]) => props.runningOnly ? agents.filter(agent => stateKind(displayState(agent)) === "running") : agents
      function Phases(nested: { nodes: Phase[]; indent: number }) {
        return <For each={nested.nodes}>{phase => {
          // Key rows by the reconciled source phase, not freshly derived PhaseView objects.
          const view = () => steps().byID.get(phase.id)!
          return <box flexDirection="column" gap={0}>
            <box flexDirection="row" gap={0} paddingLeft={nested.indent}>
              {/* biome-ignore lint/a11y/noStaticElementInteractions: OpenTUI terminal renderable. */}
              <text fg={themeColors(theme, view()).muted} onMouseUp={() => choose(phaseDisclosureID(props.run.id, phase.id), !phaseOpen(phase.id, view().displayState))}>{phaseOpen(phase.id, view().displayState) ? "▾ " : "▸ "}</text>
              <text fg={stateKind(view().displayState) === "done" ? themeColors(theme, view()).muted : theme.text.base}><span style={{ fg: themeColors(theme, view()).state }}>{phaseIcon(view().displayState)}</span> {plain(phase.name)}</text>
            </box>
            <Show when={phaseOpen(phase.id, view().displayState)}>
              <AgentRows agents={members(view().agents)} run={props.run} indent={nested.indent + 4} bullets={props.runningOnly} />
              <Phases nodes={phase.children ?? []} indent={nested.indent + 4} />
            </Show>
          </box>
        }}</For>
      }
      return <box flexDirection="column" gap={0}>
        <Phases nodes={props.run.phases ?? []} indent={props.indent ?? 0} />
        <AgentRows agents={members(steps().agents)} run={props.run} indent={props.indent ?? 1} bullets={props.runningOnly} />
      </box>
    }
    function Failure(props: { item: Run }) {
      return <Show when={displayState(props.item) !== "incomplete" && needsAttention(props.item)}>
        {/* biome-ignore lint/a11y/noStaticElementInteractions: OpenTUI renderable. */}
        <text fg={themeColors(context.theme, { state: "failed" }).state} onMouseUp={() => { void details(props.item.id) }}>✕ failed — details</text>
      </Show>
    }
    function Progress(props: {item: Run; value: {bar: string; text: string}}) {
      const { theme } = usePlugin()
      return <text fg={themeColors(theme, props.item).muted}><Show when={props.value.bar}>[<For each={props.value.bar.slice(1, -1).split("")}>{segment => <span style={{ fg: segment === "■" ? themeColors(theme, props.item).state : themeColors(theme, props.item).muted }}>{segment}</span>}</For>] </Show>{props.value.text}</text>
    }
    function CardTitle(props: {item: Run; value: {done: number; total: number}; elapsed: string}) {
      const { theme } = usePlugin()
      return <box flexDirection="row" gap={0}>
        {/* biome-ignore lint/a11y/noStaticElementInteractions: OpenTUI terminal renderable, not DOM. */}
        <text fg={themeColors(theme, props.item).muted} onMouseUp={() => choose(props.item.id, !expanded(props.item))}>{expanded(props.item) ? "▾ " : "▸ "}</text>
        {/* biome-ignore lint/a11y/noStaticElementInteractions: OpenTUI terminal renderable, not DOM. */}
        <text fg={theme.text.base} onMouseUp={() => navigate(props.item.originSessionID)}><b>{plain(props.item.title ?? "Workflow")}</b>  <span style={{ fg: themeColors(theme, props.item).state }}>{props.item.limitWait ? "waiting for provider limit until " + new Date(props.item.limitWait.resetAt).toLocaleTimeString([], {hour:"2-digit",minute:"2-digit"}) : props.item.providerRetry && props.item.providerRetry.at > Date.now() + 60000 ? "provider retry at " + new Date(props.item.providerRetry.at).toLocaleTimeString([], {hour:"2-digit",minute:"2-digit"}) : badge(props.item)}</span><span style={{ fg: themeColors(theme, props.item).muted }}> {expanded(props.item) ? "· " + props.elapsed : props.value.done + "/" + props.value.total}{props.item.retryCount ? " · retry " + props.item.retryCount : ""}{props.item.restartCount ? " · restarts " + props.item.restartCount : ""}</span></text>
      </box>
    }
    function Sidebar(props: { sessionID: string }) {
      const { theme } = usePlugin()
      createEffect(() => { const sessionID = props.sessionID; untrack(() => { if (sidebarSession !== sessionID) { setRuns(sessionRuns.get(sessionID) ?? []); setError(""); roadmapGeneration++; roadmapPending.clear(); roadmapDeniedFor = undefined; clearRoadmapTimer(); setRoadmaps(sessionRoadmaps.get(sessionID) ?? { roadmaps: [], enabled: false }); setRoadmapError(""); sidebarSession = sessionID } void refresh(); void refreshRoadmaps() }) })
      return <Show when={visible().length || roadmaps().enabled || roadmapError()}>
        <box flexDirection="column" gap={0}>
          <Show when={!roadmaps().enabled && roadmapError()}><text fg={themeColors(theme, {}).muted}>{roadmapError()}</text></Show>
          <Show when={error()}><text fg={themeColors(theme, {}).muted}>{error()}</text></Show>
          <For each={visible()}>{(run, index) => <box flexDirection="column" gap={0} marginTop={index() ? 1 : 0}>
            <CardTitle item={run} value={progress(run)} elapsed={elapsed(run, now())} />
            <Show when={expanded(run)}>
              <Progress item={run} value={progress(run)} />
              <WorkflowSteps run={run} />
              <Failure item={run} />
              <Controls item={run} />
            </Show>
            <Show when={!expanded(run)}><Controls item={run} dismissOnly /></Show>
          </box>}</For>
          <Show when={visible().length && roadmaps().enabled && roadmaps().selectedRoadmapId}><box height={1} /></Show>
          <RoadmapPanel snapshot={roadmaps()} error={roadmapError()} expanded={id => disclosureExpanded(disclosure.choices, roadmapDisclosureID(props.sessionID, id), false)} toggle={(id, value) => choose(roadmapDisclosureID(props.sessionID, id), value)} select={() => { void roadmapPicker() }} runs={runs()} />
        </box>
      </Show>
    }
    const stopSlot = context.ui.slot({ append: "sidebar.content", render: props => <Sidebar sessionID={props.sessionID} /> })
    context.keymap.layer(() => ({ mode: "global", commands: [{
      id: "ultracode.workflows", title: "Ultracode: Workflow status", group: "Ultracode", palette: true,
      slash: { name: "workflows" }, bind: "ctrl+alt+w", run: () => picker(),
    }, { id: "ultracode.roadmaps", title: "Ultracode: Select roadmap", group: "Ultracode", palette: true, slash: { name: "roadmaps" }, run: () => roadmapPicker() }], bindings: ["ultracode.workflows", "ultracode.roadmaps"] }))
    const stopEvents = context.data.listen(({ details }) => {
      if (!details.type.startsWith("session.") && !details.type.startsWith("rpc.ultracode.")) return
      // Workflow agents stream many session events. While polling is active it already covers them, so events
      // only wake an idle sidebar (for example to show a newly launched workflow). Payloads are never read.
      if (timer || runs().some(isActive)) return
      timer = setTimeout(() => { timer = undefined; void refresh() }, Math.max(0, IDLE_EVENT_MS - (Date.now() - lastFetch)))
    })
    void refresh()
    return () => { disposed = true; abort.abort(); if (timer) clearTimeout(timer); if (expiry) clearTimeout(expiry); clearRoadmapTimer(); stopEvents(); stopSlot() }
  },
})
