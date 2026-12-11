import { expect, test } from "bun:test"
import { LanguageModel, ToolDefinition } from "@opencode/ai/effect"
import { OpenAIChat } from "@opencode/ai/protocols"
import { Agent } from "@opencode/core/agent"
import { Plugin } from "@opencode/core/plugin"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { PluginHost } from "@opencode/core/plugin/host"
import { OptimizePlugin } from "@opencode/core/plugin/optimize"
import { Provider } from "@opencode/core/provider"
import { SessionModelRequest } from "@opencode/core/session/model-request"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionSystemPrompt } from "@opencode/core/session/system-prompt"
import type { Tool } from "@opencode/core/tool"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { Model } from "@opencode/schema/model"
import { Session } from "@opencode/schema/session"
import { Effect } from "effect"
import { testEffect } from "./lib/effect"
import { PluginTestLayer } from "./plugin/fixture"
import PROMPT_KIMI from "../src/plugin/system-prompt/kimi.txt"
import PROMPT_META from "../src/plugin/system-prompt/meta.txt"
import PROMPT_TRINITY from "../src/plugin/system-prompt/trinity.txt"

const model = LanguageModel.make({
  id: "test-model",
  provider: "test",
  route: OpenAIChat.route,
})

const resolved = SessionRunnerModel.resolved(model, {
  capabilities: { tools: true, input: ["text"], output: ["text"] },
  cost: [],
  limit: { context: 200_000, output: 32_000 },
})

const agent = Agent.Info.default(Agent.ID.make("build"))

const tools: Tool.Snapshot = {
  definitions: ["read", "subagent", "mission_update"].map((name) =>
    ToolDefinition.make({ name, description: name, inputSchema: { type: "object" } }),
  ),
  execute: () => Effect.die("baseTranscript must not execute tools"),
}

const transcript = (overrides: Partial<Parameters<typeof SessionModelRequest.baseTranscript>[0]> = {}) =>
  SessionModelRequest.baseTranscript({
    agent,
    model: resolved,
    tools,
    initial: [],
    messages: [],
    ...overrides,
  })

test("appends execution, delegation and mission guidance as independent system parts", () => {
  const parts = transcript().system.map((part) => part.text)
  expect(parts.slice(1).map((text) => text.split("\n")[0])).toEqual([
    "# Execution discipline",
    "# Delegation",
    "# Mission planning",
  ])
  expect(parts[1]).toContain("Ground every claim in tool output")
  expect(parts[2]).toContain("exclusive file or topic ownership")
  expect(parts[3]).toContain("Mark a step done only after verifying its result")
})

test("only advertises delegation and mission guidance when their tools are available", () => {
  const cases = [
    [[], false, false],
    [["subagent"], true, false],
    [["mission_update"], false, true],
    [["subagent", "mission_update"], true, true],
  ] as const
  for (const [names, delegation, mission] of cases) {
    const parts = transcript({
      tools: { ...tools, definitions: tools.definitions.filter((tool) => names.some((name) => name === tool.name)) },
    }).system.map((part) => part.text.split("\n")[0])
    expect(parts.includes("# Delegation")).toBe(delegation)
    expect(parts.includes("# Mission planning")).toBe(mission)
    expect(parts).toContain("# Execution discipline")
  }
})

test("strong models receive execution discipline without weak-model strict guidance", () => {
  const joined = transcript().system.map((part) => part.text).join("\n\n")
  expect(joined).toContain("# Execution discipline")
  expect(joined).not.toContain("# Strict execution")
  expect(joined).not.toContain("# No deflection")
})

test("weak models receive both strict execution and shared execution discipline", () => {
  const weak = SessionRunnerModel.resolved(model, {
    capabilities: { tools: true, input: ["text"], output: ["text"] },
    name: "Haiku",
    cost: [],
    limit: { context: 200_000, output: 32_000 },
  })
  const joined = transcript({ model: weak }).system.map((part) => part.text).join("\n\n")
  expect(joined).toContain("# Strict execution")
  expect(joined).toContain("# No deflection")
  expect(joined).toContain("# Execution discipline")
})

test("agents with a custom system prompt keep ownership of their prompt", () => {
  expect(transcript({ agent: { ...agent, system: "Custom agent prompt" } }).system.map((part) => part.text)).toEqual([
    "Custom agent prompt",
  ])
})

test("shared guidance is deterministic for the prompt cache", () => {
  expect(transcript().system.map((part) => part.text)).toEqual(transcript().system.map((part) => part.text))
})

const it = testEffect(PluginTestLayer)

it.effect("Kimi, Muse and Trinity overrides preserve all shared guidance through real session hooks", () =>
  Effect.gen(function* () {
    const agents = yield* Agent.Service
    const catalog = yield* Provider.Service
    const hooks = yield* PluginHooks.Service
    const plugins = yield* Plugin.Service
    yield* agents.transform((editor) => editor.update(agent.id, () => {}))
    const pluginHost = yield* PluginHost.make(plugins)
    const cases = [
      ["kimi-k2", PROMPT_KIMI],
      ["trinity", PROMPT_TRINITY],
      ["meta/muse-spark-1.1", PROMPT_META.replaceAll("{{MODEL_NAME}}", "Muse Spark")],
    ] as const
    yield* catalog.transform((editor) => {
      for (const [id] of cases)
        editor.models.update(Provider.ID.make("test"), Model.ID.make(id), (model) => {
          model.name = "Muse Spark"
        })
    })
    yield* Effect.forEach(OptimizePlugin.Plugins, (plugin) => plugin.effect(pluginHost), { discard: true })

    for (const [id, expected] of cases) {
      for (const hook of ["context", "generate", "compaction"] as const) {
        const base = transcript({
          model: { ...resolved, model: LanguageModel.make({ id, provider: "test", route: OpenAIChat.route }) },
        })
        const shared = base.system.slice(1).map((part) => part.text)
        const event: SessionHooks["context"] = {
          sessionID: Session.ID.make("ses_model_request_shared"),
          agent: agent.id,
          model: Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make(id) }),
          system: [...base.system],
          messages: [],
          tools: Object.fromEntries(
            tools.definitions.map((tool) => [tool.name, { description: tool.description, input: tool.inputSchema }]),
          ),
          options: {},
        }
        yield* hooks.trigger("session", hook, event)
        expect(event.system[0]?.text).toBe(SessionSystemPrompt.render(expected, Object.keys(event.tools)))
        expect(event.system[0]?.text).not.toBe(base.system[0]?.text)
        expect(event.system.slice(1).map((part) => part.text)).toEqual(shared)
        expect(event.system.slice(1).map((part) => part.text.split("\n")[0])).toEqual([
          "# Execution discipline",
          "# Delegation",
          "# Mission planning",
        ])
      }
    }
  }),
)
