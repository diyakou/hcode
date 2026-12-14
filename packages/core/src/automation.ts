export * as Automation from "./automation.js"
export { Action, CreateInput, EventTrigger, ID, Info, Request, Trigger } from "@opencode/schema/automation"

import { Automation as Contract } from "@opencode/schema/automation"
import type { Event } from "@opencode/schema/event"
import type { Location } from "@opencode/schema/location"
import { makeGlobalNode, Node } from "@opencode/util/effect/app-node"
import { EffectFlock } from "@opencode/util/effect-flock"
import type { LayerNode } from "@opencode/util/effect/layer-node"
import { Cause, Clock, Context, DateTime, Effect, Latch, Layer, Result, Schema, Stream } from "effect"
import { AutomationAction } from "./automation/action.js"
import { AutomationStore } from "./automation/store.js"
import { AutomationTimer } from "./automation/timer.js"
import { Bus } from "./bus.js"
import { Config } from "./config.js"
import { Database } from "./database/database.js"
import { Instance } from "./instance/service.js"
import { Mcp } from "./mcp/index.js"
import type { Permission } from "./permission.js"
import { Session } from "./session.js"
import { SessionExecution } from "./session/execution.js"
import { SessionInbox } from "./session/inbox.js"
import { SessionMessage } from "./session/message.js"
import type { SessionSchema } from "./session/schema.js"

export class NotFoundError extends Schema.TaggedError<NotFoundError>()("Automation.NotFoundError", {
  automationID: Contract.ID,
}) {
  override get message() {
    return `Automation not found: ${this.automationID}`
  }
}

export class InvalidError extends Schema.TaggedError<InvalidError>()("Automation.InvalidError", {
  reason: Schema.String,
}) {
  override get message() {
    return this.reason
  }
}

export class DisabledError extends Schema.TaggedError<DisabledError>()("Automation.DisabledError", {
  reason: Schema.String,
}) {
  override get message() {
    return this.reason
  }
}

type Notification = Event.Payload<typeof Mcp.Notification>
type Row = AutomationStore.Row
type Pending = NonNullable<Row["pending"]>

export interface Interface {
  readonly create: (
    input: Contract.CreateInput,
    invocation?: AutomationAction.Invocation,
  ) => Effect.Effect<Contract.Info, InvalidError | DisabledError | Session.NotFoundError | Permission.Error>
  readonly list: (input?: { readonly sessionID?: SessionSchema.ID }) => Effect.Effect<Contract.Info[]>
  readonly get: (id: Contract.ID) => Effect.Effect<Contract.Info, NotFoundError>
  readonly pause: (id: Contract.ID) => Effect.Effect<Contract.Info, NotFoundError>
  readonly resume: (id: Contract.ID) => Effect.Effect<Contract.Info, NotFoundError>
  readonly runNow: (id: Contract.ID) => Effect.Effect<Contract.Info, NotFoundError | InvalidError | DisabledError>
  readonly remove: (id: Contract.ID) => Effect.Effect<void, NotFoundError>
  readonly ingest: (event: Notification) => Effect.Effect<void>
  readonly tick: Effect.Effect<void>
  readonly run: Effect.Effect<never>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Automation") {}

const maxSleep = 30_000
const disabledRetry = 3_600_000
const sameLocation = (left: Location.Ref, right: Location.Ref) =>
  left.directory === right.directory && left.workspaceID === right.workspaceID
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const store = yield* AutomationStore.make
    const sessions = yield* Session.Service
    const instances = yield* Instance.Service
    const inbox = yield* SessionInbox.Service
    const execution = yield* SessionExecution.Service
    const bus = yield* Bus.Service
    const flock = yield* EffectFlock.Service
    const doorbell = yield* Latch.make()

    const locked = <A, E, R>(id: Contract.ID, effect: Effect.Effect<A, E, R>) =>
      Effect.scoped(flock.acquire(`automation:${id}`).pipe(Effect.orDie, Effect.andThen(effect)))

