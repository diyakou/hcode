import type { Page } from "@playwright/test"
import { mockOpenCodeServer } from "../../utils/mock-server"
import { expectSessionTitle } from "../../utils/waits"
import { benchmark, benchmarkDiagnostics, expect } from "../benchmark"
import { fixture, installStressSessionTabs, installTimelineSettings } from "../../utils/session-fixture"
import { seed, sessionHref } from "../../utils/app"
import { reviewTabs } from "../../utils/side-panel"
import { expected, messages } from "../../utils/markdown-sessions"
import { workload } from "./session-tab-switch.fixture"
import { createReviewDiffs } from "./timeline-test-helpers"
import { measureSessionSwitch, waitForStableTimeline } from "./session-tab-switch-probe"

const scenarios = [
  { cache: "cold", review: "closed" },
  { cache: "cold", review: "open" },
  { cache: "warm", review: "closed" },
  { cache: "warm", review: "open" },
  { cache: "warm", review: "resized" },
] as const

const viewport = { width: 1440, height: 900 }

const reviewDiffs = createReviewDiffs()

benchmark.use({ viewport, video: "off", trace: "off", serviceWorkers: "block", traceScope: "interaction" })

scenarios.forEach((scenario) => {
  benchmark(`tab switch: ${scenario.cache}, review ${scenario.review}`, async ({ page, report }, testInfo) => {
    const review = scenario.review !== "closed"
    const requests = await prepareSessionTabs(page, review)
    const chat = page.locator('[data-slot="session-chat-panel"]')
    const width = () => chat.evaluate((element) => element.getBoundingClientRect().width)
    if (review) await expectReview(page)

    const warmedWidth = await (async () => {
      if (scenario.cache !== "warm") return undefined
      await switchSession(page, fixture.targetID, fixture.expected.targetTitle)
      await expectReadyTimeline(page, fixture.targetID)
      if (review) await expectReview(page)
      const warmed = await width()
      await switchSession(page, fixture.sourceID, fixture.expected.sourceTitle)
      return warmed
    })()

    if (scenario.review === "resized") await page.setViewportSize({ ...viewport, width: 1100 })
    await expectReadyTimeline(page, fixture.sourceID)
    await benchmarkDiagnostics(page).startTrace()
    const requestsBefore = requests.length

    const result = await measureSessionSwitch(page, {
      destinationIDs: messages[fixture.targetID].map((message) => message.id),
      sourceIDs: messages[fixture.sourceID].map((message) => message.id),
      lastID: expected[fixture.targetID].lastID,
      requiredPartID: expected[fixture.targetID].answerID,
      href: sessionHref(fixture.targetID),
      switch: () => switchSession(page, fixture.targetID, fixture.expected.targetTitle),
    })

    expect(result.firstCorrectObservedMs).not.toBeNull()
    expect(result.stableObservedMs).not.toBeNull()
    expect(requests).toHaveLength(requestsBefore + (scenario.cache === "cold" ? 1 : 0))
    await expectReadyTimeline(page, fixture.targetID)
    if (review) await expectReview(page)
    if (warmedWidth !== undefined) {
      const difference = async () => Math.abs((await width()) - warmedWidth)
      if (scenario.review === "resized") await expect.poll(difference).toBeGreaterThan(1)
      else await expect.poll(difference).toBeLessThanOrEqual(1)
    }
    report(
      {
        ...result,
        warmedChatWidth: warmedWidth,
        destinationChatWidth: await width(),
        messageRequestsDuringSwitch: requests.length - requestsBefore,
        rendererMemory:
          process.env.OPENCODE_PERFORMANCE_MEMORY === "1" ? await retainedRendererMemory(page) : undefined,
      },
      {
        ...scenario,
        ...workload,
        viewport: page.viewportSize(),
        warmupViewport: scenario.cache === "warm" ? viewport : undefined,
        browserVersion: page.context().browser()!.version(),
        serviceWorkers: "blocked",
        reviewFiles: scenario.review === "closed" ? 0 : reviewDiffs.length,
        data: scenario.cache === "cold" ? "on-demand" : "cached",
        transport: process.env.OPENCODE_PERFORMANCE_HTTP_FIXTURE === "1" ? "http" : "playwright-route",
        inputEvent: "mousedown",
        requireReadyAnswer: true,
      },
    )

    if (testInfo.repeatEachIndex === 0) {
      await page.screenshot({ path: testInfo.outputPath("destination.png") })
      await testInfo.attach("destination", { path: testInfo.outputPath("destination.png"), contentType: "image/png" })
    }
  })
})

