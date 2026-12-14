export * as McpResilience from "./resilience.js"

import { createHash } from "node:crypto"
import { Clock, Effect, Option, Schema } from "effect"
import type { Mcp } from "@opencode/schema/mcp"
import type { KV } from "../kv.js"
import type { McpClient } from "./client.js"
import { McpPool } from "./pool.js"

export type Retry = { readonly failures: number; readonly retryAt: number }

export function nextRetry(previous: Retry | undefined, now: number): Retry {
  const failures = (previous?.failures ?? 0) + 1
  return { failures, retryAt: now + Math.min(1_000 * 2 ** (failures - 1), 30_000) }
}

const prefix = "mcp/tools/v1/"
const ttl = 7 * 24 * 60 * 60 * 1_000
const record = Schema.Record(Schema.String, Schema.Json)
const tool = Schema.Struct({
  name: Schema.NonEmptyString,
  title: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  inputSchema: Schema.StructWithRest(
    Schema.Struct({
      type: Schema.Literal("object"),
      properties: Schema.optional(record),
      required: Schema.optional(Schema.mutable(Schema.Array(Schema.String))),
    }),
    [Schema.Record(Schema.String, Schema.Unknown)],
  ),
  outputSchema: Schema.optional(record),
  annotations: Schema.optional(record),
  execution: Schema.optional(record),
  _meta: Schema.optional(record),
})
const decode = Schema.decodeUnknownOption(Schema.Struct({
  updated: Schema.Int,
  tools: Schema.Array(tool),
  instructions: Schema.optional(Schema.String),
}))
const json = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))

// Auto negotiation can fall back to a legacy server that uses roots/list. Keep saved listings
// scoped to the execution location even when live modern connections can share discovery.
export function key(
  config: Mcp.ServerConfig,
  directory: string,
  workspace: string | undefined,
  integration: string | undefined,
  account: string | undefined,
  client?: { name: string; version: string },
) {
  const target = config.type === "remote"
    ? [McpPool.key(config, integration, account, client), config.pool !== false, config.protocol ?? (config.pool === false ? "legacy" : "auto")]
    : [config.command, config.cwd, Object.entries(config.environment ?? {}).sort(([a], [b]) => a.localeCompare(b)),
        config.protocol, config.timeout, config.codemode, client?.name, client?.version]
  return prefix + createHash("sha256").update(JSON.stringify([config.type, directory, workspace, target])).digest("hex")
}

function valid(value: KV.Value | undefined, now: number) {
  const saved = Option.getOrUndefined(decode(value))
  return saved && saved.updated <= now && now - saved.updated < ttl ? saved : undefined
}

export const read = Effect.fnUntraced(function* (kv: KV.Interface, key: string) {
  const value = yield* kv.get(key).pipe(Effect.catchDefect(() => Effect.undefined))
  return valid(value, yield* Clock.currentTimeMillis)
})

export const save = Effect.fnUntraced(function* (
  kv: KV.Interface,
  key: string,
  tools: readonly McpClient.Tool[],
  instructions: string | undefined,
) {
  const updated = yield* Clock.currentTimeMillis
  const value = Option.getOrUndefined(json(JSON.stringify({ updated, tools, instructions })))
  if (value === undefined) return
  yield* kv.set(key, value).pipe(Effect.catchDefect(() => Effect.logWarning("Failed to save MCP tool listing")))
})

const swept = new WeakSet<KV.Interface>()
export const prune = Effect.fnUntraced(function* (kv: KV.Interface) {
  if (swept.has(kv)) return
  swept.add(kv)
  const now = yield* Clock.currentTimeMillis
  let after: string | undefined
  do {
    const page = yield* kv.scan({ prefix, after, limit: 50 })
    for (const row of page.entries) {
      if (!valid(row.value, now) && !valid(yield* kv.get(row.key), yield* Clock.currentTimeMillis))
        yield* kv.remove(row.key)
    }
    after = page.next
  } while (after)
})
