"use strict";

const Finding = {
  type: "object",
  properties: {
    path: { type: "string" },
    severity: { type: "string", enum: ["low", "medium", "high", "critical"] },
    title: { type: "string" },
    detail: { type: "string" }
  },
  required: ["path", "severity", "title", "detail"],
  additionalProperties: false
};

const AuditOutput = {
  type: "object",
  properties: {
    findings: { type: "array", items: Finding }
  },
  required: ["findings"],
  additionalProperties: false
};

const CrosscheckOutput = {
  type: "object",
  properties: {
    findings: { type: "array", items: Finding },
    notes: { type: "array", items: { type: "string" } }
  },
  required: ["findings", "notes"],
  additionalProperties: false
};

const group = phase("audit");
const audits = await parallel(args.paths.map((path, index) => async () => {
  const result = await agent(`Audit only this path: ${path}. Inspect the relevant code and report concrete, task-relevant findings. Return {"findings":[{"path":"${path}","severity":"low|medium|high|critical","title":"...","detail":"..."}]}. If you find no issues, return an empty findings array.`, {
    label: `audit-${index + 1}`,
    agentType: "reader",
    phase:group,
    schema: AuditOutput,
    });

  if (result === null) {
    return { path, status: "error", error: "agent unavailable" };
  }
  return { path, status: "ok", findings: result.findings };
}));

const nonempty = audits.filter(
  item => item.status === "ok" && item.findings.length > 0
);

let crosscheck = null;
if (nonempty.length > 0) {
  const reviewer = await agent(`Crosscheck these audit findings against the source. Keep only findings supported by the code; correct inaccurate details and include concise notes about removals or corrections. Do not add speculative findings. Input: ${JSON.stringify(nonempty)}`, {
    label: "crosscheck-audit-findings",
    agentType: "reviewer",
    phase:group,
    schema: CrosscheckOutput,
    });

  crosscheck = reviewer !== null
    ? { status: "ok", ...reviewer }
    : { status: "error", error: "agent unavailable" };
}

return { audits, crosscheck };
