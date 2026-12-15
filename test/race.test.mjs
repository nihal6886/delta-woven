import test from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtemp, readFile, writeFile, appendFile } from "node:fs/promises"
import { existsSync } from "node:fs"
import { dirname, join } from "node:path"
import { tmpdir } from "node:os"
import { fileURLToPath, pathToFileURL } from "node:url"
import { init, replay, append } from "../dist/ledger.js"
import { put, fileRef } from "../dist/objects.js"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const GOLD_POLICY = "12344532978485eace0898ed6fac1f0c5fbeb2685a7d0a5e812841fd274d237e"
const CALLER = { actor: "maintainer", principal: "owner", grant: null }

async function tempDir(prefix) {
  return mkdtemp(join(tmpdir(), prefix))
}

function archiveDelta(id, ref, expectedRev = 0) {
  return {
    schema: "dw/1", id, task: "archive", actor: "maintainer", principal: "owner",
    expected_rev: expectedRev, contract: null, grant: null, policy: GOLD_POLICY,
    body: { op: "archive", files: [ref], items: [], cases: [] },
  }
}

function waitFor(predicate, timeoutMs = 30000) {
  return new Promise((resolvePromise, rejectPromise) => {
    const start = Date.now()
    const timer = setInterval(() => {
      if (predicate()) {
        clearInterval(timer)
        resolvePromise()
      } else if (Date.now() - start > timeoutMs) {
        clearInterval(timer)
        rejectPromise(new Error("wait timeout"))
      }
    }, 10)
  })
}

test("two synchronized writers at same expected_rev commit exactly once", { timeout: 240000 }, async () => {
  const dir = await tempDir("dw-race-store-")
  await init(dir)
  const bytes = new TextEncoder().encode("race spec\n")
  await put(join(dir, "objects"), bytes)
  const ref = fileRef("SPEC.md", bytes)
  const deltaA = archiveDelta("race-a", ref)
  const deltaB = archiveDelta("race-b", ref)

  const ledgerUrl = pathToFileURL(join(root, "dist", "ledger.js")).href
  const childDir = await tempDir("dw-race-child-")
  const childScript = join(childDir, "writer.mjs")
  await writeFile(childScript, [
    `import { append } from ${JSON.stringify(ledgerUrl)}`,
    `import { writeFileSync, existsSync } from "node:fs"`,
    `const [id, dir, readyFile, goFile, outFile, deltaJson] = process.argv.slice(2)`,
    `writeFileSync(readyFile, "ready")`,
    `const timer = setInterval(() => {`,
    `  if (existsSync(goFile)) {`,
    `    clearInterval(timer)`,
    `    append(dir, JSON.parse(deltaJson), { actor: "maintainer", principal: "owner", grant: null })`,
    `      .then((r) => { writeFileSync(outFile, JSON.stringify({ ok: true, hash: r.receipt.hash, rev: r.receipt.rev })); process.exit(0) })`,
    `      .catch((e) => { writeFileSync(outFile, JSON.stringify({ ok: false, code: e.code || "E_IO" })); process.exit(3) })`,
    `  }`,
    `}, 5)`,
    ``,
  ].join("\n"))

  const goFile = join(childDir, "go")
  const runs = []
  for (const [tag, delta] of [["a", deltaA], ["b", deltaB]]) {
    const readyFile = join(childDir, "ready-" + tag)
    const outFile = join(childDir, "out-" + tag)
    const child = spawn(process.execPath, [childScript, delta.id, dir, readyFile, goFile, outFile, JSON.stringify(delta)], {
      stdio: ["ignore", "pipe", "pipe"],
    })
    let stderr = ""
    child.stderr.on("data", (d) => { stderr += d })
    const done = new Promise((res) => child.on("close", (code) => res({ code, stderr })))
    runs.push({ tag, readyFile, outFile, done, delta })
  }
  for (const r of runs) {
    await waitFor(() => existsSync(r.readyFile))
  }
  await writeFile(goFile, "go")
  const results = []
  for (const r of runs) {
    const { code } = await r.done
    const out = JSON.parse(await readFile(r.outFile, "utf8"))
    results.push({ ...r, exit: code, out })
  }
  const winners = results.filter((r) => r.out.ok)
  const losers = results.filter((r) => !r.out.ok)
  assert.equal(winners.length, 1, "exactly one commit: " + JSON.stringify(results.map((r) => r.out)))
  assert.equal(losers.length, 1)
  assert.ok(["E_BUSY", "E_REV"].includes(losers[0].out.code), "loser code " + losers[0].out.code)

  const ledger = await readFile(join(dir, "events.jsonl"), "utf8")
  assert.equal(ledger.trim().split("\n").filter(Boolean).length, 1, "one committed line")
  const rep = await replay(dir)
  assert.equal(rep.state.rev, 1)
  assert.equal(rep.state.head, winners[0].out.hash)

  // Retry the busy loser after unlock: its expected_rev is now stale.
  await assert.rejects(
    append(dir, losers[0].delta, CALLER),
    (e) => e.code === "E_REV",
    "busy loser retry after unlock must be E_REV",
  )

  // Exact ID retry returns the first receipt with no new effect.
  const again = await append(dir, winners[0].delta, CALLER)
  assert.equal(again.duplicate, true)
  assert.equal(again.receipt.hash, winners[0].out.hash)
  assert.equal(again.receipt.rev, 1)
  const ledgerAfter = await readFile(join(dir, "events.jsonl"), "utf8")
  assert.equal(ledgerAfter, ledger)

  // Same ID with changed payload is E_ID.
  const changedRef = fileRef("OTHER.md", bytes)
  const changed = archiveDelta(winners[0].delta.id, changedRef)
  await assert.rejects(append(dir, changed, CALLER), (e) => e.code === "E_ID")

  // A fresh ID at the stale revision is E_REV.
  const stale = archiveDelta("race-stale", ref, 0)
  await assert.rejects(append(dir, stale, CALLER), (e) => e.code === "E_REV")
})

test("duplicate committed line is E_CORRUPT on replay", async () => {
  const dir = await tempDir("dw-race-dup-")
  await init(dir)
  const bytes = new TextEncoder().encode("dup spec\n")
  await put(join(dir, "objects"), bytes)
  const delta = archiveDelta("dup-1", fileRef("SPEC.md", bytes))
  await append(dir, delta, CALLER)
  const line = await readFile(join(dir, "events.jsonl"))
  await appendFile(join(dir, "events.jsonl"), line)
  await assert.rejects(replay(dir), (e) => e.code === "E_CORRUPT")
})
