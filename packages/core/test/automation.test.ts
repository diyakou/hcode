import { describe, expect } from "bun:test"
import { eq } from "drizzle-orm"
import { Effect, Layer, LayerMap } from "effect"
import { TestClock } from "effect/testing"
import { Agent } from "@opencode/core/agent"
import { Automation } from "@opencode/core/automation"
import { AutomationStore } from "@opencode/core/automation/store"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import type { FileSystem } from "@opencode/core/filesystem"
import { Instance } from "@opencode/core/instance/service"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import type { LocationServices } from "@opencode/core/location-services"
import { Mcp } from "@opencode/core/mcp/index"
import { Permission } from "@opencode/core/permission"
import { PermissionSaved } from "@opencode/core/permission/saved"
import { Plugin } from "@opencode/core/plugin"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionInboxTable, SessionTable } from "@opencode/core/session/sql"
import { SessionStore } from "@opencode/core/session/store"
import { Skill } from "@opencode/core/skill"
import { Snapshot } from "@opencode/core/snapshot"
import { Document, Info } from "@opencode/schema/config"
import { ConfigExperimental } from "@opencode/schema/config/experimental"
import { WorkspaceID } from "@opencode/schema/workspace-id"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { location } from "./fixture/location"
import { testEffect } from "./lib/effect"
import { imagePassthrough } from "./lib/image"

const sessionID = Session.ID.make("ses_automation_test")
const directory = AbsolutePath.make("/automation")
const method = "notifications/example/updated"
const eventInput = {
  sessionID,
  name: "Watch updates",
  trigger: { type: "event", server: "example", event: method },
  action: { type: "prompt", prompt: "Review the update" },
} as const

const configureAgent = Layer.effectDiscard(
  Effect.gen(function* () {
    const agents = yield* Agent.Service
    yield* agents.transform((editor) => editor.update(Agent.defaultID, (agent) => (agent.permissions = [])))
  }),
)

const locations = makeGlobalNode({
  service: LocationServiceMap.Service,
  layer: Layer.effect(
    LocationServiceMap.Service,
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const store = yield* SessionStore.Service
      const saved = yield* PermissionSaved.Service
      return yield* LayerMap.make((ref: Location.Ref) => {
        const config = new Info({
          automations: ref.directory !== "/disabled",
          experimental: new ConfigExperimental.Info(ref.directory === "/default" ? {} : { mcp_events: true }),
        })
        const layers = Layer.mergeAll(
          Config.testLayer([new Document({ type: "document", info: config })]),
          configureAgent.pipe(
            Layer.provideMerge(
              LayerNode.compile(
                LayerNode.group([Location.node, PluginHooks.node, Skill.node, Agent.node, Permission.node]),
                {
                  replacements: [
                    Bus.node.replace(Layer.succeed(Bus.Service, bus)),
                    SessionStore.node.replace(Layer.succeed(SessionStore.Service, store)),
                    PermissionSaved.node.replace(Layer.succeed(PermissionSaved.Service, saved)),
                    Location.node.replace(Layer.succeed(Location.Service, location(ref))),
                  ],
                },
              ),
            ),
          ),
          imagePassthrough,
          Layer.mock(Plugin.Service, { awaitActivation: Effect.void }),
          Layer.mock(Snapshot.Service, { capture: () => Effect.undefined, restore: () => Effect.void }),
        ).pipe(Layer.fresh)
        // The schedule fixture also supplies only the location services it exercises.
        // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion
        return layers as unknown as Layer.Layer<LocationServices, FileSystem.DirectoryNotFoundError>
      })
    }),
  ),
  deps: [Bus.node, SessionStore.node, PermissionSaved.node],
})

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      SessionProjector.node,
      SessionStore.node,
      Session.node,
      Automation.node,
      Instance.node,
      LocationServiceMap.node,
    ]),
    [
      Bus.node.replace(Bus.configured({ persist: true })),
      SessionExecution.node.replace(
        Layer.mock(SessionExecution.Service, {
          wake: () => Effect.void,
          isActive: () => Effect.succeed(false),
        }),
      ),
      LocationServiceMap.node.replace(locations),
    ],
  ),
)

const setup = (path = directory) =>
  Effect.gen(function* () {
    const database = yield* Database.Service
    yield* database.db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/"), sandboxes: [] })
      .onConflictDoNothing()
      .run()
    yield* database.db
      .insert(SessionTable)
      .values({
        id: sessionID,
        project_id: Project.ID.global,
        directory: path,
        slug: "automation",
        title: "automation",
        version: "test",
        permission: [{ action: "mcp_events", resource: "example:" + method, effect: "allow" }],
      })
      .run()
    return yield* Automation.Service
  })

