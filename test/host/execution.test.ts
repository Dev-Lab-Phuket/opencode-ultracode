import { afterAll, beforeAll, expect, test } from "bun:test";
import { resolve } from "node:path";
import { PrivateHost } from "../../src/host/private-host";
import { mockProvider } from "./mock-provider";
import { createHash } from "node:crypto";
let host: PrivateHost;
const provider = mockProvider();
const unwrap = (value: any) => value?.data ?? value;
beforeAll(async () => {
  // Resolve explicitly: absence is a failing gate, never a skipped/passing proof.
  await import("@opencode/plugin");
  host = await PrivateHost.start({ plugin: resolve(import.meta.dir, "fixture-plugin.ts"), baseURL: provider.url });
}, 40_000);
afterAll(async () => { await host?.close(); provider.close(); }, 15_000);
let ordinal = 0;
async function create(role = "reader") {
  const id = "ses_m0_exec_" + ++ordinal;
  return unwrap(await host.request("POST", "/api/session", {
    id, location: { directory: host.directory }, agent: "build",
    model: { providerID: "m0", id: "fixture" }, metadata: { m0Role: role },
    permissions: [{ action: "*", resource: "*", effect: "allow" },
      ...["shell", "subagent", "question", ...(role === "reader" ? ["edit"] : [])]
        .map((action) => ({ action, resource: "*", effect: "deny" }))],
  }));
}
async function settled(id: string) {
  for (let i = 0; i < 200; i++) {
    const session = unwrap(await host.request("GET", "/api/session/" + id));
    if (session.outcome) return session;
    await Bun.sleep(50);
  }
  throw new Error("Native settlement deadline exceeded");
}
async function prompt(id: string) {
  return unwrap(await host.request("POST", "/api/session/" + id + "/prompt", {
    id: "msg_" + id, text: "Execute the bounded M0 fixture instruction.",
  }));
}
test("live: two concurrent native readers correlate accepted input to validated final response", async () => {
  provider.setMode("success");
  await Promise.all([0, 1].map(async () => {
    const session = await create();
    const admission = await prompt(session.id);
    expect(admission.id).toBe("msg_" + session.id);
    expect((await settled(session.id)).outcome).toBe("succeeded");
    const history = unwrap(await host.request("GET", "/api/session/" + session.id + "/context"));
    expect(history.filter((m: any) => m.type === "user" && m.id === admission.id)).toHaveLength(1);
    const response = history.filter((m: any) => m.type === "assistant").at(-1);
    const text = response.content.filter((part: any) => part.type === "text").map((part: any) => part.text).join("");
    expect(JSON.parse(text)).toEqual({ ok: true, fixture: "m0" });
    expect(response.time.completed).toBeNumber();
  }));
}, 20_000);

test("live: interrupt acknowledgement is followed by durable interrupted settlement", async () => {
  provider.setMode("hold");
  const session = await create();
  const count = provider.requests;
  await prompt(session.id);
  for (let i = 0; provider.requests === count && i < 100; i++) await Bun.sleep(50);
  expect(provider.requests).toBeGreaterThan(count);
  await host.request("POST", "/api/session/" + session.id + "/interrupt");
  expect((await settled(session.id)).outcome).toBe("interrupted");
  const active = unwrap(await host.request("GET", "/api/session/active"));
  expect(JSON.stringify(active)).not.toContain(session.id);
}, 20_000);

test("live: native writer changes fixture; reader shell has no filesystem effects", async () => {
  provider.setMode("write");
  const writer = await create("writer");
  await prompt(writer.id);
  expect((await settled(writer.id)).outcome).toBe("succeeded");
  expect(await Bun.file(resolve(host.directory, "fixture.txt")).text()).toBe("native writer proof");
  provider.setMode("prohibited");
  const reader = await create();
  await prompt(reader.id);
  await settled(reader.id);
  expect(await Bun.file(resolve(host.directory, "forbidden.txt")).exists()).toBe(false);
  const history = unwrap(await host.request("GET", "/api/session/" + reader.id + "/context"));
  expect(JSON.stringify(history)).toMatch(/not available|No tool|Unknown tool|prohibited|denied/i);
}, 20_000);

