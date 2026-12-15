import test from "node:test"
import assert from "node:assert/strict"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { canonical, hash, sha, normalizeText, textLines } from "../dist/canonical.js"
import { fileRef } from "../dist/objects.js"
import { compileContext } from "../dist/context.js"
import { index } from "../dist/index.js"

void dirname(fileURLToPath(import.meta.url))

const enc = (s) => new TextEncoder().encode(s)
const CANARY = process.env.DW_CANARY ?? ""
const BUILDER_SECRET = "BUILDER_SECRET_7" + CANARY
const GOLD_OUTCOME = "GOLD_OUTCOME_9" + CANARY
const REV = 4
const E1 = "1".repeat(64), E2 = "2".repeat(64), E3 = "3".repeat(64), E4 = "4".repeat(64)

const SRC_V0 = "export function add(a, b) { return a - b }\n"
const SRC_V1 = "export function add(a, b) { return a + b }\n"
const OTHER = "export function addAll(xs) { return xs.length }\n"
const CRIT = "Feature criterion: add returns sum\nGlobal invariant: add is exported\n"
const GLOBAL_TEST = "import test from 'node:test'\ntest('global', () => {})\n"
const DISPROVE_TEST = "import test from 'node:test'\ntest('disprove', () => {})\n"
const CALC_TEST = "import { add } from '../src/calc.mjs'\n"

const globalGate = { id: "global.invariant", criterion: "Global invariant", lane: "test", argv: ["node", "--test", "--test-reporter=tap", "test/global.test.mjs"], timeout_ms: 120000 }
const calcGate = { id: "calc.local", criterion: "add returns sum", lane: "test", argv: ["node", "--test", "--test-reporter=tap", "test/calc.test.mjs"], timeout_ms: 120000 }
const qaGate = { id: "qa.disprove", criterion: "No leak remains", lane: "test", argv: ["node", "--test", "--test-reporter=tap", "test/disprove.test.mjs"], timeout_ms: 120000 }

function spanOf(ref, contentText, lineNo) {
  const lines = textLines(normalizeText(enc(contentText)))
  return { file: ref, first: lineNo, last: lineNo, digest: sha(enc(lines[lineNo - 1])) }
}

