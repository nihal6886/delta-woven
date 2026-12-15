import test from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, statSync } from "node:fs"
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

const pilot = await import("../dist/pilot.js")
const { PilotError } = pilot

function pauseSeconds(input) {
  assert.equal(typeof pilot.pauseSeconds, "function", "dist/pilot.js must export pauseSeconds")
  return pilot.pauseSeconds(input)
}

const MAX = Number.MAX_SAFE_INTEGER
const iv = (start, end) => ({ start, end })

function assertInputError(fn) {
  assert.throws(fn, (e) => (
    e instanceof PilotError &&
    e.name === "PilotError" &&
    e.code === "E_INPUT" &&
    typeof e.message === "string" &&
    e.message.length > 0
  ))
}

function deepFreeze(value) {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) deepFreeze(child)
    Object.freeze(value)
  }
  return value
}

test("exports a pure synchronous pauseSeconds function", () => {
  assert.equal(typeof pilot.pauseSeconds, "function")
  const result = pauseSeconds([])
  assert.equal(typeof result, "number")
  assert.ok(!(result instanceof Promise))
})

test("sums UTC seconds excluding gaps, in arbitrary order", () => {
  assert.equal(pauseSeconds([]), 0)
  assert.equal(pauseSeconds([iv(0, 3600)]), 3600)
  assert.equal(pauseSeconds([iv(20, 30), iv(0, 10), iv(40, 45)]), 25)
  assert.equal(pauseSeconds([iv(-10, 5)]), 15)
  assert.equal(pauseSeconds([iv(100, 101), iv(-100, -99), iv(-1, 1)]), 4)
})

test("touching intervals are allowed and summed", () => {
  assert.equal(pauseSeconds([iv(0, 10), iv(10, 20)]), 20)
  assert.equal(pauseSeconds([iv(20, 30), iv(10, 20), iv(0, 10)]), 30)
  assert.equal(pauseSeconds([iv(-5, 0), iv(0, 5)]), 10)
})

test("equal endpoints contribute zero, including inside other intervals", () => {
  assert.equal(pauseSeconds([iv(5, 5)]), 0)
  assert.equal(pauseSeconds([iv(0, 10), iv(3, 3)]), 10)
  assert.equal(pauseSeconds([iv(3, 3), iv(0, 10), iv(10, 10), iv(0, 0)]), 10)
  assert.equal(pauseSeconds([iv(5, 5), iv(5, 5), iv(0, 0)]), 0)
  assert.equal(pauseSeconds([iv(-0, 0)]), 0)
})

test("rejects end before start", () => {
  assertInputError(() => pauseSeconds([iv(10, 0)]))
  assertInputError(() => pauseSeconds([iv(1, 0)]))
  assertInputError(() => pauseSeconds([iv(-5, -10)]))
  assertInputError(() => pauseSeconds([iv(0, 10), iv(30, 20)]))
})

test("rejects any positive overlap, including nesting and duplicates", () => {
  assertInputError(() => pauseSeconds([iv(0, 10), iv(5, 15)]))
  assertInputError(() => pauseSeconds([iv(5, 15), iv(0, 10)]))
  assertInputError(() => pauseSeconds([iv(0, 20), iv(5, 10)]))
  assertInputError(() => pauseSeconds([iv(1, 5), iv(1, 5)]))
  assertInputError(() => pauseSeconds([iv(0, 10), iv(20, 30), iv(5, 15)]))
  assertInputError(() => pauseSeconds([iv(0, 10), iv(9, 11)]))
  assertInputError(() => pauseSeconds([iv(0, 10), iv(0, 5)]))
  assertInputError(() => pauseSeconds([iv(-10, 0), iv(-1, 1)]))
})

test("rejects malformed top-level input", () => {
  assertInputError(() => pauseSeconds(null))
  assertInputError(() => pauseSeconds(undefined))
  assertInputError(() => pauseSeconds({}))
  assertInputError(() => pauseSeconds(iv(0, 1)))
  assertInputError(() => pauseSeconds("0,1"))
  assertInputError(() => pauseSeconds(5))
  assertInputError(() => pauseSeconds(true))
  assertInputError(() => pauseSeconds({ 0: iv(0, 1), length: 1 }))
})