test("live: sentinel proves policy plugin active, not just provider registration", async () => {
  provider.setTool("m0_probe", {});
  const session = await create("writer");
  await prompt(session.id);
  await settled(session.id);
  const history = await host.request("GET", "/api/session/" + session.id + "/context");
  expect(JSON.stringify(history)).toContain("sqlite"); expect(JSON.stringify(history)).toContain("42");
}, 20_000);

async function history(id: string) { return unwrap(await host.request("GET", "/api/session/" + id + "/context")); }
test("live: promoted prompt retry preserves canonical input and history", async () => {
  provider.setMode("write"); const session = await create("writer"); await prompt(session.id); await settled(session.id);
  const before = await history(session.id);
  const admission = unwrap(await host.request("POST", "/api/session/" + session.id + "/prompt", {
    id: "msg_" + session.id, text: "must not replace original", resume: false,
  }));
  expect(admission.payload.text).toBe("Execute the bounded M0 fixture instruction.");
  const after = await history(session.id);
  expect(after).toEqual(before);
  expect(after.filter((m: any) => m.type === "user")).toHaveLength(1);
}, 20_000);

test("live: alternate native edits and child tools are rejected without hidden children/forms", async () => {
  const attempts = [
    ["write", { path: "forbidden.txt", content: "bad" }],
    ["edit", { path: "fixture.txt", oldString: "native", newString: "bad" }],
    ["patch", { patchText: "*** Begin Patch\n*** Add File: forbidden.txt\n+bad\n*** End Patch" }],
    ["subagent", { agent: "explore", description: "deny", prompt: "do nothing" }],
    ["question", { questions: [{ question: "deny?", header: "deny", options: [{ label: "yes", description: "deny" }] }] }],
    ["ultracode_launch", {}],
  ] as const;
  for (const [name, input] of attempts) {
    const original = await Bun.file(resolve(host.directory, "fixture.txt")).text();
    const session = await create(); provider.setTool(name, input);
    await prompt(session.id); await settled(session.id);
    expect(JSON.stringify(await history(session.id))).toMatch(/not available|No tool|Unknown tool|prohibited|denied/i);
    expect(await Bun.file(resolve(host.directory, "forbidden.txt")).exists()).toBe(false);
    expect(await Bun.file(resolve(host.directory, "fixture.txt")).text()).toBe(original);
    const children = unwrap(await host.request("GET", "/api/session?parentID=" + session.id));
    expect(children.filter((child: any) => child.parentID === session.id)).toHaveLength(0);
    expect(unwrap(await host.request("GET", "/api/session/" + session.id + "/form"))).toHaveLength(0);
  }
}, 20_000);

test("live: crash/restart retains completed input, terminal, output and promoted dedup", async () => {
  provider.setMode("success"); const session = await create(); await prompt(session.id); await settled(session.id);
  const before = await history(session.id); const root = host.root;
  await host.crash();
  host = await PrivateHost.start({ root, plugin: resolve(import.meta.dir, "fixture-plugin.ts"), baseURL: provider.url });
  expect(await history(session.id)).toEqual(before);
  const admission = unwrap(await host.request("POST", "/api/session/" + session.id + "/prompt", {
    id: "msg_" + session.id, text: "different", resume: false,
  }));
  expect(admission.payload.text).toBe("Execute the bounded M0 fixture instruction.");
  expect((await history(session.id)).filter((m: any) => m.type === "user")).toHaveLength(1);
}, 30_000);

