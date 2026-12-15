#!/usr/bin/env node
import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import type { H, Id, N, Role } from "./wire.js"

// Standalone read-only pilot summary renderer for the Sample schema below.
//
// Input is an array of samples, or an object with a single `samples` array.
//
// Semantics:
// - Duplicate sample ids and duplicate (pair, arm) samples are rejected.
// - Arm totals sum every sample in the arm, for every numeric Sample field.
//   A total is null when the arm is empty or any sample in the arm has that
//   field null (unavailable usage is never silently treated as 0).
// - A pair is complete only when it has exactly one A and one B sample.
//   Pair differences (B - A) are computed only for complete pairs; an
//   incomplete pair reports null for every field.
// - Diff totals and means aggregate complete pairs only. They are null when
//   there is no complete pair, or when any complete pair's difference for
//   that field is null. Nulls therefore propagate per field, never as 0.
// - The input is never mutated and nothing is written to disk.

export type Sample = {
  id: Id, pair: N, arm: "A" | "B", role: Role, grant: Id, model: Id, version: Id,
  base: H, contract: H, packet: H, unit: Id | null, usage: N | null,
  input: N | null, output: N | null, cached: N | null, bytes: N, mandatory: N, recalled: N,
  irrelevant_bytes: N, expanded: N, omitted: N, compacted: N | null, restarts: N,
  blocked_ms: N, wall_ms: N, handoff_ms: N, local_ms: N, calls: N, kernel_calls: N,
  spend_micros: N, regressions: N, violations: N, duplicated: N, resumed: N,
  simulated: boolean, result: "completed" | "failed" | "paused" | "cancelled", judge: H | null
}

export type SampleNumericField =
  | "usage" | "input" | "output" | "cached" | "bytes" | "mandatory" | "recalled"
  | "irrelevant_bytes" | "expanded" | "omitted" | "compacted" | "restarts"
  | "blocked_ms" | "wall_ms" | "handoff_ms" | "local_ms" | "calls" | "kernel_calls"
  | "spend_micros" | "regressions" | "violations" | "duplicated" | "resumed"

// Numeric Sample fields in declaration order (`pair` is an identifier, not a metric).
export const SAMPLE_NUMERIC_FIELDS = [
  "usage", "input", "output", "cached", "bytes", "mandatory", "recalled",
  "irrelevant_bytes", "expanded", "omitted", "compacted", "restarts",
  "blocked_ms", "wall_ms", "handoff_ms", "local_ms", "calls", "kernel_calls",
  "spend_micros", "regressions", "violations", "duplicated", "resumed",
] as const satisfies readonly SampleNumericField[]

export type PilotArm = Sample["arm"]
export type PilotMetricValue = number | null
export type PilotTotals = Record<SampleNumericField, PilotMetricValue>
export type PilotArmSummary = { count: number, totals: PilotTotals }
export type PilotPairDiff = { pair: N, complete: boolean, diff: PilotTotals }
export type PilotSummary = {
  samples: number
  pairs: number
  complete_pairs: number
  incomplete_pairs: number
  metrics: string[]
  arms: Record<PilotArm, PilotArmSummary>
  pair_diffs: PilotPairDiff[]
  diff_totals: PilotTotals
  diff_means: PilotTotals
}

export class PilotError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = "PilotError"
    this.code = code
  }
}

function fail(code: string, message: string): never {
  throw new PilotError(code, message)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function normalizeZero(value: number): number {
  return value === 0 ? 0 : value
}

// Sums half-open [start, end) pause intervals in UTC seconds. Zero-length
// intervals add nothing and never overlap; touching intervals are allowed.
export function pauseSeconds(input: unknown): number {
  try {
    if (!Array.isArray(input)) fail("E_INPUT", "pause input must be an array")
    const length = input.length
    if (Object.keys(input).length !== length) {
      fail("E_INPUT", "pause input must be a dense array")
    }
    const intervals: { start: number, end: number }[] = []
    for (let i = 0; i < length; i++) {
      if (!Object.prototype.hasOwnProperty.call(input, i)) {
        fail("E_INPUT", "pause input must be a dense array")
      }
      const entry: unknown = input[i]
      if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
        fail("E_INPUT", `pause interval at index ${i} must be an object`)
      }
      const record = entry as Record<string, unknown>
      const keys = Object.keys(record)
      if (keys.length !== 2 || !keys.includes("start") || !keys.includes("end")) {
        fail("E_INPUT", `pause interval at index ${i} must have exactly start and end`)
      }
      const start: unknown = record["start"]
      const end: unknown = record["end"]
      if (typeof start !== "number" || !Number.isSafeInteger(start)) {
        fail("E_INPUT", `pause interval at index ${i} start must be a signed safe integer`)
      }
      if (typeof end !== "number" || !Number.isSafeInteger(end)) {
        fail("E_INPUT", `pause interval at index ${i} end must be a signed safe integer`)
      }
      if (end < start) {
        fail("E_INPUT", `pause interval at index ${i} end must not be before start`)
      }
      intervals.push({ start, end })
    }
    intervals.sort((a, b) => {
      if (a.start !== b.start) return a.start < b.start ? -1 : 1
      if (a.end !== b.end) return a.end < b.end ? -1 : 1
      return 0
    })
    let total = 0n
    let previousEnd: number | null = null
    for (const interval of intervals) {
      if (interval.start === interval.end) continue
      if (previousEnd !== null && interval.start < previousEnd) {
        fail("E_INPUT", "pause intervals overlap")
      }
      total += BigInt(interval.end) - BigInt(interval.start)
      if (total > 9007199254740991n) {
        fail("E_INPUT", "pause total must be a safe integer")
      }
      previousEnd = interval.end
    }
    return Number(total)
  } catch (e) {
    if (e instanceof PilotError) throw e
    fail("E_INPUT", "pause input is malformed")
  }
}

