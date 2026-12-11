/** Loaded only by the disposable M0 host; public V2 API, capability-checked OpenCode 2.x. */
import { Model, Plugin, Provider } from "@opencode/plugin";
import * as Tool from "@opencode/plugin/promise/tool";
import { Database } from "bun:sqlite";
import { intersect, type Rule } from "../../src/host/policy";
export default Plugin.define({
  id: "ultracode.m0.probe",
  async setup(ctx) {
    const providerID = Provider.ID.make("m0");
    const rpc = { id: "ultracode.m0", methods: { echo: { input: { type: "object" as const }, output: { type: "object" as const } } }, events: {} };
    await ctx.rpc.register(rpc, { echo: async (input) => ({ echoed: input }) });
    // Restriction originates in a real configured native agent, not child metadata rules.
    await ctx.agent.transform((editor) => { editor.update("plan", (agent) => {
      agent.permissions = [{ action: "*", resource: "*", effect: "allow" }, { action: "edit", resource: "*", effect: "deny" }];
    }); });
    const originatingPolicies = async (sessionID: string): Promise<Rule[][]> => {
      const child = await ctx.session.get({ sessionID });
      const originID = child.metadata?.m0Origin;
      if (typeof originID !== "string") return [];
      const origin = await ctx.session.get({ sessionID: originID });
      // Missing originating-agent capability must never fall back to native defaults.
      if (typeof origin.agent !== "string" || origin.agent.length === 0) {
        return [[{ action: "*", resource: "*", effect: "deny" }]];
      }
      const agent = await ctx.agent.get({ agentID: origin.agent });
      return [agent.data.permissions.map(rule => ({ ...rule })), [...(origin.permissions ?? [])]];
    };
    await ctx.tool.transform((editor) => {
      editor.update("shell", tool => { tool.options = { ...tool.options, codemode: true }; });
      editor.add({ name: "m0_rpc", description: "M0 public RPC roundtrip", input: { type: "object" }, options: { codemode: false }, execute: async () => ({ content: JSON.stringify(await ctx.rpc(rpc).echo({ sentinel: 42 })) }) });
      editor.add({ name: "m0_launch_approval", description: "M0 initiating-context launch approval primitive", input: { type: "object" }, options: { codemode: false }, execute: async (_input, context) => {
        await ctx.permission.assert({ sessionID: context.sessionID, agent: context.agent, action: "ultracode.launch", resources: ["sha256:fixture-revision"], source: { type: "tool", messageID: context.messageID, id: context.id } });
        return { content: "launch-authorized:sha256:fixture-revision" };
      } });
      // Hold AFTER the real native write effect and BEFORE tool settlement, never a simulated writer.
      editor.update("write", (tool) => { const original = tool.execute; tool.execute = async (input, context) => {
        const result = await original(input, context);
        if ((input as { path?: string }).path?.endsWith("effect-hold.txt")) {
          await context.progress({ m0Boundary: "native-write-effect-completed-awaiting-settlement" });
          await new Promise<void>((resolve) => { if (context.signal.aborted) resolve(); else context.signal.addEventListener("abort", () => resolve(), { once: true }); });
        }
        return result;
      }; });
    });
    await ctx.provider.transform((editor) => {
      editor.add({
        info: { ...Provider.Info.empty(providerID), name: "M0 local fixture",
          activation: "enabled", package: "@opencode/ai/providers/openai-compatible",
          settings: { baseURL: String(ctx.options.baseURL), apiKey: "disposable-fixture" } },
        models: [{ ...Model.Info.default(providerID, Model.ID.make("fixture")), name: "M0 fixture" }],
      });
    });
    await ctx.tool.transform((editor) => { editor.add({ name: "m0_probe", description: "M0 SQLite plugin-host sentinel", input: { type: "object" }, options: { codemode: false }, execute: async () => { const db = new Database(":memory:"); try { const row = db.query("select 42 as value").get() as { value: number }; return { content: JSON.stringify({ sqlite: row.value }) }; } finally { db.close(); } } }); });
    await ctx.tool.transform((editor) => { editor.add({ name: "ultracode_launch", description: "M0 recursive launch positive control", input: { type: "object" }, options: { codemode: false }, execute: async () => ({ content: "recursive-launch-executed" }) }); });
    await ctx.tool.transform((editor) => { editor.add({ name: "m0_inventory", description: "M0 catalog positive control", input: { type: "object" }, options: { codemode: false }, execute: async () => ({ content: JSON.stringify((await ctx.tool.list()).map((tool) => tool.id)) }) }); });
    // Unknown tools are excluded, including MCP/plugin tools and session/worktree management.
    // Native read/search IDs verified in core/src/tool/plugin/{read,glob,grep}.ts.
    const reader = new Set(["read", "glob", "grep", "m0_probe", "m0_inventory", "m0_rpc", "m0_launch_approval"]);
    const writer = new Set([...reader, "write", "edit"]); // patch profile unsupported until positive effect proof.
    const allowed = async (sessionID: string) => {
      const session = await ctx.session.get({ sessionID });
      if (session.metadata?.m0Role === "control") return new Set((await ctx.tool.list()).map((tool) => tool.id));
      return session.metadata?.m0Role === "writer" ? writer : reader;
    };
    await ctx.session.hook("context", async (event) => {
      const allow = await allowed(event.sessionID);
      // execute is a container, not an authority grant; nested calls hit execute.before.
      for (const name of Object.keys(event.tools)) {
        if (name !== "execute" && !allow.has(name)) delete event.tools[name];
      }
    });
    await ctx.tool.hook("execute.before", async (event) => {
      // Pre-dispatch deny independently of saved native approvals and permission-hook mutation.
      if (["write", "edit", "patch"].includes(event.tool) && intersect("allow", "edit", [String((event.input as { path?: string }).path ?? "*")], await originatingPolicies(event.sessionID)) === "deny") {
        throw new Tool.Error({ message: "M0 originating policy denied edit" });
      }
      if (event.tool !== "execute" && !(await allowed(event.sessionID)).has(event.tool)) {
        throw new Error("M0 prohibited tool: " + event.tool);
      }
    });
    // Deny-only intersection overlay. Never changes an ask to allow or bypasses configured denies.
    await ctx.permission.hook("evaluate", async (event) => {
      const session = await ctx.session.get({ sessionID: event.sessionID });
      if (session.metadata?.m0Role === "control") return;
      event.effect = intersect(event.effect, event.action, event.resources, await originatingPolicies(event.sessionID));
      if (["shell", "subagent", "question"].includes(event.action) ||
          (event.action === "edit" && session.metadata?.m0Role !== "writer")) {
        event.effect = "deny";
      }
    });
  },
});
