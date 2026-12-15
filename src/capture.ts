import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { lstat, readFile, readdir } from "node:fs/promises"
import { arch, platform, release, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import type { Contract, FileRef, Gate, Grant, H, Id, Outcome, Policy, Run, Tree } from "./wire.js"
import type { Snapshot } from "./api.js"
import {
  canonical, decodeUtf8, fail, hash, normalizeText, parseStrict, sha, DwError,
} from "./canonical.js"
import { assertWire } from "./schema.js"
import { put, fileRef } from "./objects.js"
import { replay } from "./ledger.js"

const PRIVATE_ROOTS = new Set([".git", ".delta-woven", "node_modules", "dist"])
const GIT_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const H_RE = /^[0-9a-f]{64}$/
const MAX_STREAM = 1048576

function enc(s: string): Uint8Array {
  return new TextEncoder().encode(s)
}

function ledgerObjectsDir(root: string): string {
  return join(resolve(root), ".delta-woven", "objects")
}

export async function capture(root: string, git: string): Promise<Tree> {
  if (!GIT_RE.test(git)) fail("E_DIGEST", "capture git id")
  const rootAbs = resolve(root)
  const rootStat = await lstat(rootAbs).catch(() => fail("E_IO", "capture root missing"))
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) fail("E_PATH", "capture root not a directory")

  const collected: { path: string, bytes: Uint8Array }[] = []
  async function walk(dirAbs: string, prefix: string, depth: number): Promise<void> {
    const names = (await readdir(dirAbs)).sort()
    for (const name of names) {
      if (depth === 0 && PRIVATE_ROOTS.has(name)) continue
      const abs = join(dirAbs, name)
      const rel = prefix ? prefix + "/" + name : name
      const st = await lstat(abs)
      if (st.isSymbolicLink()) fail("E_PATH", "symlink in captured tree")
      if (st.isDirectory()) {
        await walk(abs, rel, depth + 1)
      } else if (st.isFile()) {
        if (st.nlink > 1) fail("E_PATH", "multiple hard links in captured tree")
        const bytes = await readFile(abs)
        collected.push({ path: rel, bytes })
      } else {
        fail("E_PATH", "unsupported special file in captured tree")
      }
    }
  }
  await walk(rootAbs, "", 0)

  const lowerSeen = new Map<string, string>()
  for (const entry of collected) {
    const lower = entry.path.toLowerCase()
    const prior = lowerSeen.get(lower)
    if (prior !== undefined && prior !== entry.path) fail("E_PATH", "case alias in captured tree")
    lowerSeen.set(lower, entry.path)
  }
  collected.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  const objectsDir = ledgerObjectsDir(rootAbs)
  const files: FileRef[] = []
  for (const entry of collected) {
    await put(objectsDir, entry.bytes)
    files.push(fileRef(entry.path, entry.bytes))
  }
  const tree: Tree = { git, files }
  await put(objectsDir, enc(canonical(tree)))
  return tree
}

function classifyRun(runExit: number | null, timedOut: boolean, stdout: Uint8Array): Outcome {
  if (timedOut) return "UNKNOWN"
  if (runExit === null) return "UNKNOWN"
  const text = decodeUtf8(stdout)
  if (text === null) return "UNKNOWN"
  const counters: Record<string, number> = {}
  const seen = new Set<string>()
  let plans = 0
  let planN = -1
  for (const line of text.split("\n")) {
    const cm = /^# (tests|pass|fail|cancelled|skipped|todo) ([0-9]+)$/.exec(line)
    if (cm) {
      const k = cm[1] as string
      if (seen.has(k)) return "UNKNOWN"
      seen.add(k)
      counters[k] = Number(cm[2])
      continue
    }
    const pm = /^1\.\.([0-9]+)$/.exec(line)
    if (pm) {
      plans++
      planN = Number(pm[1])
    }
  }
  for (const k of ["tests", "pass", "fail", "cancelled", "skipped", "todo"]) {
    if (!seen.has(k)) return "UNKNOWN"
  }
  if (plans !== 1) return "UNKNOWN"
  const tests = counters["tests"] as number
  if (tests < 1) return "UNKNOWN"
  if (planN !== tests) return "UNKNOWN"
  const sum = (counters["pass"] as number) + (counters["fail"] as number) + (counters["cancelled"] as number) +
    (counters["skipped"] as number) + (counters["todo"] as number)
  if (sum !== tests) return "UNKNOWN"
  if (runExit === 0) {
    if ((counters["fail"] as number) > 0) return "UNKNOWN"
    if ((counters["skipped"] as number) > 0 || (counters["todo"] as number) > 0) return "SKIPPED"
    if ((counters["cancelled"] as number) > 0) return "UNKNOWN"
    return "PASS"
  }
  if (runExit === 1) {
    if ((counters["fail"] as number) > 0) return "FAIL"
    return "UNKNOWN"
  }
  return "UNKNOWN"
}