const SAMPLE_FIELDS = new Set([
  "id", "pair", "arm", "role", "grant", "model", "version",
  "base", "contract", "packet", "unit", "usage",
  "input", "output", "cached", "bytes", "mandatory", "recalled",
  "irrelevant_bytes", "expanded", "omitted", "compacted", "restarts",
  "blocked_ms", "wall_ms", "handoff_ms", "local_ms", "calls", "kernel_calls",
  "spend_micros", "regressions", "violations", "duplicated", "resumed",
  "simulated", "result", "judge",
])
const ROLES = new Set(["architect", "builder", "qa"])
const RESULTS = new Set(["completed", "failed", "paused", "cancelled"])

function requireString(value: unknown, field: string, where: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    fail("E_INPUT", `${where} ${field} must be a non-empty string`)
  }
  return value as string
}

function requireNullableString(value: unknown, field: string, where: string): string | null {
  if (value === null) return null
  return requireString(value, field, where)
}

function requireN(value: unknown, field: string, where: string): N {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    fail("E_INPUT", `${where} ${field} must be a non-negative safe integer`)
  }
  return value as N
}

function requireNullableN(value: unknown, field: string, where: string): N | null {
  if (value === null) return null
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    fail("E_INPUT", `${where} ${field} must be a non-negative safe integer or null`)
  }
  return value as N
}

function parseSample(entry: Record<string, unknown>, where: string): Sample {
  for (const key of Object.keys(entry)) {
    if (!SAMPLE_FIELDS.has(key)) fail("E_INPUT", `${where} has unknown field "${key}"`)
  }
  for (const field of SAMPLE_FIELDS) {
    if (!(field in entry)) fail("E_INPUT", `${where} is missing field "${field}"`)
  }
  const id = requireString(entry["id"], "id", where)
  const armValue = entry["arm"]
  if (armValue !== "A" && armValue !== "B") {
    fail("E_INPUT", `${where} arm must be "A" or "B"`)
  }
  const roleValue = entry["role"]
  if (typeof roleValue !== "string" || !ROLES.has(roleValue)) {
    fail("E_INPUT", `${where} role must be "architect", "builder", or "qa"`)
  }
  const resultValue = entry["result"]
  if (typeof resultValue !== "string" || !RESULTS.has(resultValue)) {
    fail("E_INPUT", `${where} result must be "completed", "failed", "paused", or "cancelled"`)
  }
  const simulatedValue = entry["simulated"]
  if (typeof simulatedValue !== "boolean") {
    fail("E_INPUT", `${where} simulated must be a boolean`)
  }
  return {
    id: id as Id,
    pair: requireN(entry["pair"], "pair", where),
    arm: armValue,
    role: roleValue as Role,
    grant: requireString(entry["grant"], "grant", where) as Id,
    model: requireString(entry["model"], "model", where) as Id,
    version: requireString(entry["version"], "version", where) as Id,
    base: requireString(entry["base"], "base", where) as H,
    contract: requireString(entry["contract"], "contract", where) as H,
    packet: requireString(entry["packet"], "packet", where) as H,
    unit: requireNullableString(entry["unit"], "unit", where) as Id | null,
    usage: requireNullableN(entry["usage"], "usage", where),
    input: requireNullableN(entry["input"], "input", where),
    output: requireNullableN(entry["output"], "output", where),
    cached: requireNullableN(entry["cached"], "cached", where),
    bytes: requireN(entry["bytes"], "bytes", where),
    mandatory: requireN(entry["mandatory"], "mandatory", where),
    recalled: requireN(entry["recalled"], "recalled", where),
    irrelevant_bytes: requireN(entry["irrelevant_bytes"], "irrelevant_bytes", where),
    expanded: requireN(entry["expanded"], "expanded", where),
    omitted: requireN(entry["omitted"], "omitted", where),
    compacted: requireNullableN(entry["compacted"], "compacted", where),
    restarts: requireN(entry["restarts"], "restarts", where),
    blocked_ms: requireN(entry["blocked_ms"], "blocked_ms", where),
    wall_ms: requireN(entry["wall_ms"], "wall_ms", where),
    handoff_ms: requireN(entry["handoff_ms"], "handoff_ms", where),
    local_ms: requireN(entry["local_ms"], "local_ms", where),
    calls: requireN(entry["calls"], "calls", where),
    kernel_calls: requireN(entry["kernel_calls"], "kernel_calls", where),
    spend_micros: requireN(entry["spend_micros"], "spend_micros", where),
    regressions: requireN(entry["regressions"], "regressions", where),
    violations: requireN(entry["violations"], "violations", where),
    duplicated: requireN(entry["duplicated"], "duplicated", where),
    resumed: requireN(entry["resumed"], "resumed", where),
    simulated: simulatedValue,
    result: resultValue as Sample["result"],
    judge: requireNullableString(entry["judge"], "judge", where) as H | null,
  }
}

