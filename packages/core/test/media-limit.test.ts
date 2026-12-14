import { expect, test } from "bun:test"
import { ai, LanguageModel, Media, Message } from "@opencode/ai/effect"
import { OpenAIChat } from "@opencode/ai/protocols/openai-chat"
import { SessionModelRequest } from "@opencode/core/session/model-request"

const model = LanguageModel.make({ id: "vision", provider: "test", route: OpenAIChat.route })
const image = (name: string) => Message.media(Media.base64("AAAA", "image/png"), { filename: name })

test("count recovery keeps the newest matching images and preserves the original tool result", () => {
  const tool = Message.tool({
    id: "call_1",
    name: "read",
    result: {
      type: "content",
      value: [
        { type: "text", text: "read successfully" },
        { type: "file", name: "old.png", mime: "image/png", uri: "data:image/png;base64,AAAA" },
      ],
    },
  })
  const pdf = Message.user(Message.media(Media.base64("JVBERg==", "application/pdf")))
  const recent = Message.user([image("second.png"), image("third.png")])
  const request = ai.request({ model, messages: [tool, pdf, recent] })
  const next = SessionModelRequest.trimMedia(request, "media-limit", "Too many images, max 2")
  expect(next?.messages[0].content[0]).toMatchObject({
    type: "tool-result",
    id: "call_1",
    name: "read",
    result: { type: "content", value: [{ type: "text", text: "read successfully" }, { type: "text" }] },
  })
  expect(next?.messages.slice(1)).toEqual([pdf, recent])
  expect(request.messages[0].content[0]).toMatchObject({
    result: { value: [{ type: "text" }, { type: "file", uri: "data:image/png;base64,AAAA" }] },
  })
})

test("image bounding skips remote references before an oversized inline image", () => {
  const remote = Message.user(Message.media(Media.url("https://example.org/photo.png", { mediaType: "image/png" })))
  const tool = Message.tool({
    id: "call_remote",
    name: "read",
    result: { type: "content", value: [{ type: "file", mime: "image/png", uri: "https://example.org/tool.png" }] },
  })
  const large = Message.user(Message.media(Media.base64("A".repeat(26 * 1024 * 1024), "image/png")))
  const bounded = SessionModelRequest.boundImages([remote, tool, large])
  expect(bounded[0]).toBe(remote)
  expect(bounded[1]).toBe(tool)
  expect(bounded[2].content[0]).toMatchObject({ type: "text" })
})

test("payload recovery drops older inline bytes and stops once only remote references remain", () => {
  const remote = Message.user(Message.media(Media.url("https://example.org/photo.png", { mediaType: "image/png" })))
  const large = Message.user(Message.media(Media.bytes(new Uint8Array(1024), "application/pdf")))
  const recent = Message.user(image("latest.png"))
  const request = ai.request({ model, messages: [remote, large, recent] })
  const next = SessionModelRequest.trimMedia(request, "payload-too-large", "413")
  expect(next?.messages[0]).toEqual(remote)
  expect(next?.messages[1].content[0]).toMatchObject({ type: "text" })
  expect(next?.messages[2]).toEqual(recent)
  expect(SessionModelRequest.trimMedia(ai.request({ model, messages: [remote] }), "payload-too-large", "413")).toBeUndefined()
  expect(SessionModelRequest.trimMedia(request, "media-limit", "Too many videos")).toBeUndefined()
})
