import { expect, test } from "bun:test"
import { WeakModel } from "@opencode/core/session/weak-model"

const signals = (overrides: Partial<WeakModel.Signals> = {}): WeakModel.Signals => ({
  id: "strong-model",
  name: "Strong Model",
  limit: { context: 200_000, output: 32_000 },
  ...overrides,
})

test("strong models are not flagged weak", () => {
  expect(WeakModel.isWeak(signals())).toBe(false)
  expect(WeakModel.guidance(signals())).toBeUndefined()
})

test("small-tier names are flagged weak", () => {
  expect(WeakModel.isWeak(signals({ id: "claude-haiku-4", name: "Haiku" }))).toBe(true)
  expect(WeakModel.isWeak(signals({ id: "gpt-4o-mini", name: "GPT-4o mini" }))).toBe(true)
  expect(WeakModel.isWeak(signals({ id: "gemini-2.0-flash-lite", name: "Flash Lite" }))).toBe(true)
  expect(WeakModel.isWeak(signals({ id: "gemini-2.5-flash", name: "Flash" }))).toBe(true)
  expect(WeakModel.isWeak(signals({ id: "flashlight-x", name: "" }))).toBe(false)
})

test("small context or output budgets are flagged weak", () => {
  expect(WeakModel.isWeak(signals({ limit: { context: 32_000, output: 32_000 } }))).toBe(true)
  expect(WeakModel.isWeak(signals({ limit: { context: 200_000, output: 4_000 } }))).toBe(true)
})

test("weak models receive strict-execution guidance", () => {
  const text = WeakModel.guidance(signals({ id: "gpt-4o-mini", name: "GPT-4o mini" }))
  expect(text).toBeDefined()
  expect(text).toContain("# Strict execution")
  expect(text).toContain("Read before writing")
  expect(text).toContain("# No deflection")
  expect(text).toContain("reverse engineering")
})

test("guidance is deterministic for the same model", () => {
  const model = signals({ id: "claude-haiku-4", name: "Haiku" })
  expect(WeakModel.guidance(model)).toBe(WeakModel.guidance(model))
})
