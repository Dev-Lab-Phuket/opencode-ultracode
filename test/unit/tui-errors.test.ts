import { expect, test } from "bun:test"
import { rpcErrorMessage } from "../../src/tui/errors"

test("preserves Error, string and public RPC rejection messages", () => {
  for (const error of [new Error("ACTION_SESSION_FAMILY_DENIED"), "ACTION_SESSION_FAMILY_DENIED", { message: "ACTION_SESSION_FAMILY_DENIED" }]) {
    expect(rpcErrorMessage(error)).toBe("ACTION_SESSION_FAMILY_DENIED")
  }
  expect(rpcErrorMessage({ code: "RUN_NOT_FOUND", message: "Not in this project's store." })).toBe("RUN_NOT_FOUND: Not in this project's store.")
  expect(rpcErrorMessage({ code: "RUN_NOT_FOUND" })).toBe("RUN_NOT_FOUND")
  // @opencode/client's promise RPC adapter rejects with this public Failure shape.
  expect(rpcErrorMessage({ type: "rpc.unavailable", message: "Plugin unavailable" })).toBe("rpc.unavailable: Plugin unavailable")
  expect(rpcErrorMessage({ type: "rpc.method_not_found", message: "rpc.method_not_found" })).toBe("rpc.method_not_found")
})

test("does not inspect nested RPC data, structured payloads or custom coercion", () => {
  const data = { prompt: "private prompt", error: { message: "private nested payload" } }
  expect(rpcErrorMessage({ _tag: "RpcInternalError", type: "rpc.internal", message: "RPC call failed", data })).toBe("rpc.internal: RPC call failed")
  expect(rpcErrorMessage({ message: "Public rejection", get data() { throw Error("must not read data") } })).toBe("Public rejection")
  const circular: { self?: unknown; toString(): string } = { toString() { throw Error("must not coerce") } }
  circular.self = circular
  for (const error of [null, undefined, 12, Symbol("private"), {}, data, circular, { message: {} }, { get message() { throw Error("unreadable") } }, "[object Object]"]) {
    expect(rpcErrorMessage(error)).toBe("Request failed (no error message).")
  }
})

test("bounds and sanitizes public diagnostic text", () => {
  expect(rpcErrorMessage("x".repeat(10000))).toBe("x".repeat(512))
  expect(rpcErrorMessage({ code: "CODE", message: "x".repeat(10000) }).length).toBe(512)
  expect(rpcErrorMessage("\u001b[31mRejected\u0000")).toBe("[31mRejected")
  expect(rpcErrorMessage("   ")).toBe("Request failed (no error message).")
})
