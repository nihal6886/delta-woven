import test from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { cp, mkdtemp, mkdir, readFile, readdir, rm, writeFile, appendFile } from "node:fs/promises"
import { existsSync } from "node:fs"
import { dirname, join } from "node:path"
import { tmpdir } from "node:os"
import { fileURLToPath } from "node:url"
import { canonical, hash, sha } from "../dist/canonical.js"
import { init, replay, append } from "../dist/ledger.js"
import { put, fileRef } from "../dist/objects.js"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const GOLD_EVENT = "0da75b59ff6bb0b86bb7bce768d016e8dc2a098ce2b8830aab4601bd0d86e347"
const GOLD_STATE = "4d16eaea92b3e091a1d1c1da377c2ec5676d19d0f8eddad94ba168a89c146295"
const GOLD_POLICY = "12344532978485eace0898ed6fac1f0c5fbeb2685a7d0a5e812841fd274d237e"

async function tempDir() {
  return mkdtemp(join(tmpdir(), "dw-crash-"))
}

async function freshFixture() {
  const dir = await tempDir()
  const res = spawnSync(process.execPath, ["scripts/fixture.mjs", dir], { cwd: root, encoding: "utf8" })
  assert.equal(res.status, 0, res.stderr)
  return dir
}

async function copyStore(src) {
  const dir = await tempDir()
  await cp(src, dir, { recursive: true })
  return dir
}

test("crash before any write replays the empty state", async () => {
  const dir = await tempDir()
  const r = await init(dir)
  assert.equal(r.state.rev, 0)
  assert.equal(r.state_hash, "d157ff38d90c91e8c4cd62ae7a1579463041a43328696658a451f73593777505")
  const ledger = await readFile(join(dir, "events.jsonl"))
  assert.equal(ledger.length, 0)
  const rep = await replay(dir)
  assert.equal(rep.state.rev, 0)
})

test("mid-record crash including split multibyte UTF-8 quarantines exact suffix", async () => {
  const base = await freshFixture()
  const dir = await copyStore(base)
  const full = new TextEncoder().encode('{"note":"café"}')
  // slice between the two UTF-8 bytes of é (0xC3 0xA9)
  const idx = full.indexOf(0xc3)
  assert.ok(idx > 0)
  const partial = full.subarray(0, idx + 1)
  await appendFile(join(dir, "events.jsonl"), partial)
  const rep = await replay(dir)
  assert.equal(rep.recovered_bytes, partial.length)
  assert.equal(rep.state.head, GOLD_EVENT)
  assert.equal(rep.state.rev, 1)
  const tailName = "3172-" + sha(partial) + ".tail"
  const quarantined = await readFile(join(dir, "quarantine", tailName))
  assert.ok(quarantined.equals(Buffer.from(partial)), "exact quarantined suffix bytes")
  const ledger = await readFile(join(dir, "events.jsonl"))
  assert.equal(ledger.length, 3172)
})

test("valid JSON without LF is not a commit and is quarantined", async () => {
  const base = await freshFixture()
  const dir = await copyStore(base)
  const suffix = new TextEncoder().encode('{"rev":2}')
  await appendFile(join(dir, "events.jsonl"), suffix)
  const rep = await replay(dir)
  assert.equal(rep.recovered_bytes, suffix.length)
  assert.equal(rep.state.head, GOLD_EVENT)
})

test("crash after LF and after sync with stale cache recovers complete next head", async () => {
  const base = await freshFixture()
  const dir = await copyStore(base)
  const bytes = new TextEncoder().encode("extra line\n")
  await put(join(dir, "objects"), bytes)
  const ref = fileRef("EXTRA.md", bytes)
  const delta = {
    schema: "dw/1", id: "arch-2", task: "archive", actor: "maintainer", principal: "owner",
    expected_rev: 1, contract: null, grant: null, policy: GOLD_POLICY,
    body: { op: "archive", files: [ref], items: [], cases: [] },
  }
  const res = await append(dir, delta, { actor: "maintainer", principal: "owner", grant: null })
  assert.equal(res.receipt.rev, 2)
  // Simulate crash before cache rename completed: stale cache left behind
  await writeFile(join(dir, "state.json"), "{}\n")
  const rep = await replay(dir)
  assert.equal(rep.state.rev, 2)
  assert.equal(rep.state.head, res.receipt.hash)
  assert.equal(rep.state_hash, hash(rep.state))
})

