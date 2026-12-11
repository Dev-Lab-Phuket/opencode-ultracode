import { For, Show, createSignal, onCleanup } from "solid-js"
import type { TextRenderable } from "@opentui/core"
import { usePlugin } from "@opencode/plugin/tui"
import { plain, themeColors, type Run } from "./model.ts"
import { milestoneReason, milestoneLabel, roadmapSummary, selectedRoadmap, type RoadmapSnapshot, type RoadmapMilestone } from "./roadmap.ts"

export function RoadmapPanel(props: { snapshot: RoadmapSnapshot; error: string; expanded: (id: string) => boolean; toggle: (id: string, value: boolean) => void; select: () => void; runs: Run[] }) {
  const context = usePlugin()
  const item = () => selectedRoadmap(props.snapshot)
  const muted = () => themeColors(context.theme, {}).muted
  const accent = () => themeColors(context.theme, {}).accent
  const flip = (id: string) => props.toggle(id, !props.expanded(id))
  const color = (status: RoadmapMilestone["status"]) => themeColors(context.theme, { state: status === "verified" ? "done" : status === "unstable" || status === "blocked" ? "failed" : status === "in_progress" ? "running" : "pending" }).state
  const actions: TextRenderable[] = []
  context.keymap.layer(() => ({ mode: "global", commands: [{ id: "ultracode.roadmap-focus", title: "Ultracode: Focus roadmap", group: "Ultracode", palette: true, bind: "ctrl+alt+r", run: () => actions[0]?.focus() }], bindings: ["ultracode.roadmap-focus"] }))
  function Action(action: { label: string; run: () => void }) {
    let node: TextRenderable
    const [focused, setFocused] = createSignal(false)
    onCleanup(() => { const index = actions.indexOf(node); if (index >= 0) actions.splice(index, 1) })
    const activate = () => action.run()
    /* biome-ignore lint/a11y/noStaticElementInteractions: OpenTUI keyboard and mouse renderable. */
    return <text ref={value => { node = value; node.focusable = true; node.on("focused", () => setFocused(true)); node.on("blurred", () => setFocused(false)); actions.push(node) }} attributes={focused() ? 8 : 0} fg={accent()} onMouseUp={() => { node.focus(); activate() }} onKeyDown={event => {
      if (event.name === "return" || event.name === "space") { event.preventDefault(); activate() }
      if (event.name === "tab") { event.preventDefault(); const ordered = [...actions].sort((a, b) => a.y - b.y || a.x - b.x); const index = ordered.indexOf(node); ordered[(index + (event.shift ? -1 : 1) + ordered.length) % ordered.length]?.focus() }
      if (event.name === "escape") node.blur()
    }}>{action.label}</text>
  }
  return <Show when={props.snapshot.enabled && props.snapshot.selectedRoadmapId}>
    <box flexDirection="column" marginBottom={1}>
      <Show when={props.error}><text fg={muted()}>{props.error}</text></Show>
      <Show when={item()} fallback={<Action label="Choose roadmap · selection unavailable" run={props.select} />}>{roadmap => <box flexDirection="column">
        <box flexDirection="row" justifyContent="space-between" height={1}>
          <Action label={(props.expanded(roadmap().id) ? "▾ " : "▸ ") + "Roadmap"} run={() => flip(roadmap().id)} />
          <Action label="[change]" run={props.select} />
        </box>
        <text fg={context.theme.text.base}>{plain(roadmap().title)}</text>
        <text fg={muted()}>{roadmapSummary(roadmap())}</text>
        <Show when={props.expanded(roadmap().id)}>
          <box flexDirection="column"><For each={roadmap().milestones}>{milestone => <box flexDirection="column" marginBottom={1}>
            <text fg={context.theme.text.base}>{plain(milestone.title).replace(/\s+/g, " ")}</text>
            <text fg={color(milestone.status)}>{milestoneLabel(milestone.status)}</text>
            <Show when={milestoneReason(milestone, props.runs)}>{reason => <text fg={muted()} height={1} minHeight={1} maxHeight={1} flexShrink={0} width="100%" wrapMode="none" truncate>{reason()}</text>}</Show>
          </box>}</For></box>
        </Show>
      </box>}</Show>
    </box>
  </Show>
}
