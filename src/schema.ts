import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { DwError, fail } from "./canonical.js"

type SchemaObj = Record<string, unknown>

let bundleCache: SchemaObj | null = null
let defsCache: Record<string, SchemaObj> | null = null

const SUPPORTED = new Set([
  "$schema", "$id", "$ref", "$defs", "type", "pattern", "minLength",
  "minimum", "maximum", "const", "oneOf", "properties", "required",
  "additionalProperties", "items",
])

function loadBundle(): { bundle: SchemaObj, defs: Record<string, SchemaObj> } {
  if (bundleCache && defsCache) return { bundle: bundleCache, defs: defsCache }
  // Fail unsupported schema keywords at startup: walk every def schema object.
  const here = dirname(fileURLToPath(import.meta.url))
  const raw = readFileSync(join(here, "..", "schemas", "wire.v1.json"), "utf8")
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return fail("E_IO", "schema unreadable")
  }
  const bundle = parsed as SchemaObj
  const defs = bundle["$defs"] as Record<string, SchemaObj>
  if (defs === null || typeof defs !== "object") fail("E_IO", "schema unreadable")
  const visit = (s: unknown): void => {
    if (Array.isArray(s)) { for (const v of s) visit(v); return }
    if (s !== null && typeof s === "object") {
      for (const [k, v] of Object.entries(s as Record<string, unknown>)) {
        if (k === "properties") {
          for (const sub of Object.values(v as Record<string, unknown>)) visit(sub)
        } else if (k === "$defs") {
          for (const sub of Object.values(v as Record<string, unknown>)) visit(sub)
        } else {
          if (!SUPPORTED.has(k)) fail("E_UNSUPPORTED", "unsupported schema keyword " + k)
          visit(v)
        }
      }
    }
  }
  visit(bundle)
  bundleCache = bundle
  defsCache = defs
  return { bundle, defs }
}

const EXPECTED_SCHEMA: Record<string, string> = {
  Delta: "dw/1",
  State: "dw/1",
  Packet: "packet/1",
  CIR: "cir/1",
}
const ALLOWED_SCHEMA_VALUES = new Set(["dw/1", "packet/1", "cir/1"])

function versionScan(value: unknown, name: string): void {
  const expected = EXPECTED_SCHEMA[name]
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const rec = value as Record<string, unknown>
    if (Object.prototype.hasOwnProperty.call(rec, "schema")) {
      const sv = rec["schema"]
      if (typeof sv !== "string" || !ALLOWED_SCHEMA_VALUES.has(sv)) fail("E_VERSION", "unknown wire version")
      if (expected && sv !== expected) fail("E_VERSION", "wire version mismatch")
    }
  }
  if (Array.isArray(value)) {
    for (const v of value) versionScan(v, "")
    return
  }
  if (value !== null && typeof value === "object") {
    for (const v of Object.values(value as Record<string, unknown>)) versionScan(v, "")
  }
}

function resolveRef(ref: string, defs: Record<string, SchemaObj>): SchemaObj {
  const prefix = "#/$defs/"
  if (!ref.startsWith(prefix)) fail("E_UNSUPPORTED", "unsupported ref")
  const name = ref.slice(prefix.length)
  const def = defs[name]
  if (!def) fail("E_UNSUPPORTED", "unknown ref")
  return def
}

function patternTester(pattern: string): RegExp {
  return new RegExp("^(?:" + pattern + ")$")
}

function isDigestRefName(ref: string): boolean {
  return ref === "#/$defs/H" || ref === "#/$defs/GitId"
}

function preflight(schema: SchemaObj, value: unknown, defs: Record<string, SchemaObj>): void {
  const ref = schema["$ref"]
  if (typeof ref === "string") {
    if (isDigestRefName(ref)) {
      const def = resolveRef(ref, defs)
      const pat = def["pattern"] as string
      if (typeof value !== "string" || !patternTester(pat).test(value)) {
        fail("E_DIGEST", "malformed digest")
      }
      return
    }
    preflight(resolveRef(ref, defs), value, defs)
    return
  }
  const oneOf = schema["oneOf"]
  if (Array.isArray(oneOf)) {
    // Discriminated by op const if present
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      const opv = (value as Record<string, unknown>)["op"]
      if (typeof opv === "string") {
        for (const branch of oneOf) {
          const b = branch as SchemaObj
          const props = b["properties"] as Record<string, SchemaObj> | undefined
          const opSchema = props?.["op"]
          if (opSchema && opSchema["const"] === opv) {
            preflight(b, value, defs)
            return
          }
        }
      }
    }
    if (value === null) return
    if (typeof value === "string") {
      for (const branch of oneOf) {
        const b = branch as SchemaObj
        const r = b["$ref"]
        if (typeof r === "string" && isDigestRefName(r)) {
          const def = resolveRef(r, defs)
          const pat = def["pattern"] as string
          if (!patternTester(pat).test(value)) fail("E_DIGEST", "malformed digest")
          return
        }
      }
    }
    return
  }
  if (schema["type"] === "object" && schema["properties"] !== null && typeof schema["properties"] === "object") {
    const props = schema["properties"] as Record<string, SchemaObj>
    const required = Array.isArray(schema["required"]) ? (schema["required"] as string[]) : []
    const rec = (value !== null && typeof value === "object" && !Array.isArray(value))
      ? (value as Record<string, unknown>) : null
    for (const [prop, sub] of Object.entries(props)) {
      const present = rec !== null && Object.prototype.hasOwnProperty.call(rec, prop)
      if (!present) {
        if (required.includes(prop) && isMandatoryDigest(sub)) fail("E_DIGEST", "missing digest")
        continue
      }
      if (!rec) continue
      const v = rec[prop]
      // Direct digest arrays
      if (sub["type"] === "array") {
        const items = sub["items"] as SchemaObj | undefined
        if (items && typeof items["$ref"] === "string" && isDigestRefName(items["$ref"])) {
          if (Array.isArray(v)) {
            for (const el of v) preflight(items, el, defs)
          }
        } else if (items) {
          if (Array.isArray(v)) for (const el of v) preflight(items, el, defs)
        }
        continue
      }
      preflight(sub, v, defs)
    }
  }
}