const pending = Database.Service.use(({ db }) => db.select({ id: SessionInboxTable.id }).from(SessionInboxTable).all())

describe("Automation", () => {
  it.effect("recovers an admitted one-shot prompt without admitting it again", () =>
    Effect.gen(function* () {
      const automations = yield* setup()
      const store = yield* AutomationStore.make
      const item = yield* automations.create({
        sessionID,
        name: "Build check",
        trigger: { type: "in", in: "1 minute" },
        action: { type: "prompt", prompt: "Check the build" },
      })
      const before = yield* store.find(item.id)
      if (!before || before.info.nextDueAt === undefined) throw new Error("Missing one-shot timer")
      yield* TestClock.adjust("1 minute")
      yield* automations.tick
      const admitted = yield* pending
      expect(admitted).toHaveLength(1)
      const after = yield* store.find(item.id)
      if (!after) throw new Error("Missing completed automation")
      // Recreate a crash after inbox admission but before the owner committed completion.
      const due = before.info.nextDueAt
      const restored = yield* store.replace(
        { ...before, revision: after.revision, pending: { run: 1, started: due, due } },
        due,
      )
      expect(restored).toBeDefined()
      yield* TestClock.adjust("1 hour")
      yield* automations.tick
      yield* automations.tick
      expect(yield* pending).toEqual(admitted)
      expect(yield* automations.get(item.id)).toMatchObject({ status: "done", runCount: 1 })
      expect((yield* store.find(item.id))?.pending).toBeUndefined()
    }),
  )

  it.effect("coalesces missed intervals and keeps the original phase", () =>
    Effect.gen(function* () {
      const automations = yield* setup()
      const item = yield* automations.create({
        sessionID,
        name: "Poll",
        trigger: { type: "every", every: "10 minutes" },
        action: { type: "prompt", prompt: "Poll the build" },
      })
      yield* TestClock.adjust("65 minutes")
      yield* automations.tick
      yield* automations.tick
      expect(yield* pending).toHaveLength(1)
      expect(yield* automations.get(item.id)).toMatchObject({
        status: "active",
        runCount: 1,
        nextDueAt: 70 * 60_000,
      })
      const database = yield* Database.Service
      const bus = yield* Bus.Service
      yield* SessionInbox.promote(database.db, bus, sessionID, "steer")
      expect(yield* pending).toEqual([])
      yield* TestClock.adjust("5 minutes")
      yield* automations.tick
      expect((yield* automations.get(item.id)).runCount).toBe(2)
      expect(yield* pending).toHaveLength(1)
    }),
  )

  for (const path of ["/default", "/disabled"]) {
    it.effect(`rejects MCP subscriptions with the ${path} configuration`, () =>
      Effect.gen(function* () {
        const automations = yield* setup(AbsolutePath.make(path))
        yield* Effect.flip(automations.create(eventInput))
        expect(yield* automations.list({ sessionID })).toEqual([])
      }),
    )
  }

  it.effect("matches MCP notifications by directory, workspace, server and method", () =>
    Effect.gen(function* () {
      const automations = yield* setup()
      const bus = yield* Bus.Service
      const item = yield* automations.create(eventInput)
      const notify = (ref: Location.Ref, server = "example", name = method) =>
        bus.publish(Mcp.Notification, { server, method: name, params: { value: 1 } }, { location: ref })
      yield* automations.ingest(yield* notify(Location.Ref.make({ directory: AbsolutePath.make("/other") })))
      yield* automations.ingest(yield* notify(Location.Ref.make({ directory, workspaceID: WorkspaceID.make("wrk_other") })))
      yield* automations.ingest(yield* notify(item.location, "other"))
      yield* automations.ingest(yield* notify(item.location, "example", "notifications/example/other"))
      expect(yield* pending).toEqual([])
      expect((yield* automations.get(item.id)).runCount).toBe(0)
      yield* automations.ingest(yield* notify(item.location))
      expect(yield* pending).toHaveLength(1)
      expect((yield* automations.get(item.id)).runCount).toBe(1)
    }),
  )

  it.effect("honors a new session denial before executing an approved MCP action", () =>
    Effect.gen(function* () {
      const automations = yield* setup()
      const database = yield* Database.Service
      const bus = yield* Bus.Service
      const item = yield* automations.create(eventInput)
      yield* database.db
        .update(SessionTable)
        .set({ permission: [{ action: "mcp_events", resource: "*", effect: "deny" }] })
        .where(eq(SessionTable.id, sessionID))
        .run()
      const event = yield* bus.publish(Mcp.Notification, { server: "example", method, params: {} }, { location: item.location })
      yield* automations.ingest(event)
      expect(yield* pending).toEqual([])
      expect((yield* automations.get(item.id)).lastOutcome).toBe("failed")
    }),
  )
})
