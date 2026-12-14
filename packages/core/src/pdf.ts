export * as Pdf from "./pdf.js"

import { createCipheriv, createHash } from "node:crypto"

// ISO 32000 standard security handler padding for an empty open password.
const padding = Buffer.from("28bf4e5e4e758a4164004e56fffa01082e2e00b6d0683e802f0ca9fe6453697a", "hex")

/** Permissions-only encryption still allows opening the document. Leave unknown formats to the provider. */
export function needsPassword(bytes: Uint8Array) {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (buffer.indexOf("/Encrypt") < 0) return false
  const text = buffer.toString("latin1")
  const entry = lastValue(text, "Encrypt")
  const dictionary = entry instanceof Map ? entry : resolve(text, entry)
  if (!dictionary) return false
  const filter = dictionary.get("Filter")
  if (filter === "/Adobe.PubSec") return true
  if (filter !== "/Standard") return false
  const revision = dictionary.get("R")
  const owner = dictionary.get("O")
  const user = dictionary.get("U")
  if (typeof revision !== "number" || !Buffer.isBuffer(user) || !Buffer.isBuffer(owner)) return false
  if (revision === 5 || revision === 6)
    return user.length >= 48 && !emptyHash(user.subarray(32, 40), revision).equals(user.subarray(0, 32))
  if (![2, 3, 4].includes(revision) || owner.length !== 32 || user.length !== 32) return false
  const permissions = dictionary.get("P")
  const id = lastValue(text, "ID")
  if (typeof permissions !== "number" || !Array.isArray(id) || !Buffer.isBuffer(id[0])) return false
  const bits = dictionary.get("Length")
  const length = dictionary.get("V") === 4 ? 16 : revision === 2 || typeof bits !== "number" ? 5 : bits / 8
  if (!Number.isInteger(length) || length < 5 || length > 16) return false
  const flags = Buffer.alloc(4)
  flags.writeInt32LE(permissions | 0)
  const hash = createHash("md5").update(padding).update(owner).update(flags).update(id[0])
  if (revision === 4 && dictionary.get("EncryptMetadata") === false) hash.update(Buffer.alloc(4, 255))
  let key = hash.digest().subarray(0, length)
  if (revision === 2) return !rc4(key, padding).equals(user)
  for (let round = 0; round < 50; round++) key = createHash("md5").update(key).digest().subarray(0, length)
  let check = createHash("md5").update(padding).update(id[0]).digest()
  for (let round = 0; round < 20; round++) check = rc4(key.map((byte) => byte ^ round), check)
  return !check.equals(user.subarray(0, 16))
}

// ISO 32000-2, algorithm 2.B, specialized to an empty open password.
function emptyHash(salt: Buffer, revision: number) {
  let key = createHash("sha256").update(salt).digest()
  if (revision === 5) return key
  let last = 0
  for (let round = 0; round < 64 || last > round - 32; round++) {
    const cipher = createCipheriv("aes-128-cbc", key.subarray(0, 16), key.subarray(16, 32)).setAutoPadding(false)
    const block = Buffer.concat([cipher.update(Buffer.concat(Array.from({ length: 64 }, () => key))), cipher.final()])
    const sum = block.subarray(0, 16).reduce((total, byte) => total + byte, 0)
    key = createHash(["sha256", "sha384", "sha512"][sum % 3]).update(block).digest()
    last = block[block.length - 1]
  }
  return key.subarray(0, 32)
}

function rc4(key: Uint8Array, data: Uint8Array) {
  const state = Uint8Array.from({ length: 256 }, (_, index) => index)
  for (let i = 0, j = 0; i < 256; i++) {
    j = (j + state[i] + key[i % key.length]) & 255
    ;[state[i], state[j]] = [state[j], state[i]]
  }
  const result = Buffer.alloc(data.length)
  for (let index = 0, i = 0, j = 0; index < data.length; index++) {
    i = (i + 1) & 255
    j = (j + state[i]) & 255
    ;[state[i], state[j]] = [state[j], state[i]]
    result[index] = data[index] ^ state[(state[i] + state[j]) & 255]
  }
  return result
}

