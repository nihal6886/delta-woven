import test from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { cp, mkdtemp, readFile, stat, unlink, writeFile } from "node:fs/promises"
import { existsSync } from "node:fs"
import { dirname, join } from "node:path"
import { tmpdir } from "node:os"
import { fileURLToPath } from "node:url"
import { canonical, hash, sha, normalizeText, textLines } from "../dist/canonical.js"
import { empty } from "../dist/reduce.js"
import { init, replay, append } from "../dist/ledger.js"
import { put, fileRef } from "../dist/objects.js"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const GOLD = {
  policy: "12344532978485eace0898ed6fac1f0c5fbeb2685a7d0a5e812841fd274d237e",
  emptyState: "d157ff38d90c91e8c4cd62ae7a1579463041a43328696658a451f73593777505",
  delta: "f8172b62fef2c8992851876f3f1545149f6e4efb770f6b2839bcdab5e1bf2efc",
  event: "0da75b59ff6bb0b86bb7bce768d016e8dc2a098ce2b8830aab4601bd0d86e347",
  state1: "4d16eaea92b3e091a1d1c1da377c2ec5676d19d0f8eddad94ba168a89c146295",
}
const FIXTURE_NAMES = ["SPEC.md", "PROGRESS.md", "BUILD_LOG.md", "QA_REPORT.md"]
const ROWS = [
  { wp: "WP-02", file: "QA_REPORT.md", line: 1, label: "FAIL_BUILDER_FIX", revision: "e3fabfd", scope: "software", pending: [] },
  { wp: "WP-03", file: "PROGRESS.md", line: 1, label: "ORDER_VIOLATION", revision: "unknown", scope: "software", pending: ["dependency"] },
  { wp: "WP-02", file: "QA_REPORT.md", line: 2, label: "PASS", revision: "ba9fb1c", scope: "software", pending: ["browser"] },
  { wp: "WP-27", file: "QA_REPORT.md", line: 3, label: "HOLD", revision: "unknown", scope: "default", pending: ["measurements", "priming"] },
  { wp: "WP-27", file: "QA_REPORT.md", line: 4, label: "PASS", revision: "0f8e6b8", scope: "opt-in", pending: ["audio", "browser", "display", "return", "reveal", "samples"] },
]

async function tempDir() {
  return mkdtemp(join(tmpdir(), "dw-replay-"))
}

function runFixture(dir) {
  const res = spawnSync(process.execPath, ["scripts/fixture.mjs", dir], { cwd: root, encoding: "utf8" })
  assert.equal(res.status, 0, res.stderr + res.stdout)
  return JSON.parse(res.stdout.trim())
}

async function freshFixture() {
  const dir = await tempDir()
  const receipt = runFixture(dir)
  return { dir, receipt }
}

async function copyStore(src) {
  const dir = await tempDir()
  await cp(src, dir, { recursive: true })
  return dir
}

async function buildGoldDelta(specBytesOverride = null, shuffle = false) {
  const byPath = new Map()
  const linesByPath = new Map()
  const files = []
  for (const name of [...FIXTURE_NAMES].sort()) {
    let bytes = await readFile(join(root, "fixtures", "mpv", name))
    if (name === "SPEC.md" && specBytesOverride) bytes = specBytesOverride
    const ref = fileRef(name, bytes)
    files.push(ref)
    byPath.set(name, ref)
    linesByPath.set(name, textLines(normalizeText(bytes)))
  }
  const makeSpan = (path, lineNo) => ({
    file: byPath.get(path), first: lineNo, last: lineNo,
    digest: sha(new TextEncoder().encode(linesByPath.get(path)[lineNo - 1])),
  })
  const cases = ROWS.map((r) => ({
    wp: r.wp, source: makeSpan(r.file, r.line), label: r.label,
    revision: r.revision, scope: r.scope, pending: r.pending,
  }))
  const P = { rules: [], deny: [], gates: [], max_fixes: 2, spend_micros: 0 }
  const body = { op: "archive", files, items: [], cases }
  if (!shuffle) {
    return {
      schema: "dw/1", id: "import-1", task: "archive", actor: "maintainer", principal: "owner",
      expected_rev: 0, contract: null, grant: null, policy: hash(P), body,
    }
  }
  // Same value, deliberately shuffled key insertion order at every level.
  return JSON.parse(
    '{"body":{"cases":' + JSON.stringify(cases) +
    ',"items":[],"op":"archive","files":' + JSON.stringify(files) + "}" +
    ',"policy":"' + hash(P) + '","grant":null,"contract":null,"expected_rev":0,' +
    '"principal":"owner","actor":"maintainer","task":"archive","id":"import-1","schema":"dw/1"}',
  )
}

async function putFixtureBlobs(dir, specBytesOverride = null) {
  for (const name of FIXTURE_NAMES) {
    let bytes = await readFile(join(root, "fixtures", "mpv", name))
    if (name === "SPEC.md" && specBytesOverride) bytes = specBytesOverride
    await put(join(dir, "objects"), bytes)
  }
}

