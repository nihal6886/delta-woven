import { createHash } from "node:crypto"
import type { H } from "./wire.js"

export type DwCode =
  | "E_BUSY" | "E_IO" | "E_UNCERTAIN" | "E_CACHE" | "E_CORRUPT"
  | "E_USAGE" | "E_FENCE" | "E_JSON" | "E_VERSION" | "E_DIGEST" | "E_SCHEMA"
  | "E_AUTH" | "E_ID" | "E_REV" | "E_PIN" | "E_DEP" | "E_STATE" | "E_PATH"
  | "E_SCOPE" | "E_EVIDENCE" | "E_CLAIM" | "E_BLIND" | "E_BUDGET" | "E_QUOTA" | "E_UNSUPPORTED"
  | "E_GATE"

const EXIT: Record<DwCode, number> = {
  E_BUSY: 5, E_IO: 5, E_UNCERTAIN: 5, E_CACHE: 5, E_CORRUPT: 5,
  E_USAGE: 2, E_FENCE: 2, E_JSON: 2, E_VERSION: 2, E_DIGEST: 2, E_SCHEMA: 2,
  E_AUTH: 3, E_ID: 3, E_REV: 3, E_PIN: 3, E_DEP: 3, E_STATE: 3, E_PATH: 3,
  E_SCOPE: 3, E_EVIDENCE: 3, E_CLAIM: 3, E_BLIND: 3, E_BUDGET: 3, E_QUOTA: 3, E_UNSUPPORTED: 3,
  E_GATE: 4,
}

export function exitFor(code: DwCode): number {
  return EXIT[code]
}

export class DwError extends Error {
  code: DwCode
  exit: number
  line: number | null
  offset: number | null
  rev: number | null
  receipt?: unknown
  state?: unknown
  constructor(code: DwCode, message: string, extra?: { line?: number | null, offset?: number | null, rev?: number | null }) {
    super(message)
    this.name = "DwError"
    this.code = code
    this.exit = EXIT[code]
    this.line = extra?.line ?? null
    this.offset = extra?.offset ?? null
    this.rev = extra?.rev ?? null
  }
}

export function fail(code: DwCode, message: string, extra?: { line?: number | null, offset?: number | null, rev?: number | null }): never {
  throw new DwError(code, message, extra)
}

export function sha(bytes: Uint8Array): H {
  return createHash("sha256").update(bytes).digest("hex")
}

function hasUnpairedSurrogate(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c >= 0xd800 && c <= 0xdbff) {
      const n = i + 1 < s.length ? s.charCodeAt(i + 1) : 0
      if (!(n >= 0xdc00 && n <= 0xdfff)) return true
      i++
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return true
    }
  }
  return false
}

export function canonical(x: unknown): string {
  if (x === null) return "null"
  if (typeof x === "boolean") return x ? "true" : "false"
  if (typeof x === "number") {
    if (!Number.isSafeInteger(x) || x < 0) fail("E_JSON", "non-canonical number")
    return JSON.stringify(x)
  }
  if (typeof x === "string") {
    if (hasUnpairedSurrogate(x)) fail("E_JSON", "unpaired surrogate")
    return JSON.stringify(x)
  }
  if (Array.isArray(x)) {
    const parts: string[] = []
    for (let i = 0; i < x.length; i++) {
      if (!(i in x)) fail("E_JSON", "sparse array")
      parts.push(canonical(x[i]))
    }
    return "[" + parts.join(",") + "]"
  }
  if (typeof x === "object") {
    const keys = Object.keys(x as Record<string, unknown>).sort()
    const parts: string[] = []
    for (const k of keys) {
      if (k.includes("\r")) fail("E_JSON", "CR in key")
      if (hasUnpairedSurrogate(k)) fail("E_JSON", "unpaired surrogate in key")
      const v = (x as Record<string, unknown>)[k]
      if (v === undefined) fail("E_JSON", "undefined value")
      parts.push(JSON.stringify(k) + ":" + canonical(v))
    }
    return "{" + parts.join(",") + "}"
  }
  return fail("E_JSON", "unserializable value")
}

export function hash(x: unknown): H {
  return sha(new TextEncoder().encode(canonical(x)))
}

export function decodeUtf8(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    return null
  }
}

export function normalizeText(bytes: Uint8Array): string {
  const d = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
  let s: string
  try {
    s = d.decode(bytes)
  } catch {
    return fail("E_JSON", "invalid utf-8")
  }
  if (s.startsWith("\uFEFF")) s = s.slice(1)
  return s.replace(/\r\n/g, "\n").replace(/\r/g, "\n")
}

export function textLines(text: string): string[] {
  if (text === "") return []
  const parts = text.split("\n")
  if (text.endsWith("\n")) parts.pop()
  return parts
}

const MAX_BYTES = 8388608
const MAX_DEPTH = 64
const FORBIDDEN_KEYS = new Set(["__proto__", "prototype", "constructor"])

