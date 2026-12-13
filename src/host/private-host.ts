/** M0 only. Public V2 HTTP contract; not a production recovery adapter. */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, mkdir, rm, cp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

import {supportedHostVersion} from './compatibility';
export class PrivateHost {
  private constructor(readonly root: string, readonly directory: string,
    private readonly child: ChildProcessWithoutNullStreams,
    readonly url: string, private readonly password: string) {}

  static async start(options?: { plugin?: string; baseURL?: string; root?: string }): Promise<PrivateHost> {
    const started = performance.now();
    const root = options?.root ?? await mkdtemp(join(tmpdir(), "ultracode-m0-"));
    const directory = join(root, "fixture");
    await mkdir(directory, { recursive: true });
    // Optional test-run-owned cache snapshot; each host still owns its DB/config/HOME.
    const template = process.env.ULTRACODE_TEST_HOST_TEMPLATE;
    if (template && !options?.root) await cp(join(template, "cache"), join(root, "cache"), {recursive:true});
    const password = randomBytes(32).toString("hex");
    // Deliberately do not spread process.env: no provider/service credentials or plugin roots.
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: root,
      TMPDIR: root, LANG: "en_US.UTF-8", TERM: "dumb",
      XDG_CACHE_HOME: join(root, "cache"), XDG_CONFIG_HOME: join(root, "xdg-config"),
      XDG_DATA_HOME: join(root, "data"), XDG_STATE_HOME: join(root, "state"),
      OPENCODE_CONFIG_DIR: join(root, "config"), OPENCODE_DB: join(root, "host.db"),
      OPENCODE_PASSWORD: password, OPENCODE_DISABLE_MODELS_FETCH: "true",
      OPENCODE_DISABLE_CLAUDE_CODE: "true", OPENCODE_DISABLE_FILEWATCHER: "true",
    };
    if (options?.plugin) { env.OPENCODE_CONFIG = join(options.plugin, "..", "opencode.json"); env.M0_BASE_URL = options.baseURL ?? ""; }
    // Resolve executable before replacing HOME; the child never discovers the managed service.
    const executable = process.env.ULTRACODE_OPENCODE_BIN ?? Bun.which("opencode") ?? "opencode";
    const child = spawn(executable, ["serve", "--stdio", "--port", "0"], {
      cwd: directory, env, stdio: ["pipe", "pipe", "pipe"],
    });
    // Drain stderr without retaining potentially sensitive diagnostics.
    child.stderr.resume();
    try {
      const url = await new Promise<string>((resolve, reject) => {
        let output = "";
        const timer = setTimeout(() => reject(new Error("Private host startup timed out")), 30_000);
        child.once("error", (error) => { clearTimeout(timer); reject(error); });
        child.once("exit", (code) => { clearTimeout(timer); reject(new Error("Private host exited during startup: " + code)); });
        child.stdout.on("data", (chunk: Buffer) => {
          output += chunk.toString();
          if (output.length > 65536) { clearTimeout(timer); reject(new Error("Oversized startup output")); return; }
          for (const line of output.split("\n")) {
            try {
              const value = JSON.parse(line) as { url?: string };
              if (value.url && /^http:\/\/127\.0\.0\.1:\d+$/.test(value.url)) {
                clearTimeout(timer); resolve(value.url); return;
              }
            } catch { /* Non-JSON startup lines are not persisted. */ }
          }
        });
      });
      const host = new PrivateHost(root, directory, child, url, password);
      const info = await host.request("GET", "/api/info") as { version: string };
      if (!supportedHostVersion(info.version)) throw new Error('Private host requires OpenCode >=2.3.0 <3.0.0; detected '+info.version);console.info('Private OpenCode host: '+info.version);
      if (process.env.ULTRACODE_TEST_PROFILE) console.info("HOST_TIMING " + JSON.stringify({phase:"startup",ms:performance.now()-started}));
      return host;
    } catch (error) {
      await new PrivateHost(root, directory, child, "", password).close();
      throw error;
    }
  }

  /** Hosts may serve HTTP before plugin RPC registration finishes (observed on 2.3.0). Retry only the typed
   * rpc.unavailable rejection, briefly and with a deadline; every other status, including real RPC errors, returns at once. */
  async response(method: string, path: string, body?: unknown, directory=this.directory): Promise<Response> {
    let response = await this.send(method, path, body, directory);
    for (const deadline = Date.now() + 10_000; path.startsWith("/api/rpc/") && response.status === 400 && Date.now() < deadline;) {
      if (!/"type":"rpc\.unavailable"/.test(await response.clone().text())) break;
      await new Promise(resolve => setTimeout(resolve, 100));
      response = await this.send(method, path, body, directory);
    }
    return response;
  }
  /** One raw request without the rpc.unavailable retry, for tests that assert an RPC stays unavailable. */
  async send(method: string, path: string, body?: unknown, directory=this.directory): Promise<Response> {
    return fetch(this.url + path, {
      // No pooled sockets: the host closes idle keep-alive connections, and reusing one after an idle
      // gap (tests that sleep past it) fails the next request with ECONNRESET.
      method, signal: AbortSignal.timeout(15_000), keepalive: false,
      headers: { authorization: "Basic " + Buffer.from("opencode:" + this.password).toString("base64"),
        "content-type": "application/json", "x-opencode-directory": encodeURIComponent(directory) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }
  /** Long-lived GET (for example the event stream) without the per-request timeout; abort with the signal. */
  async stream(path: string, signal: AbortSignal, directory=this.directory): Promise<Response> {
    return fetch(this.url + path, { signal, keepalive: false,
      headers: { authorization: "Basic " + Buffer.from("opencode:" + this.password).toString("base64"), "x-opencode-directory": encodeURIComponent(directory) } });
  }
  async request(method: string, path: string, body?: unknown, directory=this.directory): Promise<unknown> {
    const response = await this.response(method, path, body, directory);
    if (!response.ok) {
      const excerpt = (await response.text().catch(() => "")).replace(/\s+/g, " ").trim().slice(0, 500);
      throw new Error(method + " " + path + " returned " + response.status + (excerpt ? ": " + excerpt : ""));
    }
    const text = await response.text();
    return text ? JSON.parse(text) : undefined;
  }
  async crash(): Promise<void> {
    const exited = new Promise<void>((resolve) => this.child.once("exit", () => resolve()));
    this.child.kill("SIGKILL"); await exited;
  }
  async shutdown(): Promise<void> {
    const started = performance.now();
    if(this.child.exitCode!==null||this.child.signalCode!==null)return;
    // stdin EOF shuts down only the exact process we spawned.
    const exited = new Promise<void>((resolve) => {
      if (this.child.exitCode !== null || this.child.signalCode !== null) resolve();
      else this.child.once("exit", () => resolve());
    });
    this.child.stdin.end();
    const timer = setTimeout(() => this.child.kill("SIGTERM"), 5000);
    const hard = setTimeout(() => this.child.kill("SIGKILL"), 10_000);
    await exited; clearTimeout(timer); clearTimeout(hard);
    if (process.env.ULTRACODE_TEST_PROFILE) console.info("HOST_TIMING " + JSON.stringify({phase:"shutdown",ms:performance.now()-started}));
    if(this.child.signalCode)throw Error("Private host required a shutdown signal: "+this.child.signalCode);
  }
  async close(): Promise<void> {
    try{await this.shutdown();}finally{await rm(this.root, { recursive: true, force: true });}
  }
}