type Value = string | number | boolean | Buffer | Map<string, Value> | Value[] | { ref: number; generation: number } | undefined

function resolve(text: string, entry: Value) {
  if (typeof entry !== "object" || !("ref" in entry)) return
  const pattern = new RegExp(`(?<![0-9])${entry.ref}\\s+${entry.generation}\\s+obj\\b`, "g")
  let start = -1
  for (const match of text.matchAll(pattern)) start = match.index + match[0].length
  if (start < 0) return
  const value = parse(text, start)?.value
  return value instanceof Map ? value : undefined
}

function lastValue(text: string, name: string) {
  let start = -1
  for (const match of text.matchAll(new RegExp(`/${name}(?![A-Za-z0-9#])`, "g"))) start = match.index + match[0].length
  return start < 0 ? undefined : parse(text, start)?.value
}

function skip(text: string, start: number) {
  let at = start
  while (at < text.length) {
    if (/[\0\t\n\f\r ]/.test(text[at])) {
      at++
      continue
    }
    if (text[at] !== "%") break
    while (at < text.length && text[at] !== "\n" && text[at] !== "\r") at++
  }
  return at
}

function parse(text: string, start: number, depth = 0): { value: Value; end: number } | undefined {
  if (depth > 32) return
  const index = skip(text, start)
  if (text.startsWith("<<", index)) {
    const map = new Map<string, Value>()
    let at = skip(text, index + 2)
    while (at < text.length && !text.startsWith(">>", at)) {
      const key = parse(text, at, depth + 1)
      if (typeof key?.value !== "string" || !key.value.startsWith("/")) return
      const item = parse(text, key.end, depth + 1)
      if (!item) return
      map.set(key.value.slice(1), item.value)
      at = skip(text, item.end)
    }
    if (at < text.length) return { value: map, end: at + 2 }
    return
  }
  if (text[index] === "<") {
    const end = text.indexOf(">", index)
    if (end < 0) return
    const hex = text.slice(index + 1, end).replace(/\s/g, "")
    if (!/^[a-f0-9]*$/i.test(hex)) return
    return { value: Buffer.from(hex.length % 2 ? hex + "0" : hex, "hex"), end: end + 1 }
  }
  if (text[index] === "(") return literal(text, index)
  if (text[index] === "[") {
    const items: Value[] = []
    let at = skip(text, index + 1)
    while (at < text.length && text[at] !== "]") {
      const item = parse(text, at, depth + 1)
      if (!item) return
      items.push(item.value)
      at = skip(text, item.end)
    }
    if (at < text.length) return { value: items, end: at + 1 }
    return
  }
  const token = /^\/?[^\0\t\n\f\r ()<>[\]{}/%]+/.exec(text.slice(index, index + 256))?.[0]
  if (!token) return
  const end = index + token.length
  if (token.startsWith("/")) return { value: token, end }
  if (token === "true" || token === "false") return { value: token === "true", end }
  if (!/^[+-]?\d+$/.test(token)) return { value: undefined, end }
  const reference = /^\s+(\d+)\s+R\b/.exec(text.slice(end, end + 32))
  if (reference) return { value: { ref: Number(token), generation: Number(reference[1]) }, end: end + reference[0].length }
  return { value: Number(token), end }
}

function literal(text: string, start: number) {
  const bytes: number[] = []
  let depth = 1
  for (let at = start + 1; at < text.length; at++) {
    const char = text[at]
    if (char === ")" && --depth === 0) return { value: Buffer.from(bytes), end: at + 1 }
    if (char === "(") depth++
    if (char !== "\\") {
      bytes.push(char.charCodeAt(0))
      continue
    }
    const next = text[++at]
    if (next === undefined) return
    const octal = /^[0-7]{1,3}/.exec(text.slice(at, at + 3))
    if (octal) {
      bytes.push(Number.parseInt(octal[0], 8) & 255)
      at += octal[0].length - 1
      continue
    }
    if (next === "\r" && text[at + 1] === "\n") at++
    if (next === "\r" || next === "\n") continue
    const escaped = { n: 10, r: 13, t: 9, b: 8, f: 12 }[next]
    bytes.push(escaped ?? next.charCodeAt(0))
  }
}