export function parseStrict(bytes: Uint8Array): unknown {
  if (bytes.length > MAX_BYTES) fail("E_JSON", "record too large")
  let text: string
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    return fail("E_JSON", "invalid utf-8")
  }
  if (text.startsWith("\uFEFF")) fail("E_JSON", "bom")
  let pos = 0
  const len = text.length
  function err(msg: string): never {
    return fail("E_JSON", msg)
  }
  function skipWs(): void {
    while (pos < len) {
      const c = text.charCodeAt(pos)
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) pos++
      else break
    }
  }
  function parseString(): string {
    // text[pos] === '"'
    pos++
    let out = ""
    while (pos < len) {
      const c = text[pos] as string
      const code = text.charCodeAt(pos)
      if (c === '"') {
        pos++
        return out
      }
      if (code < 0x20) err("control in string")
      if (c === "\\") {
        const e = text[pos + 1]
        if (e === '"') { out += '"'; pos += 2 }
        else if (e === "\\") { out += "\\"; pos += 2 }
        else if (e === "/") { out += "/"; pos += 2 }
        else if (e === "b") { out += "\b"; pos += 2 }
        else if (e === "f") { out += "\f"; pos += 2 }
        else if (e === "n") { out += "\n"; pos += 2 }
        else if (e === "r") { out += "\r"; pos += 2 }
        else if (e === "t") { out += "\t"; pos += 2 }
        else if (e === "u") {
          const hex = text.slice(pos + 2, pos + 6)
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) err("bad unicode escape")
          const u = parseInt(hex, 16)
          pos += 6
          if (u >= 0xd800 && u <= 0xdbff) {
            if (text[pos] === "\\" && text[pos + 1] === "u") {
              const hex2 = text.slice(pos + 2, pos + 6)
              if (!/^[0-9a-fA-F]{4}$/.test(hex2)) err("bad unicode escape")
              const u2 = parseInt(hex2, 16)
              if (!(u2 >= 0xdc00 && u2 <= 0xdfff)) err("unpaired surrogate")
              out += String.fromCharCode(u, u2)
              pos += 6
            } else {
              err("unpaired surrogate")
            }
          } else if (u >= 0xdc00 && u <= 0xdfff) {
            err("unpaired surrogate")
          } else {
            out += String.fromCharCode(u)
          }
        } else {
          err("bad escape")
        }
        continue
      }
      out += c
      pos++
    }
    return err("unterminated string")
  }
  function normalizeValue(s: string): string {
    return s.replace(/\r\n/g, "\n").replace(/\r/g, "\n")
  }
  function parseValue(depth: number): unknown {
    if (depth > MAX_DEPTH) err("depth")
    skipWs()
    if (pos >= len) err("unexpected end")
    const c = text[pos] as string
    if (c === "{") {
      pos++
      const obj: Record<string, unknown> = Object.create(null) as Record<string, unknown>
      const seen = new Set<string>()
      skipWs()
      if (text[pos] === "}") { pos++; return obj }
      for (;;) {
        skipWs()
        if (text[pos] !== '"') err("expected key")
        const rawKey = parseString()
        if (rawKey.includes("\r")) err("CR in key")
        const key = rawKey
        if (FORBIDDEN_KEYS.has(key)) err("forbidden key")
        if (seen.has(key)) err("duplicate key")
        seen.add(key)
        skipWs()
        if (text[pos] !== ":") err("expected colon")
        pos++
        const val = parseValue(depth + 1)
        obj[key] = val
        skipWs()
        if (text[pos] === ",") { pos++; continue }
        if (text[pos] === "}") { pos++; break }
        err("expected comma or brace")
      }
      return obj
    }
    if (c === "[") {
      pos++
      const arr: unknown[] = []
      skipWs()
      if (text[pos] === "]") { pos++; return arr }
      for (;;) {
        arr.push(parseValue(depth + 1))
        skipWs()
        if (text[pos] === ",") { pos++; continue }
        if (text[pos] === "]") { pos++; break }
        err("expected comma or bracket")
      }
      return arr
    }
    if (c === '"') {
      return normalizeValue(parseString())
    }
    if (c === "t") {
      if (text.startsWith("true", pos)) { pos += 4; return true }
      err("bad literal")
    }
    if (c === "f") {
      if (text.startsWith("false", pos)) { pos += 5; return false }
      err("bad literal")
    }
    if (c === "n") {
      if (text.startsWith("null", pos)) { pos += 4; return null }
      err("bad literal")
    }
    if (c === "-" || (c >= "0" && c <= "9")) {
      const start = pos
      if (text[pos] === "-") err("negative")
      if (text[pos] === "0") {
        pos++
      } else {
        while (pos < len && (text[pos] as string) >= "0" && (text[pos] as string) <= "9") pos++
      }
      const ch = text[pos]
      if (ch === "." || ch === "e" || ch === "E") err("float")
      const raw = text.slice(start, pos)
      if (!/^(0|[1-9][0-9]*)$/.test(raw)) err("bad number")
      const n = Number(raw)
      if (!Number.isSafeInteger(n)) err("unsafe integer")
      return n
    }
    return err("unexpected token")
  }
  skipWs()
  const value = parseValue(0)
  skipWs()
  if (pos !== len) err("trailing tokens")
  return value
}
