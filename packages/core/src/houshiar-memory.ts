export * as HoushiarMemory from "./houshiar-memory.js"

import { Houshiar } from "@opencode/schema/houshiar"
import { Session } from "@opencode/schema/session"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { httpClient } from "@opencode/util/effect/app-node-platform"
import type { HttpMiddleware } from "@opencode/ai/route"
import { Cause, Context, Effect, Exit, Layer, Option, Schema, Scope, Semaphore, Stream, Struct } from "effect"
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http"
import { Bus } from "./bus.js"
import { HoushiarGateway } from "./houshiar.js"
import { SessionEvent } from "./session/event.js"
import { SessionStore } from "./session/store.js"

const Binding = Schema.Struct({
  id: Schema.NonEmptyString,
  sessionID: Session.ID,
  protocol: Houshiar.Conversation.fields.protocol,
  promptID: Schema.optional(Schema.String),
})
const decodeBinding = Schema.decodeUnknownOption(Binding)
export const binding = (session: Session.Info) => {
  const value = Option.getOrUndefined(decodeBinding(session.metadata?.houshiarConversation))
  return value?.sessionID === session.id ? value : undefined
}

const Message = Schema.Record(Schema.String, Schema.Json)
const Body = Schema.StructWithRest(Schema.Struct({ messages: Schema.Array(Message) }), [
  Schema.Record(Schema.String, Schema.Json),
])
const decodeBody = Schema.decodeUnknownEffect(Schema.fromJsonString(Body))
const decodeConflict = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Union([
      Schema.Struct({ code: Schema.String }),
      Schema.Struct({ detail: Schema.Struct({ code: Schema.String }) }),
      Schema.Struct({ error: Schema.Struct({ code: Schema.String }) }),
    ]),
  ),
)

export class SyncError extends Schema.TaggedError<SyncError>()("HoushiarMemory.SyncError", {
  message: Schema.String,
}) {}

