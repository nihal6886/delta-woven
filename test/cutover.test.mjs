import test from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtemp, mkdir, readFile, writeFile, cp } from "node:fs/promises"
import { existsSync } from "node:fs"
import { dirname, join } from "node:path"
import { tmpdir } from "node:os"
import { fileURLToPath } from "node:url"
import { canonical, hash, sha, normalizeText, textLines } from "../dist/canonical.js"
import { fileRef } from "../dist/objects.js"
import { replay } from "../dist/ledger.js"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const enc = (s) => new TextEncoder().encode(s)
const DEFAULT_POLICY_H = "12344532978485eace0898ed6fac1f0c5fbeb2685a7d0a5e812841fd274d237e"
const ALL_TRIGGERS = ["command", "contract", "dependency", "environment", "evidence", "policy", "tree"]
const MD_NAMES = ["spec.md", "progress.md", "build_log.md", "qa_report.md", "hstack_eval_report.md"]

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

function spanOf(ref, contentText, lineNo) {
  const lines = textLines(normalizeText(enc(contentText)))
  return { file: ref, first: lineNo, last: lineNo, digest: sha(enc(lines[lineNo - 1])) }
}

function decision(claim, outcome, scope, facts, evidence) {
  return { claim, assumptions: ["Owner approved in the clean copy"], facts, evidence, outcome, invalidate_on: [...ALL_TRIGGERS], scope }
}

