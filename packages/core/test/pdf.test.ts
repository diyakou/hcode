import { expect, test } from "bun:test"
import { Media, Message } from "@opencode/ai/effect"
import { Pdf } from "@opencode/core/pdf"
import { SessionModelRequest } from "@opencode/core/session/model-request"

// Revision 5 with a zero validation salt. SHA-256 of eight zero bytes is the empty-password check.
const empty = "af5570f5a1810b7af78caf4bc70a660f0df51e42baf91d4de5b2328de0e83dfc"
const document = (check: string) => Buffer.from(
  `%PDF-1.7\n3 0 obj<</Filter/Standard/R 5/O <${"00".repeat(48)}>/U <${check}${"00".repeat(16)}>>>endobj\ntrailer<</Encrypt 3 0 R>>\n%%EOF`,
)

test("distinguishes an open password from permissions-only encryption and unresolved references", () => {
  expect(Pdf.needsPassword(document(empty))).toBe(false)
  expect(Pdf.needsPassword(document("11".repeat(32)))).toBe(true)
  expect(Pdf.needsPassword(Buffer.from("%PDF-1.4\ntrailer<</Encrypt 9 0 R>>\n%%EOF"))).toBe(false)
  expect(Pdf.needsPassword(Buffer.from("%PDF-1.4\ntrailer<</Encrypt<</Filter/Adobe.PubSec>>>>\n%%EOF"))).toBe(true)
})

test("replaces protected inline PDFs in user and tool content before sending", () => {
  const locked = document("11".repeat(32))
  const readable = Message.media(Media.bytes(document(empty), "application/pdf"))
  const messages = [
    Message.user([Message.media(Media.base64(locked.toString("base64"), "application/pdf")), readable]),
    Message.tool({
      id: "pdf-call",
      name: "read",
      result: {
        type: "content",
        value: [{ type: "file", mime: "application/pdf", name: "locked.pdf", uri: `data:application/pdf;base64,${locked.toString("base64")}` }],
      },
    }),
  ]
  const result = SessionModelRequest.unsupportedParts(messages, { tools: true, input: ["text", "pdf"], output: ["text"] })
  const note = { type: "text" as const, text: expect.stringContaining("password protected") }
  expect(result[0].content).toEqual([note, readable])
  expect(result[1].content[0]).toMatchObject({ id: "pdf-call", result: { type: "content", value: [note] } })
  expect(messages[0].content[0].type).toBe("media")
})
