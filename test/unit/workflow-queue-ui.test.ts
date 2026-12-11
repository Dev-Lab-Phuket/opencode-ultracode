import { expect, test } from "bun:test"
import { badge, controlActions, isActive, progress, runDetails, sidebarRuns, type Run } from "../../src/tui/model"

const queued = (): Run => ({ id: "queued", title: "Waiting workflow", state: "running", displayState: "queued", createdAt: 1, updatedAt: 1, phases: [], agents: [] })

test("queued workflows show capacity wait instead of discovering subtasks", () => {
  const run = queued()
  expect(badge(run)).toBe("○ queued")
  expect(progress(run).text).toBe("Waiting for workflow capacity")
  expect(progress(run).bar).toBe("")
  expect(runDetails(run)).toContain("Waiting for workflow capacity")
  expect(isActive(run)).toBe(true)
  expect(sidebarRuns([run], Date.now())).toEqual([run])
  expect(controlActions(run)).toEqual(["pause", "stop"])
})

test("capacity wait overrides replay progress and clears on admission", () => {
  const run = queued()
  run.progress = { agentsTotal: 3, agentsDone: 2, agentsFailed: 0, agentsRunning: 0 }
  expect(progress(run).text).toBe("Waiting for workflow capacity")
  run.displayState = "running"
  expect(badge(run)).toBe("● running")
  expect(progress(run).text).toBe("2 of 3 agents finished")
  run.progress = undefined
  expect(progress(run).text).toBe("Discovering subtasks")
})
