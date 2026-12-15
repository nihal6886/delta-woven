import test from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const distPilot = join(root, "dist", "pilot.js")

// The gate invokes this file directly; build only when dist is missing or
// older than the source so a clean tree still passes `node --test`.
const srcPilot = join(root, "src", "pilot.ts")
if (!existsSync(distPilot) || statSync(distPilot).mtimeMs < statSync(srcPilot).mtimeMs) {
  const tsc = join(root, "node_modules", "typescript", "lib", "tsc.js")
  const built = spawnSync(process.execPath, [tsc, "-p", "tsconfig.json"], { cwd: root, encoding: "utf8" })
  assert.equal(built.status, 0, built.stderr || built.stdout || "tsc build failed")
}

const { PilotError, SAMPLE_NUMERIC_FIELDS, renderPilotSummary, summarizePilot } = await import("../dist/pilot.js")

const BASE_H = "0".repeat(64)
const CONTRACT_H = "1".repeat(64)
const PACKET_H = "2".repeat(64)

const NUMERIC_FIELDS = [
  "usage", "input", "output", "cached", "bytes", "mandatory", "recalled",
  "irrelevant_bytes", "expanded", "omitted", "compacted", "restarts",
  "blocked_ms", "wall_ms", "handoff_ms", "local_ms", "calls", "kernel_calls",
  "spend_micros", "regressions", "violations", "duplicated", "resumed",
]

// A complete Sample per spec.p3.sample_type; numeric fields default to 0 and
// each fixture overrides only the fields it exercises.
function makeSample(overrides = {}) {
  return {
    id: "s1",
    pair: 1,
    arm: "A",
    role: "builder",
    grant: "grant-1",
    model: "model-1",
    version: "v1",
    base: BASE_H,
    contract: CONTRACT_H,
    packet: PACKET_H,
    unit: null,
    usage: 0,
    input: 0,
    output: 0,
    cached: 0,
    bytes: 0,
    mandatory: 0,
    recalled: 0,
    irrelevant_bytes: 0,
    expanded: 0,
    omitted: 0,
    compacted: 0,
    restarts: 0,
    blocked_ms: 0,
    wall_ms: 0,
    handoff_ms: 0,
    local_ms: 0,
    calls: 0,
    kernel_calls: 0,
    spend_micros: 0,
    regressions: 0,
    violations: 0,
    duplicated: 0,
    resumed: 0,
    simulated: false,
    result: "completed",
    judge: null,
    ...overrides,
  }
}

function sample(id, pair, arm, numeric = {}) {
  return makeSample({ id, pair, arm, ...numeric })
}

function totals(fill, overrides = {}) {
  return Object.fromEntries(
    NUMERIC_FIELDS.map((field) => [field, field in overrides ? overrides[field] : fill]),
  )
}

function duplicateIs(messagePattern) {
  return (e) => e instanceof PilotError && e.code === "E_DUPLICATE" && messagePattern.test(e.message)
}

function deepFreeze(value) {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) deepFreeze(child)
    Object.freeze(value)
  }
  return value
}

function lineStarting(rendered, prefix) {
  const line = rendered.split("\n").find((l) => l.startsWith(prefix))
  assert.ok(line !== undefined, `missing line starting ${JSON.stringify(prefix)} in:\n${rendered}`)
  return line
}

function armLine(arm, count, totalsObj) {
  const parts = NUMERIC_FIELDS.map((field) => `${field}=${totalsObj[field]}`)
  return `arm ${arm} count=${count} ${parts.join(" ")}`
}

