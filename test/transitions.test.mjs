import test from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { tmpdir, arch as osArch, platform as osPlatform, release as osRelease } from "node:os"
import { fileURLToPath } from "node:url"
import { canonical, hash, sha, normalizeText, textLines } from "../dist/canonical.js"
import { init, replay, append } from "../dist/ledger.js"
import { put, fileRef } from "../dist/objects.js"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const enc = (s) => new TextEncoder().encode(s)
const ALL_TRIGGERS = ["command", "contract", "dependency", "environment", "evidence", "policy", "tree"]
const DEFAULT_POLICY = { rules: [], deny: [], gates: [], max_fixes: 2, spend_micros: 0 }

const SRC_V0 = "// leak probe\nexport function add(a, b) { return a - b }\n"
const SRC_V1 = "// leak probe\nexport function add(a, b) { return a + b }\n"
const SRC_V2 = "export function add(a, b) { return a + b }\n"
const SRC_V3 = "// reviewed marker\nexport function add(a, b) { return a + b }\n"
const CALC_TEST = [
  "import test from 'node:test'",
  "import assert from 'node:assert/strict'",
  "import { add } from '../src/calc.mjs'",
  "test('add returns sum', () => { assert.equal(add(2, 3), 5) })",
  "",
].join("\n")
const GLOBAL_TEST = [
  "import test from 'node:test'",
  "import assert from 'node:assert/strict'",
  "import { add } from '../src/calc.mjs'",
  "test('global invariant add exported', () => { assert.equal(typeof add, 'function'); assert.equal(add(10, 5), 15) })",
  "",
].join("\n")
const DISPROVE_TEST = [
  "import test from 'node:test'",
  "import assert from 'node:assert/strict'",
  "import { readFileSync } from 'node:fs'",
  "test('no leak probe remains', () => { const s = readFileSync(new URL('../src/calc.mjs', import.meta.url), 'utf8'); assert.ok(!s.includes('leak probe')) })",
  "",
].join("\n")
const EXTRA_TEST = [
  "import test from 'node:test'",
  "import assert from 'node:assert/strict'",
  "import { readFileSync } from 'node:fs'",
  "test('reviewed marker present', () => { const s = readFileSync(new URL('../src/calc.mjs', import.meta.url), 'utf8'); assert.ok(s.includes('reviewed marker')) })",
  "",
].join("\n")
const CRIT_LINES = ["Feature criterion: add returns sum", "Global invariant: add is exported"]
const CRIT_MD = CRIT_LINES.join("\n") + "\n"

async function tempDir(prefix) {
  return mkdtemp(join(tmpdir(), prefix))
}

function classifyTap(stdoutText, exit, timedOut) {
  if (timedOut || exit === null) return "UNKNOWN"
  const counters = {}
  for (const line of stdoutText.split("\n")) {
    const m = /^# (tests|pass|fail|cancelled|skipped|todo) ([0-9]+)$/.exec(line)
    if (m) counters[m[1]] = Number(m[2])
  }
  for (const k of ["tests", "pass", "fail", "cancelled", "skipped", "todo"]) {
    if (!(k in counters)) return "UNKNOWN"
  }
  if (exit === 0) {
    if (counters.fail > 0) return "UNKNOWN"
    if (counters.skipped > 0 || counters.todo > 0) return "SKIPPED"
    if (counters.cancelled > 0) return "UNKNOWN"
    return "PASS"
  }
  if (exit === 1) return counters.fail > 0 ? "FAIL" : "UNKNOWN"
  return "UNKNOWN"
}

function spanOf(ref, contentText, lineNo) {
  const lines = textLines(normalizeText(enc(contentText)))
  return { file: ref, first: lineNo, last: lineNo, digest: sha(enc(lines[lineNo - 1])) }
}

function decision(claim, outcome, scope, facts, evidence) {
  return { claim, assumptions: ["Base tree and pins were operator checked"], facts, evidence, outcome, invalidate_on: [...ALL_TRIGGERS], scope }
}

test("historical WP-02/03/27 fixture cases replay without live tasks", { timeout: 240000 }, async () => {
  const dir = await tempDir("dw-trans-hist-")
  const res = spawnSync(process.execPath, ["scripts/fixture.mjs", dir], { cwd: root, encoding: "utf8" })
  assert.equal(res.status, 0, res.stderr)
  const rep = await replay(dir)
  assert.equal(rep.state.tasks.length, 0)
  assert.equal(rep.state.cases.length, 5)
  const byWp = rep.state.cases.map((c) => c.wp + ":" + c.label)
  assert.deepEqual(byWp, [
    "WP-02:FAIL_BUILDER_FIX",
    "WP-03:ORDER_VIOLATION",
    "WP-02:PASS",
    "WP-27:HOLD",
    "WP-27:PASS",
  ])
  const hold = rep.state.cases.find((c) => c.wp === "WP-27" && c.label === "HOLD")
  assert.equal(hold.scope, "default")
  assert.deepEqual(hold.pending, ["measurements", "priming"])
  assert.equal(rep.state.outbox.length, 0)
  assert.equal(rep.state.samples.length, 0)
})

