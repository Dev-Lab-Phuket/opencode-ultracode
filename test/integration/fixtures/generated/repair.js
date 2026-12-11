"use strict";

const VerifyOutput = {
  type: "object",
  properties: {
    status: { type: "string", enum: ["success", "failure"] },
    summary: { type: "string" },
    failingTests: { type: "array", items: { type: "string" } }
  },
  required: ["status", "summary", "failingTests"],
  additionalProperties: false
};

const WriteOutput = {
  type: "object",
  properties: {
    summary: { type: "string" },
    changed: { type: "boolean" }
  },
  required: ["summary", "changed"],
  additionalProperties: false
};

const group = phase("repair-tests");
const attempts = [];
let outcome = "attempt-limit";

for (let attempt = 1; attempt <= 3; attempt += 1) {
  const verification = await agent("Use supported fixture read/check capabilities to inspect the provided task state and determine whether the relevant tests pass. Do not request arbitrary shell execution. Return status success when verified passing, otherwise failure with the failing test identifiers and a concise summary.", {
    label: `verify-tests-${attempt}`,
    agentType: "verifier",
    phase:group,
    schema: VerifyOutput,
    });

  if (verification === null) {
    attempts.push({ attempt, stage: "verify", status: "error", error: "agent unavailable" });
    outcome = "operational-failure";
    break;
  }

  if (verification.status === "success") {
    attempts.push({ attempt, stage: "verify", status: "success", summary: verification.summary });
    outcome = "success";
    break;
  }

  attempts.push({
    attempt,
    stage: "verify",
    status: "failure",
    summary: verification.summary,
    failingTests: verification.failingTests
  });

  const write = await agent(`Repair the reported test failure(s) with a minimal, appropriate code change, then summarize what changed. Verification reported: ${JSON.stringify(verification)}`, {
    label: `repair-tests-${attempt}`,
    agentType: "writer",
    phase:group,
    schema: WriteOutput,
    });

  if (write === null) {
    attempts.push({ attempt, stage: "write", status: "error", error: "agent unavailable" });
    outcome = "operational-failure";
    break;
  }

  attempts.push({ attempt, stage: "write", status: "ok", ...write });
}

return { outcome, attempts, maximumAttempts: 3 };
