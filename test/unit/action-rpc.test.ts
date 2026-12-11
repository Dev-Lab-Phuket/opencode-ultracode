import { expect, test } from "bun:test"
import { actionFailure } from "../../src/control/action-rpc"

test("action RPC only publishes allowlisted codes and static safe messages", () => {
 for (const code of ["RUN_NOT_FOUND", "ACTION_SESSION_FAMILY_DENIED", "RESUME_REQUIRES_PAUSED"]) {
  const failure = actionFailure(Error(code + ": private prompt /private/path SELECT secret"))
  expect(failure.code).toBe(code)
  expect(failure.message).not.toMatch(/private prompt|SELECT secret/)
  expect(failure.message).not.toContain("/private/path")
 }
 for (const error of [Error("SQLITE_ERROR: private SQL"), "RUN_NOT_FOUND", {message:"RUN_NOT_FOUND"}, null, Error("RUN_NOT_FOUND_SUFFIX")]) {
  expect(actionFailure(error).code).toBe("ACTION_FAILED")
  expect(actionFailure(error).message).toBe("ACTION_FAILED: Action failed unexpectedly. Inspect workflow status before trying again.")
 }
})
