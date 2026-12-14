import { Automation } from "@opencode/schema/automation"
import { Session } from "@opencode/schema/session"
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiSchema, OpenApi } from "effect/http-api"
import { AutomationNotFoundError, ForbiddenError, InvalidRequestError, SessionNotFoundError } from "../errors.js"

const params = { automationID: Automation.ID }
const success = Schema.Struct({ data: Automation.Info })
const error = [AutomationNotFoundError, ForbiddenError, InvalidRequestError] as const
const annotations = (method: string, summary: string) =>
  OpenApi.annotations({
    identifier: `experimental.automation.${method}`,
    summary,
    description: `${summary}. Experimental: may change without compatibility guarantees.`,
    transform: (operation) => ({ ...operation, tags: ["experimental"] }),
  })

export const AutomationEndpoints = [
  HttpApiEndpoint.post("automation.create", "/api/experimental/automation", {
    payload: Automation.CreateInput,
    success,
    error: [InvalidRequestError, SessionNotFoundError, ForbiddenError],
  }).annotateMerge(annotations("create", "Create a session automation")),
  HttpApiEndpoint.get("automation.list", "/api/experimental/automation", {
    query: { sessionID: Schema.optionalKey(Session.ID) },
    success: Schema.Struct({ data: Schema.Array(Automation.Info) }),
    error: [ForbiddenError, SessionNotFoundError],
  }).annotateMerge(annotations("list", "List automations, optionally filtered by session")),
  HttpApiEndpoint.get("automation.get", "/api/experimental/automation/:automationID", {
    params, success, error,
  }).annotateMerge(annotations("get", "Get an automation")),
  HttpApiEndpoint.post("automation.run", "/api/experimental/automation/:automationID/run", {
    params, success, error,
  }).annotateMerge(annotations("run", "Run an active timer now")),
  HttpApiEndpoint.post("automation.pause", "/api/experimental/automation/:automationID/pause", {
    params, success, error,
  }).annotateMerge(annotations("pause", "Pause an automation")),
  HttpApiEndpoint.post("automation.resume", "/api/experimental/automation/:automationID/resume", {
    params, success, error,
  }).annotateMerge(annotations("resume", "Resume a paused automation")),
  HttpApiEndpoint.delete("automation.delete", "/api/experimental/automation/:automationID", {
    params, success: HttpApiSchema.NoContent, error,
  }).annotateMerge(annotations("delete", "Delete an automation")),
] as const