function parseSamples(input: unknown): Sample[] {
  let raw: unknown[]
  if (Array.isArray(input)) {
    raw = input
  } else if (isRecord(input)) {
    const keys = Object.keys(input)
    if (keys.length !== 1 || keys[0] !== "samples") {
      fail("E_INPUT", "input object must contain only a samples array")
    }
    if (!Array.isArray(input["samples"])) fail("E_INPUT", "samples must be an array")
    raw = input["samples"] as unknown[]
  } else {
    fail("E_INPUT", "input must be an array of samples or an object with a samples array")
  }

  const samples: Sample[] = []
  const seenIds = new Set<string>()
  const seenPairArms = new Set<string>()
  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i]
    const where = `sample at index ${i}`
    if (!isRecord(entry)) fail("E_INPUT", `${where} must be an object`)
    const sample = parseSample(entry, where)
    if (seenIds.has(sample.id)) fail("E_DUPLICATE", `duplicate sample id "${sample.id}"`)
    const pairArm = sample.pair + "\u0000" + sample.arm
    if (seenPairArms.has(pairArm)) {
      fail("E_DUPLICATE", `duplicate pair/arm "${sample.pair}/${sample.arm}" for sample "${sample.id}"`)
    }
    seenIds.add(sample.id)
    seenPairArms.add(pairArm)
    samples.push(sample)
  }
  return samples
}

function armTotals(
  samples: Sample[],
  arm: PilotArm,
): PilotArmSummary {
  const inArm = samples.filter((s) => s.arm === arm)
  const totals = Object.fromEntries(SAMPLE_NUMERIC_FIELDS.map((field): [string, PilotMetricValue] => {
    if (inArm.length === 0) return [field, null]
    let total = 0
    for (const sample of inArm) {
      const value = sample[field]
      if (typeof value !== "number") return [field, null]
      total += value
      if (!Number.isSafeInteger(total)) fail("E_INPUT", `arm ${arm} total for field "${field}" overflowed`)
    }
    return [field, normalizeZero(total)]
  })) as PilotTotals
  return { count: inArm.length, totals }
}

export function summarizePilot(input: unknown): PilotSummary {
  const samples = parseSamples(input)
  const metrics: string[] = [...SAMPLE_NUMERIC_FIELDS]

  const byPair = new Map<number, { A: Sample | null, B: Sample | null }>()
  for (const sample of samples) {
    let group = byPair.get(sample.pair)
    if (!group) {
      group = { A: null, B: null }
      byPair.set(sample.pair, group)
    }
    group[sample.arm] = sample
  }
  const pairIds = [...byPair.keys()].sort((a, b) => a - b)

  const pairDiffs: PilotPairDiff[] = pairIds.map((pair) => {
    const group = byPair.get(pair) as { A: Sample | null, B: Sample | null }
    const complete = group.A !== null && group.B !== null
    const diff = Object.fromEntries(SAMPLE_NUMERIC_FIELDS.map((field): [string, PilotMetricValue] => {
      if (!complete) return [field, null]
      const a = (group.A as Sample)[field]
      const b = (group.B as Sample)[field]
      if (typeof a !== "number" || typeof b !== "number") return [field, null]
      return [field, normalizeZero(b - a)]
    })) as PilotTotals
    return { pair, complete, diff }
  })

  const completePairs = pairDiffs.filter((p) => p.complete)
  const diffTotalsEntries: [string, PilotMetricValue][] = []
  const diffMeansEntries: [string, PilotMetricValue][] = []
  for (const field of SAMPLE_NUMERIC_FIELDS) {
    if (completePairs.length === 0) {
      diffTotalsEntries.push([field, null])
      diffMeansEntries.push([field, null])
      continue
    }
    let total = 0
    let poisoned = false
    for (const entry of completePairs) {
      const value = entry.diff[field]
      if (typeof value !== "number") {
        poisoned = true
        break
      }
      total += value
      if (!Number.isSafeInteger(total)) fail("E_INPUT", `diff total for field "${field}" overflowed`)
    }
    if (poisoned) {
      diffTotalsEntries.push([field, null])
      diffMeansEntries.push([field, null])
    } else {
      diffTotalsEntries.push([field, normalizeZero(total)])
      diffMeansEntries.push([field, normalizeZero(total / completePairs.length)])
    }
  }

  return {
    samples: samples.length,
    pairs: pairIds.length,
    complete_pairs: completePairs.length,
    incomplete_pairs: pairIds.length - completePairs.length,
    metrics,
    arms: {
      A: armTotals(samples, "A"),
      B: armTotals(samples, "B"),
    },
    pair_diffs: pairDiffs,
    diff_totals: Object.fromEntries(diffTotalsEntries) as PilotTotals,
    diff_means: Object.fromEntries(diffMeansEntries) as PilotTotals,
  }
}

