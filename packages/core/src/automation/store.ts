export * as AutomationStore from "./store.js"

import { Automation } from "@opencode/schema/automation"
import { Agent } from "@opencode/schema/agent"
import { ProjectID } from "@opencode/schema/project-id"
import { optional } from "@opencode/schema/schema"
import { and, asc, eq, gte, lt, sql } from "drizzle-orm"
import { Effect, Option, Schema } from "effect"
import { Database } from "../database/database.js"
import { KVTable } from "../kv/sql.js"

const Stored = Schema.Struct({
  info: Automation.Info,
  projectID: ProjectID,
  agent: optional(Agent.ID),
  grants: Schema.Array(Schema.Struct({ action: Schema.String, resource: Schema.String })),
  revision: Schema.Int,
  retryAt: optional(Schema.Int),
  lastEventID: optional(Schema.String),
  pending: optional(Schema.Struct({
    run: Schema.Int,
    started: Schema.Int,
    due: optional(Schema.Int),
    manual: optional(Schema.Boolean),
    event: optional(Schema.Json),
  })),
})
export type Row = typeof Stored.Type

const codec = Schema.toCodecJson(Stored)
const encode = Schema.encodeSync(codec)
const decode = Schema.decodeUnknownOption(codec)
const prefix = "automation:record:"
const key = (id: Automation.ID) => prefix + id

export const make = Effect.gen(function* () {
  const database = yield* Database.Service
  const db = database.db
  const find = Effect.fnUntraced(function* (id: Automation.ID) {
    const entry = yield* db.select().from(KVTable).where(eq(KVTable.key, key(id))).get().pipe(Effect.orDie)
    if (!entry) return undefined
    const row = Option.getOrUndefined(decode(entry.value))
    return row?.info.id === id ? row : undefined
  })
  const all = Effect.fnUntraced(function* () {
    const entries = yield* db.select().from(KVTable)
      .where(and(gte(KVTable.key, prefix), lt(KVTable.key, "automation:record;")))
      .orderBy(asc(KVTable.key)).all().pipe(Effect.orDie)
    return entries.flatMap((entry) => {
      const row = Option.getOrUndefined(decode(entry.value))
      return row && key(row.info.id) === entry.key ? [row] : []
    })
  })
  const insert = (row: Row) => db.insert(KVTable).values({
    key: key(row.info.id),
    value: encode(row),
    time_created: row.info.time.created,
    time_updated: row.info.time.updated,
  }).run().pipe(Effect.orDie, Effect.asVoid)

  // A due slot can be observed by multiple server processes. Only the successful writer may dispatch it.
  const replace = Effect.fnUntraced(function* (row: Row, now: number) {
    const next = {
      ...row,
      revision: row.revision + 1,
      info: { ...row.info, time: { ...row.info.time, updated: now } },
    }
    const changed = yield* db.update(KVTable)
      .set({ value: encode(next), time_updated: now })
      .where(and(eq(KVTable.key, key(row.info.id)), sql`json_extract(${KVTable.value}, '$.revision') = ${row.revision}`))
      .returning({ key: KVTable.key }).get().pipe(Effect.orDie)
    return changed ? next : undefined
  })
  const remove = (id: Automation.ID) => db.delete(KVTable).where(eq(KVTable.key, key(id))).run().pipe(
    Effect.orDie,
    Effect.asVoid,
  )
  return { find, all, insert, replace, remove }
})
