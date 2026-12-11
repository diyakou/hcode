import { expect, test } from "bun:test"
import { LanguageModel, ToolDefinition } from "@opencode/ai/effect"
import { OpenAIChat } from "@opencode/ai/protocols"
import { Agent } from "@opencode/core/agent"
import { SessionModelRequest } from "@opencode/core/session/model-request"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import type { Tool } from "@opencode/core/tool"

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
  definitions: [ToolDefinition.make({ name: "read", description: "read", inputSchema: { type: "object" } })],
  execute: () => undefined as never,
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

test("appends execution discipline after project instructions for every model", () => {
  const parts = transcript().system.map((part) => part.text)
  expect(parts.at(-1)).toContain("# Execution discipline")
  expect(parts.at(-1)).toContain("Ground every claim in tool output")
})

test("execution discipline rides as its own part so model prompt overrides cannot remove it", () => {
  const parts = transcript().system.map((part) => part.text)
  // OptimizePlugin replaces system[0] wholesale for some models; the shared rules
  // must live in a later part to survive that override.
  expect(parts.length).toBeGreaterThanOrEqual(2)
  expect(parts.at(-1)).not.toBe(parts[0])
})

test("strong models receive execution discipline without weak-model strict guidance", () => {
  const parts = transcript().system.map((part) => part.text)
  const joined = parts.join("\n\n")
  expect(joined).toContain("# Execution discipline")
  expect(joined).not.toContain("# Strict execution")
  expect(joined).not.toContain("# No deflection")
})

test("weak models receive both strict execution and the shared execution discipline", () => {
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
  const custom = { ...agent, system: "Custom agent prompt" }
  const parts = transcript({ agent: custom }).system.map((part) => part.text)
  expect(parts[0]).toBe("Custom agent prompt")
  // OptimizePlugin skips custom agent systems entirely, so the default prompt's
  // own rules still apply and no duplicate appended part is needed.
  expect(parts.at(-1)).not.toContain("# Execution discipline")
})

test("execution discipline is deterministic per model for the prompt cache", () => {
  expect(transcript().system.map((part) => part.text)).toEqual(transcript().system.map((part) => part.text))
})
