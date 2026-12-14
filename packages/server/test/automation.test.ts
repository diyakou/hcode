import fs from "node:fs/promises"
import path from "node:path"
import { expect } from "bun:test"
import { OpenCode } from "@opencode/client"
import { Effect } from "effect"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

it.live("manages automations through the SDK and enforces the target session's configuration", () =>
  Effect.gen(function* () {
    const dir = (yield* tmpdirScoped("opencode-automation-api-")).path
    const global = path.join(dir, "global")
    const enabled = path.join(dir, "enabled")
    const disabled = path.join(dir, "disabled")
    yield* Effect.promise(async () => {
      await Promise.all([global, enabled, disabled].map((item) => fs.mkdir(item, { recursive: true })))
      await fs.writeFile(path.join(disabled, "opencode.json"), JSON.stringify({ automations: false }))
    })
    const handler = yield* ServerFetch.make({
      app: { version: "test" },
      database: { path: path.join(dir, "opencode.db") },
      config: { directory: global, project: true, claude: false },
      models: { fetch: false },
      fs: { filewatcher: false },
    })
    const api = OpenCode.make({
      baseUrl: "http://opencode.local",
      fetch: Object.assign((input: string | URL | Request, init?: RequestInit) => handler(new Request(input, init)), {
        preconnect: fetch.preconnect,
      }),
    })
    yield* Effect.promise(async () => {
      const session = await api.session.create({ location: { directory: enabled } })
      const other = await api.session.create({ location: { directory: enabled } })
      const off = await api.session.create({ location: { directory: disabled } })
      const automation = api.experimental.automation
      const request = {
        sessionID: session.id,
        name: "Hourly reminder",
        trigger: { type: "every", every: "1 hour" },
        action: { type: "prompt", prompt: "Review the build results" },
      } as const
      const created = await automation.create(request)
      const key = { automationID: created.id }
      expect(created).toMatchObject({ ...request, status: "active", runCount: 0 })
      expect(await automation.list({})).toMatchObject([{ id: created.id }])
      expect(await automation.list({ sessionID: other.id })).toEqual([])
      expect(await automation.pause(key)).toMatchObject({ status: "paused" })
      await expect(automation.run(key)).rejects.toMatchObject({ _tag: "InvalidRequestError" })
      expect(await automation.resume(key)).toMatchObject({ status: "active" })
      expect(await automation.get(key)).toMatchObject({ id: created.id, runCount: 0 })
      await automation.delete(key)
      await expect(automation.get(key)).rejects.toMatchObject({ _tag: "AutomationNotFoundError" })
      await expect(automation.create({ ...request, sessionID: off.id })).rejects.toMatchObject({ _tag: "ForbiddenError" })
      await expect(automation.create({ ...request, trigger: { type: "every", every: "0 seconds" } })).rejects.toMatchObject({
        _tag: "InvalidRequestError",
      })
      expect(await automation.list({})).toEqual([])
    })
  }).pipe(Effect.scoped),
)