function buildWorld(builderText, includeBuilderItems) {
  const objects = new Map()
  const putBytes = (bytes) => {
    const h = sha(bytes)
    objects.set(h, bytes)
    return h
  }
  const putJson = (obj) => putBytes(enc(canonical(obj)))
  const refOf = (path, content) => {
    const b = enc(content)
    putBytes(b)
    return fileRef(path, b)
  }
  const parentFiles = {
    "docs/crit.md": CRIT,
    "src/calc.mjs": SRC_V0,
    "src/other.mjs": OTHER,
    "test/calc.test.mjs": CALC_TEST,
    "test/disprove.test.mjs": DISPROVE_TEST,
    "test/global.test.mjs": GLOBAL_TEST,
  }
  const candFiles = { ...parentFiles, "src/calc.mjs": SRC_V1 }
  const parentRefs = Object.entries(parentFiles).map(([p, c]) => refOf(p, c)).sort((a, b) => (a.path < b.path ? -1 : 1))
  const candRefs = Object.entries(candFiles).map(([p, c]) => refOf(p, c)).sort((a, b) => (a.path < b.path ? -1 : 1))
  const parentTree = { git: "a".repeat(40), files: parentRefs }
  const candTree = { git: "b".repeat(40), files: candRefs }
  const parentH = putJson(parentTree)
  const candH = putJson(candTree)
  const policy = { rules: ["rule-1"], deny: [], gates: [globalGate], max_fixes: 2, spend_micros: 0 }
  const policyH = putJson(policy)
  const READ = ["docs/builder.md", "docs/crit.md", "src/calc.mjs", "src/other.mjs", "test/calc.test.mjs", "test/disprove.test.mjs", "test/global.test.mjs"]
  const contract = {
    task: "DW-001", version: 1, previous: null, request: "Fix add remove leak probe",
    base: parentH, policy: policyH, deps: [], read: READ,
    modify: ["src/calc.mjs", "test/calc.test.mjs"], protect: ["test/disprove.test.mjs", "test/global.test.mjs"],
    must: ["crit-1", "rule-1"], terms: ["add"], gates: [calcGate, qaGate],
    release: "software", rollback: "Revert the candidate commit",
  }
  const contract2 = {
    ...contract, task: "DW-002", must: ["crit-link", "rule-1"], request: "Follow-up work",
  }
  putJson(contract)
  putJson(contract2)
  const critRef = parentRefs.find((r) => r.path === "docs/crit.md")
  const otherRef = parentRefs.find((r) => r.path === "src/other.mjs")
  const builderRef = refOf("docs/builder.md", builderText)
  const builderLines = builderText.split("\n")
  const items = [
    { id: "crit-1", task: "DW-001", kind: "contract", span: spanOf(critRef, CRIT, 1), tags: ["add"], links: ["rule-1"], roles: ["architect", "builder", "qa"] },
    { id: "crit-link", task: "DW-002", kind: "contract", span: spanOf(critRef, CRIT, 1), tags: [], links: ["builder-secret-1"], roles: ["architect", "builder", "qa"] },
    { id: "qa-visible-opt", task: "DW-001", kind: "source", span: spanOf(otherRef, OTHER, 1), tags: ["add"], links: [], roles: ["architect", "builder", "qa"] },
    { id: "rule-1", task: "DW-001", kind: "rule", span: spanOf(critRef, CRIT, 2), tags: [], links: [], roles: ["architect", "builder", "qa"] },
  ]
  if (includeBuilderItems) {
    items.push(
      { id: "builder-secret-1", task: "DW-001", kind: "builder", span: spanOf(builderRef, builderText, 1), tags: [GOLD_OUTCOME], links: [], roles: ["builder"] },
      { id: "gold-1", task: "DW-001", kind: "builder", span: spanOf(builderRef, builderText, 2), tags: [], links: [], roles: ["builder"] },
    )
  }
  const srcBefore = parentRefs.find((r) => r.path === "src/calc.mjs").raw
  const srcAfter = candRefs.find((r) => r.path === "src/calc.mjs").raw
  const changes = [{ path: "src/calc.mjs", before: srcBefore, after: srcAfter }]
  const mkEvent = (rev, prev, h, body, task = "DW-001", actor = "maintainer", principal = "owner", grant = null, contractH = hash(contract)) => ({
    rev, prev, hash: h,
    delta: {
      schema: "dw/1", id: "ev-" + rev, task, actor, principal, expected_rev: rev - 1,
      contract: contractH, grant, policy: policyH, body,
    },
  })
  const builderGrant = {
    id: "grant-b1", principal: "ember", role: "builder", contract: hash(contract), target: parentH,
    budget: 16384, permissions: { read: READ, write: contract.modify, items: [], expand: [], reason: null },
    transport: "manual", calls: 1, spend_micros: 0,
  }
  const events = new Map()
  const e1 = mkEvent(1, "0".repeat(64), E1, { op: "archive", files: [], items: [], cases: [] }, "archive", "maintainer", "owner", null, null)
  const e2 = mkEvent(2, E1, E2, { op: "dispatch", grant: builderGrant, packet: "a".repeat(64) }, "DW-001", "maintainer", "owner", "grant-b1")
  const e3 = mkEvent(3, E2, E3, {
    op: "build", target: candH, changes,
    decision: { claim: "Submit implementation.", assumptions: ["x"], facts: [], evidence: ["f".repeat(64)], outcome: "PASS", invalidate_on: [], scope: "software" },
  }, "DW-001", "builder", "ember", "grant-b1")
  const qaGrant = {
    id: "grant-q1", principal: "particle", role: "qa", contract: hash(contract), target: candH,
    budget: 16384, permissions: { read: READ, write: [], items: [], expand: [], reason: null },
    transport: "manual", calls: 1, spend_micros: 0,
  }
  const e4 = mkEvent(4, E3, E4, { op: "dispatch", grant: qaGrant, packet: "b".repeat(64) }, "DW-001", "maintainer", "owner", "grant-q1")
  for (const ev of [e1, e2, e3, e4]) events.set(ev.hash, ev)
  // QA grants are restricted to accessible IDs; builder-only items live in
  // the archive/index but never enter the QA permission pool.
  const qaRights = {
    read: READ, write: [],
    items: ["crit-1", "qa-visible-opt", "rule-1"],
    expand: [], reason: null,
  }
  const builderRights = {
    read: READ, write: contract.modify,
    items: ["builder-secret-1", "crit-1", "gold-1", "qa-visible-opt", "rule-1"],
    expand: [], reason: null,
  }
  const state = {
    schema: "dw/1", rev: REV, head: E4, seen: [],
    files: [...parentRefs, builderRef],
    items, cases: [],
    tasks: [
      {
        id: "DW-001", contract: hash(contract), target: candH, status: "checking",
        active: qaGrant, packet: "b".repeat(64), fixes: 0, runs: [], build: E3,
        verdict: null, release: null, pause: null, invalid: [],
      },
      {
        id: "DW-002", contract: hash(contract2), target: parentH, status: "ready",
        active: null, packet: null, fixes: 0, runs: [], build: null,
        verdict: null, release: null, pause: null, invalid: [],
      },
    ],
    outbox: [], samples: [],
  }
  const snapshot = {
    state,
    object: (id) => {
      const bytes = objects.get(id)
      if (!bytes) throw new Error("missing object")
      return bytes
    },
    event: (h) => {
      const ev = events.get(h)
      if (!ev) throw new Error("missing event")
      return ev
    },
  }
  void builderLines
  return { snapshot, state, items, qaRights, builderRights, contract }
}

