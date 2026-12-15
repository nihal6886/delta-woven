import test from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises"
import { existsSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { tmpdir, arch as osArch, platform as osPlatform, release as osRelease } from "node:os"
import { fileURLToPath } from "node:url"
import { canonical, hash, sha, normalizeText, textLines } from "../dist/canonical.js"
import { fileRef, put } from "../dist/objects.js"
import { replay, append } from "../dist/ledger.js"
import { compileContext } from "../dist/context.js"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const enc = (s) => new TextEncoder().encode(s)
const DEFAULT_POLICY_H = "12344532978485eace0898ed6fac1f0c5fbeb2685a7d0a5e812841fd274d237e"
const ALL_TRIGGERS = ["command", "contract", "dependency", "environment", "evidence", "policy", "tree"]

const SRC_V0 = "// leak probe\nexport function add(a, b) { return a - b }\n"
const SRC_V1 = "// leak probe\nexport function add(a, b) { return a + b }\n"
const SRC_V2A = "// leak probe v2\nexport function add(a, b) { return a + b }\n"
const SRC_V2 = "export function add(a, b) { return a + b }\n"
const CALC_TEST = "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { add } from '../src/calc.mjs'\ntest('add returns sum', () => { assert.equal(add(2, 3), 5) })\n"
const CALC_SKIP = "import test from 'node:test'\nimport assert from 'node:assert/strict'\ntest.skip('add returns sum', () => { assert.equal(1, 2) })\n"
const CALC_EMPTY = ""
const CALC_SLOW = "import test from 'node:test'\ntest('slow', async () => { await new Promise((r) => setTimeout(r, 60000)) })\n"
const GLOBAL_TEST = "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { add } from '../src/calc.mjs'\ntest('global invariant add exported', () => { assert.equal(typeof add, 'function'); assert.equal(add(10, 5), 15) })\n"
const DISPROVE_TEST = "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { readFileSync } from 'node:fs'\ntest('no leak probe remains', () => { const s = readFileSync(new URL('../src/calc.mjs', import.meta.url), 'utf8'); assert.ok(!s.includes('leak probe')) })\n"
const CRIT_LINES = ["Feature criterion: add returns sum", "Global invariant: add is exported"]
const CRIT_MD = CRIT_LINES.join("\n") + "\n"
const SECRET_TEXT = "BUILDER_SECRET_7 should never reach QA\n"

function cliIn(cwd, args, envExtra = {}) {
  const env = { ...process.env, ...envExtra }
  delete env.NODE_TEST_CONTEXT
  if (!("DW_RETURN_KEY" in envExtra)) delete env.DW_RETURN_KEY
  if (envExtra.DW_RETURN_KEY === null) delete env.DW_RETURN_KEY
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

function spanOf(ref, contentText, lineNo) {
  const lines = textLines(normalizeText(enc(contentText)))
  return { file: ref, first: lineNo, last: lineNo, digest: sha(enc(lines[lineNo - 1])) }
}

function decision(claim, outcome, scope, facts, evidence, over = {}) {
  return {
    claim, assumptions: ["Base tree and pins were operator checked"], facts, evidence,
    outcome, invalidate_on: [...ALL_TRIGGERS], scope, ...over,
  }
}

test("evidence-carrying bridge flow with gate receipts, repairs and blind QA", { timeout: 240000 }, async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "dw-evidence-"))
  const proj = join(parent, "proj")
  await mkdir(proj, { recursive: true })
  const pool = join(parent, "objects")
  await mkdir(pool, { recursive: true })
  const reports = join(parent, "reports")
  await mkdir(reports, { recursive: true })

  const putPool = async (bytes) => {
    const h = sha(bytes)
    await writeFile(join(pool, h), bytes)
    return h
  }
  const putPoolJson = async (obj) => putPool(enc(canonical(obj)))

  async function stageTree(git, entries) {
    const refs = []
    const byPath = new Map()
    for (const [p, c] of Object.entries(entries).sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      const b = enc(c)
      await putPool(b)
      const ref = fileRef(p, b)
      refs.push(ref)
      byPath.set(p, { ref, content: c })
    }
    refs.sort((a, b) => (a.path < b.path ? -1 : 1))
    const tree = { git, files: refs }
    const h = await putPoolJson(tree)
    return { tree, hash: h, byPath }
  }

  async function writeCheckout(entries) {
    await rm(join(proj, "src"), { recursive: true, force: true })
    await rm(join(proj, "test"), { recursive: true, force: true })
    await rm(join(proj, "docs"), { recursive: true, force: true })
    for (const [p, c] of Object.entries(entries)) {
      const dest = join(proj, ...p.split("/"))
      await mkdir(dirname(dest), { recursive: true })
      await writeFile(dest, c)
    }
  }

  const gitA = "a".repeat(40), gitB = "b".repeat(40), gitC = "c".repeat(40), gitD = "d".repeat(40)
  const T0files = { "src/calc.mjs": SRC_V0, "test/global.test.mjs": GLOBAL_TEST, "test/disprove.test.mjs": DISPROVE_TEST }
  const T0 = await stageTree(gitA, T0files)
  const Tred = await stageTree(gitA, { ...T0files, "test/calc.test.mjs": CALC_TEST })
  const Tskip = await stageTree(gitA, { ...T0files, "test/calc.test.mjs": CALC_SKIP })
  const Tempty = await stageTree(gitA, { ...T0files, "test/calc.test.mjs": CALC_EMPTY })
  const Tslow = await stageTree(gitA, { ...T0files, "test/calc.test.mjs": CALC_SLOW })
  const T1files = { "src/calc.mjs": SRC_V1, "test/calc.test.mjs": CALC_TEST, "test/global.test.mjs": GLOBAL_TEST, "test/disprove.test.mjs": DISPROVE_TEST }
  const T1 = await stageTree(gitB, T1files)
  const T2afiles = { ...T1files, "src/calc.mjs": SRC_V2A }
  const T2a = await stageTree(gitC, T2afiles)
  const T2files = { ...T1files, "src/calc.mjs": SRC_V2 }
  const T2 = await stageTree(gitD, T2files)

  const globalGate = { id: "global.invariant", criterion: "Global add invariant holds", lane: "test", argv: ["node", "--test", "--test-reporter=tap", "test/global.test.mjs"], timeout_ms: 120000 }
  const calcGate = { id: "calc.local", criterion: "add returns the sum", lane: "test", argv: ["node", "--test", "--test-reporter=tap", "test/calc.test.mjs"], timeout_ms: 10000 }
  const qaGate = { id: "qa.disprove", criterion: "Independent disproof: no leak probe remains", lane: "test", argv: ["node", "--test", "--test-reporter=tap", "test/disprove.test.mjs"], timeout_ms: 120000 }
  const livePolicy = { rules: ["rule-1"], deny: [], gates: [globalGate], max_fixes: 2, spend_micros: 0 }
  const livePolicyH = await putPoolJson(livePolicy)
  const READ = ["src/calc.mjs", "test/calc.test.mjs", "test/disprove.test.mjs", "test/global.test.mjs"]
  const contract1 = {
    task: "DW-001", version: 1, previous: null,
    request: "Fix add and remove the leak probe " + "x".repeat(6000),
    base: T0.hash, policy: livePolicyH, deps: [], read: READ,
    modify: ["src/calc.mjs", "test/calc.test.mjs"], protect: ["test/disprove.test.mjs", "test/global.test.mjs"],
    must: ["crit-1", "rule-1"], terms: ["add"], gates: [calcGate, qaGate],
    release: "software", rollback: "Revert the candidate commit",
  }
  const contractH = hash(contract1)

  // Crit + builder-secret archive material.
  const critBytes = enc(CRIT_MD)
  await putPool(critBytes)
  const critRef = fileRef("docs/crit.md", critBytes)
  const secretBytes = enc(SECRET_TEXT)
  await putPool(secretBytes)
  const secretRef = fileRef("docs/builder-notes.md", secretBytes)
  const items = [
    { id: "crit-1", task: "DW-001", kind: "contract", span: spanOf(critRef, CRIT_MD, 1), tags: ["add"], links: ["rule-1"], roles: ["architect", "builder", "qa"] },
    { id: "rule-1", task: "DW-001", kind: "rule", span: spanOf(critRef, CRIT_MD, 2), tags: [], links: [], roles: ["architect", "builder", "qa"] },
    { id: "secret-1", task: "DW-001", kind: "builder", span: spanOf(secretRef, SECRET_TEXT, 1), tags: [], links: [], roles: ["builder"] },
  ]
  const archiveFiles = [critRef, secretRef].sort((a, b) => (a.path !== b.path ? (a.path < b.path ? -1 : 1) : (a.raw < b.raw ? -1 : 1)))

  let rev = 0
  const initRes = cliIn(proj, ["init", "--json"])
  assert.equal(initRes.status, 0, initRes.stdout + initRes.stderr)

  const ingest = async (name, delta, asRole, envExtra = {}) => {
    const file = join(reports, name)
    await writeFile(file, canonical(delta))
    const res = cliIn(proj, ["ingest", file, "--as", asRole, "--objects", pool, "--json"], envExtra)
    if (res.status === 0 || res.json?.code === "E_GATE") rev = res.json.receipt?.rev ?? rev
    return res
  }
  const ingestOk = async (name, delta, asRole, envExtra = {}) => {
    const res = await ingest(name, delta, asRole, envExtra)
    assert.equal(res.status, 0, name + " " + res.stdout + res.stderr)
    rev = res.json.receipt.rev
    return res
  }
  const statusJson = () => cliIn(proj, ["status", "--json"]).json
  const taskOf = (id = "DW-001") => statusJson().tasks.find((x) => x.id === id)
  const secretFor = async (grantId) =>
    (await readFile(join(proj, ".delta-woven", "private", "grants", grantId), "utf8")).trim()

  async function verifyRun({ gate, treeHash, receipt, expectStatus }) {
    await writeFile(join(pool, "receipt.json"), canonical(receipt) + "\n")
    const before = statusJson().rev
    const res = cliIn(proj, [
      "verify", "--task", "DW-001", "--run", gate,
      "--tree", treeHash, "--objects", pool, "--expected-rev", String(before), "--json",
    ])
    assert.equal(res.status, expectStatus, `verify ${gate} ${treeHash.slice(0, 8)} stdout=${res.stdout} stderr=${res.stderr}`)
    return res
  }

  async function readRunObject(runHash) {
    const bytes = await readFile(join(proj, ".delta-woven", "objects", runHash.slice(0, 2), runHash))
    return JSON.parse(bytes.toString("utf8"))
  }

  function makeGrant(id, role, principal, targetH, permissions) {
    return {
      id, principal, role, contract: contractH, target: targetH, budget: 16384,
      permissions, transport: "manual", calls: 1, spend_micros: 0,
    }
  }

  async function dispatchCli(name, grant, role) {
    const grantFile = join(parent, name + ".json")
    await writeFile(grantFile, canonical(grant))
    const out = join(parent, name + "-out")
    const res = cliIn(proj, [
      "dispatch", "--task", "DW-001", "--role", role, "--grant", grantFile,
      "--expected-rev", String(rev), "--out", out, "--json",
    ])
    assert.equal(res.status, 0, name + " " + res.stdout + res.stderr)
    rev = res.json.receipt.rev
    return { res, out }
  }

  const builderRights = { read: READ, write: contract1.modify, items: ["crit-1", "rule-1"], expand: [], reason: null }
  const qaRights = { read: READ, write: [], items: ["crit-1", "rule-1"], expand: [], reason: null }
  const shared = {}

  await t.test("archive and plan through ingest; budget refusal by compiler", async () => {
    await writeCheckout({ ...T0files })
    await ingestOk("arch.json", {
      schema: "dw/1", id: "arch-1", task: "archive", actor: "maintainer", principal: "owner",
      expected_rev: rev, contract: null, grant: null, policy: DEFAULT_POLICY_H,
      body: { op: "archive", files: archiveFiles, items, cases: [] },
    }, "maintainer")

    // Traversal path in an archive FileRef is refused E_PATH.
    const evilBytes = enc("evil\n")
    await putPool(evilBytes)
    const evilRef = fileRef("../evil.md", evilBytes)
    const evil = await ingest("evil.json", {
      schema: "dw/1", id: "arch-evil", task: "archive", actor: "maintainer", principal: "owner",
      expected_rev: rev, contract: null, grant: null, policy: DEFAULT_POLICY_H,
      body: { op: "archive", files: [evilRef], items: [], cases: [] },
    }, "maintainer")
    assert.equal(evil.status, 3, evil.stdout)
    assert.equal(evil.json.code, "E_PATH")
    assert.equal(statusJson().rev, rev)

    const approval = { contract: contractH, policy: contract1.policy, base: contract1.base, approved: true }
    const approvalH = await putPoolJson(approval)
    await ingestOk("plan.json", {
      schema: "dw/1", id: "plan-1", task: "DW-001", actor: "architect", principal: "astra",
      expected_rev: rev, contract: contractH, grant: null, policy: contract1.policy,
      body: { op: "plan", contract: contract1, decision: decision("Approve contract.", "PASS", "software", [spanOf(critRef, CRIT_MD, 1)], [approvalH]) },
    }, "architect")

    // Casing-alias read paths are refused E_PATH.
    const aliasContract = {
      ...contract1, task: "DW-009",
      read: ["Src/calc.mjs", "src/calc.mjs", "test/calc.test.mjs", "test/disprove.test.mjs", "test/global.test.mjs"],
    }
    const aliasApproval = { contract: hash(aliasContract), policy: aliasContract.policy, base: aliasContract.base, approved: true }
    const aliasApprovalH = await putPoolJson(aliasApproval)
    const alias = await ingest("plan-alias.json", {
      schema: "dw/1", id: "plan-9-alias", task: "DW-009", actor: "architect", principal: "astra",
      expected_rev: rev, contract: hash(aliasContract), grant: null, policy: aliasContract.policy,
      body: { op: "plan", contract: aliasContract, decision: decision("Approve contract.", "PASS", "software", [spanOf(critRef, CRIT_MD, 1)], [aliasApprovalH]) },
    }, "architect")
    assert.equal(alias.status, 3, alias.stdout)
    assert.equal(alias.json.code, "E_PATH")

    // Direct compiler budget refusal: mandatory bytes exceed the small capacity.
    const ledgerDir = join(proj, ".delta-woven")
    const rep = await replay(ledgerDir)
    const events = new Map()
    for (const line of readFileSync(join(ledgerDir, "events.jsonl"), "utf8").trim().split("\n")) {
      if (!line) continue
      const ev = JSON.parse(line)
      events.set(ev.hash, ev)
    }
    const snapshot = {
      state: rep.state,
      object: (id) => readFileSync(join(ledgerDir, "objects", id.slice(0, 2), id)),
      event: (h) => {
        const ev = events.get(h)
        if (!ev) throw new Error("missing event")
        return ev
      },
    }
    assert.throws(
      () => compileContext(snapshot, "DW-001", "builder", rep.state.rev, 4096, builderRights),
      (e) => e.code === "E_BUDGET" && /bytes \d+ capacity \d+/.test(e.message),
    )
    const bigPacket = compileContext(snapshot, "DW-001", "builder", rep.state.rev, 1048576, builderRights)
    assert.deepEqual(bigPacket.optional, [])
    assert.equal(bigPacket.instruction, "Implement only modify. Return build evidence.")
    shared.snapshotEarly = snapshot
  })

  await t.test("builder dispatch, red proof, skip/empty/timeout classification, dirty receipt refusal", async () => {
    const { out } = await dispatchCli("grant-b1", makeGrant("grant-b1", "builder", "ember", T0.hash, builderRights), "builder")
    const packetText = await readFile(join(out, "prompt.txt"), "utf8")
    assert.ok(packetText.includes("crit-1"))
    assert.equal(taskOf().status, "building")
    shared.builderSecret1 = await secretFor("grant-b1")

    // Red local regression on a test-addition tree.
    await writeCheckout({ ...Tred.tree.files.reduce((acc, f) => ({ ...acc, [f.path]: Tred.byPath.get(f.path).content }), {}) })
    const redRes = await verifyRun({
      gate: "calc.local", treeHash: Tred.hash,
      receipt: { base: gitA, head: gitA, paths: ["test/calc.test.mjs"], clean: false },
      expectStatus: 4,
    })
    assert.equal(redRes.json.code, "E_GATE")
    assert.ok(redRes.json.run)
    rev = redRes.json.receipt.rev
    const redRun = await readRunObject(redRes.json.run)
    assert.equal(redRun.outcome, "FAIL")
    assert.equal(redRun.exit, 1)

    // Skipped variant -> SKIPPED.
    await writeCheckout({ ...T0files, "test/calc.test.mjs": CALC_SKIP })
    const skipRes = await verifyRun({
      gate: "calc.local", treeHash: Tskip.hash,
      receipt: { base: gitA, head: gitA, paths: ["test/calc.test.mjs"], clean: true },
      expectStatus: 4,
    })
    rev = skipRes.json.receipt.rev
    assert.equal((await readRunObject(skipRes.json.run)).outcome, "SKIPPED")

    // Empty TAP output -> UNKNOWN. The Node runner synthesizes a file-level
    // pass for an empty file, so this classification case is recorded with a
    // trusted test receipt whose stdout blob is genuinely empty.
    await writeCheckout({ ...T0files, "test/calc.test.mjs": CALC_EMPTY })
    {
      const ledgerObjects = join(proj, ".delta-woven", "objects")
      for (const f of Tempty.tree.files) {
        await put(ledgerObjects, enc(Tempty.byPath.get(f.path).content))
      }
      await put(ledgerObjects, enc(canonical(Tempty.tree)))
      const receiptH = await put(ledgerObjects, enc(canonical({ base: gitA, head: gitA, paths: ["test/calc.test.mjs"], clean: true })))
      const envH = await put(ledgerObjects, enc(canonical({
        node: process.version, os: osPlatform() + " " + osRelease(), arch: osArch(),
        lock: null, runner: sha(enc("node-test-runner")), git_receipt: receiptH,
      })))
      const emptyH = await put(ledgerObjects, new Uint8Array(0))
      const emptyRun = {
        grant: "grant-b1", gate: "calc.local", target: Tempty.hash, env: envH,
        command: hash(calcGate), exit: 0, stdout: emptyH, stderr: emptyH,
        timed_out: false, outcome: "UNKNOWN",
      }
      const appended = await append(join(proj, ".delta-woven"), {
        schema: "dw/1", id: "run-empty-direct", task: "DW-001", actor: "kernel", principal: "local",
        expected_rev: rev, contract: contractH, grant: "grant-b1", policy: contract1.policy,
        body: { op: "run", run: emptyRun },
      }, { actor: "kernel", principal: "local", grant: null })
      rev = appended.receipt.rev
      assert.equal((await readRunObject(hash(emptyRun))).outcome, "UNKNOWN")
    }

    // Timeout variant -> UNKNOWN, timed out, exit null.
    await writeCheckout({ ...T0files, "test/calc.test.mjs": CALC_SLOW })
    const slowRes = await verifyRun({
      gate: "calc.local", treeHash: Tslow.hash,
      receipt: { base: gitA, head: gitA, paths: ["test/calc.test.mjs"], clean: true },
      expectStatus: 4,
    })
    rev = slowRes.json.receipt.rev
    const slowRun = await readRunObject(slowRes.json.run)
    assert.equal(slowRun.outcome, "UNKNOWN")
    assert.equal(slowRun.timed_out, true)
    assert.equal(slowRun.exit, null)

    // Dirty (clean:false) receipt claiming the green commit is refused before the run.
    await writeCheckout({ ...T1files })
    const dirty = await verifyRun({
      gate: "calc.local", treeHash: T1.hash,
      receipt: { base: gitA, head: gitB, paths: ["src/calc.mjs", "test/calc.test.mjs"], clean: false },
      expectStatus: 3,
    })
    assert.equal(dirty.json.code, "E_EVIDENCE")
    assert.equal(statusJson().rev, rev)
  })

  await t.test("green builder runs, forged ECD refusals, build ingest and secret consumption", async () => {
    await writeCheckout({ ...T1files })
    const receipt1 = { base: gitA, head: gitB, paths: ["src/calc.mjs", "test/calc.test.mjs"], clean: true }
    const calcRes = await verifyRun({ gate: "calc.local", treeHash: T1.hash, receipt: receipt1, expectStatus: 0 })
    rev = calcRes.json.receipt.rev
    const globalRes = await verifyRun({ gate: "global.invariant", treeHash: T1.hash, receipt: receipt1, expectStatus: 0 })
    rev = globalRes.json.receipt.rev
    assert.equal((await readRunObject(calcRes.json.run)).outcome, "PASS")
    shared.buildRuns = [calcRes.json.run, globalRes.json.run]

    const changes1 = [
      { path: "src/calc.mjs", before: T0.byPath.get("src/calc.mjs").ref.raw, after: T1.byPath.get("src/calc.mjs").ref.raw },
      { path: "test/calc.test.mjs", before: null, after: T1.byPath.get("test/calc.test.mjs").ref.raw },
    ]
    shared.changes1 = changes1
    const srcRef1 = T1.byPath.get("src/calc.mjs").ref
    const goodDec = () => decision("Submit implementation.", "PASS", "software", [spanOf(srcRef1, SRC_V1, 2)], [...shared.buildRuns])
    const buildDelta = (id, dec, changes = changes1, target = T1.hash) => ({
      schema: "dw/1", id, task: "DW-001", actor: "builder", principal: "ember",
      expected_rev: rev, contract: contractH, grant: "grant-b1", policy: contract1.policy,
      body: { op: "build", target, changes, decision: dec },
    })
    const secretEnv = { DW_RETURN_KEY: shared.builderSecret1 }

    // Wrong secret first.
    const wrongSecret = await ingest("build-wrong-secret.json", buildDelta("build-wrong-secret", goodDec()), "builder", { DW_RETURN_KEY: "0".repeat(64) })
    assert.equal(wrongSecret.status, 3, wrongSecret.stdout)
    assert.equal(wrongSecret.json.code, "E_AUTH")

    // Omit/forge each ECD facet in turn; none consumes the one-turn secret.
    const forgedClaim = await ingest("build-claim.json", buildDelta("build-claim", decision("Ship it.", "PASS", "software", [spanOf(srcRef1, SRC_V1, 2)], [...shared.buildRuns])), "builder", secretEnv)
    assert.equal(forgedClaim.json.code, "E_CLAIM", forgedClaim.stdout)

    const noAssumption = await ingest("build-assump.json", buildDelta("build-assump", { ...goodDec(), assumptions: [] }), "builder", secretEnv)
    assert.equal(noAssumption.json.code, "E_CLAIM", noAssumption.stdout)

    const forgedEvidence = await ingest("build-evidence.json", buildDelta("build-evidence", decision("Submit implementation.", "PASS", "software", [spanOf(srcRef1, SRC_V1, 2)], ["f".repeat(64), shared.buildRuns[1]])), "builder", secretEnv)
    assert.equal(forgedEvidence.json.code, "E_EVIDENCE", forgedEvidence.stdout)

    const forgedFact = spanOf(srcRef1, SRC_V1, 2)
    forgedFact.digest = "e".repeat(64)
    const badFact = await ingest("build-fact.json", buildDelta("build-fact", decision("Submit implementation.", "PASS", "software", [forgedFact], [...shared.buildRuns])), "builder", secretEnv)
    assert.equal(badFact.json.code, "E_EVIDENCE", badFact.stdout)

    const omittedChange = await ingest("build-omitted.json", buildDelta("build-omitted", goodDec(), [changes1[0]]), "builder", secretEnv)
    assert.equal(omittedChange.json.code, "E_SCOPE", omittedChange.stdout)

    const extraBytes = enc("extra\n")
    await putPool(extraBytes)
    const extraChange = await ingest("build-extra.json", buildDelta("build-extra", goodDec(), [...changes1, { path: "src/extra.mjs", before: null, after: sha(extraBytes) }]), "builder", secretEnv)
    assert.equal(extraChange.json.code, "E_SCOPE", extraChange.stdout)

    const deleteChange = await ingest("build-delete.json", buildDelta("build-delete", goodDec(), [...changes1, { path: "test/global.test.mjs", before: T1.byPath.get("test/global.test.mjs").ref.raw, after: null }]), "builder", secretEnv)
    assert.equal(deleteChange.json.code, "E_SCOPE", deleteChange.stdout)

    // Correct build succeeds and consumes the secret.
    const good = await ingest("build-1.json", buildDelta("build-1", goodDec()), "builder", secretEnv)
    assert.equal(good.status, 0, good.stdout + good.stderr)
    rev = good.json.receipt.rev
    const secretRecord = await readFile(join(proj, ".delta-woven", "private", "grants", "grant-b1"), "utf8")
    assert.ok(secretRecord.startsWith("consumed:"), secretRecord)
    assert.equal(taskOf().status, "review")

    // Duplicate-only retry without the secret returns the original receipt.
    const dupBuild = cliIn(proj, ["ingest", join(reports, "build-1.json"), "--as", "builder", "--objects", pool, "--json"])
    assert.equal(dupBuild.status, 0, dupBuild.stdout + dupBuild.stderr)
    assert.deepEqual(dupBuild.json.receipt, good.json.receipt)
    assert.equal(statusJson().rev, rev)

    // Same id with a changed payload is E_ID.
    const changed = await ingest("build-1-changed.json", buildDelta("build-1", decision("Submit implementation.", "PASS", "software", [spanOf(srcRef1, SRC_V1, 1)], [...shared.buildRuns])), "builder", secretEnv)
    assert.equal(changed.status, 3, changed.stdout)
    assert.equal(changed.json.code, "E_ID")
  })

  await t.test("blind QA dispatch, independent leak failure, missing QA and self-approval refusals", async () => {
    const { out } = await dispatchCli("grant-q1", makeGrant("grant-q1", "qa", "particle", T1.hash, qaRights), "qa")
    const packetText = await readFile(join(out, "prompt.txt"), "utf8")
    const packet = JSON.parse(packetText)
    assert.ok(!packetText.includes("BUILDER_SECRET_7"), "QA packet must not contain builder secret")
    assert.ok(!packetText.includes("secret-1"), "QA packet must not contain builder item id")
    assert.equal(packet.instruction, "Disprove each criterion independently. Return judge evidence.")
    assert.ok(packet.required.some((e) => e.id.startsWith("dw.after.")))
    assert.deepEqual(packet.changes, shared.changes1)
    shared.qaSecret1 = await secretFor("grant-q1")

    await writeCheckout({ ...T1files })
    // QA mutation of the sealed checkout is refused before the gate runs.
    await writeFile(join(proj, "src", "calc.mjs"), SRC_V1 + "// mutation\n")
    const mutated = await verifyRun({
      gate: "calc.local", treeHash: T1.hash,
      receipt: { base: gitA, head: gitB, paths: ["src/calc.mjs", "test/calc.test.mjs"], clean: true },
      expectStatus: 3,
    })
    assert.equal(mutated.json.code, "E_EVIDENCE")
    assert.equal(statusJson().rev, rev)
    await writeCheckout({ ...T1files })

    const receipt1 = { base: gitA, head: gitB, paths: ["src/calc.mjs", "test/calc.test.mjs"], clean: true }
    const qaRuns = []
    for (const gate of ["calc.local", "global.invariant", "qa.disprove"]) {
      const res = await verifyRun({ gate, treeHash: T1.hash, receipt: receipt1, expectStatus: gate === "qa.disprove" ? 4 : 0 })
      rev = res.json.receipt.rev
      qaRuns.push(res.json.run)
    }
    assert.equal((await readRunObject(qaRuns[2])).outcome, "FAIL", "independent leak check fails despite green builder tests")
    shared.qa1Runs = qaRuns

    const srcRef1 = T1.byPath.get("src/calc.mjs").ref
    const judgeDelta = (id, verdict, dec, actor = "qa", principal = "particle", grantId = "grant-q1") => ({
      schema: "dw/1", id, task: "DW-001", actor, principal,
      expected_rev: rev, contract: contractH, grant: grantId, policy: contract1.policy,
      body: { op: "judge", verdict, decision: dec },
    })
    const qaEnv = { DW_RETURN_KEY: shared.qaSecret1 }

    // Missing qa.disprove evidence.
    const missingQa = await ingest("judge-missing.json", judgeDelta("judge-missing", "FAIL_BUILDER_FIX",
      decision("FAIL_BUILDER_FIX", "FAIL", "software", [spanOf(srcRef1, SRC_V1, 1)], [qaRuns[0], qaRuns[1]])), "qa", qaEnv)
    assert.equal(missingQa.json.code, "E_EVIDENCE", missingQa.stdout)

    // Builder self-approval: judge claimed by the builder seat.
    const selfApproval = await ingest("judge-self.json", judgeDelta("judge-self", "PASS",
      decision("PASS", "PASS", "software", [spanOf(srcRef1, SRC_V1, 2)], [...qaRuns]), "builder", "ember", "grant-b1"), "builder", { DW_RETURN_KEY: shared.builderSecret1 })
    assert.equal(selfApproval.status, 3, selfApproval.stdout)
    assert.equal(selfApproval.json.code, "E_AUTH")

    // Wrong claimant binding: judge delta as qa but channel claimed builder.
    const wrongClaimant = await ingest("judge-claimant.json", judgeDelta("judge-claimant", "PASS",
      decision("PASS", "PASS", "software", [spanOf(srcRef1, SRC_V1, 2)], [...qaRuns])), "builder", { DW_RETURN_KEY: "0".repeat(64) })
    assert.equal(wrongClaimant.json.code, "E_AUTH", wrongClaimant.stdout)

    // Forged run gate through ingest: run ops are not ingestible at all.
    const realRun = await readRunObject(qaRuns[0])
    const forgedRun = await ingest("run-forged.json", {
      schema: "dw/1", id: "run-forged", task: "DW-001", actor: "kernel", principal: "local",
      expected_rev: rev, contract: contractH, grant: "grant-q1", policy: contract1.policy,
      body: { op: "run", run: { ...realRun, gate: "global.invariant" } },
    }, "qa", qaEnv)
    assert.equal(forgedRun.json.code, "E_AUTH", forgedRun.stdout)

    // Valid FAIL_BUILDER_FIX commits and reports E_GATE.
    const judge = await ingest("judge-1.json", judgeDelta("judge-1", "FAIL_BUILDER_FIX",
      decision("FAIL_BUILDER_FIX", "FAIL", "software", [spanOf(srcRef1, SRC_V1, 1)], [...qaRuns])), "qa", qaEnv)
    assert.equal(judge.status, 4, judge.stdout)
    assert.equal(judge.json.code, "E_GATE")
    assert.ok(judge.json.receipt)
    rev = judge.json.receipt.rev
    assert.equal(taskOf().status, "fix")
  })

  await t.test("first repair still leaks, second repair passes, release and stale invalidation", async () => {
    // Repair attempt 1: still contains the leak probe.
    await dispatchCli("grant-b2", makeGrant("grant-b2", "builder", "ember", T1.hash, builderRights), "builder")
    const secretB2 = await secretFor("grant-b2")
    await writeCheckout({ ...T2afiles })
    const receipt2a = { base: gitB, head: gitC, paths: ["src/calc.mjs"], clean: true }
    const runs2a = []
    for (const gate of ["calc.local", "global.invariant"]) {
      const res = await verifyRun({ gate, treeHash: T2a.hash, receipt: receipt2a, expectStatus: 0 })
      rev = res.json.receipt.rev
      runs2a.push(res.json.run)
    }
    const changes2a = [{ path: "src/calc.mjs", before: T1.byPath.get("src/calc.mjs").ref.raw, after: T2a.byPath.get("src/calc.mjs").ref.raw }]
    const build2a = await ingest("build-2a.json", {
      schema: "dw/1", id: "build-2a", task: "DW-001", actor: "builder", principal: "ember",
      expected_rev: rev, contract: contractH, grant: "grant-b2", policy: contract1.policy,
      body: {
        op: "build", target: T2a.hash, changes: changes2a,
        decision: decision("Submit implementation.", "PASS", "software", [spanOf(T2a.byPath.get("src/calc.mjs").ref, SRC_V2A, 2)], runs2a),
      },
    }, "builder", { DW_RETURN_KEY: secretB2 })
    assert.equal(build2a.status, 0, build2a.stdout + build2a.stderr)
    rev = build2a.json.receipt.rev

    await dispatchCli("grant-q2", makeGrant("grant-q2", "qa", "particle", T2a.hash, qaRights), "qa")
    const secretQ2 = await secretFor("grant-q2")
    await writeCheckout({ ...T2afiles })
    const qaReceipt2a = { base: gitB, head: gitC, paths: ["src/calc.mjs"], clean: true }
    const qa2Runs = []
    for (const gate of ["calc.local", "global.invariant", "qa.disprove"]) {
      const res = await verifyRun({ gate, treeHash: T2a.hash, receipt: qaReceipt2a, expectStatus: gate === "qa.disprove" ? 4 : 0 })
      rev = res.json.receipt.rev
      qa2Runs.push(res.json.run)
    }
    const judge2 = await ingest("judge-2.json", {
      schema: "dw/1", id: "judge-2", task: "DW-001", actor: "qa", principal: "particle",
      expected_rev: rev, contract: contractH, grant: "grant-q2", policy: contract1.policy,
      body: {
        op: "judge", verdict: "FAIL_BUILDER_FIX",
        decision: decision("FAIL_BUILDER_FIX", "FAIL", "software", [spanOf(T2a.byPath.get("src/calc.mjs").ref, SRC_V2A, 1)], qa2Runs),
      },
    }, "qa", { DW_RETURN_KEY: secretQ2 })
    assert.equal(judge2.status, 4, judge2.stdout)
    rev = judge2.json.receipt.rev
    assert.equal(taskOf().status, "fix")

    // Repair attempt 2: leak removed, fresh blind QA passes.
    await dispatchCli("grant-b3", makeGrant("grant-b3", "builder", "ember", T2a.hash, builderRights), "builder")
    const secretB3 = await secretFor("grant-b3")
    await writeCheckout({ ...T2files })
    const receipt2 = { base: gitC, head: gitD, paths: ["src/calc.mjs"], clean: true }
    const runs2 = []
    for (const gate of ["calc.local", "global.invariant"]) {
      const res = await verifyRun({ gate, treeHash: T2.hash, receipt: receipt2, expectStatus: 0 })
      rev = res.json.receipt.rev
      runs2.push(res.json.run)
    }
    const changes2 = [{ path: "src/calc.mjs", before: T2a.byPath.get("src/calc.mjs").ref.raw, after: T2.byPath.get("src/calc.mjs").ref.raw }]
    const build2 = await ingest("build-2.json", {
      schema: "dw/1", id: "build-2", task: "DW-001", actor: "builder", principal: "ember",
      expected_rev: rev, contract: contractH, grant: "grant-b3", policy: contract1.policy,
      body: {
        op: "build", target: T2.hash, changes: changes2,
        decision: decision("Submit implementation.", "PASS", "software", [spanOf(T2.byPath.get("src/calc.mjs").ref, SRC_V2, 1)], runs2),
      },
    }, "builder", { DW_RETURN_KEY: secretB3 })
    assert.equal(build2.status, 0, build2.stdout + build2.stderr)
    rev = build2.json.receipt.rev

    await dispatchCli("grant-q3", makeGrant("grant-q3", "qa", "particle", T2.hash, qaRights), "qa")
    const secretQ3 = await secretFor("grant-q3")
    await writeCheckout({ ...T2files })
    const qa3Runs = []
    for (const gate of ["calc.local", "global.invariant", "qa.disprove"]) {
      const res = await verifyRun({ gate, treeHash: T2.hash, receipt: receipt2, expectStatus: 0 })
      rev = res.json.receipt.rev
      qa3Runs.push(res.json.run)
    }
    const qa3Packet = JSON.parse(await readFile(join(parent, "grant-q3-out", "prompt.txt"), "utf8"))
    assert.ok(!JSON.stringify(qa3Packet).includes("BUILDER_SECRET_7"))

    const judge3 = await ingest("judge-3.json", {
      schema: "dw/1", id: "judge-3", task: "DW-001", actor: "qa", principal: "particle",
      expected_rev: rev, contract: contractH, grant: "grant-q3", policy: contract1.policy,
      body: {
        op: "judge", verdict: "PASS",
        decision: decision("PASS", "PASS", "software", [spanOf(T2.byPath.get("test/global.test.mjs").ref, GLOBAL_TEST, 4)], qa3Runs),
      },
    }, "qa", { DW_RETURN_KEY: secretQ3 })
    assert.equal(judge3.status, 0, judge3.stdout + judge3.stderr)
    rev = judge3.json.receipt.rev
    const judgeHash = judge3.json.receipt.hash
    assert.equal(taskOf().status, "accepted")

    const verifyAccepted = cliIn(proj, ["verify", "--task", "DW-001", "--json"])
    assert.equal(verifyAccepted.status, 0, verifyAccepted.stdout + verifyAccepted.stderr)
    assert.equal(verifyAccepted.json.tasks[0].status, "accepted")

    const release = await ingest("release-1.json", {
      schema: "dw/1", id: "release-1", task: "DW-001", actor: "maintainer", principal: "owner",
      expected_rev: rev, contract: contractH, grant: null, policy: contract1.policy,
      body: {
        op: "release", verdict: "allow",
        decision: decision("Allow release.", "PASS", "software", [spanOf(T2.byPath.get("test/global.test.mjs").ref, GLOBAL_TEST, 4)], [judgeHash]),
      },
    }, "maintainer")
    assert.equal(release.status, 0, release.stdout + release.stderr)
    rev = release.json.receipt.rev
    assert.ok(taskOf().release)

    // Blind contamination through a required link fails closed; optional canary is inert.
    const crit2 = { id: "crit-2", task: "DW-002", kind: "contract", span: spanOf(critRef, CRIT_MD, 1), tags: [], links: ["secret-1"], roles: ["architect", "builder", "qa"] }
    await ingestOk("arch-2.json", {
      schema: "dw/1", id: "arch-2", task: "archive", actor: "maintainer", principal: "owner",
      expected_rev: rev, contract: null, grant: null, policy: DEFAULT_POLICY_H,
      body: { op: "archive", files: archiveFiles, items: [crit2], cases: [] },
    }, "maintainer")
    const contract2 = { ...contract1, task: "DW-002", must: ["crit-2", "rule-1"], request: "Contaminated follow-up" }
    const approval2 = { contract: hash(contract2), policy: contract2.policy, base: contract2.base, approved: true }
    const approval2H = await putPoolJson(approval2)
    await ingestOk("plan-2.json", {
      schema: "dw/1", id: "plan-2", task: "DW-002", actor: "architect", principal: "astra",
      expected_rev: rev, contract: hash(contract2), grant: null, policy: contract2.policy,
      body: { op: "plan", contract: contract2, decision: decision("Approve contract.", "PASS", "software", [spanOf(critRef, CRIT_MD, 1)], [approval2H]) },
    }, "architect")

    const ledgerDir = join(proj, ".delta-woven")
    const rep = await replay(ledgerDir)
    const events = new Map()
    for (const line of readFileSync(join(ledgerDir, "events.jsonl"), "utf8").trim().split("\n")) {
      if (!line) continue
      const ev = JSON.parse(line)
      events.set(ev.hash, ev)
    }
    const snapshot = {
      state: rep.state,
      object: (id) => readFileSync(join(ledgerDir, "objects", id.slice(0, 2), id)),
      event: (h) => {
        const ev = events.get(h)
        if (!ev) throw new Error("missing event")
        return ev
      },
    }
    const qaRights2 = { read: READ, write: [], items: ["crit-2", "rule-1"], expand: [], reason: null }
    assert.throws(
      () => compileContext(snapshot, "DW-002", "qa", rep.state.rev, 1048576, qaRights2),
      (e) => e.code === "E_BLIND",
    )
    const packetA = compileContext(snapshot, "DW-001", "qa", rep.state.rev, 1048576, qaRights)
    const snapshotWithoutSecret = {
      ...snapshot,
      state: { ...snapshot.state, items: snapshot.state.items.filter((i) => i.id !== "secret-1") },
    }
    const packetB = compileContext(snapshotWithoutSecret, "DW-001", "qa", rep.state.rev, 1048576, qaRights)
    assert.equal(canonical(packetA), canonical(packetB), "optional builder canary must not change the QA packet")
    assert.ok(!canonical(packetA).includes("BUILDER_SECRET_7"))

    // Stale verdict after a changed pin: invalidate, then verify reports E_GATE.
    const proof = { trigger: "tree", old: T2.hash, current: Tred.hash }
    const proofH = await putPoolJson(proof)
    const inv = await ingest("invalidate-1.json", {
      schema: "dw/1", id: "invalidate-1", task: "DW-001", actor: "maintainer", principal: "owner",
      expected_rev: rev, contract: contractH, grant: null, policy: contract1.policy,
      body: { op: "invalidate", trigger: "tree", proof: proofH },
    }, "maintainer")
    assert.equal(inv.status, 0, inv.stdout + inv.stderr)
    rev = inv.json.receipt.rev
    assert.equal(taskOf().status, "stale")
    const verifyStale = cliIn(proj, ["verify", "--task", "DW-001", "--json"])
    assert.equal(verifyStale.status, 4, verifyStale.stdout)
    assert.equal(verifyStale.json.code, "E_GATE")
    assert.ok(existsSync(join(reports, "judge-3.json")))
  })
})