function isMandatoryDigest(sub: SchemaObj): boolean {
  const r = sub["$ref"]
  if (typeof r === "string" && isDigestRefName(r)) return true
  const oneOf = sub["oneOf"]
  if (Array.isArray(oneOf)) {
    return oneOf.some((b) => {
      const bb = b as SchemaObj
      return typeof bb["$ref"] === "string" && isDigestRefName(bb["$ref"])
    })
  }
  return false
}

function validateAgainst(schema: SchemaObj, value: unknown, defs: Record<string, SchemaObj>, path: string): void {
  const ref = schema["$ref"]
  if (typeof ref === "string") {
    validateAgainst(resolveRef(ref, defs), value, defs, path)
    return
  }
  if (Object.prototype.hasOwnProperty.call(schema, "const")) {
    if (!Object.is(schema["const"], value)) fail("E_SCHEMA", "const mismatch at " + path)
    return
  }
  const oneOf = schema["oneOf"]
  if (Array.isArray(oneOf)) {
    let matches = 0
    let firstErr: DwError | null = null
    for (const branch of oneOf) {
      try {
        validateAgainst(branch as SchemaObj, value, defs, path)
        matches++
      } catch (e) {
        if (firstErr === null && e instanceof DwError) firstErr = e
        else if (!(e instanceof DwError)) throw e
      }
    }
    if (matches !== 1) fail("E_SCHEMA", "oneOf mismatch at " + path)
    return
  }
  const t = schema["type"] as string | undefined
  if (t === "string") {
    if (typeof value !== "string") fail("E_SCHEMA", "expected string at " + path)
    const min = schema["minLength"]
    if (typeof min === "number" && [...(value as string)].length < min) fail("E_SCHEMA", "short string at " + path)
    const pat = schema["pattern"]
    if (typeof pat === "string" && !patternTester(pat).test(value as string)) {
      fail("E_SCHEMA", "pattern mismatch at " + path)
    }
    return
  }
  if (t === "integer") {
    if (typeof value !== "number" || !Number.isSafeInteger(value)) fail("E_SCHEMA", "expected integer at " + path)
    const mn = schema["minimum"]
    const mx = schema["maximum"]
    if (typeof mn === "number" && (value as number) < mn) fail("E_SCHEMA", "below minimum at " + path)
    if (typeof mx === "number" && (value as number) > mx) fail("E_SCHEMA", "above maximum at " + path)
    return
  }
  if (t === "boolean") {
    if (typeof value !== "boolean") fail("E_SCHEMA", "expected boolean at " + path)
    return
  }
  if (t === "array") {
    if (!Array.isArray(value)) fail("E_SCHEMA", "expected array at " + path)
    const items = schema["items"] as SchemaObj | undefined
    if (items) {
      for (let i = 0; i < value.length; i++) validateAgainst(items, value[i], defs, path + "[" + i + "]")
    }
    return
  }
  if (t === "object") {
    if (value === null || typeof value !== "object" || Array.isArray(value)) fail("E_SCHEMA", "expected object at " + path)
    const rec = value as Record<string, unknown>
    const props = schema["properties"] as Record<string, SchemaObj> | undefined
    const required = Array.isArray(schema["required"]) ? (schema["required"] as string[]) : []
    for (const r of required) {
      if (!Object.prototype.hasOwnProperty.call(rec, r)) fail("E_SCHEMA", "missing " + r + " at " + path)
    }
    if (props) {
      if (schema["additionalProperties"] === false) {
        for (const k of Object.keys(rec)) {
          if (!Object.prototype.hasOwnProperty.call(props, k)) fail("E_SCHEMA", "extra " + k + " at " + path)
        }
      }
      for (const [k, sub] of Object.entries(props)) {
        if (Object.prototype.hasOwnProperty.call(rec, k)) validateAgainst(sub, rec[k], defs, path + "." + k)
      }
    }
    return
  }
  if (t === undefined && Object.keys(schema).length === 0) return
  fail("E_SCHEMA", "unsupported schema at " + path)
}

export function assertWire(name: string, x: unknown): void {
  const { defs } = loadBundle()
  versionScan(x, name)
  const def = defs[name]
  if (!def) fail("E_SCHEMA", "unknown definition " + name)
  preflight(def, x, defs)
  validateAgainst(def, x, defs, name)
}
