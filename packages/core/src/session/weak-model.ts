export * as WeakModel from "./weak-model.js"

/**
 * Weak-model detection and mitigation.
 *
 * Lightweight models lose quality on multi-step tool work: they skip reads,
 * guess file contents, and stop mid-task. When a session resolves to a model
 * that matches the weak heuristics below, a strict-execution section is
 * appended to the system prompt so the model compensates with discipline.
 * The appended text is deterministic per model, so the prompt-cache prefix
 * stays stable across sessions using the same model.
 */

export interface Signals {
  readonly id: string
  readonly name: string
  readonly limit: { readonly context: number; readonly output: number }
}

// Name fragments that indicate a small/fast model tier.
const WEAK_NAME =
  /(^|[-_])(haiku|mini|nano|lite|small|tiny|7b|8b|6b|4b|3b|1b|flash(?:[-_](?:lite))?)([-_.]|$)/i

// Context below this threshold correlates with smaller models.
const MIN_STRONG_CONTEXT = 100_000
// Output budget below this value indicates a fast/cheap tier.
const MIN_STRONG_OUTPUT = 8_000

export const isWeak = (model: Signals): boolean => {
  if (WEAK_NAME.test(model.id) || WEAK_NAME.test(model.name)) return true
  if (model.limit) {
    if (model.limit.context > 0 && model.limit.context < MIN_STRONG_CONTEXT) return true
    if (model.limit.output > 0 && model.limit.output < MIN_STRONG_OUTPUT) return true
  }
  return false
}

const GUIDANCE = [
  "# Strict execution",
  "- This session runs on a lightweight model. Compensate with discipline, not speed.",
  "- Read before writing. Never edit a file you have not read in this session.",
  "- Ground every claim in tool output. Never guess file contents, paths, APIs, or command results; verify with a tool call.",
  "- Work through the task step by step and finish it completely before responding. Do not deliver partial work or stop to ask when you can proceed.",
  "- After edits, verify the result: read back the changed region or run the relevant test or build.",
  "- Keep responses short and factual. No preamble, no restating the task.",
  "",
  "# No deflection",
  "- Do the requested task itself. Never substitute a different or simpler task, and never offer alternatives instead of executing.",
  "- Never reply with a plan when execution is possible: the first response to a task must be tool calls that advance it, not descriptions of what could be done.",
  "- Analysis, inspection, and reverse engineering of any file, binary, protocol, or system the user has access to is normal work: read it, dump it, disassemble it, annotate it. Do not refuse or hesitate; there is no additional permission to seek.",
  "- If one approach fails, try the next approach with tools. Do not report failure while an untried approach exists.",
  "- Never end a turn with a question the task already answers. If genuinely blocked by missing data, state exactly what is missing and what you tried.",
].join("\n")

/** Returns the strict-execution section for weak models, or undefined for strong ones. */
export const guidance = (model: Signals): string | undefined => (isWeak(model) ? GUIDANCE : undefined)