    const find = Effect.fnUntraced(function* (id: Contract.ID) {
      const row = yield* store.find(id)
      if (!row) return yield* new NotFoundError({ automationID: id })
      return row
    })

    const settings = (session: SessionSchema.Info, trigger: Contract.Trigger) =>
      Effect.gen(function* () {
        const config = yield* Config.Service
        const entries = yield* config.entries()
        if (Config.latest(entries, "automations") === false)
          return yield* new DisabledError({ reason: "Automations are disabled in this session's configuration" })
        if (trigger.type === "event" && Config.latest(entries, "experimental")?.mcp_events !== true)
          return yield* new DisabledError({ reason: "MCP event automations require experimental.mcp_events" })
        return Config.latest(entries, "timezone")
      }).pipe(
        instances.provide(session),
        Effect.catchTag("FileSystem.DirectoryNotFoundError", (error) => new InvalidError({ reason: error.message })),
      )

    const target = Effect.fnUntraced(function* (row: Row) {
      const session = yield* sessions.get(row.info.sessionID).pipe(
        Effect.mapError((error) => new InvalidError({ reason: error.message })),
      )
      if (session.time.archived || session.projectID !== row.projectID || !sameLocation(session.location, row.info.location))
        return yield* new InvalidError({ reason: "The automation's session was moved or archived" })
      return session
    })

    const finish = Effect.fnUntraced(function* (
      row: Row,
      pending: Pending,
      result: { ok: boolean; output?: string },
    ) {
      const now = yield* Clock.currentTimeMillis
      const next = pending.due === undefined
        ? Result.succeed(row.info.nextDueAt)
        : AutomationTimer.next(row.info.trigger, row.info.tz, now, pending.due)
      const nextDueAt = Result.isSuccess(next) ? next.success : undefined
      return (yield* store.replace({
        ...row,
        pending: undefined,
        retryAt: undefined,
        info: {
          ...row.info,
          status: row.info.trigger.type === "event" || nextDueAt !== undefined ? row.info.status : "done",
          nextDueAt,
          runCount: pending.run,
          lastRunAt: pending.started,
          lastOutcome: !result.ok || Result.isFailure(next) ? "failed"
            : pending.due !== undefined && pending.started - pending.due >= 60_000 ? "late" : "fired",
          lastOutput: Result.isFailure(next) ? next.failure : result.output,
        },
      }, now))?.info ?? row.info
    })

    const dispatch = Effect.fnUntraced(function* (row: Row, pending: Pending, recovering: boolean) {
      const id = SessionMessage.ID.make(`msg_${row.info.id}_${pending.run}`)
      const result = yield* Effect.gen(function* () {
        if (recovering) {
          const admitted = yield* inbox.reconcile({
            id, sessionID: row.info.sessionID, type: "user", delivery: "steer",
          })
          if (admitted) {
            yield* execution.wake(row.info.sessionID)
            return { ok: true, output: undefined }
          }
          // A crash cannot tell us whether an external action already had side effects. Do not replay it.
          if (row.info.action.type !== "prompt")
            return { ok: false, output: "Interrupted before the result was recorded; action was not retried" }
        }
        const session = yield* target(row)
        yield* settings(session, row.info.trigger)
        const action = yield* AutomationAction.run(session, row.info, row.grants, {
          messageID: id,
          now: pending.started,
          runs: pending.run,
          event: pending.event,
        }, row.agent).pipe(instances.provide(session))
        if (row.info.action.type === "prompt") {
          yield* sessions.prompt({
            sessionID: session.id,
            id,
            text: row.info.action.prompt,
            delivery: "steer",
            metadata: {
              automation: {
                id: row.info.id,
                name: row.info.name,
                run: pending.run,
                dueAt: pending.due,
                event: pending.event,
              },
            },
          })
        }
        return action
      }).pipe(
        Effect.catchCause((cause) => Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeed({
          ok: false,
          output: AutomationAction.bounded(errorText(Cause.squash(cause))),
        })),
      )
      return yield* finish(row, pending, result)
    })