// Fixture 1 (complete pairs, deliberately shuffled): three numeric pairs, both
// arms present in every pair, every numeric field available on every sample.
// Hand totals: A usage=600 bytes=6000 wall_ms=600 spend_micros=6000;
// B usage=660 bytes=6600 wall_ms=690 spend_micros=6600.
// Pair diffs (B-A): usage 50/-20/30, bytes 200/100/300, wall_ms 30/30/30,
// spend_micros 500/-200/300; diff totals 60/600/90/600, means 20/200/30/200.
const fixtureComplete = [
  sample("s5", 2, "B", { usage: 180, bytes: 2100, wall_ms: 230, spend_micros: 1800 }),
  sample("s1", 1, "A", { usage: 100, bytes: 1000, wall_ms: 100, spend_micros: 1000 }),
  sample("s6", 3, "B", { usage: 330, bytes: 3300, wall_ms: 330, spend_micros: 3300 }),
  sample("s3", 3, "A", { usage: 300, bytes: 3000, wall_ms: 300, spend_micros: 3000 }),
  sample("s2", 1, "B", { usage: 150, bytes: 1200, wall_ms: 130, spend_micros: 1500 }),
  sample("s4", 2, "A", { usage: 200, bytes: 2000, wall_ms: 200, spend_micros: 2000 }),
]

// Fixture 2 (null propagation on unavailable usage): two complete pairs where
// p1 B has usage=null and p2 A has input/cached/compacted=null. Each affected
// field must propagate null for its arm total, pair diff, diff total and mean,
// while unaffected fields stay numeric. Unavailable is never treated as 0.
const fixtureNulls = [
  sample("n1", 1, "A", { usage: 100, input: 10, output: 20, cached: 5, compacted: 2, bytes: 1000, spend_micros: 1000 }),
  sample("n2", 1, "B", { usage: null, input: 12, output: 22, cached: 6, compacted: 3, bytes: 1100, spend_micros: 1100 }),
  sample("n3", 2, "A", { usage: 200, input: null, output: 40, cached: null, compacted: null, bytes: 2000, spend_micros: 2000 }),
  sample("n4", 2, "B", { usage: 250, input: 25, output: 50, cached: 15, compacted: 4, bytes: 2200, spend_micros: 2500 }),
]

// Fixture 3 (incomplete pairs): one complete pair plus an A-only and a B-only
// pair. Arm totals include every sample; diffs use the complete pair only and
// report null for the incomplete pairs.
const fixtureIncomplete = [
  sample("i1", 1, "A", { usage: 100, bytes: 1000, wall_ms: 100, spend_micros: 1000 }),
  sample("i2", 1, "B", { usage: 140, bytes: 1400, wall_ms: 140, spend_micros: 1400 }),
  sample("i3", 2, "A", { usage: 200, bytes: 2000, wall_ms: 200, spend_micros: 2000 }),
  sample("i4", 3, "B", { usage: 300, bytes: 3300, wall_ms: 330, spend_micros: 3000 }),
]

test("Sample is declared locally in src/pilot.ts with the spec fields", () => {
  const source = readFileSync(srcPilot, "utf8")
  assert.deepEqual([...SAMPLE_NUMERIC_FIELDS], NUMERIC_FIELDS)
  const fragments = [
    "export type Sample = {",
    "id: Id, pair: N,",
    'arm: "A" | "B", role: Role, grant: Id, model: Id, version: Id,',
    "base: H, contract: H, packet: H, unit: Id | null, usage: N | null,",
    "input: N | null, output: N | null, cached: N | null, bytes: N,",
    "compacted: N | null, restarts: N,",
    "spend_micros: N, regressions: N, violations: N, duplicated: N, resumed: N,",
    "simulated: boolean,",
    'result: "completed" | "failed" | "paused" | "cancelled", judge: H | null',
  ]
  for (const fragment of fragments) {
    assert.ok(source.includes(fragment), `src/pilot.ts missing Sample fragment: ${fragment}`)
  }
})

