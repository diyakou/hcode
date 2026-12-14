/** @jsxImportSource @opentui/solid */
import { InputRenderable } from "@opentui/core"
import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"
import { onMount } from "solid-js"
import { DialogAutomation } from "../../../src/component/dialog-automation"
import { ConfigProvider } from "../../../src/config"
import { ClientProvider } from "../../../src/context/client"
import { Keymap } from "../../../src/context/keymap"
import { ThemeProvider } from "../../../src/context/theme"
import { DialogProvider, useDialog } from "../../../src/ui/dialog"
import { ToastProvider } from "../../../src/ui/toast"
import { emptyThemeSource } from "../../fixture/fixture"
import { createApi, createEventStream, createFetch, json } from "../../fixture/tui-client"
import { TestTuiContexts } from "../../fixture/tui-environment"
import { createTuiResolvedConfig } from "../../fixture/tui-runtime"

test("keeps the filtered row through Escape, Back and a successful pause", async () => {
  await using fixture = await renderAutomation()
  const app = fixture.app
  await fixture.openSecond()
  app.mockInput.pressEscape()
  await fixture.list("daily")
  app.mockInput.pressEnter()
  await fixture.actions()
  app.mockInput.pressArrow("up")
  app.mockInput.pressEnter()
  await fixture.list("daily")
  app.mockInput.pressEnter()
  await fixture.actions()
  app.mockInput.pressArrow("down")
  app.mockInput.pressEnter()
  await fixture.list("daily")
  expect(app.captureCharFrame()).toContain("paused")
  expect(app.captureCharFrame()).not.toContain("Weekly")
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => frame.includes("Daily B") && frame.includes("Resume"))
  expect(fixture.requests).toEqual(["GET", "POST /aut_b/pause", "GET"])
})

test("shows refresh errors with no filter matches and lets Ctrl+R retry", async () => {
  await using fixture = await renderAutomation("refresh")
  const app = fixture.app
  await fixture.list("")
  await app.mockInput.typeText("missing")
  await app.waitForFrame((frame) => frame.includes("No results found"))
  app.mockInput.pressKey("r", { ctrl: true })
  await app.waitForFrame((frame) => frame.includes("Refresh failed"))
  expect(app.captureCharFrame()).not.toContain("No results found")
  app.mockInput.pressKey("r", { ctrl: true })
  await app.waitForFrame((frame) => frame.includes("No results found"))
  expect(app.renderer.currentFocusedEditor?.plainText).toBe("missing")
  expect(fixture.requests).toEqual(["GET", "GET", "GET"])
})

test("reports a failed run in the action menu and keeps the original list", async () => {
  await using fixture = await renderAutomation("action")
  const app = fixture.app
  await fixture.openSecond()
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => frame.includes("Action failed") && frame.includes("Run now"))
  app.mockInput.pressEscape()
  await fixture.list("daily")
  expect(fixture.requests).toEqual(["GET", "POST /aut_b/run"])
})

test("retries only the list after Run now succeeds and refresh fails", async () => {
  await using fixture = await renderAutomation("refresh")
  const app = fixture.app
  await fixture.openSecond()
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => frame.includes("Action succeeded. Refresh failed"))
  app.mockInput.pressKey("r", { ctrl: true })
  await fixture.list("daily")
  app.mockInput.pressEnter()
  await fixture.actions()
  expect(fixture.requests).toEqual(["GET", "POST /aut_b/run", "GET", "GET"])
})

test("deletion defaults to Cancel and requires explicit confirmation", async () => {
  await using fixture = await renderAutomation()
  const app = fixture.app
  await fixture.openSecond()
  for (const confirm of [false, true]) {
    app.mockInput.pressArrow("down")
    app.mockInput.pressArrow("down")
    app.mockInput.pressEnter()
    await app.waitForFrame((frame) => frame.includes("Delete Daily B?"))
    expect(fixture.requests).toEqual(["GET"])
    if (confirm) app.mockInput.pressArrow("down")
    app.mockInput.pressEnter()
    if (!confirm) await fixture.actions()
  }
  await fixture.list("daily")
  expect(app.captureCharFrame()).not.toContain("Daily B")
  expect(fixture.requests).toEqual(["GET", "DELETE /aut_b", "GET"])
})

async function renderAutomation(failure?: "action" | "refresh") {
  const requests: string[] = []
  const path = "/api/experimental/automation"
  // An exact match ranks first, so Down selects Daily B without relying on fuzzy-search tie order.
  let items = ["Daily", "Daily B", "Weekly"].map((name, index) => ({
    id: ["aut_a", "aut_b", "aut_weekly"][index],
    name,
    sessionID: "ses_test",
    location: { directory: process.cwd() },
    tz: "UTC",
    trigger: { type: "every", every: "1h" },
    action: { type: "prompt", prompt: "Check progress" },
    status: "active",
    runCount: 0,
    time: { created: 1, updated: 1 },
  }))
  const calls = createFetch((url, request) => {
    if (!url.pathname.startsWith(path)) return undefined
    const suffix = url.pathname.slice(path.length)
    requests.push(`${request.method} ${suffix}`.trim())
    if (!suffix) {
      if (failure === "refresh" && requests.filter((entry) => entry === "GET").length === 2)
        return json({ message: "List unavailable" }, { status: 403 })
      return json({ data: items })
    }
    if (failure === "action") return json({ message: "Run rejected" }, { status: 403 })
    if (request.method === "DELETE") {
      items = items.filter((item) => `/${item.id}` !== suffix)
      return new Response(null, { status: 204 })
    }
    const item = items.find((item) => suffix.startsWith(`/${item.id}/`))
    if (!item) return undefined
    if (suffix.endsWith("/pause")) item.status = "paused"
    return json({ data: item })
  }, createEventStream())

  function Probe() {
    const dialog = useDialog()
    onMount(() => dialog.replace(() => <DialogAutomation />))
    return null
  }

  const app = await testRender(
    () => (
      <TestTuiContexts>
        <ConfigProvider config={createTuiResolvedConfig()}>
          <Keymap.Provider>
            <ClientProvider api={createApi(calls.fetch)}>
              <ThemeProvider mode="dark" source={emptyThemeSource}>
                <ToastProvider>
                  <DialogProvider>
                    <Probe />
                  </DialogProvider>
                </ToastProvider>
              </ThemeProvider>
            </ClientProvider>
          </Keymap.Provider>
        </ConfigProvider>
      </TestTuiContexts>
    ),
    { width: 100, height: 40, kittyKeyboard: true },
  )
  app.renderer.start()
  const list = (query: string) =>
    app.waitForFrame((frame) => {
      const input = app.renderer.currentFocusedRenderable
      return (
        frame.includes("Manage automations") &&
        /\bDaily\s+active\b/.test(frame) &&
        (query === "" ? frame.includes("Weekly") : frame.includes(query) && !frame.includes("Weekly")) &&
        input instanceof InputRenderable &&
        input.plainText === query
      )
    })
  const actions = () => app.waitForFrame((frame) => frame.includes("Daily B") && frame.includes("Run now"))
  return {
    app,
    requests,
    list,
    actions,
    async openSecond() {
      await list("")
      await app.mockInput.typeText("daily")
      await list("daily")
      const frame = app.captureCharFrame()
      expect(frame).not.toContain("Weekly")
      expect(frame.indexOf("Daily B")).toBeGreaterThan(frame.indexOf("Daily"))
      app.mockInput.pressArrow("down")
      app.mockInput.pressEnter()
      await actions()
    },
    [Symbol.dispose]() {
      app.renderer.destroy()
    },
  }
}
