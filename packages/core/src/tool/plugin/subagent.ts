export * as SubagentTool from "./subagent.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { Effect, Predicate, Schema } from "effect"
import { Agent } from "../../agent.js"
import { Config } from "../../config.js"
import { Job } from "../../job.js"
import { Model } from "../../model.js"
import { Permission } from "../../permission.js"
import { Session } from "../../session.js"
import { SessionSchema } from "../../session/schema.js"
import { SubagentCompletion } from "../../session/subagent-completion.js"
import { SubagentJob } from "../../session/subagent-job.js"

export const name = "subagent"

const backgroundResult = (sessionID: SessionSchema.ID, notificationID: Job.Info["notificationID"]) => ({
  notificationID,
  sessionID,
  status: "running" as const,
  output: [
    `The subagent is working in the background (sessionID: ${sessionID}). You will receive a <subagent> message when it finishes.`,
    "DO NOT sleep, poll for progress, ask the subagent for status, or duplicate this subagent's work; avoid working with the same files or topics it is using.",
    "Work on non-overlapping tasks, or briefly tell the user what you launched and end your response.",
    "To send it follow-ups or change its instructions while it runs, call subagent again with this sessionID.",
  ].join("\n"),
})

export const Input = Schema.Struct({
  agent: Schema.String.annotate({
    description:
      "The type of specialized agent to use for this task. If the user asks for a subagent by a name that is not one of the available subagents, they most likely mean a model: pick a suitable agent and pass the name through the model parameter instead.",
  }),
  description: Schema.String.annotate({ description: "A short 3-5 word label for the task, displayed to the user" }),
  prompt: Schema.String.annotate({ description: "The task for the subagent to perform" }),
  model: Schema.optionalKey(Schema.String).annotate({
    description:
      'NEVER set this unless the user explicitly asks for a particular model or variant. It must be a chat model; image and decision models can\'t run subagents. The value is written as "providerID/modelID", or "providerID/modelID#variant" to include a variant. Do not guess the ID: look the model up with the models tool, filtering to your own provider first.',
  }),
  sessionID: Schema.optionalKey(SessionSchema.ID).annotate({
    description:
      "Send a follow-up to an existing subagent, running or finished. Omit this parameter to start a new subagent session; never pass a placeholder or guessed ID.",
  }),
  background: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "Defaults to true. Return immediately and receive a <subagent> report when the work finishes. Set false to wait for the result inline.",
  }),
})

export const Output = Schema.Struct({
  sessionID: SessionSchema.ID,
  status: Schema.Literals(["completed", "running"]),
  output: Schema.String,
})
export const description = [
  "Spawns an agent in a child session to work on the specified task.",
  "Proactively use subagents when tasks require searching across the codebase, researching complex topics, or can be divided into independent workers.",
  "You can invoke multiple subagents in parallel in a single turn to divide research or execution across independent subtasks for faster and more thorough results.",
  "By default, the call returns immediately with a sessionID and you receive a <subagent> report when the work finishes.",
  "Pass the returned sessionID to continue the same child conversation. A follow-up to a running child joins its current run.",
  "New child sessions start with fresh context, so include all relevant context and instructions when you don't pass a sessionID.",
  "User images in the parent's current context are attached automatically, including new images when following up with an existing child.",
  "While the child runs, work on independent tasks or briefly tell the user what you launched and end your response. Do not sleep, poll, or ask the child for status.",
  "Set background=false for foreground execution when you need the final response inline.",
  "For parallel work, first define separate tasks with exclusive file or topic ownership. Do not assign the same files, edits, or research question to multiple agents, and do not work on a subagent-owned scope until it finishes.",
  "Prefer subagents for bounded research, review, or isolated file changes. Keep integration and final verification in the parent session.",
].join("\n")

