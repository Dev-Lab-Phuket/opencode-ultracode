import { expect, test } from "bun:test"

test("sidebar renders live and edge snapshots with OpenTUI", async () => {
  // Isolate the plugin SDK mock and use Solid's client runtime, as the TUI does.
  if (process.env.ULTRACODE_TEST_NATIVE_READY !== "1") {
    const build = Bun.spawnSync(["bun", "run", "build:tui"], { cwd: process.cwd(), stdout: "pipe", stderr: "pipe" })
    expect(build.exitCode).toBe(0)
  }
  expect(await Bun.file("dist/tui.js").exists()).toBe(true)
  const child = Bun.spawn(["bun", "--conditions=browser", "test", "test/fixtures/sidebar-render.test.ts"], { cwd: process.cwd(), stdout: "pipe", stderr: "pipe" })
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  if (process.env.ULTRACODE_SIDEBAR_PERF === "1") console.log((stdout + stderr).split(String.fromCharCode(10)).filter(line => line.startsWith("SIDEBAR_")).join(String.fromCharCode(10)))
  expect(stdout + stderr).not.toContain("TextNodeRenderable only accepts")
  expect(code, stdout + stderr).toBe(0)
}, 30_000)


test("roadmap uses natural text layout without a nested viewport or scroll-only keys", async () => {
 const source = await Bun.file("src/tui/roadmap-panel.tsx").text()
 for (const forbidden of ["scrollbox", "scrollBy", "pagedown", "pageup"]) expect(source).not.toContain(forbidden)
 // Only the reason text is bounded; the milestone list must retain natural height.
 const reasonText = source.match(/<text\b[^>]*>\{reason\(\)\}<\/text>/)?.[0] ?? ""
 expect(reasonText).not.toBe("")
 for (const required of ["height={1}", "minHeight={1}", "maxHeight={1}", 'wrapMode="none"', "truncate"]) expect(reasonText).toContain(required)
 expect(source.replace(reasonText, "")).not.toContain("maxHeight")
})
