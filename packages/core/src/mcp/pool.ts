export * as McpPool from "./pool.js"

import { createHash } from "node:crypto"
import { Effect, Exit, Scope } from "effect"
import type { Mcp } from "@opencode/schema/mcp"
import type { Credential } from "../credential.js"
import type { McpClient } from "./client.js"

type Listener = {
  close?: (reason: string) => void
  tools?: () => void
  prompts?: () => void
  resources?: () => void
  notification?: (method: string, params: unknown) => void
}

type Shared = {
  readonly scope: Scope.Closeable
  readonly connection: McpClient.Connection
  readonly listeners: Set<Listener>
  tools: McpClient.Tool[]
  closed?: string
}

// Credential.Service belongs to the application and is shared by its Locations. Separate application
// runtimes can have different accounts even when their stored credential IDs happen to match.
const pools = new WeakMap<Credential.Interface, Map<string, Shared>>()

export function key(
  config: Mcp.RemoteConfig,
  integration: string | undefined,
  account: string | undefined,
  client?: { name: string; version: string },
) {
  const sorted = (value?: object) => Object.entries(value ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return createHash("sha256")
    .update(
      JSON.stringify([
        config.url,
        sorted(config.headers),
        config.oauth === false ? false : sorted(config.oauth),
        integration,
        account,
        config.codemode !== false,
        sorted(config.timeout),
        config.protocol ?? "auto",
        client?.name,
        client?.version,
      ]),
    )
    .digest("hex")
}

// The caller serializes acquisitions by endpoint. Release removes the last claim synchronously before
// closing the transport, so a new acquisition can never join a closing connection.
export const acquire = Effect.fnUntraced(function* (
  owner: Credential.Interface,
  id: string,
  load: Effect.Effect<{ connection: McpClient.Connection; tools: McpClient.Tool[] }, Error, Scope.Scope>,
  elicitation: McpClient.ElicitationHandler,
  server: string,
) {
  const pool = pools.get(owner) ?? new Map<string, Shared>()
  pools.set(owner, pool)
  const listener: Listener = {}
  const shared = yield* Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const claim = Effect.fnUntraced(function* (item: Shared) {
        item.listeners.add(listener)
        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            item.listeners.delete(listener)
            if (item.listeners.size) return
            if (pool.get(id) === item) pool.delete(id)
            yield* Scope.close(item.scope, Exit.void)
          }),
        )
        return item
      })
      const existing = pool.get(id)
      if (existing) return yield* claim(existing)
      const scope = yield* Scope.make()
      const loaded = yield* restore(load.pipe(Scope.provide(scope))).pipe(
        Effect.onError(() => Scope.close(scope, Exit.void)),
      )
      const item: Shared = { ...loaded, scope, listeners: new Set() }
      // Legacy sessions expose the initiating directory through roots/list and stay private.
      if (loaded.connection.modern) pool.set(id, item)
      loaded.connection.onClose((reason) => {
        if (pool.get(id) === item) pool.delete(id)
        item.closed = reason
        for (const listener of item.listeners) listener.close?.(reason)
      })
      loaded.connection.onToolsChanged(() => {
        for (const listener of item.listeners) listener.tools?.()
      })
      loaded.connection.onPromptsChanged(() => {
        for (const listener of item.listeners) listener.prompts?.()
      })
      loaded.connection.onResourcesChanged(() => {
        for (const listener of item.listeners) listener.resources?.()
      })
      loaded.connection.onNotification((method, params) => {
        for (const listener of item.listeners) listener.notification?.(method, params)
      })
      return yield* claim(item)
    }),
  )
  const client = shared.connection
  const connection: McpClient.Connection = {
    ...client,
    callTool: (input) => client.callTool(input, { server, elicitation }),
    tools: () =>
      client.tools().pipe(
        Effect.map((tools) => {
          shared.tools = tools
          return tools
        }),
      ),
    onClose: (callback) => {
      listener.close = callback
      if (shared.closed !== undefined) callback(shared.closed)
    },
    onToolsChanged: (callback) => {
      listener.tools = callback
    },
    onPromptsChanged: (callback) => {
      listener.prompts = callback
    },
    onResourcesChanged: (callback) => {
      listener.resources = callback
    },
    onNotification: (callback) => {
      listener.notification = callback
    },
  }
  return { connection, tools: shared.tools }
})