function resolveBytes(s: Snapshot, h: H): Uint8Array {
  try {
    return s.object(h)
  } catch {
    return fail("E_EVIDENCE", "missing object")
  }
}

function resolveTyped<T>(s: Snapshot, h: H, name: string): T {
  const bytes = resolveBytes(s, h)
  let parsed: unknown
  try {
    parsed = parseStrict(bytes)
  } catch {
    return fail("E_EVIDENCE", "bad structured object")
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    fail("E_EVIDENCE", "structured object expected")
  }
  if (decodeUtf8(bytes) !== canonical(parsed)) fail("E_EVIDENCE", "structured object not canonical")
  if (hash(parsed) !== h) fail("E_EVIDENCE", "digest mismatch")
  try {
    assertWire(name, parsed)
  } catch (e) {
    if (e instanceof DwError && e.code === "E_DIGEST") throw e
    if (e instanceof DwError) fail("E_EVIDENCE", "bad " + name + " object")
    throw e
  }
  return JSON.parse(canonical(parsed)) as T
}

function validateTree(s: Snapshot, h: H): Tree {
  const tree = resolveTyped<Tree>(s, h, "Tree")
  let prev: string | null = null
  for (const f of tree.files) {
    if (prev !== null && !(prev < f.path)) fail("E_PATH", "tree files not ascending")
    prev = f.path
    const bytes = resolveBytes(s, f.raw)
    if (sha(bytes) !== f.raw) fail("E_EVIDENCE", "file raw mismatch")
    if (bytes.length !== f.bytes) fail("E_EVIDENCE", "file bytes mismatch")
    const decoded = decodeUtf8(bytes)
    if (decoded === null) {
      if (f.text !== null) fail("E_EVIDENCE", "file text mismatch")
    } else if (f.text !== sha(enc(normalizeText(bytes)))) {
      fail("E_EVIDENCE", "file text mismatch")
    }
  }
  return tree
}

function minimalEnv(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const k of ["PATH", "SystemRoot", "TEMP", "TMP"]) {
    const v = process.env[k]
    if (typeof v === "string" && v.length > 0) env[k] = v
  }
  if (!env["TEMP"]) env["TEMP"] = tmpdir()
  if (!env["TMP"]) env["TMP"] = tmpdir()
  return env
}

