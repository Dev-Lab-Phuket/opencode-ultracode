/** Public application failures only. Never forward exception text or attached payloads. */
const messages: Record<string, string> = {
 RUN_NOT_FOUND: "Not in this project's store. Use a session in the project that owns the run.",
 ACTION_INPUT: "Invalid action request.",
 ACTION_OWNED_CHILD_DENIED: "Workflow child sessions cannot control runs.",
 ACTION_PROJECT_DENIED: "This session belongs to a different project.",
 ACTION_SESSION_FAMILY_DENIED: "This session is not authorized to control this item.",
 ACTION_SESSION_CYCLE: "The session family could not be verified.",
 RUN_NOT_ACTIVE: "This run is not active.",
 RUN_TERMINAL: "This run is already finished.",
 RESUME_REQUIRES_PAUSED: "Resume requires a paused run.",
 RETRY_RUN_ACTIVE: "This workflow is still running or already being retried.",
 DISMISS_REQUIRES_TERMINAL: "Only finished runs can be dismissed.",
}
export const actionErrors = { "action.rejected": { type: "object", properties: { code: { type: "string" } }, required: ["code"], additionalProperties: false } } as const

export function actionFailure(error: unknown): { code: string; message: string } {
  let code = "ACTION_FAILED"
  try {
   if (error instanceof Error) {
    const candidate = /^([A-Z][A-Z0-9_]*)(?::|$)/.exec(error.message)?.[1]
    if (candidate && Object.hasOwn(messages, candidate)) code = candidate
   }
  } catch { /* Unreadable errors receive the same generic fallback. */ }
  const message = messages[code] ?? "Action failed unexpectedly. Inspect workflow status before trying again."
  return { code, message: code + ": " + message }
}
