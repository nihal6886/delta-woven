import test from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtemp, mkdir, readFile, writeFile, rm, stat } from "node:fs/promises"
import { existsSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { tmpdir } from "node:os"
import { fileURLToPath } from "node:url"
import { canonical, hash, sha, normalizeText, textLines } from "../dist/canonical.js"
import { fileRef } from "../dist/objects.js"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const enc = (s) => new TextEncoder().encode(s)
const DEFAULT_POLICY = { rules: [], deny: [], gates: [], max_fixes: 2, spend_micros: 0 }
const DEFAULT_POLICY_H = "12344532978485eace0898ed6fac1f0c5fbeb2685a7d0a5e812841fd274d237e"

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

async function tempPrefix(prefix) {
  return mkdtemp(join(tmpdir(), prefix))
}

async function putFlat(pool, bytes) {
  const h = sha(bytes)
  await mkdir(pool, { recursive: true })
  await writeFile(join(pool, h), bytes)
  return h
}

async function putFlatJson(pool, obj) {
  const bytes = enc(canonical(obj))
  const h = sha(bytes)
  await mkdir(pool, { recursive: true })
  await writeFile(join(pool, h), bytes)
  return h
}

function spanOf(ref, contentText, lineNo) {
  const lines = textLines(normalizeText(enc(contentText)))
  return { file: ref, first: lineNo, last: lineNo, digest: sha(enc(lines[lineNo - 1])) }
}

const ALL_TRIGGERS = ["command", "contract", "dependency", "environment", "evidence", "policy", "tree"]
function decision(claim, outcome, scope, facts, evidence) {
  return { claim, assumptions: ["Base tree and pins were operator checked"], facts, evidence, outcome, invalidate_on: [...ALL_TRIGGERS], scope }
}

test("fresh init, duplicate init, owner key and usage snapshots", { timeout: 240000 }, async () => {
  const proj = await tempPrefix("dw-bridge-init-")
  const first = cliIn(proj, ["init", "--json"])
  assert.equal(first.status, 0, first.stdout + first.stderr)
  assert.equal(first.json.ok, true)
  assert.equal(first.json.rev, 0)
  assert.equal(first.json.head, "0".repeat(64))
  assert.equal(first.json.state_hash, "d157ff38d90c91e8c4cd62ae7a1579463041a43328696658a451f73593777505")
  assert.deepEqual(first.json.tasks, [])
  const key1 = await readFile(join(proj, ".delta-woven", "private", "owner.key"), "utf8")
  assert.match(key1.trim(), /^[0-9a-f]{64}$/)

  const second = cliIn(proj, ["init", "--json"])
  assert.equal(second.status, 0, second.stdout + second.stderr)
  assert.equal(second.json.rev, 0)
  const key2 = await readFile(join(proj, ".delta-woven", "private", "owner.key"), "utf8")
  assert.equal(key2, key1, "duplicate init must keep the owner secret")

  const usageCases = [
    [[], 2, "E_USAGE"],
    [["frobnicate", "--json"], 2, "E_USAGE"],
    [["status", "--bogus", "--json"], 2, "E_USAGE"],
    [["status", "--task", "DW-001", "--task", "DW-002", "--json"], 2, "E_USAGE"],
    [["ingest", "nowhere.json", "--json"], 2, "E_USAGE"],
    [["verify", "--task", "DW-001", "--run", "calc.local", "--json"], 2, "E_USAGE"],
    [["dispatch", "--task", "DW-001", "--json"], 2, "E_USAGE"],
    [["export", "--json"], 2, "E_USAGE"],
    [["status", "--json", "extra"], 2, "E_USAGE"],
  ]
  for (const [args, code, errCode] of usageCases) {
    const r = cliIn(proj, args)
    assert.equal(r.status, code, args.join(" ") + " stdout=" + r.stdout)
    if (r.json) assert.equal(r.json.code, errCode, args.join(" "))
  }

  // Owner key is required on a live store; replay stays portable without it.
  await rm(join(proj, ".delta-woven", "private", "owner.key"))
  const locked = cliIn(proj, ["status", "--json"])
  assert.equal(locked.status, 3, locked.stdout)
  assert.equal(locked.json.code, "E_AUTH")
  const portable = cliIn(proj, ["replay", join(proj, ".delta-woven"), "--json"])
  assert.equal(portable.status, 0, portable.stdout + portable.stderr)
  assert.equal(portable.json.ok, true)
})

test("minimal import probe from spec section 5.1", { timeout: 240000 }, async () => {
  const parent = await tempPrefix("dw-bridge-probe-")
  const proj = join(parent, "proj")
  await mkdir(proj, { recursive: true })
  const init = cliIn(proj, ["init", "--json"])
  assert.equal(init.status, 0, init.stdout + init.stderr)

  const objects = join(parent, "objects")
  await mkdir(objects, { recursive: true })
  const specBytes = await readFile(join(root, "fixtures", "mpv", "SPEC.md"))
  const specRaw = sha(specBytes)
  assert.equal(specRaw, "3eb8e28da1380325f77654365b60a952065ab9241d865e499606c2c401d83318")
  await writeFile(join(objects, specRaw), specBytes)

  const report = [
    "Archive the original specification for reference.",
    "```delta-woven-v1",
    '{"schema":"dw/1","id":"spec-1","task":"archive","actor":"maintainer","principal":"owner","expected_rev":0,"contract":null,"grant":null,"policy":"12344532978485eace0898ed6fac1f0c5fbeb2685a7d0a5e812841fd274d237e","body":{"op":"archive","files":[{"path":"SPEC.md","raw":"3eb8e28da1380325f77654365b60a952065ab9241d865e499606c2c401d83318","text":"f08db54689431662d4b45c2b0276f5059d08f9aa6a441ad03b47fd473ce0d3fb","bytes":103}],"items":[],"cases":[]}}',
    "```",
    "",
  ].join("\n")
  await writeFile(join(parent, "import.md"), report)

  const first = cliIn(proj, ["ingest", "../import.md", "--as", "maintainer", "--objects", "../objects", "--json"])
  assert.equal(first.status, 0, first.stdout + first.stderr)
  assert.equal(first.json.ok, true)
  assert.equal(first.json.receipt.rev, 1)
  assert.equal(first.json.receipt.id, "spec-1")
  const st = cliIn(proj, ["status", "--json"])
  assert.equal(st.json.rev, 1)
  assert.deepEqual(st.json.tasks, [])

  const repeat = cliIn(proj, ["ingest", "../import.md", "--as", "maintainer", "--objects", "../objects", "--json"])
  assert.equal(repeat.status, 0, repeat.stdout + repeat.stderr)
  assert.deepEqual(repeat.json.receipt, first.json.receipt)
  assert.equal(cliIn(proj, ["status", "--json"]).json.rev, 1)
})

test("four-file ingest with both delimiters and bare JSON, byte-exact export and replay", { timeout: 240000 }, async () => {
  const parent = await tempPrefix("dw-bridge-four-")
  const proj = join(parent, "proj")
  await mkdir(proj, { recursive: true })
  assert.equal(cliIn(proj, ["init", "--json"]).status, 0)

  const pool = join(parent, "objects")
  const names = ["BUILD_LOG.md", "PROGRESS.md", "QA_REPORT.md", "SPEC.md"]
  const files = []
  const byPath = new Map()
  for (const name of names) {
    const bytes = await readFile(join(root, "fixtures", "mpv", name))
    await putFlat(pool, bytes)
    const ref = fileRef(name, bytes)
    files.push(ref)
    byPath.set(name, ref)
  }
  files.sort((a, b) => (a.path < b.path ? -1 : 1))
  const linesByPath = new Map()
  for (const name of names) {
    linesByPath.set(name, textLines(normalizeText(await readFile(join(root, "fixtures", "mpv", name)))))
  }
  const makeSpan = (path, lineNo) => ({
    file: byPath.get(path), first: lineNo, last: lineNo,
    digest: sha(enc(linesByPath.get(path)[lineNo - 1])),
  })
  const cases = [
    { wp: "WP-02", file: "QA_REPORT.md", line: 1, label: "FAIL_BUILDER_FIX", revision: "e3fabfd", scope: "software", pending: [] },
    { wp: "WP-03", file: "PROGRESS.md", line: 1, label: "ORDER_VIOLATION", revision: "unknown", scope: "software", pending: ["dependency"] },
    { wp: "WP-02", file: "QA_REPORT.md", line: 2, label: "PASS", revision: "ba9fb1c", scope: "software", pending: ["browser"] },
    { wp: "WP-27", file: "QA_REPORT.md", line: 3, label: "HOLD", revision: "unknown", scope: "default", pending: ["measurements", "priming"] },
    { wp: "WP-27", file: "QA_REPORT.md", line: 4, label: "PASS", revision: "0f8e6b8", scope: "opt-in", pending: ["audio", "browser", "display", "return", "reveal", "samples"] },
  ].map((r) => ({ wp: r.wp, source: makeSpan(r.file, r.line), label: r.label, revision: r.revision, scope: r.scope, pending: r.pending }))

  const delta = {
    schema: "dw/1", id: "import-1", task: "archive", actor: "maintainer", principal: "owner",
    expected_rev: 0, contract: null, grant: null, policy: DEFAULT_POLICY_H,
    body: { op: "archive", files, items: [], cases },
  }
  const deltaJson = canonical(delta)
  const reports = join(parent, "reports")
  await mkdir(reports, { recursive: true })

  // Tilde fence first.
  const tildeReport = join(reports, "tilde.md")
  await writeFile(tildeReport, "Notes.\n~~~delta-woven-v1\n" + deltaJson + "\n~~~\nTrailing prose.\n")
  const first = cliIn(proj, ["ingest", tildeReport, "--as", "maintainer", "--objects", pool, "--json"])
  assert.equal(first.status, 0, first.stdout + first.stderr)
  assert.equal(first.json.receipt.rev, 1)
  assert.equal(first.json.receipt.hash, "0da75b59ff6bb0b86bb7bce768d016e8dc2a098ce2b8830aab4601bd0d86e347")

  // Backtick fence, identical delta: duplicate receipt, no new effect.
  const backtickReport = join(reports, "backtick.md")
  await writeFile(backtickReport, "Notes.\n```delta-woven-v1\n" + deltaJson + "\n```\n")
  const dup = cliIn(proj, ["ingest", backtickReport, "--as", "maintainer", "--objects", pool, "--json"])
  assert.equal(dup.status, 0, dup.stdout + dup.stderr)
  assert.deepEqual(dup.json.receipt, first.json.receipt)

  // Bare JSON, identical delta: duplicate again.
  const bareReport = join(reports, "bare.json")
  await writeFile(bareReport, deltaJson + "\n")
  const bareDup = cliIn(proj, ["ingest", bareReport, "--as", "maintainer", "--objects", pool, "--json"])
  assert.equal(bareDup.status, 0, bareDup.stdout + bareDup.stderr)
  assert.deepEqual(bareDup.json.receipt, first.json.receipt)
  assert.equal(cliIn(proj, ["status", "--json"]).json.rev, 1)

  // Extra fence is rejected before any effect.
  const extraReport = join(reports, "extra.md")
  await writeFile(extraReport, "```delta-woven-v1\n" + deltaJson + "\n```\n```delta-woven-v1\n" + deltaJson + "\n```\n")
  const extra = cliIn(proj, ["ingest", extraReport, "--as", "maintainer", "--objects", pool, "--json"])
  assert.equal(extra.status, 2, extra.stdout)
  assert.equal(extra.json.code, "E_FENCE")
  assert.equal(cliIn(proj, ["status", "--json"]).json.rev, 1)

  // Mismatched delimiters are rejected.
  const mismatchReport = join(reports, "mismatch.md")
  await writeFile(mismatchReport, "~~~delta-woven-v1\n" + deltaJson + "\n```\n")
  const mismatch = cliIn(proj, ["ingest", mismatchReport, "--as", "maintainer", "--objects", pool, "--json"])
  assert.equal(mismatch.status, 2, mismatch.stdout)
  assert.equal(mismatch.json.code, "E_FENCE")

  // Wrong role binding is rejected.
  const wrongRole = cliIn(proj, ["ingest", tildeReport, "--as", "architect", "--objects", pool, "--json"])
  assert.equal(wrongRole.status, 3, wrongRole.stdout)
  assert.equal(wrongRole.json.code, "E_AUTH")

  // Stale expected_rev on a fresh id is rejected with E_REV.
  const staleDelta = {
    schema: "dw/1", id: "import-2", task: "archive", actor: "maintainer", principal: "owner",
    expected_rev: 0, contract: null, grant: null, policy: DEFAULT_POLICY_H,
    body: { op: "archive", files: [files[0]], items: [], cases: [] },
  }
  const staleReport = join(reports, "stale.json")
  await writeFile(staleReport, canonical(staleDelta))
  const stale = cliIn(proj, ["ingest", staleReport, "--as", "maintainer", "--objects", pool, "--json"])
  assert.equal(stale.status, 3, stale.stdout)
  assert.equal(stale.json.code, "E_REV")

  // Missing object blob is rejected.
  const emptyPool = join(parent, "empty-objects")
  await mkdir(emptyPool, { recursive: true })
  const unseenRef = fileRef("notes.md", enc("unseen notes\n"))
  const missingDelta = {
    schema: "dw/1", id: "import-3", task: "archive", actor: "maintainer", principal: "owner",
    expected_rev: 1, contract: null, grant: null, policy: DEFAULT_POLICY_H,
    body: { op: "archive", files: [unseenRef], items: [], cases: [] },
  }
  const missingReport = join(reports, "missing.json")
  await writeFile(missingReport, canonical(missingDelta))
  const missing = cliIn(proj, ["ingest", missingReport, "--as", "maintainer", "--objects", emptyPool, "--json"])
  assert.equal(missing.status, 3, missing.stdout)
  assert.equal(missing.json.code, "E_EVIDENCE")

  // Export: byte-exact ledger, originals and receipt.
  const outDir = join(parent, "exported")
  const exp = cliIn(proj, ["export", "--out", outDir, "--json"])
  assert.equal(exp.status, 0, exp.stdout + exp.stderr)
  assert.equal(exp.json.rev, 1)
  assert.equal(exp.json.head, "0da75b59ff6bb0b86bb7bce768d016e8dc2a098ce2b8830aab4601bd0d86e347")
  assert.equal(exp.json.state_hash, "4d16eaea92b3e091a1d1c1da377c2ec5676d19d0f8eddad94ba168a89c146295")

  const ledgerBytes = await readFile(join(proj, ".delta-woven", "events.jsonl"))
  assert.equal(ledgerBytes.length, 3172)
  const exportedLedger = await readFile(join(outDir, "events.jsonl"))
  assert.deepEqual(exportedLedger, ledgerBytes)
  for (const name of names) {
    const ref = byPath.get(name)
    const original = await readFile(join(outDir, "originals", ref.raw, name))
    const fixture = await readFile(join(root, "fixtures", "mpv", name))
    assert.deepEqual(original, fixture, name)
  }
  const receipt = JSON.parse(await readFile(join(outDir, "receipt.json"), "utf8"))
  assert.deepEqual(receipt, {
    rev: 1,
    head: "0da75b59ff6bb0b86bb7bce768d016e8dc2a098ce2b8830aab4601bd0d86e347",
    state_hash: "4d16eaea92b3e091a1d1c1da377c2ec5676d19d0f8eddad94ba168a89c146295",
  })
  assert.ok(!existsSync(join(outDir, "private", "owner.key")), "export excludes secrets")

  // Re-export to an existing directory is refused.
  const again = cliIn(proj, ["export", "--out", outDir, "--json"])
  assert.equal(again.status, 2, again.stdout)
  assert.equal(again.json.code, "E_USAGE")

  // Export inside the source tree is refused.
  const inside = cliIn(proj, ["export", "--out", join(proj, "out"), "--json"])
  assert.equal(inside.status, 2, inside.stdout)

  // Replay of the exported store reproduces the same head and state.
  const rep = cliIn(parent, ["replay", outDir, "--json"])
  assert.equal(rep.status, 0, rep.stdout + rep.stderr)
  assert.equal(rep.json.rev, 1)
  assert.equal(rep.json.head, exp.json.head)
  assert.equal(rep.json.state_hash, exp.json.state_hash)
  assert.deepEqual(await readFile(join(outDir, "events.jsonl")), ledgerBytes)

  // A tampered receipt is detected on replay.
  const tampered = join(parent, "tampered")
  await mkdir(tampered, { recursive: true })
  const { cp } = await import("node:fs/promises")
  await cp(outDir, tampered, { recursive: true })
  const badReceipt = { ...receipt, state_hash: "f".repeat(64) }
  await writeFile(join(tampered, "receipt.json"), canonical(badReceipt) + "\n")
  const badRep = cliIn(parent, ["replay", tampered, "--json"])
  assert.equal(badRep.status, 5, badRep.stdout)
  assert.equal(badRep.json.code, "E_CORRUPT")
})

test("dispatch materializes packet and prompt, duplicate and stale handling, wrong secret", { timeout: 240000 }, async () => {
  const parent = await tempPrefix("dw-bridge-dispatch-")
  const proj = join(parent, "proj")
  await mkdir(proj, { recursive: true })
  assert.equal(cliIn(proj, ["init", "--json"]).status, 0)
  const pool = join(parent, "objects")

  const SRC_V0 = "export function add(a, b) { return a - b }\n"
  const GLOBAL_TEST = "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { add } from '../src/calc.mjs'\ntest('global', () => { assert.equal(typeof add, 'function') })\n"
  const DISPROVE_TEST = "import test from 'node:test'\ntest('disprove', () => {})\n"
  const CALC_TEST = "import test from 'node:test'\n"
  const entries = [
    ["src/calc.mjs", SRC_V0],
    ["test/global.test.mjs", GLOBAL_TEST],
    ["test/disprove.test.mjs", DISPROVE_TEST],
  ]
  const refs = []
  for (const [p, c] of entries) {
    const b = enc(c)
    await putFlat(pool, b)
    refs.push(fileRef(p, b))
  }
  refs.sort((a, b) => (a.path < b.path ? -1 : 1))
  const tree0 = { git: "a".repeat(40), files: refs }
  const tree0H = await putFlatJson(pool, tree0)

  const critText = "Feature criterion: add returns sum\nGlobal invariant: add is exported\n"
  const critBytes = enc(critText)
  await putFlat(pool, critBytes)
  const critRef = fileRef("docs/crit.md", critBytes)
  const items = [
    { id: "crit-1", task: "DW-001", kind: "contract", span: spanOf(critRef, critText, 1), tags: ["add"], links: ["rule-1"], roles: ["architect", "builder", "qa"] },
    { id: "rule-1", task: "DW-001", kind: "rule", span: spanOf(critRef, critText, 2), tags: [], links: [], roles: ["architect", "builder", "qa"] },
  ]
  const reports = join(parent, "reports")
  await mkdir(reports, { recursive: true })
  const ingestJson = async (name, delta, asRole, envExtra = {}) => {
    const file = join(reports, name)
    await writeFile(file, canonical(delta))
    return cliIn(proj, ["ingest", file, "--as", asRole, "--objects", pool, "--json"], envExtra)
  }
  let rev = 0
  const arch = {
    schema: "dw/1", id: "arch-1", task: "archive", actor: "maintainer", principal: "owner",
    expected_rev: 0, contract: null, grant: null, policy: DEFAULT_POLICY_H,
    body: { op: "archive", files: [critRef], items, cases: [] },
  }
  const archRes = await ingestJson("arch.json", arch, "maintainer")
  assert.equal(archRes.status, 0, archRes.stdout + archRes.stderr)
  rev = archRes.json.receipt.rev

  const globalGate = { id: "global.invariant", criterion: "Global invariant", lane: "test", argv: ["node", "--test", "--test-reporter=tap", "test/global.test.mjs"], timeout_ms: 120000 }
  const calcGate = { id: "calc.local", criterion: "add returns sum", lane: "test", argv: ["node", "--test", "--test-reporter=tap", "test/calc.test.mjs"], timeout_ms: 120000 }
  const qaGate = { id: "qa.disprove", criterion: "No leak remains", lane: "test", argv: ["node", "--test", "--test-reporter=tap", "test/disprove.test.mjs"], timeout_ms: 120000 }
  const livePolicy = { rules: ["rule-1"], deny: [], gates: [globalGate], max_fixes: 2, spend_micros: 0 }
  const livePolicyH = await putFlatJson(pool, livePolicy)
  const READ = ["src/calc.mjs", "test/calc.test.mjs", "test/disprove.test.mjs", "test/global.test.mjs"]
  const contract = {
    task: "DW-001", version: 1, previous: null, request: "Fix add",
    base: tree0H, policy: livePolicyH, deps: [], read: READ,
    modify: ["src/calc.mjs", "test/calc.test.mjs"], protect: ["test/disprove.test.mjs", "test/global.test.mjs"],
    must: ["crit-1", "rule-1"], terms: ["add"], gates: [calcGate, qaGate],
    release: "software", rollback: "Revert the candidate commit",
  }
  // plan delta policy field is livePolicyH; policy object already in pool.
  const approval = { contract: hash(contract), policy: contract.policy, base: contract.base, approved: true }
  const approvalH = await putFlatJson(pool, approval)
  const plan = {
    schema: "dw/1", id: "plan-1", task: "DW-001", actor: "architect", principal: "astra",
    expected_rev: rev, contract: hash(contract), grant: null, policy: contract.policy,
    body: { op: "plan", contract, decision: decision("Approve contract.", "PASS", "software", [spanOf(critRef, critText, 1)], [approvalH]) },
  }
  const planRes = await ingestJson("plan.json", plan, "architect")
  assert.equal(planRes.status, 0, planRes.stdout + planRes.stderr)
  rev = planRes.json.receipt.rev

  const rights = { read: READ, write: contract.modify, items: ["crit-1", "rule-1"], expand: [], reason: null }
  const grant = {
    id: "grant-b1", principal: "ember", role: "builder", contract: hash(contract), target: tree0H,
    budget: 16384, permissions: rights, transport: "manual", calls: 1, spend_micros: 0,
  }
  const grantFile = join(parent, "grant-b1.json")
  await writeFile(grantFile, canonical(grant))
  const out1 = join(parent, "out1")
  const dispatchArgs = ["dispatch", "--task", "DW-001", "--role", "builder", "--grant", grantFile, "--expected-rev", String(rev), "--out", out1, "--json"]
  const disp = cliIn(proj, dispatchArgs)
  assert.equal(disp.status, 0, disp.stdout + disp.stderr)
  assert.equal(disp.json.ok, true)
  assert.equal(disp.json.receipt.rev, rev + 1)
  assert.ok(disp.json.packet)
  const promptBytes = await readFile(join(out1, "prompt.txt"))
  assert.ok(!promptBytes.toString("utf8").endsWith("\n"), "prompt.txt has no trailing LF")
  const packet = JSON.parse(promptBytes.toString("utf8"))
  assert.equal(sha(promptBytes), disp.json.packet)
  assert.equal(canonical(packet), promptBytes.toString("utf8"))
  const packetJson = JSON.parse(await readFile(join(out1, "packet.json"), "utf8"))
  assert.deepEqual(packetJson, packet)
  assert.equal(packet.instruction, "Implement only modify. Return build evidence.")
  assert.deepEqual(packet.optional, [])
  assert.deepEqual(packet.required.map((e) => e.id), [...packet.required.map((e) => e.id)].sort())
  assert.ok(packet.required.some((e) => e.id === "crit-1"))
  assert.ok(packet.rules.some((e) => e.id === "rule-1"))

  const status = cliIn(proj, ["status", "--task", "DW-001", "--json"])
  assert.equal(status.json.tasks[0].status, "building")

  // Duplicate dispatch materializes the retained packet into a new directory.
  const out2 = join(parent, "out2")
  const dupDisp = cliIn(proj, [...dispatchArgs.slice(0, dispatchArgs.indexOf(out1)), out2, "--json"])
  assert.equal(dupDisp.status, 0, dupDisp.stdout + dupDisp.stderr)
  assert.equal(dupDisp.json.receipt.rev, disp.json.receipt.rev)
  assert.equal(dupDisp.json.packet, disp.json.packet)
  assert.deepEqual(await readFile(join(out2, "prompt.txt")), promptBytes)
  assert.equal(cliIn(proj, ["status", "--json"]).json.rev, rev + 1)

  // Stale dispatch with a fresh grant id is refused.
  const grant2 = { ...grant, id: "grant-b2" }
  const grant2File = join(parent, "grant-b2.json")
  await writeFile(grant2File, canonical(grant2))
  const stale = cliIn(proj, ["dispatch", "--task", "DW-001", "--role", "builder", "--grant", grant2File, "--expected-rev", String(rev), "--out", join(parent, "out3"), "--json"])
  assert.equal(stale.status, 3, stale.stdout)
  assert.equal(stale.json.code, "E_REV")
  assert.ok(!existsSync(join(parent, "out3")))

  // Role argument that disagrees with the grant file is refused.
  const wrongRole = cliIn(proj, ["dispatch", "--task", "DW-001", "--role", "qa", "--grant", grantFile, "--expected-rev", String(rev + 1), "--out", join(parent, "out4"), "--json"])
  assert.equal(wrongRole.status, 3, wrongRole.stdout)
  assert.equal(wrongRole.json.code, "E_AUTH")

  // Wrong return secret is refused before any effect.
  const secret = (await readFile(join(proj, ".delta-woven", "private", "grants", "grant-b1"), "utf8")).trim()
  assert.match(secret, /^[0-9a-f]{64}$/)
  const dummyBuild = {
    schema: "dw/1", id: "build-wrong-secret", task: "DW-001", actor: "builder", principal: "ember",
    expected_rev: rev + 1, contract: hash(contract), grant: "grant-b1", policy: contract.policy,
    body: {
      op: "build", target: tree0H, changes: [],
      decision: decision("Submit implementation.", "PASS", "software", [spanOf(critRef, critText, 1)], ["f".repeat(64)]),
    },
  }
  const wrongSecret = await ingestJson("build-wrong.json", dummyBuild, "builder", { DW_RETURN_KEY: "0".repeat(64) })
  assert.equal(wrongSecret.status, 3, wrongSecret.stdout)
  assert.equal(wrongSecret.json.code, "E_AUTH")
  assert.equal(cliIn(proj, ["status", "--json"]).json.rev, rev + 1)
  void CALC_TEST
  void stat
  void readFileSync
})