test("rejects sparse arrays and malformed records", () => {
  const sparse = new Array(2)
  sparse[0] = iv(0, 1)
  assertInputError(() => pauseSeconds(sparse))
  assertInputError(() => pauseSeconds(new Array(1)))

  assertInputError(() => pauseSeconds([null]))
  assertInputError(() => pauseSeconds([undefined]))
  assertInputError(() => pauseSeconds([5]))
  assertInputError(() => pauseSeconds(["0-1"]))
  assertInputError(() => pauseSeconds([[0, 1]]))
  assertInputError(() => pauseSeconds([[]]))

  assertInputError(() => pauseSeconds([{ start: 0 }]))
  assertInputError(() => pauseSeconds([{ end: 1 }]))
  assertInputError(() => pauseSeconds([{}]))
  assertInputError(() => pauseSeconds([{ start: 0, end: 1, extra: 2 }]))

  const nonEnumerableStart = { end: 1 }
  Object.defineProperty(nonEnumerableStart, "start", { value: 0, enumerable: false })
  assertInputError(() => pauseSeconds([nonEnumerableStart]))

  const inheritedStart = Object.create({ start: 0 })
  inheritedStart.end = 1
  assertInputError(() => pauseSeconds([inheritedStart]))
  assertInputError(() => pauseSeconds([Object.create({ start: 0, end: 1 })]))
})

test("requires signed safe integer start and end values", () => {
  const badValues = [
    1.5, -1.5, NaN, Infinity, -Infinity, "0", "1", 1n, true, false,
    null, undefined, {}, [], 2 ** 53, -(2 ** 53), Number.MAX_VALUE,
  ]
  for (const bad of badValues) {
    assertInputError(() => pauseSeconds([iv(bad, 10)]))
    assertInputError(() => pauseSeconds([iv(0, bad)]))
  }
  // Boundary safe integers are accepted.
  assert.equal(pauseSeconds([iv(MAX - 2, MAX)]), 2)
  assert.equal(pauseSeconds([iv(-MAX, -MAX + 5)]), 5)
})

test("exact precision at safe-integer boundaries", () => {
  assert.equal(pauseSeconds([iv(-MAX, -MAX + 5), iv(MAX - 5, MAX), iv(-1, 1)]), 12)
  assert.equal(pauseSeconds([iv(0, MAX), iv(MAX, MAX)]), MAX)
  assert.equal(pauseSeconds([iv(-MAX, 0)]), MAX)
  assert.equal(pauseSeconds([iv(-MAX, 0), iv(0, 0)]), MAX)
})

test("rejects unsafe durations and unsafe totals", () => {
  assertInputError(() => pauseSeconds([iv(-MAX, MAX)]))
  assertInputError(() => pauseSeconds([iv(-MAX, 0), iv(0, 1)]))
  assertInputError(() => pauseSeconds([iv(-MAX, 0), iv(0, 2)]))
})

test("unsafe total uses exact arithmetic rather than rounded doubles", () => {
  // Each duration is individually safe; their exact sum is MAX + 2,
  // which a rounded double sum could not represent exactly.
  assertInputError(() => pauseSeconds([iv(-MAX, -1), iv(0, 3)]))
  assert.equal(pauseSeconds([iv(-MAX, -1), iv(0, 1)]), MAX)
})

test("does not mutate or reorder input, including frozen input", () => {
  const input = [iv(20, 30), iv(0, 10), iv(10, 20)]
  const before = JSON.stringify(input)
  assert.equal(pauseSeconds(input), 30)
  assert.equal(JSON.stringify(input), before)
  assert.deepEqual(input.map((r) => r.start), [20, 0, 10])

  const frozen = deepFreeze([iv(20, 30), iv(0, 10), iv(3, 3)])
  const frozenBefore = JSON.stringify(frozen)
  assert.equal(pauseSeconds(frozen), 20)
  assert.equal(JSON.stringify(frozen), frozenBefore)

  const frozenOverlap = deepFreeze([iv(5, 15), iv(0, 10)])
  const overlapBefore = JSON.stringify(frozenOverlap)
  assertInputError(() => pauseSeconds(frozenOverlap))
  assert.equal(JSON.stringify(frozenOverlap), overlapBefore)

  // Repeated calls give identical results with no carried state.
  assert.equal(pauseSeconds(input), pauseSeconds(input))
})
