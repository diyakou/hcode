export * as Automation from "./automation.js"

import { Schema } from "effect"
import { ascending } from "./identifier.js"
import { Location } from "./location.js"
import { Schedule } from "./schedule.js"
import { NonNegativeInt, optional, statics } from "./schema.js"
import { SessionID } from "./session-id.js"

export const ID = Schema.String.check(Schema.isStartingWith("aut_")).pipe(
  Schema.brand("Automation.ID"),
  Schema.annotate({ identifier: "Automation.ID" }),
  statics((schema) => ({ create: () => schema.make("aut_" + ascending()) })),
)
export type ID = typeof ID.Type

export const EventTrigger = Schema.Struct({
  type: Schema.tag("event"),
  server: Schema.NonEmptyString,
  event: Schema.NonEmptyString,
}).annotate({ identifier: "Automation.Trigger.Event" })
export interface EventTrigger extends Schema.Schema.Type<typeof EventTrigger> {}

export const Trigger = Schema.Union([Schedule.In, Schedule.At, Schedule.Every, Schedule.Cron, EventTrigger]).pipe(
  Schema.toTaggedUnion("type"),
  Schema.annotate({ identifier: "Automation.Trigger" }),
)
export type Trigger = typeof Trigger.Type

export const Action = Schema.Union([
  Schema.Struct({ type: Schema.tag("prompt"), prompt: Schema.NonEmptyString }),
  Schema.Struct({ type: Schema.tag("code"), code: Schema.NonEmptyString, args: optional(Schema.Json) }),
  Schema.Struct({ type: Schema.tag("shell"), command: Schema.NonEmptyString }),
]).pipe(Schema.toTaggedUnion("type"), Schema.annotate({ identifier: "Automation.Action" }))
export type Action = typeof Action.Type

export const Request = Schema.Struct({
  name: Schema.NonEmptyString,
  trigger: Trigger,
  action: Action,
}).annotate({ identifier: "Automation.Request" })
export interface Request extends Schema.Schema.Type<typeof Request> {}

export const CreateInput = Schema.Struct({
  ...Request.fields,
  sessionID: SessionID,
}).annotate({ identifier: "Automation.CreateInput" })
export interface CreateInput extends Schema.Schema.Type<typeof CreateInput> {}

export const Info = Schema.Struct({
  ...CreateInput.fields,
  id: ID,
  location: Location.Ref,
  tz: Schema.String,
  status: Schedule.Status,
  nextDueAt: optional(Schema.Int),
  runCount: NonNegativeInt,
  lastRunAt: optional(Schema.Int),
  lastOutcome: optional(Schema.Literals(["fired", "late", "failed", "disabled"])),
  lastOutput: optional(Schema.String),
  time: Schema.Struct({ created: Schema.Int, updated: Schema.Int }),
}).annotate({ identifier: "Automation.Info" })
export interface Info extends Schema.Schema.Type<typeof Info> {}
