import { afterAll, beforeAll, expect, test } from "bun:test";
import { PrivateHost } from "../../src/host/private-host";
import {supportedHostVersion} from '../../src/host/compatibility';

let host: PrivateHost;
beforeAll(async () => { host = await PrivateHost.start(); }, 40_000);
afterAll(async () => { await host?.close(); }, 15_000);
const unwrap = (value: any) => value?.data ?? value;
const rules = [{ action: "shell", resource: "*", effect: "deny" },
  { action: "edit", resource: "*", effect: "deny" },
  { action: "subagent", resource: "*", effect: "deny" },
  { action: "question", resource: "*", effect: "deny" }];
let parentID: string;

test("live: supported isolated host and caller session identity", async () => {
  const info = await host.request("GET", "/api/info") as any;
  expect(supportedHostVersion(info.version)).toBe(true);
  const parent = unwrap(await host.request("POST", "/api/session", {
    id: "ses_m0_parent", location: { directory: host.directory },
    metadata: { m0: { sentinel: "preserve" } }, permissions: rules,
    agent: "m0-nonexistent-agent",
  }));
  parentID = parent.id;
  expect(parent.id).toBe("ses_m0_parent");
  expect(parent.location.directory).toBe(host.directory);
  const duplicate = unwrap(await host.request("POST", "/api/session", {
    id: parentID, title: "must not replace", location: { directory: host.root },
  }));
  expect(duplicate.location.directory).toBe(host.directory);
});

test("live: child location and policy/metadata snapshot inheritance", async () => {
  const child = unwrap(await host.request("POST", "/api/session", {
    id: "ses_m0_child", parentID, location: { directory: host.root },
  }));
  expect(child.location.directory).toBe(host.directory);
  expect(child.metadata).toEqual({ m0: { sentinel: "preserve" } });
  expect(child.permissions).toEqual(rules);
});

test("live: accepted input is pending, stable ID is first-admission-wins", async () => {
  const input = { id: "msg_m0_input", text: "original", resume: false, metadata: { proof: "m0" } };
  const first = unwrap(await host.request("POST", "/api/session/" + parentID + "/prompt", input));
  expect(first.id).toBe(input.id);
  const duplicate = unwrap(await host.request("POST", "/api/session/" + parentID + "/prompt", {
    ...input, text: "replacement must not execute",
  }));
  expect(duplicate.id).toBe(input.id);
  expect(duplicate.payload.text).toBe("original");
  const pending = unwrap(await host.request("GET", "/api/session/" + parentID + "/inbox"));
  expect(pending.filter((item: any) => item.id === input.id)).toHaveLength(1);
  const session = unwrap(await host.request("GET", "/api/session/" + parentID));
  expect(session.outcome).toBeUndefined();
});

test("live: admitted invalid agent settles failed, never success from idle", async () => {
  // Retrying the exact admission wakes it; the persisted original payload must survive.
  await host.request("POST", "/api/session/" + parentID + "/prompt", {
    id: "msg_m0_input", text: "ignored duplicate", resume: true,
  });
  let session: any;
  for (let attempt = 0; attempt < 100; attempt++) {
    session = unwrap(await host.request("GET", "/api/session/" + parentID));
    if (session.outcome) break;
    await Bun.sleep(50);
  }
  expect(session.outcome).toBe("failed");
  const context = unwrap(await host.request("GET", "/api/session/" + parentID + "/context"));
  expect(context.some((message: any) => message.type === "idle" && message.outcome === "failed")).toBe(true);
  const log = await host.response("GET", "/api/experimental/session/" + parentID + "/log?after=0&follow=false");
  expect(log.ok).toBe(true);
  const text = await log.text();
  // CLI does not enable event payload retention (Bus persist defaults false).
  expect(text).toContain("log.synced");
  expect(text).not.toContain("session.execution.failed");
});

test("live: owned host crash retains pending identity and failed projected history", async () => {
  await host.crash();
  host = await PrivateHost.start({ root: host.root });
  const session = unwrap(await host.request("GET", "/api/session/" + parentID));
  expect(session.outcome).toBe("failed");
  const pending = unwrap(await host.request("GET", "/api/session/" + parentID + "/inbox"));
  expect(pending.some((item: any) => item.id === "msg_m0_input" && item.payload.text === "original")).toBe(true);
  const retry = unwrap(await host.request("POST", "/api/session/" + parentID + "/prompt", { id: "msg_m0_input", text: "changed", resume: false }));
  expect(retry.payload.text).toBe("original");
  const conflict = await host.response("POST", "/api/session/ses_m0_child/prompt", { id: "msg_m0_input", text: "collision", resume: false });
  expect(conflict.status).toBe(409);
});
