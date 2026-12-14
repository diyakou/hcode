import { Automation } from "@opencode/core/automation"
import { Permission } from "@opencode/core/permission"
import { AutomationNotFoundError, ForbiddenError, InvalidRequestError } from "@opencode/protocol/errors"
import { Effect } from "effect"
import { HttpApiSchema } from "effect/http-api"
import { missingSession } from "./session-error"

const missing = (error: Automation.NotFoundError) =>
  new AutomationNotFoundError({ automationID: error.automationID, message: error.message })
const invalid = (error: Automation.InvalidError) => new InvalidRequestError({ message: error.message, kind: "automation" })
const forbidden = (error: { message: string }) => new ForbiddenError({ message: error.message })

export const makeAutomation = Effect.gen(function* () {
  const automations = yield* Automation.Service

  return {
    create: (input: Automation.CreateInput) =>
      automations.create(input).pipe(
        Effect.provideService(Permission.Unattended, []),
        Effect.map((data) => ({ data })),
        Effect.catchTags({
          "Automation.InvalidError": (error) => Effect.fail(invalid(error)),
          "Automation.DisabledError": (error) => Effect.fail(forbidden(error)),
          "Session.NotFoundError": (error) => Effect.fail(missingSession(error)),
          "Permission.BlockedError": (error) => Effect.fail(forbidden(error)),
          "Permission.CorrectedError": (error) => Effect.fail(new ForbiddenError({ message: error.feedback })),
        }),
      ),
    list: (input: Parameters<typeof automations.list>[0]) => automations.list(input).pipe(Effect.map((data) => ({ data }))),
    get: (id: Automation.ID) => automations.get(id).pipe(Effect.map((data) => ({ data })), Effect.mapError(missing)),
    pause: (id: Automation.ID) => automations.pause(id).pipe(Effect.map((data) => ({ data })), Effect.mapError(missing)),
    resume: (id: Automation.ID) => automations.resume(id).pipe(Effect.map((data) => ({ data })), Effect.mapError(missing)),
    run: (id: Automation.ID) =>
      automations.runNow(id).pipe(
        Effect.map((data) => ({ data })),
        Effect.mapError((error) => {
          if (error._tag === "Automation.NotFoundError") return missing(error)
          if (error._tag === "Automation.InvalidError") return invalid(error)
          return forbidden(error)
        }),
      ),
    remove: (id: Automation.ID) =>
      automations.remove(id).pipe(Effect.as(HttpApiSchema.NoContent.make()), Effect.mapError(missing)),
  }
})