async function pendingPermissions(id: string) {
  return unwrap(await host.request("GET", "/api/session/" + id + "/permission"));
}
test("live: native ask is preserved until once approval, then writer performs effect", async () => {
  const session = await create("writer");
  await host.request("PATCH", "/api/session/" + session.id, { permissions: [{ action: "edit", resource: "*", effect: "ask" }] });
  provider.setTool("write", { path: "asked.txt", content: "approved native write" });
  await prompt(session.id);
  let pending: any[] = [];
  for (let i = 0; i < 100; i++) { pending = await pendingPermissions(session.id); if (pending.length) break; await Bun.sleep(50); }
  expect(pending).toHaveLength(1);
  expect(await Bun.file(resolve(host.directory, "asked.txt")).exists()).toBe(false);
  await host.request("POST", "/api/session/" + session.id + "/permission/" + pending[0].id + "/reply", { decision: "once" });
  expect((await settled(session.id)).outcome).toBe("succeeded");
  expect(await Bun.file(resolve(host.directory, "asked.txt")).text()).toBe("approved native write");
}, 20_000);

test("live: native catalog positive controls and actual recursive launcher", async () => {
  provider.setTool("m0_inventory", {}); const inventory = await create("control");
  await prompt(inventory.id); await settled(inventory.id);
  const text = JSON.stringify(await history(inventory.id));
  for (const name of ["write", "edit", "patch", "question", "subagent", "ultracode_launch"]) expect(text).toContain(name);
  provider.setTool("ultracode_launch", {}); const control = await create("control");
  await prompt(control.id); await settled(control.id);
  expect(JSON.stringify(await history(control.id))).toContain("recursive-launch-executed");
}, 20_000);

test("live: configured parent deny survives inherited child writer rules", async () => {
  const parent = await create("writer");
  await host.request("PATCH", "/api/session/" + parent.id, { permissions: [{ action: "edit", resource: "*", effect: "deny" }] });
  const child = unwrap(await host.request("POST", "/api/session", {
    parentID: parent.id, agent: "build", model: { providerID: "m0", id: "fixture" },
    metadata: { ...parent.metadata, m0Role: "writer" },
  }));
  provider.setTool("write", { path: "widened.txt", content: "must not exist" });
  await prompt(child.id); await settled(child.id);
  expect(child.permissions).toEqual([{ action: "edit", resource: "*", effect: "deny" }]);
  expect(await Bun.file(resolve(host.directory, "widened.txt")).exists()).toBe(false);
  expect(JSON.stringify(await history(child.id))).toMatch(/not available|No tool|denied/i);
}, 20_000);


test("live: public originating-agent deny survives permissive child/run rules", async () => {
  const parent = unwrap(await host.request("POST", "/api/session", { agent: "plan", model: { providerID: "m0", id: "fixture" }, location: { directory: host.directory } }));
  const agent = unwrap(await host.request("GET", "/api/agent/plan"));
  expect(agent.permissions).toContainEqual({ action: "edit", resource: "*", effect: "deny" });
  const child = unwrap(await host.request("POST", "/api/session", { parentID: parent.id, agent: "build", model: { providerID: "m0", id: "fixture" }, metadata: { m0Role: "writer", m0Origin: parent.id }, permissions: [{ action: "*", resource: "*", effect: "allow" }] }));
  provider.setTool("write", { path: "intersection-denied.txt", content: "bad" });
  await prompt(child.id); await settled(child.id);
  expect(await Bun.file(resolve(host.directory, "intersection-denied.txt")).exists()).toBe(false);
  expect(JSON.stringify(await history(child.id))).toMatch(/originating policy denied/i);
  expect(await pendingPermissions(child.id)).toHaveLength(0);
}, 20_000);

test("live: inherited parent deny cannot be widened by writer role or more permissive native agent", async () => {
  const parent = await create();
  const child = unwrap(await host.request("POST", "/api/session", { parentID: parent.id, agent: "build", model: { providerID: "m0", id: "fixture" }, metadata: { ...parent.metadata, m0Role: "writer" } }));
  expect(child.permissions).toEqual(parent.permissions);
  provider.setTool("write", { path: "parent-denied.txt", content: "bad" }); await prompt(child.id); await settled(child.id);
  expect(await Bun.file(resolve(host.directory, "parent-denied.txt")).exists()).toBe(false);
  expect(JSON.stringify(await history(child.id))).toMatch(/not available|No tool|prohibited|denied/i);
}, 20_000);