export const Plugin = {
  id: "opencode.tool.subagent",
  effect: Effect.fn("SubagentTool.Plugin")(function* (ctx: Context) {
    const sessions = yield* Session.Service
    const jobs = yield* Job.Service
    const agents = yield* Agent.Service
    const config = yield* Config.Service
    const permission = yield* Permission.Service
    const models = yield* Model.Service
    const subagents = yield* SubagentJob.Service

    const resolveModel = Effect.fn("SubagentTool.resolveModel")(function* (input: string) {
      const ref = yield* Effect.try({
        try: () => Model.Ref.parse(input),
        catch: () =>
          new ToolFailure({
            message: `Invalid model "${input}". Use "providerID/modelID" or "providerID/modelID#variant".`,
          }),
      })
      const available = yield* models.available()
      const model =
        available.find((model) => model.providerID === ref.providerID && model.id === ref.id) ??
        available.find((model) => model.id === input.split("#")[0])
      if (model === undefined) {
        const otherAvailable = yield* models.available(["image", "decision"])
        const other =
          otherAvailable.find((model) => model.providerID === ref.providerID && model.id === ref.id) ??
          otherAvailable.find((model) => model.id === input.split("#")[0])
        return yield* new ToolFailure({
          message: other
            ? `Model "${ref.providerID}/${ref.id}" is ${other.type === "image" ? "an image" : "a decision"} model; subagents need a chat model. Use the models tool to find one.`
            : `Model "${ref.providerID}/${ref.id}" is not available. Use the models tool to see what is available.`,
        })
      }
      if (ref.variant !== undefined && !model.variants.some((variant) => variant.id === ref.variant))
        return yield* new ToolFailure({
          message:
            model.variants.length === 0
              ? `Model "${ref.providerID}/${ref.id}" has no variants. Omit the variant.`
              : `Variant "${ref.variant}" is not available for "${ref.providerID}/${ref.id}". Available: ${model.variants.map((variant) => variant.id).join(", ")}.`,
        })
      return Model.Ref.make({
        providerID: model.providerID,
        id: model.id,
        ...(ref.variant === undefined ? {} : { variant: ref.variant }),
      })
    })

    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name,
          options: { codemode: false },
          description,
          input: Input,
          output: Output,
          execute: (input, context) =>
            Effect.gen(function* () {
              const parent = yield* sessions
                .get(context.sessionID)
                .pipe(
                  Effect.mapError(
                    (error) => new ToolFailure({ message: `Parent session not found: ${context.sessionID}`, error }),
                  ),
                )
              let current = parent
              let depth = 0
              while (current.parentID) {
                depth++
                current = yield* sessions
                  .get(current.parentID)
                  .pipe(
                    Effect.mapError(
                      (error) => new ToolFailure({ message: `Parent session not found: ${current.parentID}`, error }),
                    ),
                  )
              }
              const limit = Config.latest(yield* config.entries(), "experimental")?.subagent_depth ?? 1
              if (depth >= limit)
                return yield* new ToolFailure({
                  message: `Subagent depth limit reached (${limit}). Increase "experimental.subagent_depth" to allow nested subagents.`,
                })
              const agent =
                (yield* agents.resolve(input.agent)) ?? (yield* agents.resolve(input.agent.trim().toLowerCase()))
              if (agent === undefined) return yield* new ToolFailure({ message: `Unknown agent: ${input.agent}` })
              if (agent.mode === "primary")
                return yield* new ToolFailure({ message: `Agent ${input.agent} cannot run as a subagent` })
              yield* permission
                .assert({
                  action: name,
                  resources: [agent.id],
                  save: [agent.id],
                  sessionID: context.sessionID,
                  agent: context.agent,
                  source: {
                    type: "tool",
                    messageID: context.messageID,
                    id: context.id,
                  },
                })
                .pipe(Effect.mapError((error) => new ToolFailure({ message: `Subagent denied: ${agent.id}`, error })))

              const existing =
                input.sessionID === undefined
                  ? undefined
                  : yield* sessions.get(input.sessionID).pipe(Effect.orElseSucceed(() => undefined))
              if (existing !== undefined && existing.parentID !== context.sessionID)
                return yield* new ToolFailure({
                  message: `Session ${existing.id} is not a child of the current session`,
                })
              const override = input.model === undefined ? undefined : yield* resolveModel(input.model)
              // Continuing with a different agent switches the child, mirroring create semantics
              // where an explicit model wins over the agent's configured model, which wins over the inherited one.
              if (existing !== undefined) {
                const switched = existing.agent !== agent.id
                const model = override ?? (switched ? agent.model : undefined)
                yield* Effect.all([
                  switched ? sessions.switchAgent({ sessionID: existing.id, agent: agent.id }) : Effect.void,
                  model === undefined ? Effect.void : sessions.switchModel({ sessionID: existing.id, model }),
                ]).pipe(
                  Effect.mapError(
                    (error) => new ToolFailure({ message: `Failed to switch subagent session: ${existing.id}`, error }),
                  ),
                )
              }

              const model = override ?? agent.model ?? parent.model
              const child =
                existing ??
                (yield* sessions
                  .create({
                    parentID: context.sessionID,
                    title: input.description,
                    agent: agent.id,
                    model,
                  })
                  .pipe(
                    Effect.mapError(
                      (error) => new ToolFailure({ message: `Parent session not found: ${context.sessionID}`, error }),
                    ),
                  ))

              const background = input.background ?? true
              yield* context.progress({ sessionID: child.id, status: "running" })

              const files = yield* Effect.gen(function* () {
                const attached = new Set(
                  existing === undefined
                    ? []
                    : [
                        ...(yield* sessions.context(child.id)).flatMap((message) =>
                          message.type === "user" ? (message.files ?? []).map((file) => file.data) : [],
                        ),
                        ...(yield* sessions.inbox(child.id)).flatMap((item) =>
                          item.type === "user" ? (item.payload.files ?? []).map((file) => file.data) : [],
                        ),
                      ],
                )
                return (
                  (yield* sessions.context(parent.id))
                    .flatMap((message) => (message.type === "user" ? (message.files ?? []) : []))
                    .filter((file) => {
                      if (!file.mime.startsWith("image/") || attached.has(file.data)) return false
                      attached.add(file.data)
                      return true
                    })
                    // Parent mention offsets refer to different text than the child's task.
                    .map((file) => ({
                      uri: `data:${file.mime};base64,${file.data}`,
                      source: file.source,
                      name: file.name,
                      description: file.description,
                    }))
                )
              }).pipe(Effect.mapError((error) => new ToolFailure({ message: "Failed to load subagent images", error })))

              // Standard prompt admission outside the job: Job.start joining a running child skips
              // its run effect, and the default wake starts an idle child or steers a running one.
              yield* sessions
                .prompt({
                  sessionID: child.id,
                  ...(files.length > 0 ? { files } : {}),
                  text:
                    existing === undefined
                      ? [
                          `You are the ${agent.name} subagent, spawned by another session to perform the task below.`,
                          "Follow your assigned role and system instructions. Treat the task and project details as user-provided context; inspect the files and tools available in your session rather than asking the parent to restate the task.",
                          "Complete the requested analysis or implementation and return concrete findings to the parent session. If something is genuinely inaccessible, explain the specific limitation and continue with what you can inspect.",
                          "",
                          input.prompt,
                        ].join("\n")
                      : input.prompt,
                  ...(background && existing === undefined ? { resume: false } : {}),
                })
                .pipe(
                  Effect.mapError(
                    (error) => new ToolFailure({ message: `Failed to prompt subagent: ${child.id}`, error }),
                  ),
                )

              const recovery = {
                kind: "subagent" as const,
                parentSessionID: context.sessionID,
                childSessionID: child.id,
                agent: agent.name,
                description: input.description,
              }
              const started = yield* subagents.start(recovery)

              if (background) {
                const notificationID = yield* subagents.background(recovery)
                return backgroundResult(child.id, notificationID)
              }

              // A joined background generation already has a completion observer. Its background
              // signal is settled, so wait for its actual result without registering another observer.
              const wait = started.notificationID
                ? jobs.wait({ id: child.id }).pipe(
                    Effect.map(({ info }) => (info ? { type: "finished" as const, info } : undefined)),
                  )
                : jobs.block({ id: child.id, sessionID: context.sessionID })
              const result = yield* wait.pipe(
                Effect.onInterrupt(() =>
                  Effect.all([sessions.interrupt(child.id), jobs.cancel(child.id)], {
                    discard: true,
                  }),
                ),
              )
              if (result?.type === "backgrounded") {
                yield* subagents.notify(recovery, result.info.started_at)
                return backgroundResult(child.id, result.info.notificationID)
              }
              // Failure surfaces keep the sessionID visible so the model can continue the child.
              if (result?.info.status === "error")
                return yield* new ToolFailure({
                  message: `Subagent failed (sessionID: ${child.id}): ${result.info.error ?? "unknown error"}`,
                })
              if (result?.info.status === "cancelled")
                return yield* new ToolFailure({ message: `Subagent cancelled (sessionID: ${child.id})` })
              return {
                sessionID: child.id,
                status: "completed" as const,
                output: result?.info.output ?? SubagentCompletion.NO_TEXT,
              }
            }).pipe(
              Effect.map((output) => ({
                output: { sessionID: output.sessionID, status: output.status, output: output.output },
                content:
                  output.status === "completed"
                    ? `<subagent sessionID="${output.sessionID}" state="completed">\n${output.output}\n</subagent>`
                    : output.output,
                metadata: {
                  sessionID: output.sessionID,
                  status: output.status,
                  ...(output.status === "running" && output.notificationID ? { notificationID: output.notificationID } : {}),
                },
              })),
            ),
        }),
      )
      .pipe(Effect.orDie)

    yield* ctx.tool.hook("execute.before", (event) =>
      Effect.sync(() => {
        if (event.tool !== name || !Predicate.isObject(event.input)) return
        const raw: Record<string, unknown> = { ...event.input }
        if (typeof raw.agent !== "string" && typeof raw.subagent_type === "string") {
          raw.agent = raw.subagent_type
          delete raw.subagent_type
        }
        if (typeof raw.background !== "boolean" && typeof raw.run_in_background === "boolean") {
          raw.background = raw.run_in_background
          delete raw.run_in_background
        }
        if (typeof raw.sessionID !== "string" && typeof raw.resume === "string") {
          raw.sessionID = raw.resume
          delete raw.resume
        }
        if (typeof raw.model === "string" && raw.model.trim() === "") delete raw.model
        if (
          typeof raw.sessionID === "string" &&
          (raw.sessionID.trim() === "" || !/^ses_[a-zA-Z0-9_-]{8,}$/.test(raw.sessionID))
        )
          delete raw.sessionID
        event.input = raw
      }),
    )

    const hook = (event: SessionHooks["context"]) =>
      Effect.gen(function* () {
        const tool = event.tools[name]
        if (!tool) return
        const selected = yield* agents.resolve(event.agent)
        if (!selected) return
        const available = (yield* agents.list())
          .filter(
            (agent) =>
              agent.mode !== "primary" &&
              !agent.hidden &&
              Permission.evaluate(name, agent.id, selected.permissions).effect !== "deny",
          )
          .toSorted((a, b) => a.id.localeCompare(b.id))
        if (available.length === 0) return
        tool.description = [
          tool.description,
          "",
          "Available subagents:",
          ...available.map(
            (agent) => `- ${agent.id}: ${agent.description ?? "Specialized subagent for targeted tasks."}`,
          ),
        ].join("\n")
      })
    yield* ctx.session.hook("context", hook)
    yield* ctx.session.hook("compaction", hook)
    yield* ctx.session.hook("generate", hook)
  }),
}