test("golden digests and ledger length match the one-event oracle", { timeout: 240000 }, async () => {
  const P = { rules: [], deny: [], gates: [], max_fixes: 2, spend_micros: 0 }
  assert.equal(hash(P), GOLD.policy, "H(P)")
  assert.equal(hash(empty()), GOLD.emptyState, "H(empty S)")
  const { dir, receipt } = await freshFixture()
  assert.equal(receipt.input, GOLD.delta, "receipt input H(Delta)")
  assert.equal(receipt.hash, GOLD.event, "receipt Event.hash")
  const ledger = await readFile(join(dir, "events.jsonl"))
  assert.equal(ledger.length, 3172, "required LF ledger size")
  const line = ledger.toString("utf8").trim()
  const ev = JSON.parse(line)
  assert.equal(hash(ev.delta), GOLD.delta, "H(Delta) from ledger")
  assert.equal(ev.hash, GOLD.event, "Event.hash from ledger")
  assert.equal(canonical(ev) + "\n", ledger.toString("utf8"), "canonical record bytes")
  const rep = await replay(dir)
  assert.equal(rep.state_hash, GOLD.state1, "H(S at rev 1)")
  assert.equal(rep.state.head, GOLD.event)
  assert.equal(rep.state.rev, 1)
  assert.equal(rep.recovered_bytes, 0)
  assert.equal(rep.state.tasks.length, 0)
  assert.deepEqual(
    rep.state.cases.map((c) => [c.wp, c.label, c.revision, c.scope, c.pending]),
    ROWS.map((r) => [r.wp, r.label, r.revision, r.scope, r.pending]),
  )
})

test("CLI replay reference verification against precomputed hashes", async () => {
  const { dir } = await freshFixture()
  const res = spawnSync(process.execPath, ["dist/cli.js", "replay", dir, "--json"], { cwd: root, encoding: "utf8" })
  assert.equal(res.status, 0, res.stderr)
  const out = JSON.parse(res.stdout.trim())
  assert.equal(out.ok, true)
  assert.equal(out.rev, 1)
  assert.equal(out.head, GOLD.event)
  assert.equal(out.state_hash, GOLD.state1)
  assert.deepEqual(out.tasks, [])
  const stateBytes = await readFile(join(dir, "state.json"))
  assert.equal(stateBytes[stateBytes.length - 1], 0x0a)
  assert.equal(sha(stateBytes.subarray(0, stateBytes.length - 1)), GOLD.state1)
})

test("exact raw object exports are byte-identical to fixtures", async () => {
  const { dir } = await freshFixture()
  for (const name of FIXTURE_NAMES) {
    const fixtureBytes = await readFile(join(root, "fixtures", "mpv", name))
    const ref = fileRef(name, fixtureBytes)
    const stored = await readFile(join(dir, "objects", ref.raw.slice(0, 2), ref.raw))
    assert.ok(stored.equals(fixtureBytes), name)
    assert.equal(ref.raw, sha(fixtureBytes))
  }
  const specBytes = await readFile(join(root, "fixtures", "mpv", "SPEC.md"))
  assert.equal(sha(specBytes), "3eb8e28da1380325f77654365b60a952065ab9241d865e499606c2c401d83318")
  assert.equal(specBytes.length, 103)
})

test("100 fresh folds reproduce the gold state", { timeout: 240000 }, async () => {
  const { dir } = await freshFixture()
  for (let i = 0; i < 100; i++) {
    const copy = await copyStore(dir)
    const rep = await replay(copy)
    assert.equal(rep.state_hash, GOLD.state1, "fold " + i)
    assert.equal(rep.state.head, GOLD.event, "fold head " + i)
    assert.equal(canonical(rep.state), canonical((await replay(dir)).state))
  }
})

test("alternate CRLF and LF ledger framing fold identically", async () => {
  const { dir } = await freshFixture()
  const ledgerPath = join(dir, "events.jsonl")
  const original = await readFile(ledgerPath)
  const crlf = Buffer.from(original.toString("utf8").replace(/\n/g, "\r\n"), "utf8")
  assert.equal(crlf.length, 3173)
  await writeFile(ledgerPath, crlf)
  const rep = await replay(dir)
  assert.equal(rep.state_hash, GOLD.state1)
  assert.equal(rep.state.head, GOLD.event)
  // state cache is always LF-framed canonical
  const stateBytes = await readFile(join(dir, "state.json"))
  assert.ok(!stateBytes.includes(0x0d))
})