test("crash before and after cache rename ignores abandoned temps", async () => {
  const base = await freshFixture()
  const dir = await copyStore(base)
  await writeFile(join(dir, ".state-9999-deadbeef.tmp"), "abandoned")
  await writeFile(join(dir, "state.json"), "{}")
  const rep = await replay(dir)
  assert.equal(rep.state_hash, GOLD_STATE)
  // abandoned temp remains ignored, not treated as state
  assert.ok(existsSync(join(dir, ".state-9999-deadbeef.tmp")))
})

test("terminated bad line is never truncated", async () => {
  const base = await freshFixture()
  const dir = await copyStore(base)
  const ledgerPath = join(dir, "events.jsonl")
  const before = await readFile(ledgerPath)
  await appendFile(ledgerPath, "{}\n")
  const withBad = await readFile(ledgerPath)
  await assert.rejects(
    replay(dir),
    (e) => e.code === "E_CORRUPT" && e.line === 2 && e.offset === 3172,
  )
  const after = await readFile(ledgerPath)
  assert.ok(after.equals(withBad), "ledger bytes unchanged on committed corruption")
  assert.equal(before.length, 3172)
  // no quarantine entry created for a terminated record
  const quarantined = await readdir(join(dir, "quarantine"))
  assert.equal(quarantined.length, 0)
})

test("abandoned lock refuses replay and append with E_BUSY", async () => {
  const base = await freshFixture()
  const dir = await copyStore(base)
  const owner = canonical({ pid: 999999, nonce: "f".repeat(64) }) + "\n"
  await writeFile(join(dir, "writer.lock"), owner)
  await assert.rejects(replay(dir), (e) => e.code === "E_BUSY" && e.exit === 5)
  const bytes = new TextEncoder().encode("x\n")
  await put(join(dir, "objects"), bytes)
  const delta = {
    schema: "dw/1", id: "arch-9", task: "archive", actor: "maintainer", principal: "owner",
    expected_rev: 1, contract: null, grant: null, policy: GOLD_POLICY,
    body: { op: "archive", files: [fileRef("X.md", bytes)], items: [], cases: [] },
  }
  await assert.rejects(
    append(dir, delta, { actor: "maintainer", principal: "owner", grant: null }),
    (e) => e.code === "E_BUSY",
  )
  // refuse means the foreign lock is preserved, never stolen
  assert.equal(await readFile(join(dir, "writer.lock"), "utf8"), owner)
  await rm(join(dir, "writer.lock"))
  const rep = await replay(dir)
  assert.equal(rep.state_hash, GOLD_STATE)
})

test("rename retry exhaustion reports E_CACHE and ledger stays committed", async () => {
  const base = await freshFixture()
  const dir = await copyStore(base)
  const ledgerBefore = await readFile(join(dir, "events.jsonl"))
  await rm(join(dir, "state.json"))
  await mkdir(join(dir, "state.json"))
  await assert.rejects(replay(dir), (e) => e.code === "E_CACHE" && e.exit === 5)
  const ledgerAfter = await readFile(join(dir, "events.jsonl"))
  assert.ok(ledgerAfter.equals(ledgerBefore), "committed ledger untouched by cache failure")
  await rm(join(dir, "state.json"), { recursive: true })
  const rep = await replay(dir)
  assert.equal(rep.state_hash, GOLD_STATE)
  assert.equal(rep.state.head, GOLD_EVENT)
})

test("quarantine retry verifies an identical existing copy", async () => {
  const base = await freshFixture()
  const dir = await copyStore(base)
  const suffix = new TextEncoder().encode('{"rev":2')
  await appendFile(join(dir, "events.jsonl"), suffix)
  const first = await replay(dir)
  assert.equal(first.recovered_bytes, suffix.length)
  await appendFile(join(dir, "events.jsonl"), suffix)
  const second = await replay(dir)
  assert.equal(second.recovered_bytes, suffix.length)
  const tails = (await readdir(join(dir, "quarantine"))).filter((n) => n.endsWith(".tail"))
  assert.equal(tails.length, 1)
  const content = await readFile(join(dir, "quarantine", tails[0]))
  assert.ok(content.equals(Buffer.from(suffix)))
})

test("CLI replay exits 5 with E_CORRUPT for a terminated bad record", async () => {
  const base = await freshFixture()
  const dir = await copyStore(base)
  await appendFile(join(dir, "events.jsonl"), "{}\n")
  const res = spawnSync(process.execPath, ["dist/cli.js", "replay", dir, "--json"], { cwd: root, encoding: "utf8" })
  assert.equal(res.status, 5)
  const out = JSON.parse(res.stdout.trim())
  assert.equal(out.ok, false)
  assert.equal(out.code, "E_CORRUPT")
  assert.equal(out.line, 2)
  assert.equal(out.offset, 3172)
})