test("section 7.1 transfer rehearsal in disposable copies fixes rev 2 and preserves bootstrap bytes", { timeout: 240000 }, async () => {
  const parent = await mkdtemp(join(tmpdir(), "dw-cutover-"))
  const bootstrap = join(parent, "bootstrap")
  await mkdir(join(bootstrap, "test"), { recursive: true })
  const mdContents = {
    "spec.md": "# delta-woven spec stand-in\nRequirement: summaries are exact by arm\nGate: pilot totals by arm\n",
    "progress.md": "# progress stand-in\nPhase 2 rehearsal runs in temporary copies\n",
    "build_log.md": "# build log stand-in\nbuilder rehearsal entry\n",
    "qa_report.md": "# qa report stand-in\nno verdict is inferred from a blank report\n",
    "hstack_eval_report.md": "# hstack eval stand-in\nfour heads verified\n",
  }
  const testFiles = {
    "test/global.test.mjs": "import test from 'node:test'\ntest('global', () => {})\n",
    "test/disprove.test.mjs": "import test from 'node:test'\ntest('disprove', () => {})\n",
    "test/pilot.test.mjs": "import test from 'node:test'\ntest('pilot placeholder', () => {})\n",
  }
  for (const [name, content] of Object.entries(mdContents)) await writeFile(join(bootstrap, name), content)
  for (const [name, content] of Object.entries(testFiles)) await writeFile(join(bootstrap, ...name.split("/")), content)

  const digestOf = async (name) => sha(await readFile(join(bootstrap, name)))
  const beforeDigests = {}
  for (const name of MD_NAMES) beforeDigests[name] = await digestOf(name)
  const assertBootstrapUnchanged = async (label) => {
    for (const name of MD_NAMES) {
      assert.equal(await digestOf(name), beforeDigests[name], `${label}: ${name} digest unchanged`)
    }
  }

  const pool = join(parent, "objects")
  await mkdir(pool, { recursive: true })
  const putPool = async (bytes) => {
    const h = sha(bytes)
    await writeFile(join(pool, h), bytes)
    return h
  }
  const putPoolJson = async (obj) => putPool(enc(canonical(obj)))
  const mdRefs = new Map()
  for (const name of MD_NAMES) {
    const bytes = await readFile(join(bootstrap, name))
    await putPool(bytes)
    mdRefs.set(name, fileRef(name, bytes))
  }
  const treeRefs = [...mdRefs.values()]
  for (const [p, c] of Object.entries(testFiles)) {
    await putPool(enc(c))
    treeRefs.push(fileRef(p, enc(c)))
  }
  treeRefs.sort((a, b) => (a.path < b.path ? -1 : 1))
  const tree = { git: "c".repeat(40), files: treeRefs }
  const treeH = await putPoolJson(tree)

  const globalGate = { id: "global.invariant", criterion: "Global invariant", lane: "test", argv: ["node", "--test", "--test-reporter=tap", "test/global.test.mjs"], timeout_ms: 120000 }
  const pilotGate = { id: "pilot.local", criterion: "Pilot renderer totals are exact by arm", lane: "test", argv: ["node", "--test", "--test-reporter=tap", "test/pilot.test.mjs"], timeout_ms: 120000 }
  const qaGate = { id: "qa.disprove", criterion: "Independent disproof of the pilot summary", lane: "test", argv: ["node", "--test", "--test-reporter=tap", "test/disprove.test.mjs"], timeout_ms: 120000 }
  const livePolicy = { rules: [], deny: [], gates: [globalGate], max_fixes: 2, spend_micros: 0 }
  const livePolicyH = await putPoolJson(livePolicy)
  const READ = ["build_log.md", "hstack_eval_report.md", "progress.md", "qa_report.md", "spec.md", "src/pilot.ts", "test/disprove.test.mjs", "test/global.test.mjs", "test/pilot.test.mjs"].sort()
  const contract1 = {
    task: "DW-P3-001", version: 1, previous: null,
    request: "Add a read-only CLI pilot-summary renderer",
    base: treeH, policy: livePolicyH, deps: [], read: READ,
    modify: ["src/pilot.ts"], protect: ["test/disprove.test.mjs", "test/global.test.mjs"],
    must: ["cutover-gate", "cutover-spec"], terms: ["pilot"],
    gates: [pilotGate, qaGate], release: "software",
    rollback: "Revert the pilot renderer commit",
  }
  const archiveFiles = [...mdRefs.values()].sort((a, b) => (a.path !== b.path ? (a.path < b.path ? -1 : 1) : (a.raw < b.raw ? -1 : 1)))
  const items = [
    { id: "cutover-gate", task: "DW-P3-001", kind: "contract", span: spanOf(mdRefs.get("progress.md"), mdContents["progress.md"], 2), tags: ["pilot"], links: [], roles: ["architect", "builder", "qa"] },
    { id: "cutover-spec", task: "DW-P3-001", kind: "contract", span: spanOf(mdRefs.get("spec.md"), mdContents["spec.md"], 2), tags: ["pilot"], links: ["cutover-gate"], roles: ["architect", "builder", "qa"] },
  ]
  const archiveDelta = (id, expectedRev) => ({
    schema: "dw/1", id, task: "archive", actor: "maintainer", principal: "owner",
    expected_rev: expectedRev, contract: null, grant: null, policy: DEFAULT_POLICY_H,
    body: { op: "archive", files: archiveFiles, items, cases: [] },
  })

  // Failed transfer first: a tampered blob pool leaves the fresh ledger at rev 0
  // and preserves the bootstrap copy byte-for-byte.
  const failedProj = join(parent, "failed-proj")
  await mkdir(failedProj, { recursive: true })
  assert.equal(cliIn(failedProj, ["init", "--json"]).status, 0)
  const badPool = join(parent, "bad-objects")
  await cp(pool, badPool, { recursive: true })
  const specRaw = mdRefs.get("spec.md").raw
  await writeFile(join(badPool, specRaw), "tampered spec bytes\n")
  const badReport = join(parent, "failed-archive.json")
  await writeFile(badReport, canonical(archiveDelta("cutover-1", 0)))
  const failed = cliIn(failedProj, ["ingest", badReport, "--as", "maintainer", "--objects", badPool, "--json"])
  assert.equal(failed.status, 3, failed.stdout)
  assert.equal(failed.json.code, "E_EVIDENCE")
  const failedState = cliIn(failedProj, ["status", "--json"])
  assert.equal(failedState.json.rev, 0)
  assert.deepEqual(failedState.json.tasks, [])
  assert.equal((await readFile(join(failedProj, ".delta-woven", "events.jsonl"))).length, 0)
  await assertBootstrapUnchanged("after failed transfer")

  // Successful transfer in a separate owner-only clean copy.
  const proj = join(parent, "proj")
  await mkdir(proj, { recursive: true })
  assert.equal(cliIn(proj, ["init", "--json"]).status, 0)
  const archiveReport = join(parent, "cutover-archive.json")
  await writeFile(archiveReport, canonical(archiveDelta("cutover-1", 0)))
  const archiveRes = cliIn(proj, ["ingest", archiveReport, "--as", "maintainer", "--objects", pool, "--json"])
  assert.equal(archiveRes.status, 0, archiveRes.stdout + archiveRes.stderr)
  assert.equal(archiveRes.json.receipt.rev, 1)

  const approval1 = { contract: hash(contract1), policy: contract1.policy, base: contract1.base, approved: true }
  const approval1H = await putPoolJson(approval1)
  const planReport = join(parent, "cutover-plan.json")
  await writeFile(planReport, canonical({
    schema: "dw/1", id: "plan-p3-1", task: "DW-P3-001", actor: "architect", principal: "astra",
    expected_rev: 1, contract: hash(contract1), grant: null, policy: contract1.policy,
    body: { op: "plan", contract: contract1, decision: decision("Approve contract.", "PASS", "software", [spanOf(mdRefs.get("spec.md"), mdContents["spec.md"], 2)], [approval1H]) },
  }))
  const planRes = cliIn(proj, ["ingest", planReport, "--as", "architect", "--objects", pool, "--json"])
  assert.equal(planRes.status, 0, planRes.stdout + planRes.stderr)
  assert.equal(planRes.json.receipt.rev, 2)

  // Owner receipt at rev 2: export, replay twice, identical hashes; the
  // in-process Phase 0 reader reproduces the same common state.
  const status2 = cliIn(proj, ["status", "--json"])
  assert.equal(status2.json.rev, 2)
  const exportDir = join(parent, "exported")
  const exp = cliIn(proj, ["export", "--out", exportDir, "--json"])
  assert.equal(exp.status, 0, exp.stdout + exp.stderr)
  const replay1 = cliIn(parent, ["replay", exportDir, "--json"])
  const replay2 = cliIn(parent, ["replay", exportDir, "--json"])
  assert.equal(replay1.status, 0, replay1.stdout + replay1.stderr)
  assert.deepEqual(replay2.json, replay1.json)
  assert.equal(replay1.json.rev, 2)
  assert.equal(replay1.json.head, exp.json.head)
  assert.equal(replay1.json.state_hash, exp.json.state_hash)
  const ownerReceipt = {
    rev: 2,
    head: replay1.json.head,
    state_hash: replay1.json.state_hash,
    git: "c".repeat(40),
  }
  assert.equal(ownerReceipt.rev, 2)
  const common = await replay(exportDir)
  assert.equal(common.state_hash, replay1.json.state_hash, "old reader reproduces the common state")
  assert.equal(common.state.tasks.length, 1)
  assert.equal(common.state.tasks[0].id, "DW-P3-001")
  for (const name of MD_NAMES) {
    const original = await readFile(join(exportDir, "originals", mdRefs.get(name).raw, name))
    assert.equal(sha(original), beforeDigests[name], `exported original ${name} matches bootstrap`)
  }
  await assertBootstrapUnchanged("after rev 2 receipt")

  // An altered replacement contract re-pins the task and clears verdict pins;
  // a contract-trigger invalidation then marks it stale with no verdict.
  const contract2 = { ...contract1, version: 2, previous: hash(contract1), request: "Add a read-only CLI pilot-summary renderer (amended)" }
  const approval2 = { contract: hash(contract2), policy: contract2.policy, base: contract2.base, approved: true }
  const approval2H = await putPoolJson(approval2)
  const plan2Report = join(parent, "cutover-plan2.json")
  await writeFile(plan2Report, canonical({
    schema: "dw/1", id: "plan-p3-2", task: "DW-P3-001", actor: "architect", principal: "astra",
    expected_rev: 2, contract: hash(contract2), grant: null, policy: contract2.policy,
    body: { op: "plan", contract: contract2, decision: decision("Approve contract.", "PASS", "software", [spanOf(mdRefs.get("spec.md"), mdContents["spec.md"], 2)], [approval2H]) },
  }))
  const plan2Res = cliIn(proj, ["ingest", plan2Report, "--as", "architect", "--objects", pool, "--json"])
  assert.equal(plan2Res.status, 0, plan2Res.stdout + plan2Res.stderr)
  assert.equal(plan2Res.json.receipt.rev, 3)
  let st = (await replay(join(proj, ".delta-woven"))).state
  let task = st.tasks.find((t) => t.id === "DW-P3-001")
  assert.equal(task.contract, hash(contract2))
  assert.equal(task.status, "ready")
  assert.equal(task.verdict, null)
  assert.equal(task.release, null)

  const proof = { trigger: "contract", old: hash(contract2), current: hash(contract1) }
  const proofH = await putPoolJson(proof)
  const invReport = join(parent, "cutover-invalidate.json")
  await writeFile(invReport, canonical({
    schema: "dw/1", id: "invalidate-p3", task: "DW-P3-001", actor: "maintainer", principal: "owner",
    expected_rev: 3, contract: hash(contract2), grant: null, policy: contract2.policy,
    body: { op: "invalidate", trigger: "contract", proof: proofH },
  }))
  const invRes = cliIn(proj, ["ingest", invReport, "--as", "maintainer", "--objects", pool, "--json"])
  assert.equal(invRes.status, 0, invRes.stdout + invRes.stderr)
  st = (await replay(join(proj, ".delta-woven"))).state
  task = st.tasks.find((t) => t.id === "DW-P3-001")
  assert.equal(task.status, "stale")
  assert.ok(task.invalid.includes("contract"))
  assert.equal(task.verdict, null)
  assert.ok(existsSync(join(parent, "exported", "receipt.json")))
  await assertBootstrapUnchanged("after stale invalidation")
})