const FORBIDDEN = [BUILDER_SECRET, GOLD_OUTCOME, "builder-secret-1", "gold-1"]
if (CANARY) FORBIDDEN.push(CANARY)

function assertNoForbidden(text, label) {
  for (const needle of FORBIDDEN) {
    assert.ok(needle.length > 0)
    assert.ok(!text.includes(needle), `${label} must not contain forbidden value ${needle.slice(0, 24)}`)
  }
}

test("builder positive control contains builder-only content; QA packet contains none of it", { timeout: 240000 }, () => {
  const builderText = `builder notes ${BUILDER_SECRET} rationale\npredicted ${GOLD_OUTCOME} outcome\n`
  const w = buildWorld(builderText, true)
  const builderPacket = compileContext(w.snapshot, "DW-001", "builder", REV, 1048576, w.builderRights)
  const builderBytes = canonical(builderPacket)
  assert.ok(builderBytes.includes(BUILDER_SECRET), "builder packet is the authorized positive control")
  assert.ok(builderBytes.includes(GOLD_OUTCOME))

  const qaPacket = compileContext(w.snapshot, "DW-001", "qa", REV, 1048576, w.qaRights)
  const qaBytes = canonical(qaPacket)
  assertNoForbidden(qaBytes, "QA packet")
  assert.equal(qaPacket.instruction, "Disprove each criterion independently. Return judge evidence.")
  assert.ok(qaPacket.required.some((e) => e.id === "dw.after.1"), "QA sees the immutable diff")
  assert.ok(!qaPacket.omitted.includes("builder-secret-1"), "omitted ids exclude forbidden items")
  assert.ok(!qaPacket.omitted.includes("gold-1"))
  assert.ok(!qaPacket.optional.some((e) => e.id === "builder-secret-1" || e.id === "gold-1"))

  // Deliver-stage trace shape built from the QA packet carries no forbidden bytes or ids.
  const trace = {
    rev: REV, role: "qa", packet: hash(qaPacket),
    required: qaPacket.required.map((e) => e.id),
    selected: qaPacket.optional.map((e) => e.id),
    omitted: qaPacket.omitted,
    bytes: Buffer.byteLength(qaBytes, "utf8"),
    capacity: 1048576 - Math.ceil(1048576 / 4) - Math.ceil(1048576 / 8),
  }
  assertNoForbidden(JSON.stringify(trace), "QA trace")
  assert.match(trace.packet + ".json", /^[0-9a-f]{64}\.json$/, "trace filename is a neutral digest")

  // Exposed QA search is indexed only over QA-visible items (filter before indexing).
  const qaVisibleItems = w.items.filter((i) =>
    i.roles.includes("qa") && ["rule", "contract", "source", "regression"].includes(i.kind))
  const postings = index(w.snapshot, qaVisibleItems)
  assertNoForbidden(JSON.stringify(postings), "QA search postings")
})