test("totals: complete paired A/B fixture sums arms, pair diffs, and means", () => {
  const summary = summarizePilot(fixtureComplete)
  assert.deepEqual(summary, {
    samples: 6,
    pairs: 3,
    complete_pairs: 3,
    incomplete_pairs: 0,
    metrics: NUMERIC_FIELDS,
    arms: {
      A: { count: 3, totals: totals(0, { usage: 600, bytes: 6000, wall_ms: 600, spend_micros: 6000 }) },
      B: { count: 3, totals: totals(0, { usage: 660, bytes: 6600, wall_ms: 690, spend_micros: 6600 }) },
    },
    pair_diffs: [
      { pair: 1, complete: true, diff: totals(0, { usage: 50, bytes: 200, wall_ms: 30, spend_micros: 500 }) },
      { pair: 2, complete: true, diff: totals(0, { usage: -20, bytes: 100, wall_ms: 30, spend_micros: -200 }) },
      { pair: 3, complete: true, diff: totals(0, { usage: 30, bytes: 300, wall_ms: 30, spend_micros: 300 }) },
    ],
    diff_totals: totals(0, { usage: 60, bytes: 600, wall_ms: 90, spend_micros: 600 }),
    diff_means: totals(0, { usage: 20, bytes: 200, wall_ms: 30, spend_micros: 200 }),
  })
  const rendered = renderPilotSummary(fixtureComplete)
  assert.ok(rendered.startsWith("pilot samples=6 pairs=3 complete_pairs=3 incomplete_pairs=0 arm_a=3 arm_b=3\n"))
  assert.equal(
    lineStarting(rendered, "arm A "),
    armLine("A", 3, totals(0, { usage: 600, bytes: 6000, wall_ms: 600, spend_micros: 6000 })),
  )
  assert.equal(
    lineStarting(rendered, "arm B "),
    armLine("B", 3, totals(0, { usage: 660, bytes: 6600, wall_ms: 690, spend_micros: 6600 })),
  )
  const pair2Line = lineStarting(rendered, "pair 2 ")
  assert.ok(pair2Line.includes("complete=true") && pair2Line.includes("usage_diff=-20") && pair2Line.includes("bytes_diff=100"))
  const diffTotalLine = lineStarting(rendered, "diff_total ")
  assert.ok(diffTotalLine.includes("usage=60") && diffTotalLine.includes("bytes=600") && diffTotalLine.includes("wall_ms=90") && diffTotalLine.includes("spend_micros=600"))
  const diffMeanLine = lineStarting(rendered, "diff_mean ")
  assert.ok(diffMeanLine.includes("usage=20") && diffMeanLine.includes("bytes=200") && diffMeanLine.includes("wall_ms=30") && diffMeanLine.includes("spend_micros=200"))
})

test("null propagation: unavailable usage and other nulls poison only their field", () => {
  const summary = summarizePilot(fixtureNulls)
  assert.deepEqual(summary.arms.A.totals, totals(0, {
    usage: 300, input: null, output: 60, cached: null, compacted: null, bytes: 3000, spend_micros: 3000,
  }))
  assert.deepEqual(summary.arms.B.totals, totals(0, {
    usage: null, input: 37, output: 72, cached: 21, compacted: 7, bytes: 3300, spend_micros: 3600,
  }))
  assert.deepEqual(summary.pair_diffs, [
    { pair: 1, complete: true, diff: totals(0, { usage: null, input: 2, output: 2, cached: 1, compacted: 1, bytes: 100, spend_micros: 100 }) },
    {
      pair: 2,
      complete: true,
      diff: totals(0, {
        usage: 50, input: null, output: 10, cached: null, compacted: null, bytes: 200, spend_micros: 500,
      }),
    },
  ])
  // Every complete pair must contribute to a diff total: one null diff poisons
  // that field's total and mean, but no other field.
  assert.deepEqual(summary.diff_totals, totals(0, {
    usage: null, input: null, output: 12, cached: null, compacted: null, bytes: 300, spend_micros: 600,
  }))
  assert.deepEqual(summary.diff_means, totals(0, {
    usage: null, input: null, output: 6, cached: null, compacted: null, bytes: 150, spend_micros: 300,
  }))
  const rendered = renderPilotSummary(fixtureNulls)
  assert.ok(lineStarting(rendered, "arm B ").includes("count=2 usage=null"))
  assert.ok(lineStarting(rendered, "pair 1 ").includes("usage_diff=null"))
  assert.ok(lineStarting(rendered, "diff_total ").includes("usage=null"))
  assert.ok(lineStarting(rendered, "diff_mean ").includes("usage=null"))
})

