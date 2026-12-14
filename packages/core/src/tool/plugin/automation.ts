export * as AutomationTools from "./automation.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { Automation } from "@opencode/schema/automation"
import { Effect, Schema } from "effect"
import { Service } from "../../automation.js"
import { Config } from "../../config.js"
import { ConfigEntryObserver } from "../../config/plugin/entry-observer.js"
import { Permission } from "../../permission.js"

const target = Schema.Struct({ id: Automation.ID })
const failure = (error: { readonly message: string }) => new ToolFailure({ message: error.message, error })

export const Plugin = {
  id: "opencode.tool.automation",
  effect: Effect.fn("AutomationTools.Plugin")(function* (ctx: Context) {
    const config = yield* Config.Service
    const automations = yield* Service
    const permission = yield* Permission.Service
    const loaded = yield* ConfigEntryObserver.observe(config, ctx.event, ctx.tool.reload())
    const enabled = () => Config.latest(loaded.entries, "automations") !== false
    const disabled = () => new ToolFailure({ message: "Automations are disabled for this location" })

    yield* ctx.tool.transform((editor) => {
      if (!enabled()) return
      editor.add({
        name: "automation_create",
        description: "Create an automation for this session. Choose an in, at, every, cron or MCP event trigger and a prompt, shell or code action. Use only when the user requests unattended work.",
        input: Automation.Request,
        output: Automation.Info,
        options: { namespace: "opencode", codemode: true, permission: "automation_create" },
        execute: (input, context) => Effect.gen(function* () {
          if (!enabled()) return yield* disabled()
          const source = { type: "tool" as const, messageID: context.messageID, id: context.id }
          yield* permission.assert({
            action: "automation_create",
            resources: [input.name],
            sessionID: context.sessionID,
            agent: context.agent,
            source,
            metadata: { name: input.name, trigger: input.trigger, action: input.action },
          })
          const output = yield* automations.create({ ...input, sessionID: context.sessionID }, { agent: context.agent, source })
          return { output, content: JSON.stringify(output) }
        }).pipe(Effect.mapError(failure)),
      })
      editor.add({
        name: "automation_list",
        description: "List this session's automations, their IDs, triggers, status and next runs.",
        input: Schema.Struct({}),
        output: Schema.Struct({ automations: Schema.Array(Automation.Info) }),
        options: { namespace: "opencode", codemode: true, permission: "automation_list" },
        execute: (_, context) => Effect.gen(function* () {
          if (!enabled()) return yield* disabled()
          yield* permission.assert({
            action: "automation_list",
            resources: ["*"],
            sessionID: context.sessionID,
            agent: context.agent,
            source: { type: "tool", messageID: context.messageID, id: context.id },
          })
          const output = { automations: yield* automations.list({ sessionID: context.sessionID }) }
          return { output, content: JSON.stringify(output) }
        }).pipe(Effect.mapError(failure)),
      })
      for (const operation of ["run", "pause", "resume", "delete"] as const) {
        const name = `automation_${operation}`
        editor.add({
          name,
          description: `${operation === "run" ? "Run an active timer now" : operation === "delete" ? "Permanently delete an automation" : operation === "pause" ? "Pause an automation" : "Resume an automation"} using an ID from this session's automation_list.`,
          input: target,
          output: Schema.Struct({ id: Automation.ID, status: Schema.String }),
          options: { namespace: "opencode", codemode: true, permission: name },
          execute: (input, context) => Effect.gen(function* () {
            if (!enabled()) return yield* disabled()
            const info = yield* automations.get(input.id)
            if (info.sessionID !== context.sessionID)
              return yield* new ToolFailure({ message: `Automation not found: ${input.id}` })
            yield* permission.assert({
              action: name,
              resources: [input.id],
              sessionID: context.sessionID,
              agent: context.agent,
              source: { type: "tool", messageID: context.messageID, id: context.id },
              metadata: { name: info.name, action: info.action, trigger: info.trigger },
            })
            if (operation === "delete") {
              yield* automations.remove(input.id)
              return { output: { id: input.id, status: "deleted" }, content: `Deleted automation ${input.id}` }
            }
            const updated = operation === "run" ? yield* automations.runNow(input.id) : yield* automations[operation](input.id)
            return { output: { id: updated.id, status: updated.status }, content: JSON.stringify(updated) }
          }).pipe(Effect.mapError(failure)),
        })
      }
    }).pipe(Effect.orDie)
  }),
}
