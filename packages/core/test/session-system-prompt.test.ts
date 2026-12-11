import { expect, test } from "bun:test"
import { SessionSystemPrompt } from "@opencode/core/session/system-prompt"

test("renders the default system prompt instructions", () => {
  const prompt = SessionSystemPrompt.make(["edit", "read", "shell", "subagent"])
  expect(prompt).not.toContain("${OPENCODE_TOOL_GUIDANCE}")
  expect(prompt).toContain("Use the edit tool for targeted changes to existing text files")
  expect(prompt).toContain("Proactively use the subagent tool")
})

test("renders execution discipline and delegation ownership rules", () => {
  const prompt = SessionSystemPrompt.make(["subagent"])
  expect(prompt).toContain("# Execution discipline")
  expect(prompt).toContain("Ground every claim in tool output")
  expect(prompt).toContain("exclusive file or topic ownership")
  expect(prompt).toContain("fresh context")
})

test("omits delegation rules when the subagent tool is absent", () => {
  const prompt = SessionSystemPrompt.make(["read"])
  expect(prompt).not.toContain("exclusive file or topic ownership")
  expect(prompt).toContain("# Execution discipline")
})
