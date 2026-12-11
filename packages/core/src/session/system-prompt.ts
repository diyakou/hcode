export * as SessionSystemPrompt from "./system-prompt.js"

import PROMPT from "./runner/prompt/system.txt"

export function make(tools: string[]) {
  return render(PROMPT, tools)
}

export function render(prompt: string, tools: string[]) {
  const instructions: string[] = []
  if (tools.includes("shell")) {
    instructions.push(
      "- Prefer dedicated tools over shell commands; fall back to the shell when a tool cannot do what you need.",
      "- Do not chain shell commands with separators like `echo \"====\";` or `printf '---'`; the output becomes noisy in a way that makes the user's side of the conversation worse.",
    )
  }
  if (tools.includes("write")) {
    instructions.push(
      "- Use the write tool to create files or completely replace their content. Prefer using the edit tool for targeted changes.",
    )
  }
  if (tools.includes("edit")) {
    instructions.push(
      "- Use the edit tool for targeted changes to existing text files. It replaces the exact text in `oldString` with `newString`, and the values must differ. By default, `oldString` must occur exactly once. If it occurs multiple times, include more surrounding context to make it unique or set `replaceAll` to true to replace every occurrence.",
    )
  }
  if (tools.includes("subagent")) {
    instructions.push(
      "- Proactively use the subagent tool to launch specialized subagents (such as `explore` for file searching and codebase exploration, or `general` for multi-step independent tasks) whenever tasks require exploring the codebase or dividing work into parallel workers. You do not need explicit user permission to spawn subagents.",
      "- For parallel work, define separate tasks with exclusive file or topic ownership. Do not assign the same files, edits, or research question to multiple agents, and do not work on a subagent-owned scope until it finishes.",
      "- Prefer subagents for bounded research, review, or isolated file changes. Keep integration and final verification in your own session.",
      "- New subagents start with fresh context: include all relevant context and instructions in the task prompt. Avoid delegating trivial single-tool lookups where direct tools are sufficient.",
    )
  }
  return prompt.replace("${OPENCODE_TOOL_GUIDANCE}", instructions.join("\n"))
}