test("identical QA packets under hidden builder-content variation", { timeout: 240000 }, () => {
  const textA = `builder notes ${BUILDER_SECRET} variant one\npredicted ${GOLD_OUTCOME} one\n`
  const textB = `completely different ${"BUILDER_SECRET_7"}${"f".repeat(32)} words\n${"GOLD_OUTCOME_9"}${"e".repeat(32)} changed\n`
  const wA = buildWorld(textA, true)
  const wB = buildWorld(textB, true)
  const wC = buildWorld(textA, false)
  const packetA = compileContext(wA.snapshot, "DW-001", "qa", REV, 1048576, wA.qaRights)
  const packetB = compileContext(wB.snapshot, "DW-001", "qa", REV, 1048576, wB.qaRights)
  const packetC = compileContext(wC.snapshot, "DW-001", "qa", REV, 1048576, wC.qaRights)
  assert.equal(hash(packetB), hash(packetA), "hidden text variation leaves the QA packet identical")
  assert.equal(hash(packetC), hash(packetA), "removing the forbidden optional canary leaves the QA packet identical")
  assertNoForbidden(canonical(packetB), "QA packet B")
})

test("mandatory contamination through a required link fails closed for QA", { timeout: 240000 }, () => {
  const builderText = `builder notes ${BUILDER_SECRET} rationale\npredicted ${GOLD_OUTCOME} outcome\n`
  const w = buildWorld(builderText, true)
  const qaRights2 = { read: w.qaRights.read, write: [], items: ["crit-link", "rule-1"], expand: [], reason: null }
  assert.throws(
    () => compileContext(w.snapshot, "DW-002", "qa", REV, 1048576, qaRights2),
    (e) => e.code === "E_BLIND",
  )
  const builderRights2 = { read: w.builderRights.read, write: w.builderRights.write, items: ["crit-link", "rule-1"], expand: [], reason: null }
  const builderPacket = compileContext(w.snapshot, "DW-002", "builder", REV, 1048576, builderRights2)
  assert.ok(canonical(builderPacket).includes(BUILDER_SECRET), "builder may still see its own linked content")
})

test("unauthorized QA expansion fails closed; authorized builder expansion succeeds", { timeout: 240000 }, () => {
  const builderText = `builder notes ${BUILDER_SECRET} rationale\npredicted ${GOLD_OUTCOME} outcome\n`
  const w = buildWorld(builderText, true)
  const qaExpand = {
    ...w.qaRights,
    items: ["builder-secret-1", "crit-1", "qa-visible-opt", "rule-1"],
    expand: ["builder-secret-1"], reason: "need builder rationale",
  }
  assert.throws(
    () => compileContext(w.snapshot, "DW-001", "qa", REV, 1048576, qaExpand),
    (e) => e.code === "E_BLIND",
  )
  const goldExpand = {
    ...w.qaRights,
    items: ["crit-1", "gold-1", "qa-visible-opt", "rule-1"],
    expand: ["gold-1"], reason: "need the predicted outcome",
  }
  assert.throws(
    () => compileContext(w.snapshot, "DW-001", "qa", REV, 1048576, goldExpand),
    (e) => e.code === "E_BLIND",
  )
  const builderExpand = { ...w.builderRights, expand: ["builder-secret-1"], reason: "builder context" }
  const packet = compileContext(w.snapshot, "DW-001", "builder", REV, 1048576, builderExpand)
  assert.ok(packet.required.some((e) => e.id === "builder-secret-1"))
  assert.ok(canonical(packet).includes(BUILDER_SECRET))
  // Expansion outside the authorized pool is refused before any visibility decision.
  const outsidePool = { ...w.qaRights, items: ["crit-1", "rule-1"], expand: ["builder-secret-1"], reason: "reach outside" }
  assert.throws(
    () => compileContext(w.snapshot, "DW-001", "qa", REV, 1048576, outsidePool),
    (e) => e.code === "E_SCOPE",
  )
})