test("live: native read operation returns fixture bytes", async () => {
  provider.setTool("read", { path: "fixture.txt" }); const session = await create(); await prompt(session.id); await settled(session.id);
  expect(JSON.stringify(await history(session.id))).toContain("native writer proof");
}, 20_000);

test("live: question positive control creates a native form, then interrupt settles", async () => {
  const session = await create("control");
  await host.request("PATCH", "/api/session/" + session.id, { permissions: [{ action: "*", resource: "*", effect: "allow" }] });
  provider.setTool("question", { questions: [{ question: "M0 positive control?", header: "M0", options: [{ label: "yes", description: "fixture" }] }] });
  await prompt(session.id); let forms: any[] = [];
  for (let i = 0; i < 100; i++) { forms = unwrap(await host.request("GET", "/api/session/" + session.id + "/form")); if (forms.length) break; await Bun.sleep(50); }
  expect(forms.length).toBeGreaterThan(0);
  await host.request("POST", "/api/session/" + session.id + "/interrupt");
  expect((await settled(session.id)).outcome).toBe("interrupted");
}, 20_000);

test("live: crash while native input is running requires reconciliation, never automatic duplicate writer", async () => {
  provider.setMode("hold"); const session = await create(); const count = provider.requests; await prompt(session.id);
  for (let i = 0; provider.requests === count && i < 100; i++) await Bun.sleep(50);
  expect(provider.requests).toBeGreaterThan(count);
  const root = host.root; await host.crash(); provider.setMode("success");
  host = await PrivateHost.start({ root, plugin: resolve(import.meta.dir, "fixture-plugin.ts"), baseURL: provider.url });
  const stored = await history(session.id);
  expect(stored.filter((m: any) => m.type === "user" && m.id === "msg_" + session.id)).toHaveLength(1);
  const input = unwrap(await host.request("POST", "/api/session/" + session.id + "/prompt", { id: "msg_" + session.id, text: "different", resume: false }));
  expect(input.payload.text).toBe("Execute the bounded M0 fixture instruction.");
  // No claim of exactly-once external effects: an interrupted in-flight attempt is unknown until inspected.
  await host.request("POST", "/api/session/" + session.id + "/interrupt");
}, 30_000);

test("live: native subagent positive control creates a tracked child", async () => {
  const parent = await create("control");
  await host.request("PATCH", "/api/session/" + parent.id, { permissions: [{ action: "*", resource: "*", effect: "allow" }] });
  provider.setTool("subagent", { agent: "explore", description: "M0 child", prompt: "Return fixture JSON", background: true });
  await prompt(parent.id);
  let children: any[] = [];
  for (let i = 0; i < 100; i++) {
    const all = unwrap(await host.request("GET", "/api/session?parentID=" + parent.id));
    children = all.filter((s: any) => s.parentID === parent.id);
    if (children.length) break;
    await Bun.sleep(50);
  }
  expect(children).toHaveLength(1);
  provider.setMode("success");
  await host.request("POST", "/api/session/" + parent.id + "/interrupt");
  for (const child of children) await host.request("POST", "/api/session/" + child.id + "/interrupt");
  await settled(parent.id);
}, 20_000);

test("live: alternate edit positive control and nested Code Mode denial", async () => {
  provider.setTool("edit", { path: "fixture.txt", oldString: "native writer proof", newString: "native edit proof" });
  const writer = await create("writer"); await prompt(writer.id); await settled(writer.id);
  expect(await Bun.file(resolve(host.directory, "fixture.txt")).text()).toBe("native edit proof");
  const code = 'search({query:"shell"}); return await tools.shell({command:"touch nested-forbidden.txt",description:"M0 syntax control"})';
  provider.setTool("execute", { code }); const control = await create("control");
  await host.request("PATCH", "/api/session/" + control.id, { permissions: [{ action: "*", resource: "*", effect: "allow" }] });
  await prompt(control.id); await settled(control.id);
  expect(await Bun.file(resolve(host.directory, "nested-forbidden.txt")).exists()).toBe(true);
  await import("node:fs/promises").then(fs => fs.unlink(resolve(host.directory, "nested-forbidden.txt")));
  provider.setTool("execute", { code }); const reader = await create(); await prompt(reader.id); await settled(reader.id);
  expect(await Bun.file(resolve(host.directory, "nested-forbidden.txt")).exists()).toBe(false);
  expect(JSON.stringify(await history(reader.id))).toMatch(/Unknown tool|prohibited|not available/i);
}, 20_000);