async function prepareSessionTabs(page: Page, review: boolean) {
  const requests: string[] = []
  page.on("request", (request) => {
    if (request.method() !== "GET") return
    const match = new URL(request.url()).pathname.match(/^\/api\/session\/([^/]+)\/message$/)

    if (match) requests.push(decodeURIComponent(match[1]))
  })

  if (process.env.OPENCODE_PERFORMANCE_HTTP_FIXTURE !== "1")
    await mockOpenCodeServer(page, {
      sessions: fixture.sessions,
      provider: fixture.provider,
      directory: fixture.directory,
      project: fixture.project,
      // Return the full history so every scenario exercises a long loaded timeline.
      pageMessages: (sessionID) => ({ items: messages[sessionID] ?? [] }),
      vcsDiff: reviewDiffs,
    })
  await installTimelineSettings(page)
  await installStressSessionTabs(page)
  if (review) {
    await seed(page, {
      panes: { [fixture.sourceID]: { review: true }, [fixture.targetID]: { review: true } },
      storage: reviewTabs(fixture.directory, fixture.sourceID, fixture.targetID),
    })
  }
  await page.goto(sessionHref(fixture.sourceID))
  await expectSessionTitle(page, fixture.expected.sourceTitle)
  await expectReadyTimeline(page, fixture.sourceID)
  await expect(page.locator(`[data-timeline-part-id="${expected[fixture.targetID].answerID}"]`)).toHaveCount(0)
  expect(requests).toEqual([fixture.sourceID])

  return requests
}

async function expectReadyTimeline(page: Page, sessionID: string) {
  const answer = page.locator(`[data-timeline-part-id="${expected[sessionID].answerID}"]`)
  await expect(answer.locator('[data-component="markdown"]')).toHaveAttribute("data-markdown-ready", "")
  await expect(answer.getByRole("table")).toHaveCount(1)
  await expect(answer.locator("pre")).toHaveCount(4)
  await expect
    .poll(() => answer.evaluate((element) => element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })))
    .toBe(true)
  await waitForStableTimeline(page, expected[sessionID].lastID)
  await expect(page.locator('[data-timeline-key] [data-component="markdown"]:not([data-markdown-ready])')).toHaveCount(
    0,
  )
}

async function switchSession(page: Page, sessionID: string, title: string) {
  const tab = page.locator(`[data-slot="titlebar-tabs"] a[href="${sessionHref(sessionID)}"]`)
  await expect(tab).toHaveCount(1)
  await tab.click()
  await expectSessionTitle(page, title)
}

async function expectReview(page: Page) {
  const panel = page.locator("#review-panel")
  await expect(panel).toHaveAttribute("aria-hidden", "false")
  await expect(panel.locator("#session-side-panel-review-tab")).toHaveAttribute("aria-selected", "true")
  const preview = panel.locator("#session-side-panel-review-tabpanel")
  await expect(preview.locator('[data-slot="session-review-v2-file-name"]')).toHaveText("generated-000.ts")
  await expect(
    preview.locator('[data-slot="session-review-v2-diff-scroll"] [data-component="file"][data-mode="diff"]'),
  ).toBeVisible()
}

async function retainedRendererMemory(page: Page) {
  const cdp = await page.context().newCDPSession(page)

  try {
    await cdp.send("HeapProfiler.collectGarbage")

    return {
      heap: await cdp.send("Runtime.getHeapUsage"),
      dom: await cdp.send("Memory.getDOMCounters"),
    }
  } finally {
    await cdp.detach()
  }
}