test("incomplete pairs: arm totals include unpaired samples, diffs use complete pairs only", () => {
  const summary = summarizePilot(fixtureIncomplete)
  assert.deepEqual(summary, {
    samples: 4,
    pairs: 3,
    complete_pairs: 1,
    incomplete_pairs: 2,
    metrics: NUMERIC_FIELDS,
    arms: {
      A: { count: 2, totals: totals(0, { usage: 300, bytes: 3000, wall_ms: 300, spend_micros: 3000 }) },
      B: { count: 2, totals: totals(0, { usage: 440, bytes: 4700, wall_ms: 470, spend_micros: 4400 }) },
    },
    pair_diffs: [
      { pair: 1, complete: true, diff: totals(0, { usage: 40, bytes: 400, wall_ms: 40, spend_micros: 400 }) },
      { pair: 2, complete: false, diff: totals(null) },
      { pair: 3, complete: false, diff: totals(null) },
    ],
    diff_totals: totals(0, { usage: 40, bytes: 400, wall_ms: 40, spend_micros: 400 }),
    diff_means: totals(0, { usage: 40, bytes: 400, wall_ms: 40, spend_micros: 400 }),
  })
  const rendered = renderPilotSummary(fixtureIncomplete)
  assert.ok(lineStarting(rendered, "pair 2 ").includes("complete=false usage_diff=null"))
  assert.ok(lineStarting(rendered, "pair 3 ").includes("complete=false usage_diff=null"))
})

test("duplicate rejection: duplicate sample id is rejected", () => {
  const duplicated = [
    sample("s1", 1, "A", { usage: 1 }),
    sample("s1", 2, "B", { usage: 2 }),
  ]
  assert.throws(() => summarizePilot(duplicated), duplicateIs(/duplicate sample id "s1"/))
})

test("duplicate rejection: duplicate pair/arm is rejected", () => {
  const duplicated = [
    sample("s1", 1, "A", { usage: 1 }),
    sample("s2", 1, "A", { usage: 2 }),
  ]
  assert.throws(() => summarizePilot(duplicated), duplicateIs(/duplicate pair\/arm "1\/A"/))
  assert.throws(() => renderPilotSummary(duplicated), duplicateIs(/duplicate/))
})

test("validation rejects a bad arm, bad role/result, and non-N numeric fields", () => {
  assert.throws(
    () => summarizePilot([makeSample({ arm: "C" })]),
    (e) => e instanceof PilotError && e.code === "E_INPUT" && /arm must be "A" or "B"/.test(e.message),
  )
  assert.throws(() => summarizePilot([makeSample({ role: "owner" })]), /role must be/)
  assert.throws(() => summarizePilot([makeSample({ result: "done" })]), /result must be/)
  assert.throws(() => summarizePilot([makeSample({ simulated: "no" })]), /simulated must be a boolean/)
  assert.throws(() => summarizePilot([sample("s1", 1, "A", { usage: "high" })]), /usage must be a non-negative safe integer or null/)
  assert.throws(() => summarizePilot([sample("s1", 1, "A", { usage: -1 })]), /usage must be a non-negative safe integer or null/)
  assert.throws(() => summarizePilot([sample("s1", 1, "A", { usage: 1.5 })]), /usage must be a non-negative safe integer or null/)
  assert.throws(() => summarizePilot([sample("s1", 1, "A", { bytes: null })]), /bytes must be a non-negative safe integer$/)
  assert.throws(() => summarizePilot([makeSample({ pair: "p1" })]), /pair must be a non-negative safe integer$/)
})