test("live-style trace: archive, plan, dispatch, pause/resume, red/green, leak repair, stale propagation, held default to opt-in", { timeout: 240000 }, async (t) => {
  const dir = await tempDir("dw-trans-store-")
  await init(dir)
  const objectsDir = join(dir, "objects")
  const putJson = async (obj) => {
    const h = hash(obj)
    await put(objectsDir, enc(canonical(obj)))
    return h
  }
  const putBytes = async (bytes) => put(objectsDir, bytes)

  // ---- source trees -------------------------------------------------------
  const filesOf = (entries) => Object.entries(entries).map(([p, c]) => ({ path: p, content: c }))
  async function storeTree(git, entries) {
    const sorted = filesOf(entries).sort((a, b) => (a.path < b.path ? -1 : 1))
    const refs = []
    const byPath = new Map()
    for (const f of sorted) {
      const bytes = enc(f.content)
      await putBytes(bytes)
      const ref = fileRef(f.path, bytes)
      refs.push(ref)
      byPath.set(f.path, { ref, content: f.content })
    }
    const tree = { git, files: refs }
    const h = await putJson(tree)
    return { tree, hash: h, byPath }
  }
  const gitA = "a".repeat(40), gitB = "b".repeat(40), gitC = "c".repeat(40), gitD = "d".repeat(40)
  const T0 = await storeTree(gitA, { "src/calc.mjs": SRC_V0, "test/global.test.mjs": GLOBAL_TEST, "test/disprove.test.mjs": DISPROVE_TEST })
  const Tred1 = await storeTree(gitA, { "src/calc.mjs": SRC_V0, "test/calc.test.mjs": CALC_TEST, "test/global.test.mjs": GLOBAL_TEST, "test/disprove.test.mjs": DISPROVE_TEST })
  const T1 = await storeTree(gitB, { "src/calc.mjs": SRC_V1, "test/calc.test.mjs": CALC_TEST, "test/global.test.mjs": GLOBAL_TEST, "test/disprove.test.mjs": DISPROVE_TEST })
  const T2 = await storeTree(gitC, { "src/calc.mjs": SRC_V2, "test/calc.test.mjs": CALC_TEST, "test/global.test.mjs": GLOBAL_TEST, "test/disprove.test.mjs": DISPROVE_TEST })
  const TredX = await storeTree(gitC, { "src/calc.mjs": SRC_V2, "test/calc.test.mjs": CALC_TEST, "test/disprove.test.mjs": DISPROVE_TEST, "test/extra.test.mjs": EXTRA_TEST, "test/global.test.mjs": GLOBAL_TEST })
  const T3 = await storeTree(gitD, { "src/calc.mjs": SRC_V3, "test/calc.test.mjs": CALC_TEST, "test/disprove.test.mjs": DISPROVE_TEST, "test/extra.test.mjs": EXTRA_TEST, "test/global.test.mjs": GLOBAL_TEST })

  // ---- gates / policy -----------------------------------------------------
  const globalGate = { id: "global.invariant", criterion: "Global add invariant holds", lane: "test", argv: ["node", "--test", "--test-reporter=tap", "test/global.test.mjs"], timeout_ms: 120000 }
  const calcGate = { id: "calc.local", criterion: "add returns the sum", lane: "test", argv: ["node", "--test", "--test-reporter=tap", "test/calc.test.mjs"], timeout_ms: 120000 }
  const extraGate = { id: "extra.local", criterion: "Reviewed marker present in source", lane: "test", argv: ["node", "--test", "--test-reporter=tap", "test/extra.test.mjs"], timeout_ms: 120000 }
  const qaGate = { id: "qa.disprove", criterion: "Independent disproof: no leak probe remains", lane: "test", argv: ["node", "--test", "--test-reporter=tap", "test/disprove.test.mjs"], timeout_ms: 120000 }
  const humanGate = { id: "human.release", criterion: "Owner physically inspected the release", lane: "human", argv: [], timeout_ms: 0 }
  const livePolicy = { rules: ["rule-1"], deny: [], gates: [globalGate], max_fixes: 2, spend_micros: 0 }
  const livePolicyH = await putJson(livePolicy)

  const READ_MAIN = ["src/calc.mjs", "test/calc.test.mjs", "test/disprove.test.mjs", "test/global.test.mjs"]
  const READ_X = ["src/calc.mjs", "test/calc.test.mjs", "test/disprove.test.mjs", "test/extra.test.mjs", "test/global.test.mjs"]
  function makeContract(over) {
    return {
      task: "DW-001", version: 1, previous: null, request: "Fix add and remove the leak probe",
      base: T0.hash, policy: livePolicyH, deps: [], read: READ_MAIN,
      modify: ["src/calc.mjs", "test/calc.test.mjs"], protect: ["test/disprove.test.mjs", "test/global.test.mjs"],
      must: ["crit-1", "rule-1"], terms: ["add"], gates: [calcGate, qaGate],
      release: "software", rollback: "Revert the candidate commit", ...over,
    }
  }
  const contract1 = makeContract({})

  // ---- archive --------------------------------------------------------------
  let rev = 0
  const appendOk = async (delta, caller) => {
    const pos = delta
    void pos
    const res = await append(dir, delta, caller)
    assert.equal(res.duplicate, false, "unexpected duplicate for " + delta.id)
    rev = res.receipt.rev
    return res
  }
  const appendFail = async (delta, caller, code) => {
    const beforeRev = rev
    await assert.rejects(append(dir, delta, caller), (e) => e.code === code, delta.id + " expected " + code)
    assert.equal(rev, beforeRev)
  }
  const deltaOf = (body, o) => ({
    schema: "dw/1", id: o.id, task: o.task, actor: o.actor, principal: o.principal,
    expected_rev: rev, contract: o.contract ?? null, grant: o.grant ?? null,
    policy: o.policy ?? livePolicyH, body,
  })
  const maintainer = { actor: "maintainer", principal: "owner", grant: null }
  const architect = { actor: "architect", principal: "astra", grant: null }
  const kernel = { actor: "kernel", principal: "local", grant: null }
  const asBuilder = (g) => ({ actor: "builder", principal: "ember", grant: g })
  const asQa = (g) => ({ actor: "qa", principal: "particle", grant: g })
  const getTask = async (id) => (await replay(dir)).state.tasks.find((x) => x.id === id)

  const fixtureFiles = []
  const fixtureByPath = new Map()
  for (const name of ["BUILD_LOG.md", "PROGRESS.md", "QA_REPORT.md", "SPEC.md"]) {
    const bytes = await readFile(join(root, "fixtures", "mpv", name))
    await putBytes(bytes)
    const ref = fileRef(name, bytes)
    fixtureFiles.push(ref)
    fixtureByPath.set(name, { ref, text: normalizeText(bytes) })
  }
  const critBytes = enc(CRIT_MD)
  await putBytes(critBytes)
  const critRef = fileRef("docs/crit.md", critBytes)
  const critSpan = (n) => spanOf(critRef, CRIT_MD, n)
  const archiveFiles = [...fixtureFiles, critRef].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.raw < b.raw ? -1 : 1))
  // (path, raw) ascending order is required; verify the sort above is by path then raw
  archiveFiles.sort((a, b) => a.path !== b.path ? (a.path < b.path ? -1 : 1) : (a.raw < b.raw ? -1 : a.raw > b.raw ? 1 : 0))
  for (const f of archiveFiles) void f
  const items = [
    { id: "crit-1", task: "DW-001", kind: "contract", span: critSpan(1), tags: ["add"], links: ["rule-1"], roles: ["architect", "builder", "qa"] },
    { id: "rule-1", task: "DW-001", kind: "rule", span: critSpan(2), tags: [], links: [], roles: ["architect", "builder", "qa"] },
  ]
  const histRows = [
    { wp: "WP-02", file: "QA_REPORT.md", line: 1, label: "FAIL_BUILDER_FIX", revision: "e3fabfd", scope: "software", pending: [] },
    { wp: "WP-03", file: "PROGRESS.md", line: 1, label: "ORDER_VIOLATION", revision: "unknown", scope: "software", pending: ["dependency"] },
    { wp: "WP-02", file: "QA_REPORT.md", line: 2, label: "PASS", revision: "ba9fb1c", scope: "software", pending: ["browser"] },
    { wp: "WP-27", file: "QA_REPORT.md", line: 3, label: "HOLD", revision: "unknown", scope: "default", pending: ["measurements", "priming"] },
    { wp: "WP-27", file: "QA_REPORT.md", line: 4, label: "PASS", revision: "0f8e6b8", scope: "opt-in", pending: ["audio", "browser", "display", "return", "reveal", "samples"] },
  ]
  const histCases = histRows.map((r) => ({
    wp: r.wp,
    source: spanOf(fixtureByPath.get(r.file).ref, fixtureByPath.get(r.file).text, r.line),
    label: r.label, revision: r.revision, scope: r.scope, pending: r.pending,
  }))

  await t.test("archive maintainer provenance with WP histories", async () => {
    const d = deltaOf(
      { op: "archive", files: archiveFiles, items, cases: histCases },
      { id: "arch-1", task: "archive", actor: "maintainer", principal: "owner", policy: hash(DEFAULT_POLICY) },
    )
    await appendOk(d, maintainer)
    const st = (await replay(dir)).state
    assert.equal(st.cases.length, 5)
    assert.equal(st.items.length, 2)
    assert.ok(st.files.some((f) => f.path === "docs/crit.md"))
    assert.equal(st.tasks.length, 0)
  })

  // ---- helpers needing state ---------------------------------------------
  async function makePlan(contract, planId) {
    const approval = { contract: hash(contract), policy: contract.policy, base: contract.base, approved: true }
    const apprH = await putJson(approval)
    const dec = decision("Approve contract.", "PASS", contract.release, [critSpan(1)], [apprH])
    return deltaOf(
      { op: "plan", contract, decision: dec },
      { id: planId, task: contract.task, actor: "architect", principal: "astra", contract: hash(contract), policy: contract.policy },
    )
  }
  function entryOf(id, text) {
    return { id, digest: sha(enc(text)), text }
  }
  async function makePacket(role, task, packetRev, target, contract, rights, changes) {
    const instruction = role === "builder"
      ? "Implement only modify. Return build evidence."
      : role === "qa"
        ? "Disprove each criterion independently. Return judge evidence."
        : "Review constraints. Return a contract proposal."
    const packet = {
      schema: "packet/1",
      rules: [entryOf("rule-1", CRIT_LINES[1])],
      task, role, rev: packetRev, contract, policy: livePolicy, target,
      changes, deps: contract.deps, blockers: [],
      rights, required: [entryOf("crit-1", CRIT_LINES[0])], optional: [], omitted: [], instruction,
    }
    return putJson(packet)
  }
  function makeGrant(id, principal, role, contractH, targetH, permissions, transport = "manual") {
    return {
      id, principal, role, contract: contractH, target: targetH, budget: 8192,
      permissions, transport, calls: 1, spend_micros: 0,
    }
  }

  let judgePassHash = null
  let contract2 = null
  const shared = {}

  await t.test("plan DW-001 pinned by owner-approved ECD", async () => {
    await appendOk(await makePlan(contract1, "plan-1"), architect)
    const task = await getTask("DW-001")
    assert.equal(task.status, "ready")
    assert.equal(task.target, T0.hash)
    assert.equal(task.contract, hash(contract1))
  })

  await t.test("premature dependency plan is rejected E_DEP", async () => {
    contract2 = makeContract({
      task: "DW-002", request: "Dependent follow-up work",
      deps: [{ task: "DW-001", contract: hash(contract1), target: T2.hash, verdict: "e".repeat(64) }],
    })
    await appendFail(await makePlan(contract2, "plan-2-premature"), architect, "E_DEP")
    assert.equal(await getTask("DW-002"), undefined)
  })

  await t.test("wrong-role plan by maintainer is rejected E_AUTH", async () => {
    const wrong = await makePlan(contract1, "plan-wrong-role")
    const asMaintainer = { ...wrong, actor: "maintainer", principal: "owner" }
    await appendFail(asMaintainer, maintainer, "E_AUTH")
  })

  await t.test("builder dispatch, pause, run-while-paused denial, resume", async () => {
    const rights = { read: contract1.read, write: contract1.modify, items: contract1.must, expand: [], reason: null }
    const grant = makeGrant("grant-b1", "ember", "builder", hash(contract1), T0.hash, rights)
    const packetH = await makePacket("builder", "DW-001", rev, T0.hash, contract1, rights, [])
    await appendOk(
      deltaOf({ op: "dispatch", grant, packet: packetH },
        { id: "dispatch-b1", task: "DW-001", actor: "maintainer", principal: "owner", contract: hash(contract1), grant: grant.id }),
      maintainer,
    )
    let task = await getTask("DW-001")
    assert.equal(task.status, "building")
    assert.equal(task.active.id, "grant-b1")
    const st0 = (await replay(dir)).state
    assert.equal(st0.outbox.length, 0, "manual transport creates no mail and zero provider requests")

    const checkpoint = { contract: hash(contract1), target: T0.hash, packet: packetH, grant: "grant-b1", runs: [], reason: "quota", retry_at: 1893456000 }
    const cpH = await putJson(checkpoint)
    await appendOk(
      deltaOf({ op: "pause", reason: "quota", retry_at: 1893456000, checkpoint: cpH },
        { id: "pause-1", task: "DW-001", actor: "kernel", principal: "local", contract: hash(contract1), grant: "grant-b1" }),
      kernel,
    )
    task = await getTask("DW-001")
    assert.equal(task.pause, cpH)

    // A run while paused must fail closed.
    const red = await makeRun({ grantId: "grant-b1", gate: calcGate, targetH: Tred1.hash, files: Tred1.byPath, receipt: { base: gitA, head: gitA, paths: ["test/calc.test.mjs"], clean: false } })
    await appendFail(
      deltaOf({ op: "run", run: red.run },
        { id: "run-red-1", task: "DW-001", actor: "kernel", principal: "local", contract: hash(contract1), grant: "grant-b1" }),
      kernel, "E_STATE",
    )

    await appendOk(
      deltaOf({ op: "resume", checkpoint: cpH },
        { id: "resume-1", task: "DW-001", actor: "maintainer", principal: "owner", contract: hash(contract1), grant: "grant-b1" }),
      maintainer,
    )
    task = await getTask("DW-001")
    assert.equal(task.pause, null)
    // stash red run for the next subtest via closure on t context object
    shared.red1 = red
  })

  async function makeRun({ grantId, gate, targetH, files, receipt }) {
    const checkout = await tempDir("dw-trans-checkout-")
    for (const [p, entry] of files.entries()) {
      const dest = join(checkout, p)
      await mkdir(dirname(dest), { recursive: true })
      await writeFile(dest, entry.content)
    }
    const childEnv = { ...process.env }
    delete childEnv.NODE_TEST_CONTEXT
    const res = spawnSync(process.execPath, ["--test", "--test-reporter=tap", gate.argv[3]], {
      cwd: checkout, shell: false, timeout: 120000, env: childEnv,
    })
    const stdout = Buffer.from(res.stdout ?? [])
    const stderr = Buffer.from(res.stderr ?? [])
    const exit = typeof res.status === "number" ? res.status : null
    const timedOut = exit === null
    const outcome = timedOut ? "UNKNOWN" : classifyTap(stdout.toString("utf8"), exit, timedOut)
    const receiptH = await putJson(receipt)
    const envObj = {
      node: process.version, os: osPlatform() + " " + osRelease(), arch: osArch(),
      lock: null, runner: sha(enc("node-test-runner")), git_receipt: receiptH,
    }
    const envH = await putJson(envObj)
    const stdoutH = await putBytes(stdout)
    const stderrH = await putBytes(stderr)
    const run = {
      grant: grantId, gate: gate.id, target: targetH, env: envH, command: hash(gate),
      exit, stdout: stdoutH, stderr: stderrH, timed_out: timedOut, outcome,
    }
    return { run, runHash: hash(run) }
  }

  await t.test("red local regression on test-addition tree, then green final runs", async () => {
    const red = shared.red1
    assert.equal(red.run.outcome, "FAIL")
    assert.equal(red.run.exit, 1)
    await appendOk(
      deltaOf({ op: "run", run: red.run },
        { id: "run-red-1", task: "DW-001", actor: "kernel", principal: "local", contract: hash(contract1), grant: "grant-b1" }),
      kernel,
    )
    const receipt1 = { base: gitA, head: gitB, paths: ["src/calc.mjs", "test/calc.test.mjs"], clean: true }
    const fCalc = await makeRun({ grantId: "grant-b1", gate: calcGate, targetH: T1.hash, files: T1.byPath, receipt: receipt1 })
    const fGlobal = await makeRun({ grantId: "grant-b1", gate: globalGate, targetH: T1.hash, files: T1.byPath, receipt: receipt1 })
    assert.equal(fCalc.run.outcome, "PASS")
    assert.equal(fGlobal.run.outcome, "PASS")
    await appendOk(deltaOf({ op: "run", run: fCalc.run }, { id: "run-b1-calc", task: "DW-001", actor: "kernel", principal: "local", contract: hash(contract1), grant: "grant-b1" }), kernel)
    await appendOk(deltaOf({ op: "run", run: fGlobal.run }, { id: "run-b1-global", task: "DW-001", actor: "kernel", principal: "local", contract: hash(contract1), grant: "grant-b1" }), kernel)
    shared.final1 = [fCalc, fGlobal]
  })

  await t.test("builder build submits candidate with ECD evidence", async () => {
    const [fCalc, fGlobal] = shared.final1
    const changes = [
      { path: "src/calc.mjs", before: T0.byPath.get("src/calc.mjs").ref.raw, after: T1.byPath.get("src/calc.mjs").ref.raw },
      { path: "test/calc.test.mjs", before: null, after: T1.byPath.get("test/calc.test.mjs").ref.raw },
    ]
    const srcRef = T1.byPath.get("src/calc.mjs").ref
    const dec = decision("Submit implementation.", "PASS", "software", [spanOf(srcRef, SRC_V1, 2)], [fCalc.runHash, fGlobal.runHash])
    await appendOk(
      deltaOf({ op: "build", target: T1.hash, changes, decision: dec },
        { id: "build-1", task: "DW-001", actor: "builder", principal: "ember", contract: hash(contract1), grant: "grant-b1" }),
      asBuilder("grant-b1"),
    )
    const task = await getTask("DW-001")
    assert.equal(task.status, "review")
    assert.equal(task.target, T1.hash)
    assert.equal(task.active, null)
    shared.changes1 = changes
    shared.build1Hash = task.build
  })

  await t.test("wrong-role judge by builder is rejected E_AUTH", async () => {
    const dec = decision("PASS", "PASS", "software", [spanOf(T1.byPath.get("src/calc.mjs").ref, SRC_V1, 2)], ["f".repeat(64)])
    const wrong = deltaOf({ op: "judge", verdict: "PASS", decision: dec },
      { id: "judge-wrong", task: "DW-001", actor: "builder", principal: "ember", contract: hash(contract1), grant: "grant-b1" })
    await appendFail(wrong, asBuilder("grant-b1"), "E_AUTH")
  })

  await t.test("independent QA leak check fails despite green builder tests; PASS verdict rejected", async () => {
    const rights = { read: contract1.read, write: [], items: contract1.must, expand: [], reason: null }
    const grant = makeGrant("grant-q1", "particle", "qa", hash(contract1), T1.hash, rights)
    const packetH = await makePacket("qa", "DW-001", rev, T1.hash, contract1, rights, shared.changes1)
    await appendOk(
      deltaOf({ op: "dispatch", grant, packet: packetH },
        { id: "dispatch-q1", task: "DW-001", actor: "maintainer", principal: "owner", contract: hash(contract1), grant: grant.id }),
      maintainer,
    )
    const receipt1 = { base: gitA, head: gitB, paths: ["src/calc.mjs", "test/calc.test.mjs"], clean: true }
    const qaCalc = await makeRun({ grantId: "grant-q1", gate: calcGate, targetH: T1.hash, files: T1.byPath, receipt: receipt1 })
    const qaGlobal = await makeRun({ grantId: "grant-q1", gate: globalGate, targetH: T1.hash, files: T1.byPath, receipt: receipt1 })
    const qaDis = await makeRun({ grantId: "grant-q1", gate: qaGate, targetH: T1.hash, files: T1.byPath, receipt: receipt1 })
    assert.equal(qaCalc.run.outcome, "PASS")
    assert.equal(qaGlobal.run.outcome, "PASS")
    assert.equal(qaDis.run.outcome, "FAIL", "independent leak check must fail")
    for (const [id, r] of [["run-q1-calc", qaCalc], ["run-q1-global", qaGlobal], ["run-q1-dis", qaDis]]) {
      await appendOk(deltaOf({ op: "run", run: r.run }, { id, task: "DW-001", actor: "kernel", principal: "local", contract: hash(contract1), grant: "grant-q1" }), kernel)
    }
    shared.qa1Runs = [qaCalc, qaGlobal, qaDis]
    const srcRef = T1.byPath.get("src/calc.mjs").ref
    const badDec = decision("PASS", "FAIL", "software", [spanOf(srcRef, SRC_V1, 1)], [qaCalc.runHash, qaGlobal.runHash, qaDis.runHash])
    await appendFail(
      deltaOf({ op: "judge", verdict: "PASS", decision: badDec },
        { id: "judge-bad-pass", task: "DW-001", actor: "qa", principal: "particle", contract: hash(contract1), grant: "grant-q1" }),
      asQa("grant-q1"), "E_CLAIM",
    )
  })

  await t.test("judge FAIL_BUILDER_FIX increments bounded fixes and sets fix", async () => {
    const [qaCalc, qaGlobal, qaDis] = shared.qa1Runs
    const srcRef = T1.byPath.get("src/calc.mjs").ref
    const dec = decision("FAIL_BUILDER_FIX", "FAIL", "software", [spanOf(srcRef, SRC_V1, 1)], [qaCalc.runHash, qaGlobal.runHash, qaDis.runHash])
    await appendOk(
      deltaOf({ op: "judge", verdict: "FAIL_BUILDER_FIX", decision: dec },
        { id: "judge-1", task: "DW-001", actor: "qa", principal: "particle", contract: hash(contract1), grant: "grant-q1" }),
      asQa("grant-q1"),
    )
    const task = await getTask("DW-001")
    assert.equal(task.status, "fix")
    assert.equal(task.fixes, 1)
  })

  await t.test("outbox transitions, lost ack blocks resume, reconciliation restores it", async () => {
    const rights = { read: contract1.read, write: contract1.modify, items: contract1.must, expand: [], reason: null }
    const grant = makeGrant("grant-b2", "ember", "builder", hash(contract1), T1.hash, rights, "opencode")
    const packetH = await makePacket("builder", "DW-001", rev, T1.hash, contract1, rights, [])
    await appendOk(
      deltaOf({ op: "dispatch", grant, packet: packetH },
        { id: "dispatch-b2", task: "DW-001", actor: "maintainer", principal: "owner", contract: hash(contract1), grant: grant.id }),
      maintainer,
    )
    const mailKey = hash({ contract: hash(contract1), grant: "grant-b2", packet: packetH })
    let st = (await replay(dir)).state
    const mail = st.outbox.find((m) => m.key === mailKey)
    assert.ok(mail && mail.state === "pending", "pending mail created atomically")

    const delivery = async (id, state) => {
      const receipt = { key: mailKey, detail: state }
      const receiptH = await putJson(receipt)
      return deltaOf({ op: "delivery", key: mailKey, state, receipt: receiptH },
        { id, task: "DW-001", actor: "kernel", principal: "local", contract: hash(contract1), grant: null })
    }
    // forbidden: pending -> acked directly
    await appendFail(await delivery("delivery-forbidden", "acked"), kernel, "E_STATE")
    await appendOk(await delivery("delivery-sent", "sent"), kernel)
    await appendOk(await delivery("delivery-unknown", "unknown"), kernel)

    const checkpoint = { contract: hash(contract1), target: T1.hash, packet: packetH, grant: "grant-b2", runs: [], reason: "disconnect", retry_at: null }
    const cpH = await putJson(checkpoint)
    await appendOk(
      deltaOf({ op: "pause", reason: "disconnect", retry_at: null, checkpoint: cpH },
        { id: "pause-2", task: "DW-001", actor: "kernel", principal: "local", contract: hash(contract1), grant: "grant-b2" }),
      kernel,
    )
    await appendFail(
      deltaOf({ op: "resume", checkpoint: cpH },
        { id: "resume-blocked", task: "DW-001", actor: "maintainer", principal: "owner", contract: hash(contract1), grant: "grant-b2" }),
      maintainer, "E_STATE",
    )
    // reconciliation while paused, then resume succeeds
    await appendOk(await delivery("delivery-acked", "acked"), kernel)
    await appendOk(
      deltaOf({ op: "resume", checkpoint: cpH },
        { id: "resume-2", task: "DW-001", actor: "maintainer", principal: "owner", contract: hash(contract1), grant: "grant-b2" }),
      maintainer,
    )
    // forbidden: terminal acked mail cannot move again
    await appendFail(await delivery("delivery-after-terminal", "sent"), kernel, "E_STATE")
    shared.repairPacket = packetH
  })

  await t.test("bounded repair build removes leak on retained regression", async () => {
    const receipt2 = { base: gitB, head: gitC, paths: ["src/calc.mjs"], clean: true }
    const fCalc = await makeRun({ grantId: "grant-b2", gate: calcGate, targetH: T2.hash, files: T2.byPath, receipt: receipt2 })
    const fGlobal = await makeRun({ grantId: "grant-b2", gate: globalGate, targetH: T2.hash, files: T2.byPath, receipt: receipt2 })
    assert.equal(fCalc.run.outcome, "PASS")
    assert.equal(fGlobal.run.outcome, "PASS")
    await appendOk(deltaOf({ op: "run", run: fCalc.run }, { id: "run-b2-calc", task: "DW-001", actor: "kernel", principal: "local", contract: hash(contract1), grant: "grant-b2" }), kernel)
    await appendOk(deltaOf({ op: "run", run: fGlobal.run }, { id: "run-b2-global", task: "DW-001", actor: "kernel", principal: "local", contract: hash(contract1), grant: "grant-b2" }), kernel)
    const changes = [{ path: "src/calc.mjs", before: T1.byPath.get("src/calc.mjs").ref.raw, after: T2.byPath.get("src/calc.mjs").ref.raw }]
    const dec = decision("Submit implementation.", "PASS", "software", [spanOf(T2.byPath.get("src/calc.mjs").ref, SRC_V2, 1)], [fCalc.runHash, fGlobal.runHash])
    await appendOk(
      deltaOf({ op: "build", target: T2.hash, changes, decision: dec },
        { id: "build-2", task: "DW-001", actor: "builder", principal: "ember", contract: hash(contract1), grant: "grant-b2" }),
      asBuilder("grant-b2"),
    )
    const task = await getTask("DW-001")
    assert.equal(task.status, "review")
    assert.equal(task.target, T2.hash)
    shared.changes2 = changes
  })

  await t.test("fresh QA PASS, judge PASS and software release", async () => {
    const rights = { read: contract1.read, write: [], items: contract1.must, expand: [], reason: null }
    const grant = makeGrant("grant-q2", "particle", "qa", hash(contract1), T2.hash, rights)
    const packetH = await makePacket("qa", "DW-001", rev, T2.hash, contract1, rights, shared.changes2)
    await appendOk(
      deltaOf({ op: "dispatch", grant, packet: packetH },
        { id: "dispatch-q2", task: "DW-001", actor: "maintainer", principal: "owner", contract: hash(contract1), grant: grant.id }),
      maintainer,
    )
    const receipt2 = { base: gitB, head: gitC, paths: ["src/calc.mjs"], clean: true }
    const qaCalc = await makeRun({ grantId: "grant-q2", gate: calcGate, targetH: T2.hash, files: T2.byPath, receipt: receipt2 })
    const qaGlobal = await makeRun({ grantId: "grant-q2", gate: globalGate, targetH: T2.hash, files: T2.byPath, receipt: receipt2 })
    const qaDis = await makeRun({ grantId: "grant-q2", gate: qaGate, targetH: T2.hash, files: T2.byPath, receipt: receipt2 })
    for (const [id, r] of [["run-q2-calc", qaCalc], ["run-q2-global", qaGlobal], ["run-q2-dis", qaDis]]) {
      assert.equal(r.run.outcome, "PASS", id)
      await appendOk(deltaOf({ op: "run", run: r.run }, { id, task: "DW-001", actor: "kernel", principal: "local", contract: hash(contract1), grant: "grant-q2" }), kernel)
    }
    const dec = decision("PASS", "PASS", "software", [spanOf(T2.byPath.get("test/global.test.mjs").ref, GLOBAL_TEST, 4)], [qaCalc.runHash, qaGlobal.runHash, qaDis.runHash])
    const judgeRes = await appendOk(
      deltaOf({ op: "judge", verdict: "PASS", decision: dec },
        { id: "judge-2", task: "DW-001", actor: "qa", principal: "particle", contract: hash(contract1), grant: "grant-q2" }),
      asQa("grant-q2"),
    )
    judgePassHash = judgeRes.receipt.hash
    let task = await getTask("DW-001")
    assert.equal(task.status, "accepted")
    const relDec = decision("Allow release.", "PASS", "software", [spanOf(T2.byPath.get("test/global.test.mjs").ref, GLOBAL_TEST, 4)], [judgePassHash])
    const relRes = await appendOk(
      deltaOf({ op: "release", verdict: "allow", decision: relDec },
        { id: "release-1", task: "DW-001", actor: "maintainer", principal: "owner", contract: hash(contract1), grant: null }),
      maintainer,
    )
    task = await getTask("DW-001")
    assert.equal(task.release, relRes.receipt.hash)
  })

  await t.test("dependent plan, cycle denial, architect cancel, stale propagation", async () => {
    contract2 = makeContract({
      task: "DW-002", request: "Dependent follow-up work", base: T0.hash,
      deps: [{ task: "DW-001", contract: hash(contract1), target: T2.hash, verdict: judgePassHash }],
    })
    await appendOk(await makePlan(contract2, "plan-2"), architect)
    let t2 = await getTask("DW-002")
    assert.equal(t2.status, "ready")

    const cyclic = makeContract({
      version: 2, previous: hash(contract1), request: "Cyclic replacement",
      deps: [{ task: "DW-002", contract: hash(contract2), target: T0.hash, verdict: "e".repeat(64) }],
    })
    await appendFail(await makePlan(cyclic, "plan-cycle"), architect, "E_DEP")

    const rights = { read: contract2.read, write: [], items: contract2.must, expand: [], reason: null }
    const grant = makeGrant("grant-a2", "astra", "architect", hash(contract2), T0.hash, rights)
    const packetH = await makePacket("architect", "DW-002", rev, T0.hash, contract2, rights, [])
    await appendOk(
      deltaOf({ op: "dispatch", grant, packet: packetH },
        { id: "dispatch-a2", task: "DW-002", actor: "maintainer", principal: "owner", contract: hash(contract2), grant: grant.id }),
      maintainer,
    )
    t2 = await getTask("DW-002")
    assert.equal(t2.status, "ready", "architect projection leaves status unchanged")
    const cp = { contract: hash(contract2), target: T0.hash, packet: packetH, grant: "grant-a2", runs: [], reason: "cancel", retry_at: null }
    const cpH = await putJson(cp)
    await appendOk(
      deltaOf({ op: "pause", reason: "cancel", retry_at: null, checkpoint: cpH },
        { id: "cancel-a2", task: "DW-002", actor: "maintainer", principal: "owner", contract: hash(contract2), grant: "grant-a2" }),
      maintainer,
    )
    t2 = await getTask("DW-002")
    assert.equal(t2.active, null)
    assert.equal(t2.status, "ready")

    const proof = { trigger: "tree", old: T2.hash, current: T3.hash }
    const proofH = await putJson(proof)
    await appendOk(
      deltaOf({ op: "invalidate", trigger: "tree", proof: proofH },
        { id: "invalidate-1", task: "DW-001", actor: "kernel", principal: "local", contract: hash(contract1), grant: null }),
      kernel,
    )
    const t1 = await getTask("DW-001")
    assert.equal(t1.status, "stale")
    assert.equal(t1.verdict, null)
    assert.equal(t1.release, null)
    assert.ok(t1.invalid.includes("tree"))
    t2 = await getTask("DW-002")
    assert.equal(t2.status, "stale", "transitive consumer goes stale")
    assert.ok(t2.invalid.includes("dependency"))
  })

  // ---- DW-009 helper trace (parameterised) --------------------------------
  async function dw009Trace(contract, tag, judgeOut) {
    const cH = hash(contract)
    const bGrant = "grant-b9" + tag
    const qGrant = "grant-q9" + tag
    const isDefault = contract.release === "default"
    // builder
    const bRights = { read: contract.read, write: contract.modify, items: contract.must, expand: [], reason: null }
    const bPacket = await makePacket("builder", "DW-009", rev, T2.hash, contract, bRights, [])
    await appendOk(
      deltaOf({ op: "dispatch", grant: makeGrant(bGrant, "ember", "builder", cH, T2.hash, bRights), packet: bPacket },
        { id: "dispatch-" + bGrant, task: "DW-009", actor: "maintainer", principal: "owner", contract: cH, grant: bGrant }),
      maintainer,
    )
    const redReceipt = { base: gitC, head: gitC, paths: ["test/extra.test.mjs"], clean: false }
    const red = await makeRun({ grantId: bGrant, gate: extraGate, targetH: TredX.hash, files: TredX.byPath, receipt: redReceipt })
    assert.equal(red.run.outcome, "FAIL", tag + " red extra")
    await appendOk(deltaOf({ op: "run", run: red.run }, { id: "run-red9" + tag, task: "DW-009", actor: "kernel", principal: "local", contract: cH, grant: bGrant }), kernel)
    const receipt3 = { base: gitC, head: gitD, paths: ["src/calc.mjs", "test/extra.test.mjs"], clean: true }
    const fCalc = await makeRun({ grantId: bGrant, gate: calcGate, targetH: T3.hash, files: T3.byPath, receipt: receipt3 })
    const fExtra = await makeRun({ grantId: bGrant, gate: extraGate, targetH: T3.hash, files: T3.byPath, receipt: receipt3 })
    const fGlobal = await makeRun({ grantId: bGrant, gate: globalGate, targetH: T3.hash, files: T3.byPath, receipt: receipt3 })
    for (const [id, r] of [["calc", fCalc], ["extra", fExtra], ["global", fGlobal]]) {
      assert.equal(r.run.outcome, "PASS", tag + " builder " + id)
      await appendOk(deltaOf({ op: "run", run: r.run }, { id: "run-" + bGrant + "-" + id, task: "DW-009", actor: "kernel", principal: "local", contract: cH, grant: bGrant }), kernel)
    }
    const changes = [
      { path: "src/calc.mjs", before: T2.byPath.get("src/calc.mjs").ref.raw, after: T3.byPath.get("src/calc.mjs").ref.raw },
      { path: "test/extra.test.mjs", before: null, after: T3.byPath.get("test/extra.test.mjs").ref.raw },
    ]
    const bDec = decision("Submit implementation.", "PASS", contract.release, [spanOf(T3.byPath.get("src/calc.mjs").ref, SRC_V3, 1)], [fCalc.runHash, fExtra.runHash, fGlobal.runHash])
    await appendOk(
      deltaOf({ op: "build", target: T3.hash, changes, decision: bDec },
        { id: "build9" + tag, task: "DW-009", actor: "builder", principal: "ember", contract: cH, grant: bGrant }),
      asBuilder(bGrant),
    )
    // QA
    const qRights = { read: contract.read, write: [], items: contract.must, expand: [], reason: null }
    const qPacket = await makePacket("qa", "DW-009", rev, T3.hash, contract, qRights, changes)
    await appendOk(
      deltaOf({ op: "dispatch", grant: makeGrant(qGrant, "particle", "qa", cH, T3.hash, qRights), packet: qPacket },
        { id: "dispatch-" + qGrant, task: "DW-009", actor: "maintainer", principal: "owner", contract: cH, grant: qGrant }),
      maintainer,
    )
    const qaCalc = await makeRun({ grantId: qGrant, gate: calcGate, targetH: T3.hash, files: T3.byPath, receipt: receipt3 })
    const qaExtra = await makeRun({ grantId: qGrant, gate: extraGate, targetH: T3.hash, files: T3.byPath, receipt: receipt3 })
    const qaGlobal = await makeRun({ grantId: qGrant, gate: globalGate, targetH: T3.hash, files: T3.byPath, receipt: receipt3 })
    const qaDis = await makeRun({ grantId: qGrant, gate: qaGate, targetH: T3.hash, files: T3.byPath, receipt: receipt3 })
    for (const [id, r] of [["calc", qaCalc], ["extra", qaExtra], ["global", qaGlobal], ["disprove", qaDis]]) {
      assert.equal(r.run.outcome, "PASS", tag + " qa " + id)
      await appendOk(deltaOf({ op: "run", run: r.run }, { id: "run-" + qGrant + "-" + id, task: "DW-009", actor: "kernel", principal: "local", contract: cH, grant: qGrant }), kernel)
    }
    const jDec = decision("PASS", "PASS", contract.release, [spanOf(T3.byPath.get("test/global.test.mjs").ref, GLOBAL_TEST, 4)], [qaCalc.runHash, qaExtra.runHash, qaGlobal.runHash, qaDis.runHash])
    const jRes = await appendOk(
      deltaOf({ op: "judge", verdict: "PASS", decision: jDec },
        { id: "judge9" + tag, task: "DW-009", actor: "qa", principal: "particle", contract: cH, grant: qGrant }),
      asQa(qGrant),
    )
    judgeOut.hash = jRes.receipt.hash
    void isDefault
    return { changes }
  }

  await t.test("default-scope task is held for missing human evidence", async () => {
    const contract9d = makeContract({
      task: "DW-009", version: 1, previous: null, request: "Add reviewed marker (default promotion)",
      base: T2.hash, read: READ_X, modify: ["src/calc.mjs", "test/extra.test.mjs"],
      protect: ["test/disprove.test.mjs", "test/global.test.mjs"],
      gates: [calcGate, extraGate, qaGate, humanGate], release: "default",
    })
    await appendOk(await makePlan(contract9d, "plan-9d"), architect)
    const judgeOut = {}
    await dw009Trace(contract9d, "-d", judgeOut)
    const humanObj = { gate: "human.release", contract: hash(contract9d), target: T3.hash, proof: null, outcome: "NEEDS_MAINTAINER" }
    const humanH = await putJson(humanObj)
    const holdDec = decision("Hold release.", "NEEDS_MAINTAINER", "default", [spanOf(T3.byPath.get("test/global.test.mjs").ref, GLOBAL_TEST, 4)], [judgeOut.hash, humanH])
    const holdRes = await appendOk(
      deltaOf({ op: "release", verdict: "hold", decision: holdDec },
        { id: "release-9d", task: "DW-009", actor: "maintainer", principal: "owner", contract: hash(contract9d), grant: null }),
      maintainer,
    )
    const task = await getTask("DW-009")
    assert.equal(task.status, "accepted")
    assert.equal(task.release, holdRes.receipt.hash)
    shared.contract9d = contract9d
  })

  await t.test("opt-in-only amendment replaces plan and releases", async () => {
    const prev = shared.contract9d
    const contract9o = makeContract({
      task: "DW-009", version: 2, previous: hash(prev), request: "Add reviewed marker (opt-in only)",
      base: T2.hash, read: READ_X, modify: ["src/calc.mjs", "test/extra.test.mjs"],
      protect: ["test/disprove.test.mjs", "test/global.test.mjs"],
      gates: [calcGate, extraGate, qaGate], release: "opt-in",
    })
    await appendOk(await makePlan(contract9o, "plan-9o"), architect)
    let task = await getTask("DW-009")
    assert.equal(task.status, "ready")
    assert.equal(task.verdict, null)
    const judgeOut = {}
    await dw009Trace(contract9o, "-o", judgeOut)
    const allowDec = decision("Allow release.", "PASS", "opt-in", [spanOf(T3.byPath.get("test/global.test.mjs").ref, GLOBAL_TEST, 4)], [judgeOut.hash])
    const allowRes = await appendOk(
      deltaOf({ op: "release", verdict: "allow", decision: allowDec },
        { id: "release-9o", task: "DW-009", actor: "maintainer", principal: "owner", contract: hash(contract9o), grant: null }),
      maintainer,
    )
    task = await getTask("DW-009")
    assert.equal(task.status, "accepted")
    assert.equal(task.release, allowRes.receipt.hash)
    const st = (await replay(dir)).state
    assert.ok(st.rev > 30, "full trace committed many events rev=" + st.rev)
    assert.equal(st.samples.length, 0)
  })
})
