"use strict";

const MigrationOutput = {
  type: "object",
  properties: {
    summary: { type: "string" },
    changed: { type: "boolean" }
  },
  required: ["summary", "changed"],
  additionalProperties: false
};

const group = phase("migration");
const completed = [];
let stopped = null;

for (let index = 0; index < args.paths.length; index += 1) {
  const path = args.paths[index];
  const result = await agent(`Migrate ${path} to the requested target conventions. Make the necessary edits, check the result, and return a concise summary with whether the file changed.`, {
    label: `migrate-${index + 1}`,
    agentType: "writer",
    phase:group,
    schema: MigrationOutput,
    });

  if (result === null) {
    stopped = { path, error: "agent unavailable" };
    break;
  }

  completed.push({ path, summary: result.summary, changed: result.changed });
}

return {
  completed,
  stopped,
  summary: stopped
    ? `Stopped at ${stopped.path} after ${completed.length} completed migration(s) because the agent call failed.`
    : `Processed all ${completed.length} path(s).`
};
