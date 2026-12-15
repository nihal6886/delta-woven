import test from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises"
import { existsSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { tmpdir } from "node:os"
import { fileURLToPath } from "node:url"
import { canonical, hash, sha, normalizeText, textLines } from "../dist/canonical.js"
import { fileRef, put } from "../dist/objects.js"
import { init, append, replay } from "../dist/ledger.js"
import { compileContext } from "../dist/context.js"
import { index, tokenizeWords } from "../dist/index.js"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const enc = (s) => new TextEncoder().encode(s)
const REV = 7
const JUDGE_H = "e".repeat(64)

const GLOBAL_TEST = "import test from 'node:test'\ntest('global', () => {})\n"
const DISPROVE_TEST = "import test from 'node:test'\ntest('disprove', () => {})\n"
const CALC_TEST = "import { add } from '../src/calc.mjs'\n"

const globalGate = { id: "global.invariant", criterion: "Global invariant", lane: "test", argv: ["node", "--test", "--test-reporter=tap", "test/global.test.mjs"], timeout_ms: 120000 }
const calcGate = { id: "calc.local", criterion: "add returns sum", lane: "test", argv: ["node", "--test", "--test-reporter=tap", "test/calc.test.mjs"], timeout_ms: 120000 }
const qaGate = { id: "qa.disprove", criterion: "No leak remains", lane: "test", argv: ["node", "--test", "--test-reporter=tap", "test/disprove.test.mjs"], timeout_ms: 120000 }

function capacityFor(budget) {
  return budget - Math.ceil(budget / 4) - Math.ceil(budget / 8)
}

function spanOf(ref, contentText, lineNo) {
  const lines = textLines(normalizeText(enc(contentText)))
  return { file: ref, first: lineNo, last: lineNo, digest: sha(enc(lines[lineNo - 1])) }
}

class MemStore {
  constructor() {
    this.objects = new Map()
    this.events = new Map()
  }
  putBytes(bytes) {
    const h = sha(bytes)
    this.objects.set(h, bytes)
    return h
  }
  putJson(obj) {
    return this.putBytes(enc(canonical(obj)))
  }
  snapshot(state) {
    return {
      state,
      object: (id) => {
        const bytes = this.objects.get(id)
        if (!bytes) throw new Error("missing object")
        return bytes
      },
      event: (h) => {
        const ev = this.events.get(h)
        if (!ev) throw new Error("missing event")
        return ev
      },
    }
  }
}

const CONTENTS = {
  "docs/crit.md": "Feature criterion: add returns sum café ☃\nGlobal invariant: add is exported\n",
  "docs/extra.md": "unrelated notes about pottery gardens\n",
  "docs/small.md": "small note about add\n",
  "docs/big.md": "add ".repeat(800) + "\n",
  "src/calc.mjs": "export function add(a, b) { return a - b }\n// leak probe\n",
  "src/other.mjs": "export function addAll(xs) { return xs.length }\nexport const label = 'sum total'\n",
  "test/calc.test.mjs": CALC_TEST,
  "test/disprove.test.mjs": DISPROVE_TEST,
  "test/global.test.mjs": GLOBAL_TEST,
}
const READ_ALL = Object.keys(CONTENTS).sort()
const MODIFY = ["src/calc.mjs", "test/calc.test.mjs"]

function buildWorld(request) {
  const store = new MemStore()
  const refs = new Map()
  for (const [p, c] of Object.entries(CONTENTS)) {
    const b = enc(c)
    store.putBytes(b)
    refs.set(p, fileRef(p, b))
  }
  const tree = { git: "a".repeat(40), files: [...refs.values()].sort((x, y) => (x.path < y.path ? -1 : 1)) }
  const treeH = store.putJson(tree)
  const mainPolicy = { rules: ["rule-1"], deny: [], gates: [globalGate], max_fixes: 2, spend_micros: 0 }
  const mainPolicyH = store.putJson(mainPolicy)
  const depPolicy = { rules: ["dep-rule"], deny: [], gates: [globalGate], max_fixes: 2, spend_micros: 0 }
  const depPolicyH = store.putJson(depPolicy)
  const depContract = {
    task: "DW-000", version: 1, previous: null, request: "Dependency base work",
    base: treeH, policy: depPolicyH, deps: [], read: READ_ALL, modify: ["src/calc.mjs"],
    protect: ["test/disprove.test.mjs", "test/global.test.mjs"], must: ["dep-crit"], terms: ["add"],
    gates: [calcGate, qaGate], release: "software", rollback: "Revert the dependency commit",
  }
  const mainContract = {
    task: "DW-001", version: 1, previous: null, request,
    base: treeH, policy: mainPolicyH,
    deps: [{ task: "DW-000", contract: hash(depContract), target: treeH, verdict: JUDGE_H }],
    read: READ_ALL, modify: MODIFY,
    protect: ["test/disprove.test.mjs", "test/global.test.mjs"], must: ["crit-1", "rule-1"], terms: ["add"],
    gates: [calcGate, qaGate], release: "software", rollback: "Revert the candidate commit",
  }
  store.putJson(depContract)
  store.putJson(mainContract)
  const crit = CONTENTS["docs/crit.md"]
  const items = [
    { id: "crit-1", task: "DW-001", kind: "contract", span: spanOf(refs.get("docs/crit.md"), crit, 1), tags: ["add"], links: ["linked-1", "rule-1"], roles: ["architect", "builder", "qa"] },
    { id: "dep-crit", task: "DW-000", kind: "contract", span: spanOf(refs.get("docs/crit.md"), crit, 2), tags: [], links: ["dep-rule"], roles: ["architect", "builder", "qa"] },
    { id: "dep-rule", task: "DW-000", kind: "rule", span: spanOf(refs.get("docs/crit.md"), crit, 2), tags: [], links: [], roles: ["architect", "builder", "qa"] },
    { id: "linked-1", task: "DW-001", kind: "source", span: spanOf(refs.get("src/calc.mjs"), CONTENTS["src/calc.mjs"], 2), tags: [], links: [], roles: ["architect", "builder", "qa"] },
    { id: "opt-a", task: "DW-001", kind: "source", span: spanOf(refs.get("src/other.mjs"), CONTENTS["src/other.mjs"], 1), tags: ["add"], links: ["opt-b"], roles: ["architect", "builder", "qa"] },
    { id: "opt-b", task: "DW-000", kind: "source", span: spanOf(refs.get("src/other.mjs"), CONTENTS["src/other.mjs"], 2), tags: [], links: [], roles: ["architect", "builder", "qa"] },
    { id: "opt-big", task: "DW-001", kind: "source", span: spanOf(refs.get("docs/big.md"), CONTENTS["docs/big.md"], 1), tags: ["add"], links: [], roles: ["architect", "builder", "qa"] },
    { id: "opt-c", task: "DW-000", kind: "regression", span: spanOf(refs.get("test/calc.test.mjs"), CONTENTS["test/calc.test.mjs"], 1), tags: [], links: [], roles: ["architect", "builder", "qa"] },
    { id: "opt-tie-a", task: "DW-001", kind: "source", span: spanOf(refs.get("src/other.mjs"), CONTENTS["src/other.mjs"], 1), tags: [], links: [], roles: ["architect", "builder", "qa"] },
    { id: "opt-tie-b", task: "DW-001", kind: "source", span: spanOf(refs.get("src/other.mjs"), CONTENTS["src/other.mjs"], 1), tags: [], links: [], roles: ["architect", "builder", "qa"] },
    { id: "opt-zero", task: "DW-999", kind: "source", span: spanOf(refs.get("docs/extra.md"), CONTENTS["docs/extra.md"], 1), tags: [], links: [], roles: ["architect", "builder", "qa"] },
    { id: "rule-1", task: "DW-001", kind: "rule", span: spanOf(refs.get("docs/crit.md"), crit, 2), tags: [], links: [], roles: ["architect", "builder", "qa"] },
  ]
  const judgeEvent = {
    rev: 3, prev: "0".repeat(64), hash: JUDGE_H,
    delta: {
      schema: "dw/1", id: "judge-dep", task: "DW-000", actor: "qa", principal: "particle",
      expected_rev: 2, contract: hash(depContract), grant: "grant-q0", policy: depPolicyH,
      body: { op: "judge", verdict: "PASS", decision: { claim: "PASS", assumptions: ["x"], facts: [], evidence: ["f".repeat(64)], outcome: "PASS", invalidate_on: [], scope: "software" } },
    },
  }
  store.events.set(JUDGE_H, judgeEvent)
  const state = {
    schema: "dw/1", rev: REV, head: "f".repeat(64), seen: [],
    files: [...refs.values()],
    items, cases: [],
    tasks: [
      {
        id: "DW-000", contract: hash(depContract), target: treeH, status: "accepted",
        active: null, packet: null, fixes: 0, runs: [], build: null, verdict: JUDGE_H,
        release: null, pause: null, invalid: [],
      },
      {
        id: "DW-001", contract: hash(mainContract), target: treeH, status: "ready",
        active: null, packet: null, fixes: 0, runs: [], build: null, verdict: null,
        release: null, pause: null, invalid: [],
      },
    ],
    outbox: [], samples: [],
  }
  return { store, snapshot: store.snapshot(state), state, mainContract, depContract, tree, treeH, items, refs }
}

const RIGHTS_ALL = {
  read: READ_ALL, write: MODIFY,
  items: ["crit-1", "dep-crit", "dep-rule", "linked-1", "opt-a", "opt-b", "opt-big", "opt-c", "opt-tie-a", "opt-tie-b", "opt-zero", "rule-1"],
  expand: [], reason: null,
}
const RIGHTS_MANDATORY = {
  read: READ_ALL, write: MODIFY,
  items: ["crit-1", "dep-crit", "dep-rule", "linked-1", "rule-1"],
  expand: [], reason: null,
}

test("mandatory transitive closure includes dependency rules, criteria and links", { timeout: 240000 }, () => {
  const w = buildWorld("Fix add remove leak probe")
  const packet = compileContext(w.snapshot, "DW-001", "builder", REV, 1048576, RIGHTS_MANDATORY)
  assert.deepEqual(packet.rules.map((e) => e.id), ["dep-rule", "rule-1"])
  const requiredIds = packet.required.map((e) => e.id)
  for (const id of ["crit-1", "linked-1", "dep-crit", "dw.base", "dw.target", "dw.dep.1"]) {
    assert.ok(requiredIds.includes(id), id)
  }
  const depEntry = packet.required.find((e) => e.id === "dw.dep.1")
  assert.equal(depEntry.text, canonical(w.depContract))
  assert.equal(depEntry.digest, sha(enc(depEntry.text)))
  assert.deepEqual(packet.required.map((e) => e.id), [...requiredIds].sort(), "required sorted by id")
  assert.deepEqual(packet.optional, [])
  assert.deepEqual(packet.omitted, [])
  assert.equal(packet.rev, REV)
  assert.equal(packet.instruction, "Implement only modify. Return build evidence.")
})

test("deterministic ranking, tie-breaking and zero-score drop", { timeout: 240000 }, () => {
  const w = buildWorld("Fix add remove leak probe")
  const packet = compileContext(w.snapshot, "DW-001", "builder", REV, 1048576, RIGHTS_ALL)
  // Scores: opt-big 73, opt-a 72, opt-tie-a/b 64 (id tie-break), opt-c 37, opt-b 32.
  assert.deepEqual(packet.optional.map((e) => e.id), ["opt-big", "opt-a", "opt-tie-a", "opt-tie-b", "opt-c", "opt-b"])
  assert.deepEqual(packet.omitted, [])
  assert.ok(!packet.optional.some((e) => e.id === "opt-zero"), "zero-score candidate dropped")
  assert.ok(!packet.omitted.includes("opt-zero"))
  for (const entry of packet.optional) {
    assert.equal(entry.digest, sha(enc(entry.text)))
  }
  const again = compileContext(w.snapshot, "DW-001", "builder", REV, 1048576, RIGHTS_ALL)
  assert.equal(canonical(again), canonical(packet), "identical pins yield byte-identical packets")
  const shuffled = {
    ...w.snapshot,
    state: { ...w.state, items: [...w.state.items].reverse() },
  }
  const shuffledPacket = compileContext(shuffled, "DW-001", "builder", REV, 1048576, RIGHTS_ALL)
  assert.equal(canonical(shuffledPacket), canonical(packet), "item order must not affect the packet")
})

test("UTF-8 multibyte estimation with exact fit and one-byte overflow", { timeout: 240000 }, () => {
  const w = buildWorld("Fix add remove leak probe " + "x".repeat(6000))
  const packet = compileContext(w.snapshot, "DW-001", "builder", REV, 1048576, RIGHTS_MANDATORY)
  const bytes = Buffer.byteLength(canonical(packet), "utf8")
  assert.ok(bytes > canonical(packet).length, "multibyte text makes byte length exceed char length")
  const critEntry = packet.required.find((e) => e.id === "crit-1")
  assert.ok(critEntry.text.includes("café"))
  assert.equal(critEntry.digest, sha(enc(critEntry.text)))

  let exactBudget = -1
  for (let b = 4096; b <= 1048576; b++) {
    if (capacityFor(b) === bytes) { exactBudget = b; break }
  }
  assert.ok(exactBudget >= 4096, "a budget with exact capacity exists")
  const exact = compileContext(w.snapshot, "DW-001", "builder", REV, exactBudget, RIGHTS_MANDATORY)
  assert.equal(canonical(exact), canonical(packet), "exact equality fits")

  let overflowBudget = -1
  for (let b = 4096; b <= 1048576; b++) {
    if (capacityFor(b) === bytes - 1) { overflowBudget = b; break }
  }
  assert.ok(overflowBudget >= 4096, "a budget with one-byte-short capacity exists")
  assert.throws(
    () => compileContext(w.snapshot, "DW-001", "builder", REV, overflowBudget, RIGHTS_MANDATORY),
    (e) => e.code === "E_BUDGET" && e.message.includes(`required bytes ${bytes} capacity ${bytes - 1}`),
  )
})

test("skip-large-fit-small packing continues past a nonfitting candidate", { timeout: 240000 }, () => {
  const w = buildWorld("Fix add remove leak probe")
  const mandatory = compileContext(w.snapshot, "DW-001", "builder", REV, 1048576, RIGHTS_MANDATORY)
  const mandatoryBytes = Buffer.byteLength(canonical(mandatory), "utf8")
  let budget = -1
  for (let b = 4096; b <= 1048576; b++) {
    const c = capacityFor(b)
    if (c >= mandatoryBytes + 400 && c <= mandatoryBytes + 1200) { budget = b; break }
  }
  assert.ok(budget >= 4096)
  let packet = null
  for (let b = budget; b < budget + 20000 && !packet; b++) {
    try {
      const candidate = compileContext(w.snapshot, "DW-001", "builder", REV, b, RIGHTS_ALL)
      const ids = candidate.optional.map((e) => e.id)
      if (ids.includes("opt-a") && !ids.includes("opt-big")) packet = candidate
    } catch (e) {
      if (e.code !== "E_BUDGET") throw e
    }
  }
  assert.ok(packet, "found a budget where the large candidate is skipped and a small one fits")
  const optionalIds = packet.optional.map((e) => e.id)
  assert.ok(optionalIds.includes("opt-a"))
  assert.ok(!optionalIds.includes("opt-big"))
  assert.ok(packet.omitted.includes("opt-big"))
  assert.ok(packet.omitted.indexOf("opt-big") < packet.omitted.indexOf("opt-tie-a") || !packet.omitted.includes("opt-tie-a"))
})

test("reproducible index reconstruction and tokenizer folding", { timeout: 240000 }, () => {
  const w = buildWorld("Fix add remove leak probe")
  const first = index(w.snapshot, w.items)
  const second = index(w.snapshot, w.items)
  assert.deepEqual(second, first)
  assert.equal(hash(second), hash(first))
  const shuffled = index(w.snapshot, [...w.items].reverse())
  assert.deepEqual(shuffled, first, "posting rebuild is input-order independent")
  const terms = first.map((p) => p.term)
  assert.deepEqual(terms, [...terms].sort(), "postings sorted by term")
  for (const posting of first) {
    assert.deepEqual(posting.ids, [...posting.ids].sort())
    assert.equal(new Set(posting.ids).size, posting.ids.length)
  }
  const addPosting = first.find((p) => p.term === "add")
  assert.ok(addPosting && addPosting.ids.includes("crit-1") && addPosting.ids.includes("opt-a"))
  const pathPosting = first.find((p) => p.term === "src/other.mjs")
  assert.ok(pathPosting)
  assert.deepEqual(pathPosting.ids, ["opt-a", "opt-b", "opt-tie-a", "opt-tie-b"])
  assert.deepEqual(tokenizeWords("Add ADD café-x_1 Sum32"), ["add", "caf", "sum32", "x_1"])
})

test("explicit authorized expansion promotes ids and linked closure", { timeout: 240000 }, () => {
  const w = buildWorld("Fix add remove leak probe")
  const rights = { ...RIGHTS_ALL, expand: ["opt-a"], reason: "need the other implementation" }
  const packet = compileContext(w.snapshot, "DW-001", "builder", REV, 1048576, rights)
  const requiredIds = packet.required.map((e) => e.id)
  assert.ok(requiredIds.includes("opt-a"), "promoted id is required")
  assert.ok(requiredIds.includes("opt-b"), "linked closure of the promoted id is required")
  assert.ok(!packet.optional.some((e) => e.id === "opt-a"))
  assert.ok(!packet.optional.some((e) => e.id === "opt-b"))
  assert.deepEqual(packet.rights.expand, ["opt-a"])
  assert.equal(packet.rights.reason, "need the other implementation")
})

test("inaccessible references and stale pins are refused", { timeout: 240000 }, () => {
  const w = buildWorld("Fix add remove leak probe")
  assert.throws(
    () => compileContext(w.snapshot, "DW-001", "builder", REV, 1048576, { ...RIGHTS_ALL, items: ["crit-1", "no-such-item"] }),
    (e) => e.code === "E_EVIDENCE",
  )
  assert.throws(
    () => compileContext(w.snapshot, "DW-001", "builder", REV, 1048576, { ...RIGHTS_MANDATORY, expand: ["opt-a"], reason: "x" }),
    (e) => e.code === "E_SCOPE",
    "expand id outside the authorized items pool",
  )
  assert.throws(
    () => compileContext(w.snapshot, "DW-001", "builder", REV, 1048576, { ...RIGHTS_ALL, expand: ["opt-a"], reason: null }),
    (e) => e.code === "E_SCOPE",
    "expansion requires a reason",
  )
  assert.throws(
    () => compileContext(w.snapshot, "DW-001", "builder", REV, 1048576, { ...RIGHTS_ALL, expand: [], reason: "unexplained" }),
    (e) => e.code === "E_SCOPE",
  )
  assert.throws(
    () => compileContext(w.snapshot, "DW-001", "builder", REV + 1, 1048576, RIGHTS_ALL),
    (e) => e.code === "E_REV",
  )
  assert.throws(
    () => compileContext(w.snapshot, "DW-001", "builder", REV, 4096, { ...RIGHTS_ALL, read: ["docs/crit.md"] }),
    (e) => e.code === "E_SCOPE" || e.code === "E_BUDGET",
    "read subset is enforced in pinning (write mismatch fires first here)",
  )
})

function cliIn(cwd, args) {
  const env = { ...process.env }
  delete env.NODE_TEST_CONTEXT
  delete env.DW_RETURN_KEY
  const res = spawnSync(process.execPath, [join(root, "dist", "cli.js"), ...args], {
    cwd, shell: false, encoding: "utf8", env,
  })
  let json = null
  const out = (res.stdout ?? "").trim()
  if (out) {
    try { json = JSON.parse(out.split("\n").pop()) } catch { json = null }
  }
  return { status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "", json }
}

test("CLI expand appends an authorized expansion and refuses unauthorized ones", { timeout: 240000 }, async () => {
  const parent = await mkdtemp(join(tmpdir(), "dw-context-expand-"))
  const proj = join(parent, "proj")
  await mkdir(proj, { recursive: true })
  const ledgerDir = join(proj, ".delta-woven")
  await init(ledgerDir)
  // CLI expand requires the owner secret; create it as initProject would.
  const { randomBytes } = await import("node:crypto")
  const { writeFile: wf } = await import("node:fs/promises")
  await wf(join(ledgerDir, "private", "owner.key"), randomBytes(32).toString("hex") + "\n", { mode: 0o600 })

  const objectsDir = join(ledgerDir, "objects")
  const critText = "Feature criterion: add returns sum\nGlobal invariant: add is exported\n"
  const otherText = "export function addAll(xs) { return xs.length }\nexport const label = 'sum'\n"
  const calcText = "export function add(a, b) { return a - b }\n"
  const refs = new Map()
  for (const [p, c] of Object.entries({
    "docs/crit.md": critText,
    "src/calc.mjs": calcText,
    "src/other.mjs": otherText,
    "test/disprove.test.mjs": DISPROVE_TEST,
    "test/global.test.mjs": GLOBAL_TEST,
  })) {
    const b = enc(c)
    await put(objectsDir, b)
    refs.set(p, fileRef(p, b))
  }
  const tree = { git: "a".repeat(40), files: [...refs.values()].sort((x, y) => (x.path < y.path ? -1 : 1)) }
  const treeH = await put(objectsDir, enc(canonical(tree)))
  const livePolicy = { rules: ["rule-1"], deny: [], gates: [globalGate], max_fixes: 2, spend_micros: 0 }
  const livePolicyH = await put(objectsDir, enc(canonical(livePolicy)))
  const READ = ["docs/crit.md", "src/calc.mjs", "src/other.mjs", "test/calc.test.mjs", "test/disprove.test.mjs", "test/global.test.mjs"]
  const contract = {
    task: "DW-001", version: 1, previous: null, request: "Fix add remove leak probe",
    base: treeH, policy: livePolicyH, deps: [], read: READ, modify: ["src/calc.mjs", "test/calc.test.mjs"],
    protect: ["test/disprove.test.mjs", "test/global.test.mjs"], must: ["crit-1", "rule-1"], terms: ["add"],
    gates: [calcGate, qaGate], release: "software", rollback: "Revert the candidate commit",
  }
  const contractH = hash(contract)
  const ALL_TRIGGERS = ["command", "contract", "dependency", "environment", "evidence", "policy", "tree"]
  const decision = (claim, outcome, facts, evidence) => ({
    claim, assumptions: ["operator checked"], facts, evidence, outcome, invalidate_on: [...ALL_TRIGGERS], scope: "software",
  })
  const items = [
    { id: "crit-1", task: "DW-001", kind: "contract", span: spanOf(refs.get("docs/crit.md"), critText, 1), tags: ["add"], links: ["rule-1"], roles: ["architect", "builder", "qa"] },
    { id: "linked-1", task: "DW-001", kind: "source", span: spanOf(refs.get("src/calc.mjs"), calcText, 1), tags: [], links: [], roles: ["architect", "builder", "qa"] },
    { id: "opt-a", task: "DW-001", kind: "source", span: spanOf(refs.get("src/other.mjs"), otherText, 1), tags: ["add"], links: [], roles: ["architect", "builder", "qa"] },
    { id: "opt-b", task: "DW-001", kind: "source", span: spanOf(refs.get("src/other.mjs"), otherText, 2), tags: [], links: [], roles: ["architect", "builder", "qa"] },
    { id: "rule-1", task: "DW-001", kind: "rule", span: spanOf(refs.get("docs/crit.md"), critText, 2), tags: [], links: [], roles: ["architect", "builder", "qa"] },
  ]
  items.sort((a, b) => (a.id < b.id ? -1 : 1))
  const maint = { actor: "maintainer", principal: "owner", grant: null }
  let rev = 0
  const app = async (delta, caller) => {
    const r = await append(ledgerDir, delta, caller)
    rev = r.receipt.rev
    return r
  }
  const archFiles = [refs.get("docs/crit.md"), refs.get("src/calc.mjs"), refs.get("src/other.mjs")].sort((a, b) => (a.path < b.path ? -1 : 1))
  await app({
    schema: "dw/1", id: "arch-1", task: "archive", actor: "maintainer", principal: "owner",
    expected_rev: rev, contract: null, grant: null, policy: hash({ rules: [], deny: [], gates: [], max_fixes: 2, spend_micros: 0 }),
    body: { op: "archive", files: archFiles, items, cases: [] },
  }, maint)
  const approval = { contract: contractH, policy: contract.policy, base: contract.base, approved: true }
  const approvalH = await put(objectsDir, enc(canonical(approval)))
  await app({
    schema: "dw/1", id: "plan-1", task: "DW-001", actor: "architect", principal: "astra",
    expected_rev: rev, contract: contractH, grant: null, policy: contract.policy,
    body: { op: "plan", contract, decision: decision("Approve contract.", "PASS", [spanOf(refs.get("docs/crit.md"), critText, 1)], [approvalH]) },
  }, { actor: "architect", principal: "astra", grant: null })

  const rights = { read: READ, write: contract.modify, items: ["crit-1", "opt-a", "opt-b", "rule-1"], expand: [], reason: null }
  const grant = {
    id: "grant-b1", principal: "ember", role: "builder", contract: contractH, target: treeH,
    budget: 16384, permissions: rights, transport: "manual", calls: 1, spend_micros: 0,
  }
  const entryOf = (id, text) => ({ id, digest: sha(enc(text)), text })
  const manualPacket = {
    schema: "packet/1", rules: [entryOf("rule-1", "Global invariant: add is exported")],
    task: "DW-001", role: "builder", rev, contract, policy: livePolicy, target: treeH,
    changes: [], deps: [], blockers: [], rights,
    required: [entryOf("crit-1", "Feature criterion: add returns sum")],
    optional: [], omitted: [], instruction: "Implement only modify. Return build evidence.",
  }
  const packetH = await put(objectsDir, enc(canonical(manualPacket)))
  await app({
    schema: "dw/1", id: "dispatch-1", task: "DW-001", actor: "maintainer", principal: "owner",
    expected_rev: rev, contract: contractH, grant: "grant-b1", policy: contract.policy,
    body: { op: "dispatch", grant, packet: packetH },
  }, maint)
  assert.equal(rev, 3)

  const permFile = join(parent, "expand-permissions.json")
  const expandedRights = { ...rights, expand: ["opt-a"], reason: "need the other implementation" }
  await writeFile(permFile, canonical(expandedRights))
  const outDir = join(parent, "expanded-out")
  const expanded = cliIn(proj, ["expand", "--task", "DW-001", "--permissions", permFile, "--expected-rev", "3", "--out", outDir, "--json"])
  assert.equal(expanded.status, 0, expanded.stdout + expanded.stderr)
  assert.equal(expanded.json.receipt.rev, 4)
  assert.ok(expanded.json.packet)
  const expandedPacket = JSON.parse(await readFile(join(outDir, "prompt.txt"), "utf8"))
  assert.deepEqual(expandedPacket.required.map((e) => e.id).filter((id) => id === "opt-a"), ["opt-a"])
  assert.deepEqual(expandedPacket.rights.expand, ["opt-a"])
  assert.equal(expandedPacket.rev, 3)
  assert.equal(hash(expandedPacket), expanded.json.packet)
  const trace = JSON.parse(await readFile(join(ledgerDir, "private", "packets", expanded.json.packet + ".json"), "utf8"))
  assert.deepEqual(trace.selected, expandedPacket.optional.map((e) => e.id))
  assert.equal(trace.packet, expanded.json.packet)
  assert.ok(trace.bytes > 0 && trace.capacity > 0)
  assert.ok(existsSync(join(outDir, "packet.json")))

  // Non-superset expansion is refused.
  const shrinkFile = join(parent, "shrink.json")
  await writeFile(shrinkFile, canonical({ ...rights, expand: [], reason: "again" }))
  const shrink = cliIn(proj, ["expand", "--task", "DW-001", "--permissions", shrinkFile, "--expected-rev", "4", "--out", join(parent, "out-shrink"), "--json"])
  assert.equal(shrink.status, 3, shrink.stdout)
  assert.equal(shrink.json.code, "E_SCOPE")

  // Expansion to an item outside the grant pool is refused identically.
  const unauthorizedFile = join(parent, "unauthorized.json")
  await writeFile(unauthorizedFile, canonical({ ...rights, expand: ["linked-1", "opt-a"], reason: "reach outside" }))
  const unauthorized = cliIn(proj, ["expand", "--task", "DW-001", "--permissions", unauthorizedFile, "--expected-rev", "4", "--out", join(parent, "out-unauth"), "--json"])
  assert.equal(unauthorized.status, 3, unauthorized.stdout)
  assert.equal(unauthorized.json.code, "E_SCOPE")
  assert.equal((await replay(ledgerDir)).state.rev, 4, "refusals issue no event")
  void readFileSync
})