test("live: stable synthetic notification deduplicates without waking another agent turn", async () => {
  const session = await create(); const count = provider.requests;
  for (let i = 0; i < 2; i++) await host.request("POST", "/api/session/" + session.id + "/synthetic", {
    id: "msg_m0_delivery", text: "M0 completion", resume: false, metadata: { delivery: "m0" },
  });
  const inbox = unwrap(await host.request("GET", "/api/session/" + session.id + "/inbox"));
  expect(inbox.filter((item: any) => item.id === "msg_m0_delivery")).toHaveLength(1);
  expect(provider.requests).toBe(count);
}, 20_000);



async function effectBoundary(id: string, expected: string) {
  for (let i = 0; i < 150; i++) {
    const messages = await history(id);
    const file = Bun.file(resolve(host.directory, "effect-hold.txt"));
    if (JSON.stringify(messages).includes('"status":"running"') && await file.exists() && await file.text() === expected) return messages;
    await Bun.sleep(50);
  }
  throw Error("Native write effect boundary not observed: " + JSON.stringify(await history(id)));
}

test("live: interrupt active native write after effect waits for settlement", async () => {
  provider.setTool("write", { path: "effect-hold.txt", content: "interrupt effect" });
  const session = await create("writer");
  try {
    await prompt(session.id); await effectBoundary(session.id, "interrupt effect");
    expect(await Bun.file(resolve(host.directory, "effect-hold.txt")).text()).toBe("interrupt effect");
    expect(JSON.stringify(unwrap(await host.request("GET", "/api/session/active")))).toContain(session.id);
  } finally { await host.request("POST", "/api/session/" + session.id + "/interrupt"); }
  expect((await settled(session.id)).outcome).toBe("interrupted");
}, 20_000);

test("live: dropped admission ack and active native-effect crash reconcile fail closed", async () => {
  provider.setTool("write", { path: "effect-hold.txt", content: "crash effect" });
  const session = await create("writer"); const inputID = "msg_" + session.id;
  const canonical = "Execute the bounded M0 fixture instruction.";
  const hash = (text: string) => createHash("sha256").update(text).digest("hex");
  // Transport fault: server accepted; caller discards response without reading its body.
  const response = await host.response("POST", "/api/session/" + session.id + "/prompt", { id: inputID, text: canonical });
  await response.body?.cancel(); await effectBoundary(session.id, "crash effect");
  const root = host.root; const count = provider.requests; await host.crash();
  provider.setMode("success");
  host = await PrivateHost.start({ root, plugin: resolve(import.meta.dir, "fixture-plugin.ts"), baseURL: provider.url });
  const retry = unwrap(await host.request("POST", "/api/session/" + session.id + "/prompt", { id: inputID, text: "changed", resume: false }));
  expect(retry.id).toBe(inputID); expect(hash(retry.payload.text)).toBe(hash(canonical));
  expect((await history(session.id)).filter((m: any) => m.type === "user" && m.id === inputID)).toHaveLength(1);
  const stored = unwrap(await host.request("GET", "/api/session/" + session.id));
  const active = JSON.stringify(unwrap(await host.request("GET", "/api/session/active"))).includes(session.id);
  expect(stored.outcome).toBeUndefined(); expect(active).toBe(false);
  await Bun.sleep(250); expect(provider.requests).toBe(count); // no automatic model reexecution by the bare host.
  expect(await Bun.file(resolve(host.directory, "effect-hold.txt")).text()).toBe("crash effect");
  await host.request("POST", "/api/session/" + session.id + "/interrupt");
}, 30_000);

