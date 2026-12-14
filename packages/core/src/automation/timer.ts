export * as AutomationTimer from "./timer.js"

import type { Automation } from "@opencode/schema/automation"
import { Schedule } from "@opencode/schema/schedule"
import { Cron, DateTime, Option, Result } from "effect"

const nextCron = Option.liftThrowable(Cron.next)

export function next(trigger: Automation.Trigger, tz: string, now: number, previous?: number) {
  if (trigger.type === "event") return Result.succeed(undefined)
  const zone = DateTime.zoneMakeNamed(tz)
  if (Option.isNone(zone)) return Result.fail(`Unknown time zone: ${tz}`)
  switch (trigger.type) {
    case "at": {
      if (previous !== undefined) return Result.succeed(undefined)
      const instant: Option.Option<DateTime.DateTime> = /\d(?:z|[+-]\d{2}:?\d{2})$/i.test(trigger.at)
        ? DateTime.make(trigger.at)
        : DateTime.makeZoned(trigger.at, { timeZone: zone.value, adjustForTimeZone: true })
      if (Option.isNone(instant)) return Result.fail(`Invalid time: ${trigger.at}`)
      const due = DateTime.toEpochMillis(instant.value)
      return due > now ? Result.succeed(due) : Result.fail("Time must be in the future")
    }
    case "in":
    case "every": {
      if (trigger.type === "in" && previous !== undefined) return Result.succeed(undefined)
      const duration = Schedule.durationMillis(trigger.type === "in" ? trigger.in : trigger.every)
      if (Option.isNone(duration) || !Number.isSafeInteger(duration.value) || duration.value <= 0)
        return Result.fail("Expected a positive duration in whole milliseconds")
      const interval = duration.value
      if (trigger.type === "every" && interval < 60_000) return Result.fail("Interval must be at least one minute")
      // Preserve the initial phase and coalesce missed intervals into one firing.
      const base = previous ?? now
      const due = base + (Math.floor((now - base) / interval) + 1) * interval
      return Number.isSafeInteger(due) ? Result.succeed(due) : Result.fail("Duration is too large")
    }
    case "cron": {
      const parsed = Cron.parse(trigger.cron, zone.value)
      if (Result.isFailure(parsed)) return Result.fail(parsed.failure.message)
      if (parsed.success.seconds.size !== 1) return Result.fail("Cron must fire at most once per minute")
      const slot = nextCron(parsed.success, new Date(now))
      if (Option.isNone(slot)) return Result.fail("Cron expression has no future occurrence")
      const due = slot.value.getTime()
      if (due > now) return Result.succeed(due)
      // During a fall-back transition a repeated wall time can resolve to its earlier occurrence.
      const later = nextCron(parsed.success, new Date(now + 3_600_000))
      return Option.isSome(later) && later.value.getTime() > now
        ? Result.succeed(later.value.getTime())
        : Result.fail("Cron expression has no future occurrence")
    }
  }
}
