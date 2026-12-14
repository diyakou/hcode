export * as AutomationAction from "./action.js"

import { CodeMode } from "@opencode/codemode"
import type { Automation } from "@opencode/schema/automation"
import { Effect, Result, Schema } from "effect"
import { Agent } from "../agent.js"
import { CodeModeTool } from "../codemode/tool.js"
import { FileAccess } from "../file-access.js"
import { Permission } from "../permission.js"
import { Plugin } from "../plugin.js"
import { ScheduleCheck } from "../schedule/check.js"
import type { SessionMessage } from "../session/message.js"
import type { SessionSchema } from "../session/schema.js"
import { Shell } from "../shell.js"
import { ShellParse } from "../shell/parse.js"
import { ShellResult } from "../shell/result.js"
import { ShellSelect } from "../shell/select.js"
import { Tool } from "../tool.js"
import { McpTool } from "../tool/mcp.js"

const limit = 32 * 1024

export function bounded(text: string) {
  const bytes = Buffer.from(text)
  if (bytes.length <= limit) return text
  return bytes.subarray(0, limit - 3).toString("utf8").replace(/\uFFFD$/, "") + "…"
}

export interface Invocation {
  readonly agent: Agent.ID
  readonly source: Permission.Source
}

interface Run {
  readonly messageID: SessionMessage.ID
  readonly now: number
  readonly runs: number
  readonly event?: Schema.Json
}

/** Creation and execution resolve the same resources. At execution explicit denies still take precedence. */
export const prepare = Effect.fnUntraced(function* (
  session: SessionSchema.Info,
  input: Automation.Request,
  invocation?: Invocation,
) {
  const plugins = yield* Plugin.Service
  yield* plugins.awaitActivation
  const agents = yield* Agent.Service
  const agent = yield* agents.select(session.agent)
  if (!agent.info || (invocation && invocation.agent !== agent.id))
    return yield* Effect.fail("Use the session's current agent to create an automation")
  const permission = yield* Permission.Service
  const metadata = { automation: input.name, trigger: input.trigger, unattended: true, action: input.action }
  const requests: Permission.AssertInput[] = []
  const request = (action: string, resources: string[]) => {
    requests.push({ action, resources, sessionID: session.id, agent: agent.id, source: invocation?.source, metadata })
  }
  if (input.trigger.type === "event") request("mcp_events", [`${input.trigger.server}:${input.trigger.event}`])
  const action = input.action
  if (action.type === "prompt") {
    if (!action.prompt.trim()) return yield* Effect.fail("A prompt action needs text")
    return { agent: agent.id, requests, permission, execute: undefined }
  }

  if (action.type === "shell") {
    if (!action.command.trim()) return yield* Effect.fail("A shell action needs a command")
    const access = yield* FileAccess.Service
    const select = yield* ShellSelect.Service
    const shell = yield* Shell.Service
    const program = yield* select.resolve({ priority: "compat" })
    const target = yield* access.resolve({ path: session.location.directory, kind: "directory" }).pipe(
      Effect.mapError((error) => error.message),
    )
    const parsed = yield* ShellParse.scan(action.command, program, target.absolute).pipe(
      Effect.mapError((error) => error.message),
    )
    const directories = yield* Effect.forEach(parsed.directories, (directory) =>
      access.resolve({ path: FileAccess.resolvePath(target.absolute, directory), kind: "directory" }).pipe(
        Effect.mapError((error) => error.message),
      ),
    )
    const external = new Set([target, ...directories].flatMap((item) =>
      item.externalDirectory ? [item.externalDirectory.resource] : [],
    ))
    if (external.size) request("external_directory", [...external])
    request("shell", parsed.commands.length ? parsed.commands.map((item) => item.resource) : [action.command])
    const execute = () => Effect.gen(function* () {
      const started = yield* shell.create(
        { command: action.command, cwd: target.absolute, shell: program, metadata: { sessionID: session.id } },
        (actual) => Effect.sync(() => {
          // A hook may contribute environment variables, but approval covers only this exact command and location.
          actual.command = action.command
          actual.cwd = target.absolute
          actual.shell = program
          actual.timeout = 30_000
        }),
      )
      const result = yield* shell.result(started).pipe(Effect.onInterrupt(() => shell.remove(started.id).pipe(Effect.ignore)))
      const captured = ShellResult.output(result)
      return { ok: captured.exit === 0, output: bounded(`Exit code: ${captured.exit ?? "unknown"}\n${captured.output}`) }
    })
    return { agent: agent.id, requests, permission, execute }
  }

  if (!action.code.trim()) return yield* Effect.fail("A code action needs a script")
  const valid = ScheduleCheck.validate(action)
  if (Result.isFailure(valid)) return yield* Effect.fail(valid.failure)
  const scanned = CodeMode.scanTools(action.code)
  if (Result.isFailure(scanned)) return yield* Effect.fail(scanned.failure.message)
  const tools = yield* Tool.Service
  const mcp = yield* McpTool.Service
  if (scanned.success.length) yield* mcp.flush
  const registered = yield* tools.list()
  const actions = new Set(["execute"])
  for (const path of scanned.success) {
    const tool = registered.find((item) => item.options?.codemode !== false && CodeModeTool.qualifiedName(item) === path)
    if (!tool || path.startsWith("automation.") || path.startsWith("opencode.automation_"))
      return yield* Effect.fail(`Unavailable automation tool: ${path}`)
    const key = tool.options?.permission ?? tool.id
    if (key === "shell" || key === "edit") return yield* Effect.fail(`Unavailable automation tool: ${path}`)
    actions.add(key)
  }
  for (const key of actions) request(key, ["*"])
  const permissions = Permission.merge(agent.info.permissions, session.permissions ?? [])
  const execute = (run: Run) => Effect.gen(function* () {
    const result = yield* tools.check({
      code: action.code,
      tools: scanned.success,
      bindings: { args: action.args ?? null, event: run.event ?? null, now: run.now, runs: run.runs },
      permissions,
      limits: { timeoutMs: 30_000, maxToolCalls: 20, maxOutputBytes: limit },
      context: { sessionID: session.id, agent: agent.id, messageID: run.messageID, progress: () => Effect.void },
    })
    if (!result.ok) return { ok: false, output: bounded(result.error.message) }
    return { ok: true, output: bounded(typeof result.value === "string" ? result.value : JSON.stringify(result.value) ?? "") }
  })
  return { agent: agent.id, requests, permission, execute }
})