export async function runGate(root: string, grant: Grant, gate: Id, target: H): Promise<Run> {
  const rootAbs = resolve(root)
  const ledgerDir = join(rootAbs, ".delta-woven")
  const objectsDir = join(ledgerDir, "objects")
  const rep = await replay(ledgerDir)
  const eventMap = new Map<string, unknown>()
  try {
    const raw = readFileSync(join(ledgerDir, "events.jsonl"), "utf8")
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue
      const ev = JSON.parse(line) as { hash: string }
      eventMap.set(ev.hash, ev)
    }
  } catch { /* replay already validated the ledger */ }
  const snapshot: Snapshot = {
    state: rep.state,
    object: (id: H) => readFileSync(join(objectsDir, id.slice(0, 2), id)),
    event: (h: H) => {
      const ev = eventMap.get(h)
      if (!ev) throw new Error("missing event")
      return ev as never
    },
  }
  const task = rep.state.tasks.find((t) => t.active && t.active.id === grant.id)
  if (!task) fail("E_AUTH", "no active grant for run")
  const active = task.active as Grant
  if (canonical(active) !== canonical(grant)) fail("E_AUTH", "grant does not match active grant")
  if (task.pause !== null) fail("E_STATE", "run while paused")
  const contract = resolveTyped<Contract>(snapshot, task.contract, "Contract")
  const policy = resolveTyped<Policy>(snapshot, contract.policy, "Policy")
  const gates = new Map<string, Gate>()
  for (const g of [...policy.gates, ...contract.gates]) gates.set(g.id, g)
  const gateObj = gates.get(gate)
  if (!gateObj) fail("E_EVIDENCE", "unknown gate")
  if (gateObj.lane !== "test") fail("E_STATE", "human gate cannot run")
  if (active.role === "builder" && gate === "qa.disprove") fail("E_SCOPE", "builder cannot run qa gate")
  const targetTree = validateTree(snapshot, target)

  // Staged receipt (placed by the bridge verify command before invoking the runner).
  const receiptPath = join(ledgerDir, "private", "run-receipt.json")
  let receiptBytes: Buffer
  try {
    receiptBytes = await readFile(receiptPath)
  } catch {
    return fail("E_EVIDENCE", "gate receipt missing")
  }
  let receiptParsed: unknown
  try {
    receiptParsed = parseStrict(new Uint8Array(receiptBytes))
  } catch {
    return fail("E_EVIDENCE", "gate receipt malformed")
  }
  if (receiptParsed === null || typeof receiptParsed !== "object" || Array.isArray(receiptParsed)) {
    fail("E_EVIDENCE", "gate receipt shape")
  }
  const receiptText = decodeUtf8(new Uint8Array(receiptBytes))?.trimEnd() ?? ""
  const receiptCanonical = canonical(receiptParsed)
  // Accept the staged file with or without a trailing LF.
  if (receiptText !== receiptCanonical) fail("E_EVIDENCE", "gate receipt not canonical")
  const receiptH = await put(objectsDir, enc(receiptCanonical))

  const before = await capture(rootAbs, targetTree.git)
  if (hash(before) !== target) fail("E_EVIDENCE", "sealed checkout mismatch before run")

  const gatePath = gateObj.argv[3] as string
  const spawned = spawnSync(process.execPath, ["--test", "--test-reporter=tap", gatePath], {
    cwd: rootAbs,
    shell: false,
    timeout: gateObj.timeout_ms,
    env: minimalEnv(),
    maxBuffer: MAX_STREAM,
  })
  let timedOut = false
  let exit: number | null = null
  let stdoutBytes: Uint8Array
  let stderrBytes: Uint8Array
  const errCode = (spawned.error as { code?: string } | undefined)?.code
  if (spawned.error) {
    if (errCode === "ETIMEDOUT") timedOut = true
    exit = null
    stdoutBytes = new Uint8Array(0)
    const reason = timedOut ? "timeout\n" : errCode === "ENOBUFS" ? "output limit exceeded\n" : "runner unavailable\n"
    stderrBytes = enc(reason)
  } else if (typeof spawned.status === "number") {
    exit = spawned.status
    stdoutBytes = new Uint8Array(spawned.stdout ?? Buffer.alloc(0))
    stderrBytes = new Uint8Array(spawned.stderr ?? Buffer.alloc(0))
    if (stdoutBytes.length > MAX_STREAM || stderrBytes.length > MAX_STREAM) {
      exit = null
      stdoutBytes = new Uint8Array(0)
      stderrBytes = enc("output limit exceeded\n")
    }
  } else {
    exit = null
    stdoutBytes = new Uint8Array(0)
    stderrBytes = enc("runner unavailable\n")
    if (spawned.signal) timedOut = true
  }

  const after = await capture(rootAbs, targetTree.git)
  if (hash(after) !== target) fail("E_EVIDENCE", "sealed checkout mismatch after run")

  const outcome = classifyRun(exit, timedOut, stdoutBytes)
  const lockRef = targetTree.files.find((f) => f.path === "package-lock.json")
  const runnerDigest = sha(readFileSync(fileURLToPath(import.meta.url)))
  const envObj = {
    node: process.version,
    os: platform() + " " + release(),
    arch: arch(),
    lock: lockRef && H_RE.test(lockRef.raw) ? lockRef.raw : null,
    runner: runnerDigest,
    git_receipt: receiptH,
  }
  if (!H_RE.test(envObj.runner) || !H_RE.test(envObj.git_receipt)) fail("E_EVIDENCE", "run environment digest")
  const envH = await put(objectsDir, enc(canonical(envObj)))
  const stdoutH = await put(objectsDir, stdoutBytes)
  const stderrH = await put(objectsDir, stderrBytes)
  const run: Run = {
    grant: grant.id,
    gate,
    target,
    env: envH,
    command: hash(gateObj),
    exit,
    stdout: stdoutH,
    stderr: stderrH,
    timed_out: timedOut,
    outcome,
  }
  return run
}