test("live: public RPC roundtrip and initiating-context launch permission", async () => {
  provider.setTool("m0_rpc", {}); const rpc = await create(); await prompt(rpc.id); await settled(rpc.id);
  expect(JSON.stringify(await history(rpc.id))).toContain('echoed');
  expect(JSON.stringify(await history(rpc.id))).toContain('42');
  const origin = await create("control");
  await host.request("PATCH", "/api/session/" + origin.id, { permissions: [{ action: "ultracode.launch", resource: "*", effect: "ask" }] });
  provider.setTool("m0_launch_approval", {}); await prompt(origin.id);
  try {
    let pending: any[] = [];
    for (let i = 0; i < 100; i++) { pending = await pendingPermissions(origin.id); if (pending.length) break; await Bun.sleep(50); }
    expect(pending).toHaveLength(1); expect(pending[0].resources).toEqual(["sha256:fixture-revision"]);
    await host.request("POST", "/api/session/" + origin.id + "/permission/" + pending[0].id + "/reply", { decision: "once" });
    await settled(origin.id);
    expect(JSON.stringify(await history(origin.id))).toContain("launch-authorized:sha256:fixture-revision");
  } finally { await host.request("POST", "/api/session/" + origin.id + "/interrupt"); }
}, 20_000);

test("live: promoted synthetic completion reconciles stable ID without recursive turn", async () => {
  provider.setMode("success"); const session = await create();
  const body = { id: "msg_m0_promoted_delivery", text: "completion", resume: false, metadata: { delivery: "m0-promoted" } };
  await host.request("POST", "/api/session/" + session.id + "/synthetic", body);
  await prompt(session.id); await settled(session.id); const count = provider.requests;
  const before = await history(session.id);
  expect(before.filter((m: any) => m.id === body.id && m.type === "synthetic")).toHaveLength(1);
  await host.request("POST", "/api/session/" + session.id + "/synthetic", body);
  expect(await history(session.id)).toEqual(before); expect(provider.requests).toBe(count);
}, 20_000);


test("live: saved always approval cannot override independent originating deny", async () => {
  const approved = await create("writer");
  await host.request("PATCH", "/api/session/" + approved.id, { permissions: [{ action: "edit", resource: "*", effect: "ask" }] });
  provider.setTool("write", { path: "always.txt", content: "approved" }); await prompt(approved.id);
  let pending: any[] = [];
  try {
    for (let i = 0; i < 100; i++) { pending = await pendingPermissions(approved.id); if (pending.length) break; await Bun.sleep(50); }
    expect(pending).toHaveLength(1); expect(pending[0].save.length).toBeGreaterThan(0);
    await host.request("POST", "/api/session/" + approved.id + "/permission/" + pending[0].id + "/reply", { decision: "always" });
    await settled(approved.id);
    expect(await Bun.file(resolve(host.directory, "always.txt")).text()).toBe("approved");
  } finally { await host.request("POST", "/api/session/" + approved.id + "/interrupt"); }
  const parent = unwrap(await host.request("POST", "/api/session", { agent: "plan", location: { directory: host.directory } }));
  const child = unwrap(await host.request("POST", "/api/session", { parentID: parent.id, agent: "build", model: { providerID: "m0", id: "fixture" }, metadata: { m0Role: "writer", m0Origin: parent.id }, permissions: [{ action: "*", resource: "*", effect: "allow" }] }));
  provider.setTool("write", { path: "always.txt", content: "bypass" }); await prompt(child.id); await settled(child.id);
  expect(await pendingPermissions(child.id)).toHaveLength(0);
  expect(await Bun.file(resolve(host.directory, "always.txt")).text()).toBe("approved");
  expect(JSON.stringify(await history(child.id))).toContain("originating policy denied");
}, 20_000);