function formatValue(value: number | null | undefined): string {
  if (value === null || value === undefined) return "null"
  return String(normalizeZero(value))
}

function metricFragments(
  metrics: string[],
  values: Record<string, PilotMetricValue>,
  suffix: string,
): string[] {
  return metrics.map((metric) => `${metric}${suffix}=${formatValue(values[metric])}`)
}

export function renderSummary(summary: PilotSummary): string {
  const lines: string[] = [
    "pilot" +
      ` samples=${summary.samples}` +
      ` pairs=${summary.pairs}` +
      ` complete_pairs=${summary.complete_pairs}` +
      ` incomplete_pairs=${summary.incomplete_pairs}` +
      ` arm_a=${summary.arms.A.count}` +
      ` arm_b=${summary.arms.B.count}`,
  ]
  for (const arm of ["A", "B"] as PilotArm[]) {
    const parts = [`arm ${arm}`, `count=${summary.arms[arm].count}`]
    parts.push(...metricFragments(summary.metrics, summary.arms[arm].totals, ""))
    lines.push(parts.join(" "))
  }
  for (const entry of summary.pair_diffs) {
    const parts = [`pair ${entry.pair}`, `complete=${entry.complete ? "true" : "false"}`]
    parts.push(...metricFragments(summary.metrics, entry.diff, "_diff"))
    lines.push(parts.join(" "))
  }
  const totalParts = ["diff_total", ...metricFragments(summary.metrics, summary.diff_totals, "")]
  lines.push(totalParts.join(" "))
  const meanParts = ["diff_mean", ...metricFragments(summary.metrics, summary.diff_means, "")]
  lines.push(meanParts.join(" "))
  return lines.join("\n") + "\n"
}

export function renderPilotSummary(input: unknown): string {
  return renderSummary(summarizePilot(input))
}

function parseInputText(text: string): unknown {
  let parsed: unknown
  try {
    parsed = JSON.parse(text) as unknown
  } catch {
    return fail("E_JSON", "invalid JSON input")
  }
  return parsed
}

async function readStdin(): Promise<string> {
  process.stdin.setEncoding("utf8")
  let text = ""
  for await (const chunk of process.stdin) {
    text += chunk as string
  }
  return text
}

const USAGE = "usage: pilot [samples.json | -]"

export async function main(argv: string[]): Promise<number> {
  try {
    if (argv.length > 1) fail("E_USAGE", USAGE)
    const arg = argv[0]
    if (arg !== undefined && arg.startsWith("-") && arg !== "-") {
      if (arg === "-h" || arg === "--help") {
        process.stdout.write(USAGE + "\n")
        return 0
      }
      fail("E_USAGE", USAGE)
    }
    let text: string
    if (arg !== undefined && arg !== "-") {
      try {
        text = await readFile(resolve(arg), "utf8")
      } catch {
        return fail("E_IO", `cannot read input file "${arg}"`)
      }
    } else {
      text = await readStdin()
    }
    if (text.trim().length === 0) fail("E_INPUT", "input is empty")
    process.stdout.write(renderPilotSummary(parseInputText(text)))
    return 0
  } catch (e) {
    if (e instanceof PilotError) {
      process.stderr.write(`code=${e.code} ${e.message}\n`)
      return e.code === "E_USAGE" ? 2 : 1
    }
    process.stderr.write("code=E_IO cannot process pilot input\n")
    return 1
  }
}

const entry = process.argv[1]
if (entry && import.meta.url === pathToFileURL(resolve(entry)).href) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code
  })
}