test("changed raw bytes with equal normalized text hash differently but replay", async () => {
  const crlfText = "alpha\r\nbeta\r\n"
  const lfText = "alpha\nbeta\n"
  const mk = async (text) => {
    const dir = await tempDir()
    await init(dir)
    const bytes = new TextEncoder().encode(text)
    await put(join(dir, "objects"), bytes)
    const ref = fileRef("NOTE.md", bytes)
    const delta = {
      schema: "dw/1", id: "arch-lf", task: "archive", actor: "maintainer", principal: "owner",
      expected_rev: 0, contract: null, grant: null, policy: GOLD.policy,
      body: { op: "archive", files: [ref], items: [], cases: [] },
    }
    const res = await append(dir, delta, { actor: "maintainer", principal: "owner", grant: null })
    const rep = await replay(dir)
    return { ref, res, rep }
  }
  const a = await mk(crlfText)
  const b = await mk(lfText)
  assert.equal(a.ref.text, b.ref.text, "normalized text hashes equal")
  assert.notEqual(a.ref.raw, b.ref.raw, "raw hashes differ")
  assert.notEqual(a.res.receipt.hash, b.res.receipt.hash, "provenance-bound event hashes differ intentionally")
  assert.equal(a.rep.state.files[0].text, b.rep.state.files[0].text)
})

test("shuffled object keys append to the identical gold event", async () => {
  const dir = await tempDir()
  await init(dir)
  await putFixtureBlobs(dir)
  const delta = await buildGoldDelta(null, true)
  assert.equal(hash(delta), GOLD.delta)
  const res = await append(dir, delta, { actor: "maintainer", principal: "owner", grant: null })
  assert.equal(res.receipt.hash, GOLD.event)
  const rep = await replay(dir)
  assert.equal(rep.state_hash, GOLD.state1)
})

test("missing or corrupt state cache is rebuilt by replay", async () => {
  const { dir } = await freshFixture()
  await unlink(join(dir, "state.json"))
  let rep = await replay(dir)
  assert.equal(rep.state_hash, GOLD.state1, "missing state")
  await writeFile(join(dir, "state.json"), "{}")
  rep = await replay(dir)
  assert.equal(rep.state_hash, GOLD.state1, "corrupt state")
  await writeFile(join(dir, "state.json"), new Uint8Array([0xff, 0x00, 0x41]))
  rep = await replay(dir)
  assert.equal(rep.state_hash, GOLD.state1, "binary garbage state")
})

test("missing blob makes replay E_CORRUPT", async () => {
  const { dir } = await freshFixture()
  const specBytes = await readFile(join(root, "fixtures", "mpv", "SPEC.md"))
  const ref = fileRef("SPEC.md", specBytes)
  await unlink(join(dir, "objects", ref.raw.slice(0, 2), ref.raw))
  await assert.rejects(replay(dir), (e) => e.code === "E_CORRUPT" && e.line === 1 && e.offset === 0)
})

test("changed committed record and noncanonical record are E_CORRUPT", async () => {
  const { dir } = await freshFixture()
  const ledgerPath = join(dir, "events.jsonl")
  const original = await readFile(ledgerPath, "utf8")
  const tampered = original.replace('"wp":"WP-02"', '"wp":"XP-02"')
  assert.notEqual(tampered, original)
  await writeFile(ledgerPath, tampered)
  await assert.rejects(replay(dir), (e) => e.code === "E_CORRUPT")
  const ev = JSON.parse(original.trim())
  await writeFile(ledgerPath, JSON.stringify(ev, null, 2) + "\n")
  await assert.rejects(replay(dir), (e) => e.code === "E_CORRUPT")
  await writeFile(ledgerPath, original)
  const rep = await replay(dir)
  assert.equal(rep.state_hash, GOLD.state1)
})

test("unterminated tail is quarantined and prefix head retained", async () => {
  const { dir } = await freshFixture()
  const ledgerPath = join(dir, "events.jsonl")
  const before = await readFile(ledgerPath)
  await writeFile(ledgerPath, Buffer.concat([before, Buffer.from('{"rev":2', "utf8")]))
  const rep = await replay(dir)
  assert.equal(rep.recovered_bytes, 8)
  assert.equal(rep.state.head, GOLD.event)
  const after = await readFile(ledgerPath)
  assert.ok(after.equals(before))
  const tailName = "3172-" + sha(new TextEncoder().encode('{"rev":2')) + ".tail"
  assert.ok(existsSync(join(dir, "quarantine", tailName)), tailName)
})

test("exact duplicate append returns first receipt without another effect", async () => {
  const dir = await tempDir()
  await init(dir)
  await putFixtureBlobs(dir)
  const delta = await buildGoldDelta()
  const first = await append(dir, delta, { actor: "maintainer", principal: "owner", grant: null })
  const again = await append(dir, delta, { actor: "maintainer", principal: "owner", grant: null })
  assert.equal(again.duplicate, true)
  assert.deepEqual(again.receipt, first.receipt)
  const ledger = await readFile(join(dir, "events.jsonl"))
  assert.equal(ledger.length, 3172)
})