    const start = Effect.fnUntraced(function* (row: Row, pending: Pending, eventID?: Notification["id"]) {
      const claimed = yield* store.replace({ ...row, pending, lastEventID: eventID ?? row.lastEventID }, pending.started)
      if (!claimed) return row.info
      return yield* dispatch(claimed, pending, false)
    })

    const step = Effect.fnUntraced(function* (id: Contract.ID, event?: Notification) {
      const row = yield* store.find(id)
      if (!row) return
      if (row.pending) yield* dispatch(row, row.pending, true)
      if (row.pending || row.info.status !== "active") return
      const now = yield* Clock.currentTimeMillis
      const trigger = row.info.trigger
      const due = row.info.nextDueAt
      if (event) {
        if (trigger.type !== "event" || !event.location || !sameLocation(row.info.location, event.location) ||
          trigger.server !== event.data.server || trigger.event !== event.data.method || row.lastEventID === event.id) return
      }
      if (!event && (due === undefined || due > now || (row.retryAt ?? 0) > now)) return

      const configured = yield* target(row).pipe(
        Effect.flatMap((session) => settings(session, trigger)),
        Effect.result,
      )
      if (Result.isFailure(configured)) {
        if (!event || configured.failure._tag === "Automation.InvalidError") {
          const disabled = configured.failure._tag === "Automation.DisabledError"
          yield* store.replace({
            ...row,
            retryAt: disabled ? now + disabledRetry : undefined,
            info: {
              ...row.info,
              status: disabled ? "active" : "paused",
              lastOutcome: disabled ? "disabled" : "failed",
              lastOutput: configured.failure.message,
            },
          }, now)
        }
        return
      }
      const payload = event && {
        server: event.data.server,
        method: event.data.method,
        params: Schema.is(Schema.Json)(event.data.params) ? event.data.params : null,
      }
      yield* start(row, { run: row.info.runCount + 1, started: now, due, event: payload }, event?.id)
    })

    const scan = (rows: readonly Row[], event?: Notification) => Effect.forEach(rows, (row) =>
      locked(row.info.id, step(row.info.id, event)).pipe(
        Effect.catchCause((cause) => Cause.hasInterruptsOnly(cause) ? Effect.interrupt :
          Effect.logWarning("automation dispatch failed", { automationID: row.info.id, cause })),
      ), { concurrency: 4, discard: true })

