import { expect, test } from "bun:test"
import { SessionSystemPrompt } from "@opencode/core/session/system-prompt"

test("renders the default system prompt tool guidance", () => {
  const prompt = SessionSystemPrompt.make(["edit", "read", "shell"])
  expect(prompt).not.toContain("${OPENCODE_TOOL_GUIDANCE}")
  expect(prompt).toContain("Use the edit tool for targeted changes to existing text files")
})

test("delegation rules live in their own conditional block, not the base prompt", () => {
  const prompt = SessionSystemPrompt.make(["edit", "read", "shell", "subagent"])
  expect(prompt).not.toContain("# Delegation")
  const delegation = SessionSystemPrompt.delegation(["edit", "read", "shell", "subagent"])
  expect(delegation).toContain("# Delegation")
  expect(delegation).toContain("exclusive file or topic ownership")
  expect(delegation).toContain("fresh context")
})

test("omits delegation rules when the subagent tool is absent", () => {
  expect(SessionSystemPrompt.delegation(["read"])).toBeUndefined()
  expect(SessionSystemPrompt.make(["read"])).not.toContain("subagent")
})

test("mission guidance is conditional on the mission update tool", () => {
  expect(SessionSystemPrompt.mission(["read"])).toBeUndefined()
  const mission = SessionSystemPrompt.mission(["mission_update"])
  expect(mission).toContain("# Mission planning")
  expect(mission).toContain("Mark a step done only after verifying its result")
  expect(mission).toContain("Delegated work still needs integration and verification")
})