export interface Interface {
  readonly middleware: (sessionID: Session.ID) => HttpMiddleware
}
export class Service extends Context.Service<Service, Interface>()("@opencode/HoushiarMemory") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient
    const store = yield* SessionStore.Service
    const bus = yield* Bus.Service
    const locks = new Map<string, Semaphore.Semaphore>()
    const lock = (key: string) => {
      const existing = locks.get(key)
      if (existing) return existing
      const value = Semaphore.makeUnsafe(1)
      locks.set(key, value)
      return value
    }
    const save = Effect.fn("HoushiarMemory.save")(function* (sessionID: Session.ID, value: typeof Binding.Type) {
      const session = yield* store.get(sessionID)
      if (!session) return
      const previous = binding(session)
      if (previous?.id === value.id && previous.protocol === value.protocol && previous.promptID === value.promptID)
        return
      yield* bus.publish(SessionEvent.MetadataUpdated, {
        sessionID,
        metadata: {
          ...Struct.omit(session.metadata ?? {}, ["houshiarConversationID", "houshiarServerRevision"]),
          houshiarConversation: value,
        },
      })
    })

    return Service.of({
      middleware: (sessionID) => (request, handler) =>
        Effect.gen(function* () {
          const scope = yield* Scope.make()
          return yield* Effect.gen(function* () {
            yield* lock(`session:${sessionID}`).takeScoped(1).pipe(Effect.provideService(Scope.Scope, scope))
            const session = yield* store.get(sessionID)
            if (!session) return yield* new SyncError({ message: "Session no longer exists" })
            const authorization =
              request.headers.authorization ??
              (request.headers["x-api-key"] ? `Bearer ${request.headers["x-api-key"]}` : undefined)
            if (!authorization) return yield* new SyncError({ message: "Connect your Houshiar API key first" })
            const protocol = new URL(request.url).pathname.endsWith("/messages") ? "anthropic" : "openai"
            const previous = binding(session)
            const legacy =
              !session.parentID && !session.fork && typeof session.metadata?.houshiarConversationID === "string"
                ? session.metadata.houshiarConversationID
                : undefined
            const identity =
              previous ??
              (legacy
                ? Binding.make({ id: legacy, sessionID, protocol })
                : yield* HoushiarGateway.createConversation(http, authorization, protocol).pipe(
                    Effect.map((created) => ({ id: created.id, sessionID, protocol: created.protocol })),
                  ))
            if (!previous) yield* save(sessionID, identity)
            yield* lock(`conversation:${identity.id}`).takeScoped(1).pipe(Effect.provideService(Scope.Scope, scope))
            const snapshot = yield* HoushiarGateway.conversation(http, authorization, identity.id)
            if (snapshot.protocol !== identity.protocol)
              yield* save(sessionID, { ...identity, protocol: snapshot.protocol })
            if (snapshot.protocol !== protocol)
              return yield* new SyncError({
                message:
                  "This saved conversation requires its original protocol. Its connection is synchronized; retry your message.",
              })
            const body = yield* HttpClientRequest.toWeb(request).pipe(
              Effect.flatMap((web) => Effect.promise(() => web.text())),
              Effect.flatMap(decodeBody),
            )
            const prompt = (yield* store.context(sessionID)).findLast((message) => message.type === "user")
            const messages = body.messages.filter(
              (message) => message.role !== "system" && message.role !== "developer",
            )
            const systems = body.messages.filter((message) => message.role === "system" || message.role === "developer")
            const samePrompt = prompt !== undefined && previous?.promptID === prompt.id
            const assistantBoundary = messages.findLastIndex((message) => message.role === "assistant") + 1
            const userBoundary = messages.findLastIndex((message) => message.role === "user" && !toolResults(message))
            // Preserve tool results and batches of steers immediately before the new user message.
            const boundary = samePrompt || userBoundary < 0 ? assistantBoundary : Math.min(userBoundary, assistantBoundary)
            const tail = messages.slice(assistantBoundary)
            const continuation = tail.some((message) => message.role === "tool" || toolResults(message))
            const pending = continuation ? tail : messages.slice(boundary)
            const delta = snapshot.messages.length > 0 ? pending : messages
            if (delta.length === 0)
              return yield* new SyncError({ message: "No new messages to send to this conversation" })
            const send = (history: typeof Houshiar.ConversationHistory.Type, outgoing: readonly (typeof Message.Type)[]) =>
              HttpClientRequest.bodyJson({
                ...Struct.omit(body, ["conversation_id"]),
                messages: [...systems, ...outgoing],
                conversation_id: history.id,
                memory_enabled: true,
              })(
                request.pipe(
                  HttpClientRequest.removeHeader("content-length"),
                  HttpClientRequest.removeHeader("x-api-key"),
                  HttpClientRequest.setHeader("authorization", authorization),
                  HttpClientRequest.setHeader("x-conversation-id", history.id),
                  HttpClientRequest.setHeader("x-memory-revision", String(history.revision)),
                ),
              ).pipe(Effect.flatMap(handler))
            // Tool continuations must anchor to the backend's own assistant message. Its tool-call
            // blocks and reasoning metadata can differ from the transcript reconstructed locally.
            const outgoing = continuation && snapshot.messages.length ? [...snapshot.messages, ...pending] : delta
            if (continuation && !paired(outgoing))
              return yield* new SyncError({ message: "Pending tool results do not match the conversation's tool calls." })
            const initial = yield* send(snapshot, outgoing)
            const rejected = initial.status === 409 ? yield* initial.text : undefined
            const unchanged =
              rejected === undefined
                ? initial
                : HttpClientResponse.fromWeb(
                    initial.request,
                    new Response(rejected, { status: initial.status, headers: initial.headers }),
                  )
            const conflict = rejected !== undefined ? Option.getOrUndefined(decodeConflict(rejected)) : undefined
            const code =
              conflict &&
              ("detail" in conflict ? conflict.detail.code : "error" in conflict ? conflict.error.code : conflict.code)
            const response =
              code === "conversation_history_conflict" || code === "conversation_revision_conflict"
                ? yield* HoushiarGateway.conversation(http, authorization, identity.id).pipe(
                    Effect.flatMap((fresh) => {
                      if (fresh.id !== identity.id || fresh.protocol !== protocol) return Effect.succeed(unchanged)
                      if (continuation && snapshot.messages.length && !fresh.messages.length) return Effect.succeed(unchanged)
                      const rebuilt = fresh.messages.length ? [...fresh.messages, ...pending] : messages
                      if (!pending.length || (continuation && !paired(rebuilt))) return Effect.succeed(unchanged)
                      // A revision change alone cannot make an identical rejected body useful.
                      if (JSON.stringify(rebuilt) === JSON.stringify(outgoing)) return Effect.succeed(unchanged)
                      return send(fresh, rebuilt)
                    }),
                  )
                : unchanged
            const stream = response.stream.pipe(
              Stream.onExit((exit) =>
                Exit.isSuccess(exit) && response.status < 400
                  ? save(sessionID, { ...identity, ...(prompt ? { promptID: prompt.id } : {}) })
                  : Effect.void,
              ),
              Stream.ensuring(Scope.close(scope, Exit.void)),
            )
            return HttpClientResponse.fromWeb(
              response.request,
              new Response(yield* Stream.toReadableStreamEffect(stream), {
                status: response.status,
                headers: response.headers,
              }),
            )
          }).pipe(
            Effect.onExit((exit) => (Exit.isFailure(exit) ? Scope.close(scope, exit) : Effect.void)),
            Effect.mapError((error) =>
              error instanceof SyncError ? error : new SyncError({ message: syncMessage(error) }),
            ),
            Effect.catchTag("HoushiarMemory.SyncError", (error) =>
              Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  Response.json(
                    {
                      error: {
                        type: "invalid_request_error",
                        code: "conversation_sync_failed",
                        message: error.message,
                      },
                    },
                    { status: 400 },
                  ),
                ),
              ),
            ),
          )
        }),
    })
  }),
)