    const tick = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      const rows = yield* store.all()
      yield* scan(rows.filter((row) => row.pending || (row.info.status === "active" &&
        row.info.nextDueAt !== undefined && Math.max(row.info.nextDueAt, row.retryAt ?? 0) <= now)))
    })

    const ingest = Effect.fn("Automation.ingest")(function* (event: Notification) {
      const location = event.location
      if (!location) return
      const rows = yield* store.all()
      yield* scan(rows.filter((row) => row.info.status === "active" && row.info.trigger.type === "event" &&
        row.info.trigger.server === event.data.server && row.info.trigger.event === event.data.method &&
        sameLocation(row.info.location, location)), event)
    })

    const loop = Effect.gen(function* () {
      yield* doorbell.close
      yield* tick
      const rows = yield* store.all()
      const now = yield* Clock.currentTimeMillis
      const wait = rows.reduce((duration, row) => {
        if (row.info.status !== "active" || row.info.nextDueAt === undefined) return duration
        const due = Math.max(row.info.nextDueAt, row.retryAt ?? 0)
        return Math.min(duration, due <= now ? 100 : due - now)
      }, maxSleep)
      yield* doorbell.await.pipe(Effect.timeoutOption(wait))
    })

    const changeStatus = (id: Contract.ID, status: "active" | "paused") => locked(id, Effect.gen(function* () {
      const found = yield* find(id)
      const info = found.pending ? yield* dispatch(found, found.pending, true) : found.info
      if (info.status === "done" || info.status === status) return info
      const row = found.pending ? yield* find(id) : found
      const now = yield* Clock.currentTimeMillis
      const due = info.nextDueAt
      const next = status === "active" && due !== undefined && due <= now &&
        (info.trigger.type === "every" || info.trigger.type === "cron")
        ? AutomationTimer.next(info.trigger, info.tz, now, due)
        : Result.succeed(due)
      const updated = yield* store.replace({
        ...row,
        retryAt: undefined,
        info: {
          ...info,
          status: Result.isSuccess(next) ? status : "done",
          nextDueAt: Result.isSuccess(next) ? next.success : undefined,
          ...(Result.isFailure(next) ? { lastOutcome: "failed" as const, lastOutput: next.failure } : {}),
        },
      }, now)
      yield* doorbell.open
      return updated?.info ?? info
    }))

    return Service.of({
      create: Effect.fn("Automation.create")(function* (input, invocation) {
        const name = input.name.trim()
        if (!name) return yield* new InvalidError({ reason: "An automation needs a name" })
        const session = yield* sessions.get(input.sessionID)
        if (session.time.archived) return yield* new InvalidError({ reason: "The session is archived" })
        const timezone = yield* settings(session, input.trigger)
        const tz = (input.trigger.type === "event" ? undefined : input.trigger.tz) ?? timezone ??
          DateTime.zoneToString(DateTime.zoneMakeLocal())
        const now = yield* Clock.currentTimeMillis
        const due = AutomationTimer.next(input.trigger, tz, now)
        if (Result.isFailure(due)) return yield* new InvalidError({ reason: due.failure })
        const approved = yield* AutomationAction.authorize(session, input, invocation).pipe(
          instances.provide(session),
          Effect.mapError((error) => typeof error === "string" || error._tag === "FileSystem.DirectoryNotFoundError"
            ? new InvalidError({ reason: errorText(error) }) : error),
        )
        const info: Contract.Info = {
          ...input, name, tz, id: Contract.ID.create(), location: session.location,
          status: "active", nextDueAt: due.success, runCount: 0, time: { created: now, updated: now },
        }
        yield* store.insert({ info, projectID: session.projectID, ...approved, revision: 0 })
        yield* doorbell.open
        return info
      }),
      list: (input) => store.all().pipe(Effect.map((rows) => rows.flatMap(({ info }) =>
        input?.sessionID === undefined || input.sessionID === info.sessionID ? [info] : [],
      ))),
      get: (id) => find(id).pipe(Effect.map((row) => row.info)),
      pause: (id) => changeStatus(id, "paused"),
      resume: (id) => changeStatus(id, "active"),
      runNow: (id) => locked(id, Effect.gen(function* () {
        const row = yield* find(id)
        if (row.pending) return yield* dispatch(row, row.pending, true)
        if (row.info.status !== "active" || row.info.trigger.type === "event")
          return yield* new InvalidError({ reason: "Only an active timer can be run manually" })
        const session = yield* target(row)
        yield* settings(session, row.info.trigger)
        return yield* start(row, { run: row.info.runCount + 1, started: yield* Clock.currentTimeMillis, manual: true })
      })),
      remove: (id) => locked(id, find(id).pipe(Effect.andThen(store.remove(id)))),
      ingest,
      tick,
      run: Effect.scoped(Effect.gen(function* () {
        yield* bus.subscribe(Mcp.Notification).pipe(Stream.runForEach(ingest), Effect.forkScoped({ startImmediately: true }))
        return yield* Effect.forever(loop.pipe(Effect.catchCause((cause) => Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logError("automation timer failed", { cause }).pipe(Effect.andThen(Effect.sleep(maxSleep))))))
      })),
    })
  }),
)

export const node: LayerNode.Provider<Service, never, typeof Node.tags.values.global> = makeGlobalNode({
  service: Service,
  layer,
  deps: [Database.node, Session.node, Instance.node, SessionInbox.node, SessionExecution.node, Bus.node, EffectFlock.node],
})