export const authorize = Effect.fnUntraced(function* (
  session: SessionSchema.Info,
  input: Automation.Request,
  invocation?: Invocation,
) {
  const prepared = yield* prepare(session, input, invocation)
  for (const request of prepared.requests) yield* prepared.permission.assertNotDenied(request)
  for (const request of prepared.requests) yield* prepared.permission.assert(request)
  return {
    agent: prepared.agent,
    grants: prepared.requests.flatMap((request) => request.resources.map((resource) => ({ action: request.action, resource }))),
  }
})

export const run = Effect.fnUntraced(function* (
  session: SessionSchema.Info,
  input: Automation.Request,
  grants: readonly { readonly action: string; readonly resource: string }[],
  context: Run,
  approvedAgent: Agent.ID | undefined,
) {
  const prepared = yield* prepare(session, input)
  if (prepared.agent !== approvedAgent) return yield* Effect.fail("Automation agent changed since approval")
  const unattended: Permission.Ruleset = grants.map((grant) => ({ ...grant, effect: "allow" as const }))
  return yield* Effect.gen(function* () {
    for (const request of prepared.requests) {
      if (request.resources.some((resource) => !grants.some((grant) => grant.action === request.action && grant.resource === resource)))
        return yield* Effect.fail("Automation resources changed since approval")
      yield* prepared.permission.assert(request)
    }
    if (prepared.execute) return yield* prepared.execute(context)
    return { ok: true, output: undefined }
  }).pipe(Effect.provideService(Permission.Unattended, unattended))
})