test("validation rejects missing and unknown Sample fields", () => {
  const missing = makeSample()
  delete missing.bytes
  assert.throws(() => summarizePilot([missing]), /missing field "bytes"/)
  assert.throws(() => summarizePilot([{ ...makeSample(), extra: 1 }]), /unknown field "extra"/)
  assert.throws(() => summarizePilot({ samples: [], extra: 1 }), /only a samples array/)
})

test("empty input summarizes to zero counts and null totals (unavailable, not 0)", () => {
  assert.deepEqual(summarizePilot([]), {
    samples: 0,
    pairs: 0,
    complete_pairs: 0,
    incomplete_pairs: 0,
    metrics: NUMERIC_FIELDS,
    arms: {
      A: { count: 0, totals: totals(null) },
      B: { count: 0, totals: totals(null) },
    },
    pair_diffs: [],
    diff_totals: totals(null),
    diff_means: totals(null),
  })
  const rendered = renderPilotSummary([])
  assert.ok(rendered.startsWith("pilot samples=0 pairs=0 complete_pairs=0 incomplete_pairs=0 arm_a=0 arm_b=0\n"))
  assert.ok(lineStarting(rendered, "arm A ").includes("usage=null"))
  assert.ok(lineStarting(rendered, "diff_total ").includes("usage=null"))
  assert.deepEqual(summarizePilot({ samples: [] }), summarizePilot([]))
})

test("read-only: summarizing frozen input neither mutates nor reorders it", () => {
  const frozen = deepFreeze(JSON.parse(JSON.stringify(fixtureComplete)))
  const before = JSON.stringify(frozen)
  const rendered = renderPilotSummary(frozen)
  assert.ok(rendered.startsWith("pilot samples=6 "))
  assert.equal(JSON.stringify(frozen), before)
})

test("read-only CLI renders a file input and writes nothing", () => {
  const dir = mkdtempSync(join(tmpdir(), "dw-pilot-"))
  const inputPath = join(dir, "samples.json")
  const bytes = JSON.stringify(fixtureComplete)
  writeFileSync(inputPath, bytes)
  const res = spawnSync(process.execPath, [distPilot, inputPath], { cwd: root, encoding: "utf8" })
  assert.equal(res.status, 0, res.stderr)
  assert.equal(res.stderr, "")
  assert.equal(res.stdout, renderPilotSummary(fixtureComplete))
  assert.equal(readFileSync(inputPath, "utf8"), bytes)
  assert.deepEqual(readdirSync(dir), ["samples.json"])
})

test("CLI reads the {samples} wrapper from stdin via '-'", () => {
  const res = spawnSync(process.execPath, [distPilot, "-"], {
    cwd: root,
    encoding: "utf8",
    input: JSON.stringify({ samples: fixtureNulls }),
  })
  assert.equal(res.status, 0, res.stderr)
  assert.equal(res.stdout, renderPilotSummary(fixtureNulls))
  assert.ok(res.stdout.includes("usage_diff=null"))
})

test("CLI rejects duplicate sample id input without rendering a summary", () => {
  const dir = mkdtempSync(join(tmpdir(), "dw-pilot-"))
  const inputPath = join(dir, "samples.json")
  const duplicated = [
    sample("s1", 1, "A", { usage: 1 }),
    sample("s1", 2, "B", { usage: 2 }),
  ]
  const bytes = JSON.stringify(duplicated)
  writeFileSync(inputPath, bytes)
  const res = spawnSync(process.execPath, [distPilot, inputPath], { cwd: root, encoding: "utf8" })
  assert.notEqual(res.status, 0)
  assert.match(res.stderr, /E_DUPLICATE duplicate sample id/)
  assert.equal(res.stdout, "")
  assert.equal(readFileSync(inputPath, "utf8"), bytes)
})