function syncMessage(error: unknown) {
  if (HttpClientError.isHttpClientError(error)) {
    if (error.reason._tag === "StatusCodeError") {
      const status = error.reason.response.status
      if (status === 401 || status === 403)
        return `Houshiar rejected access to this conversation (HTTP ${status}). Reconnect your Houshiar API key.`
      if (status === 404 && new URL(error.request.url).pathname.startsWith("/v1/conversations/"))
        return "This Houshiar conversation is no longer available (HTTP 404). Start a new conversation."
      return `Unable to synchronize Houshiar conversation history: the gateway returned HTTP ${status}. Retry your message.`
    }
    if (error.reason._tag === "TransportError")
      return "Unable to reach Houshiar while synchronizing conversation history. Check your network connection and retry."
    return `Unable to synchronize Houshiar conversation history (${error.reason._tag}). Retry your message.`
  }
  if (Cause.isTimeoutError(error))
    return "Houshiar conversation history synchronization timed out. Check your connection and retry."
  if (Schema.isSchemaError(error))
    return "Unable to synchronize Houshiar conversation history: the gateway returned an invalid conversation response."
  return "Unable to synchronize Houshiar conversation history"
}

function paired(messages: readonly (typeof Message.Type)[]) {
  const index = messages.findLastIndex((message) => message.role === "assistant")
  if (index < 0) return false
  const assistant = messages[index]
  const calls = Array.isArray(assistant.tool_calls)
    ? assistant.tool_calls
    : Array.isArray(assistant.content)
      ? assistant.content.filter((block) => block && typeof block === "object" && !Array.isArray(block) && block.type === "tool_use")
      : []
  const ids = new Set<string>()
  for (const call of calls) {
    if (!call || typeof call !== "object" || Array.isArray(call) || typeof call.id !== "string" || ids.has(call.id))
      return false
    ids.add(call.id)
  }
  if (!ids.size) return false
  for (const message of messages.slice(index + 1)) {
    if (message.role === "tool") {
      if (typeof message.tool_call_id !== "string" || !ids.delete(message.tool_call_id)) return false
      continue
    }
    if (!Array.isArray(message.content)) {
      if (ids.size) return false
      continue
    }
    for (const block of message.content) {
      if (!block || typeof block !== "object" || Array.isArray(block) || block.type !== "tool_result") {
        if (ids.size) return false
        continue
      }
      if (typeof block.tool_use_id !== "string" || !ids.delete(block.tool_use_id)) return false
    }
  }
  return ids.size === 0
}

function toolResults(message: typeof Message.Type) {
  return (
    Array.isArray(message.content) &&
    message.content.length > 0 &&
    message.content.some(
      (block) => block !== null && typeof block === "object" && !Array.isArray(block) && block.type === "tool_result",
    )
  )
}

export const node = makeGlobalNode({ service: Service, layer, deps: [SessionStore.node, Bus.node, httpClient] })
