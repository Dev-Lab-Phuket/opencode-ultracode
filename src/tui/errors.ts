import { plain } from "./model.ts"

/** RPC failures are public { type, message, data? } values, not necessarily Errors.
 * Never stringify data: it can contain structured input or other private payloads.
 */
export function rpcErrorMessage(error: unknown): string {
  const text = (value: unknown) => typeof value === "string" ? plain(value.slice(0, 512)).replaceAll("[object Object]", "").trim() : ""
  try {
    if (typeof error === "string") return text(error) || "Request failed (no error message)."
    if (error && typeof error === "object") {
      const value = error as { message?: unknown; type?: unknown; code?: unknown }
      const message = text(value.message)
      const code = text(value.type) || text(value.code)
      if (message || code) return (code && message && !message.includes(code) ? code + ": " + message : message || code).slice(0, 512)
    }
  } catch { /* Unreadable properties are not safe diagnostic text. */ }
  return "Request failed (no error message)."
}
