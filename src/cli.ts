#!/usr/bin/env node
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { dirname, join, relative, resolve, sep } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import type { Delta, Grant, H, Packet, Permissions, Seen } from "./wire.js"
import type { Replay } from "./api.js"
import { DwError, canonical, fail, hash, parseStrict, sha } from "./canonical.js"
import { assertWire } from "./schema.js"
import { banner } from "./banner.js"
import { append as ledgerAppend, replay as ledgerReplay } from "./ledger.js"
import { put } from "./objects.js"
import { compileContext } from "./context.js"
import {
  dispatchForTask, exportStore, ingestDetailed, initProject,
  loadSnapshot, requireOwner, verifyRun, verifyTask,
} from "./bridge.js"

const SEAT: Record<string, string> = {
  maintainer: "owner",
  architect: "astra",
  builder: "ember",
  qa: "particle",
  kernel: "local",
}
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/
const HEX64_RE = /^[0-9a-f]{64}$/

function loadSchemaAtStartup(): void {
  const here = dirname(fileURLToPath(import.meta.url))
  const raw = readFileSync(join(here, "..", "schemas", "wire.v1.json"), "utf8")
  const parsed = JSON.parse(raw) as Record<string, unknown>
  const defs = parsed["$defs"] as Record<string, unknown> | undefined
  if (!defs || typeof defs !== "object") fail("E_IO", "schema unreadable")
}

type TaskRow = { id: string, status: string, target: string, release: string | null, paused: boolean }

type Outcome =
  | { kind: "read", result: Replay, filterTask: string | null, obligations: string[] | null }
  | { kind: "write", receipt: Seen, run: H | null, packet: H | null }
  | { kind: "export", result: Replay }
  | { kind: "gate", receipt: Seen, run: H | null, packet: H | null, rev: number }

function taskRows(result: Replay, filterTask: string | null): TaskRow[] {
  return [...result.state.tasks]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .filter((t) => filterTask === null || t.id === filterTask)
    .map((t) => ({
      id: t.id,
      status: t.status,
      target: t.target,
      release: t.release,
      paused: t.pause !== null,
    }))
}

function nextAction(row: TaskRow): string {
  if (row.paused) return "resume or cancel via ingest"
  switch (row.status) {
    case "ready": return "dispatch builder"
    case "building": return "verify --run for the active grant"
    case "review": return "dispatch qa"
    case "checking": return "verify remaining gates, then ingest judge"
    case "fix": return "dispatch builder repair"
    case "blocked": return "architect plan via ingest"
    case "stale": return "architect replacement plan via ingest"
    case "accepted": return row.release === null ? "release via ingest" : "complete"
    default: return "inspect status"
  }
}

type FlagSpec = { positional: number, flags: Record<string, boolean> }
const SPECS: Record<string, FlagSpec> = {
  replay: { positional: 1, flags: {} },
  init: { positional: 0, flags: {} },
  ingest: { positional: 1, flags: { "--as": true, "--objects": false } },
  dispatch: { positional: 0, flags: { "--task": true, "--role": true, "--grant": true, "--expected-rev": true, "--out": true } },
  verify: { positional: 0, flags: { "--task": true, "--run": false, "--tree": false, "--objects": false, "--expected-rev": false } },
  status: { positional: 0, flags: { "--task": false } },
  export: { positional: 0, flags: { "--out": true } },
  expand: { positional: 0, flags: { "--task": true, "--permissions": true, "--expected-rev": true, "--out": true } },
}

function parseCommand(args: string[]): { cmd: string, pos: string[], flags: Map<string, string> } {
  if (args.length === 0) fail("E_USAGE", "usage")
  const cmd = args[0] as string
  const spec = SPECS[cmd]
  if (!spec) fail("E_USAGE", "usage")
  const pos: string[] = []
  const flags = new Map<string, string>()
  const rest = args.slice(1)
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i] as string
    if (token.startsWith("--")) {
      if (!(token in spec.flags)) fail("E_USAGE", "usage")
      if (flags.has(token)) fail("E_USAGE", "usage")
      const value = rest[i + 1]
      if (value === undefined || value.startsWith("--")) fail("E_USAGE", "usage")
      flags.set(token, value)
      i++
    } else if (token.startsWith("-")) {
      fail("E_USAGE", "usage")
    } else {
      pos.push(token)
    }
  }
  if (pos.length !== spec.positional) fail("E_USAGE", "usage")
  for (const [name, required] of Object.entries(spec.flags)) {
    if (required && !flags.has(name)) fail("E_USAGE", "usage")
  }
  return { cmd, pos, flags }
}

function parseExpectedRev(value: string): number {
  if (!/^[0-9]+$/.test(value)) fail("E_USAGE", "expected-rev")
  const n = Number(value)
  if (!Number.isSafeInteger(n)) fail("E_USAGE", "expected-rev")
  return n
}

function parseId(value: string): string {
  if (!ID_RE.test(value)) fail("E_USAGE", "bad id")
  return value
}

function parseH(value: string): string {
  if (!HEX64_RE.test(value)) fail("E_DIGEST", "bad digest")
  return value
}

function stripBom(bytes: Uint8Array): Uint8Array {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return bytes.subarray(3)
  return bytes
}

function readGrantFile(rootDir: string, fileArg: string): Grant {
  const fp = resolve(rootDir, fileArg)
  let st
  try {
    st = lstatSync(fp)
  } catch {
    return fail("E_IO", "grant file missing")
  }
  if (st.isSymbolicLink() || !st.isFile()) fail("E_PATH", "grant file invalid")
  const bytes = readFileSync(fp)
  const value = parseStrict(stripBom(bytes))
  if (value === null || typeof value !== "object" || Array.isArray(value)) fail("E_JSON", "grant object expected")
  const plain = JSON.parse(canonical(value)) as Grant
  assertWire("Grant", plain)
  return plain
}

function readPermissionsFile(rootDir: string, fileArg: string): Permissions {
  const fp = resolve(rootDir, fileArg)
  let st
  try {
    st = lstatSync(fp)
  } catch {
    return fail("E_IO", "permissions file missing")
  }
  if (st.isSymbolicLink() || !st.isFile()) fail("E_PATH", "permissions file invalid")
  const bytes = readFileSync(fp)
  const value = parseStrict(stripBom(bytes))
  if (value === null || typeof value !== "object" || Array.isArray(value)) fail("E_JSON", "permissions object expected")
  const plain = JSON.parse(canonical(value)) as Permissions
  assertWire("Permissions", plain)
  return plain
}

function checkOutDirCli(rootDir: string, outAbs: string): void {
  if (existsSync(outAbs)) fail("E_USAGE", "output directory exists")
  const rel = relative(resolve(rootDir), outAbs)
  if (rel === "" || !(rel.startsWith(".." + sep) || rel === "..")) {
    fail("E_USAGE", "output directory must be outside the source tree")
  }
}

function materializePacket(outAbs: string, packetBytes: Uint8Array): void {
  mkdirSync(dirname(outAbs), { recursive: true })
  mkdirSync(outAbs)
  writeFileSync(join(outAbs, "packet.json"), packetBytes, { flag: "wx" })
  writeFileSync(join(outAbs, "prompt.txt"), packetBytes, { flag: "wx" })
}

function writePacketTrace(ledgerDir: string, packetH: H, packet: Packet, budget: number): void {
  const capacity = budget - Math.ceil(budget / 4) - Math.ceil(budget / 8)
  const trace = {
    rev: packet.rev,
    role: packet.role,
    packet: packetH,
    required: packet.required.map((e) => e.id),
    selected: packet.optional.map((e) => e.id),
    omitted: [...packet.omitted],
    bytes: Buffer.byteLength(canonical(packet), "utf8"),
    capacity,
  }
  const traceDir = join(ledgerDir, "private", "packets")
  mkdirSync(traceDir, { recursive: true })
  writeFileSync(join(traceDir, packetH + ".json"), canonical(trace) + "\n", { mode: 0o600 })
}

function checkExportReceipt(dir: string, result: Replay): void {
  const receiptPath = join(dir, "receipt.json")
  if (existsSync(receiptPath)) {
    let parsed: unknown
    try {
      parsed = parseStrict(stripBom(readFileSync(receiptPath)))
    } catch {
      fail("E_CORRUPT", "export receipt malformed")
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) fail("E_CORRUPT", "export receipt shape")
    const rec = parsed as Record<string, unknown>
    if (canonical(Object.keys(rec).sort()) !== canonical(["head", "rev", "state_hash"])) fail("E_CORRUPT", "export receipt shape")
    if (rec["rev"] !== result.state.rev || rec["head"] !== result.state.head || rec["state_hash"] !== result.state_hash) {
      fail("E_CORRUPT", "export receipt mismatch")
    }
  }
  const objectsDir = join(dir, "objects")
  if (!existsSync(objectsDir)) return
  for (const sub of readdirSync(objectsDir)) {
    if (!/^[0-9a-f]{2}$/.test(sub)) continue
    const subAbs = join(objectsDir, sub)
    if (!statSync(subAbs).isDirectory()) continue
    for (const name of readdirSync(subAbs)) {
      if (!HEX64_RE.test(name)) continue
      if (sha(readFileSync(join(subAbs, name))) !== name) fail("E_CORRUPT", "stored object corrupt")
    }
  }
}

async function handle(args: string[]): Promise<Outcome> {
  const rootDir = resolve(process.cwd())
  const { cmd, pos, flags } = parseCommand(args)
  switch (cmd) {
    case "replay": {
      const dirArg = pos[0] as string
      if (dirArg.length === 0 || dirArg.startsWith("-")) fail("E_USAGE", "usage")
      const dir = resolve(rootDir, dirArg)
      const result = await ledgerReplay(dir)
      checkExportReceipt(dir, result)
      return { kind: "read", result, filterTask: null, obligations: null }
    }
    case "init": {
      const result = await initProject(rootDir)
      return { kind: "read", result, filterTask: null, obligations: null }
    }
    case "status": {
      const filterTask = flags.has("--task") ? parseId(flags.get("--task") as string) : null
      await requireOwner(rootDir)
      const loaded = await loadSnapshot(rootDir)
      return { kind: "read", result: loaded.result, filterTask, obligations: null }
    }
    case "ingest": {
      const asRole = flags.get("--as") as string
      if (!(asRole in SEAT) || asRole === "kernel") fail("E_USAGE", "usage")
      const caller = { actor: asRole as never, principal: SEAT[asRole] as string, grant: null }
      const detailed = await ingestDetailed(
        rootDir, pos[0] as string, caller, flags.has("--objects") ? (flags.get("--objects") as string) : null,
      )
      if (detailed.op === "judge" && detailed.verdict !== null && detailed.verdict !== "PASS") {
        return { kind: "gate", receipt: detailed.result.receipt, run: null, packet: null, rev: detailed.result.state.rev }
      }
      if (detailed.op === "release" && detailed.outcome !== null && detailed.outcome !== "PASS") {
        return { kind: "gate", receipt: detailed.result.receipt, run: null, packet: null, rev: detailed.result.state.rev }
      }
      return { kind: "write", receipt: detailed.result.receipt, run: null, packet: null }
    }
    case "dispatch": {
      const taskId = parseId(flags.get("--task") as string)
      const role = flags.get("--role") as string
      if (role !== "builder" && role !== "qa" && role !== "architect") fail("E_USAGE", "usage")
      const expectedRev = parseExpectedRev(flags.get("--expected-rev") as string)
      await requireOwner(rootDir)
      const grant = readGrantFile(rootDir, flags.get("--grant") as string)
      const loaded = await loadSnapshot(rootDir)
      const task = loaded.result.state.tasks.find((x) => x.id === taskId)
      if (!task) fail("E_STATE", "unknown task")
      if (grant.role !== role) fail("E_AUTH", "grant role mismatch")
      if (grant.contract !== task.contract) fail("E_PIN", "grant contract pin")
      if (grant.target !== task.target) fail("E_PIN", "grant target pin")
      const result = await dispatchForTask(rootDir, taskId, grant, expectedRev, flags.get("--out") as string)
      const after = await loadSnapshot(rootDir)
      let packetH: H | null = null
      for (let i = after.events.length - 1; i >= 0; i--) {
        const ev = after.events[i] as (typeof after.events)[number]
        if (ev.delta.body.op === "dispatch" && ev.delta.body.grant.id === grant.id) {
          packetH = ev.delta.body.packet
          break
        }
      }
      if (packetH !== null) {
        // The bridge trace predates optional packing's selected list; rewrite
        // the private trace with the delivered packet's actual selection.
        const packetBytes = after.snapshot.object(packetH)
        const packet = JSON.parse(canonical(parseStrict(packetBytes))) as Packet
        writePacketTrace(after.ledgerDir, packetH, packet, grant.budget)
      }
      return { kind: "write", receipt: result.receipt, run: null, packet: packetH }
    }
    case "verify": {
      const taskId = parseId(flags.get("--task") as string)
      const hasRun = flags.has("--run")
      const hasTree = flags.has("--tree")
      const hasObjects = flags.has("--objects")
      const hasRev = flags.has("--expected-rev")
      if (!hasRun) {
        if (hasTree || hasObjects || hasRev) fail("E_USAGE", "usage")
        const verified = await verifyTask(rootDir, taskId)
        return { kind: "read", result: verified.result, filterTask: taskId, obligations: verified.obligations }
      }
      if (!hasTree || !hasObjects || !hasRev) fail("E_USAGE", "usage")
      const gateId = parseId(flags.get("--run") as string)
      const treeH = parseH(flags.get("--tree") as string)
      const expectedRev = parseExpectedRev(flags.get("--expected-rev") as string)
      const verified = await verifyRun(rootDir, taskId, gateId, treeH, flags.get("--objects") as string, expectedRev)
      const runH = sha(encRun(verified.run))
      if (verified.run.outcome !== "PASS") {
        return { kind: "gate", receipt: verified.result.receipt, run: runH, packet: null, rev: verified.result.state.rev }
      }
      return { kind: "write", receipt: verified.result.receipt, run: runH, packet: null }
    }
    case "export": {
      const result = await exportStore(rootDir, flags.get("--out") as string)
      return { kind: "export", result }
    }
    case "expand": {
      const taskId = parseId(flags.get("--task") as string)
      const expectedRev = parseExpectedRev(flags.get("--expected-rev") as string)
      const outAbs = resolve(rootDir, flags.get("--out") as string)
      checkOutDirCli(rootDir, outAbs)
      await requireOwner(rootDir)
      const permissions = readPermissionsFile(rootDir, flags.get("--permissions") as string)
      const loaded = await loadSnapshot(rootDir)
      const state = loaded.result.state
      const task = state.tasks.find((x) => x.id === taskId)
      if (!task) fail("E_STATE", "unknown task")
      if (!task.active) fail("E_STATE", "no active grant")
      const active = task.active
      if (canonical(permissions.read) !== canonical(active.permissions.read)) fail("E_SCOPE", "expand read changed")
      if (canonical(permissions.write) !== canonical(active.permissions.write)) fail("E_SCOPE", "expand write changed")
      if (canonical(permissions.items) !== canonical(active.permissions.items)) fail("E_SCOPE", "expand items changed")

      if (expectedRev !== state.rev) {
        // Retried expand: regenerate the retained packet by digest.
        let found: (typeof loaded.events)[number] | null = null
        for (const ev of loaded.events) {
          if (ev.delta.task !== taskId) continue
          if (ev.delta.body.op !== "expand") continue
          if (ev.delta.body.grant === active.id && ev.delta.expected_rev === expectedRev &&
            canonical(ev.delta.body.permissions) === canonical(permissions)) {
            found = ev
          }
        }
        if (!found) fail("E_REV", "expected-rev stale")
        const f = found as (typeof loaded.events)[number]
        if (f.delta.body.op !== "expand") fail("E_REV", "expected-rev stale")
        const retainedH = f.delta.body.packet
        const seen = state.seen.find((x) => x.id === f.delta.id)
        if (!seen) fail("E_CORRUPT", "expand receipt missing")
        let packetBytes: Uint8Array
        try {
          packetBytes = loaded.snapshot.object(retainedH)
        } catch {
          return fail("E_EVIDENCE", "retained packet missing")
        }
        if (sha(packetBytes) !== retainedH) fail("E_CORRUPT", "retained packet corrupt")
        const packet = JSON.parse(canonical(parseStrict(packetBytes))) as Packet
        writePacketTrace(loaded.ledgerDir, retainedH, packet, active.budget)
        materializePacket(outAbs, packetBytes)
        return { kind: "write", receipt: seen, run: null, packet: retainedH }
      }

      if (task.pause !== null) fail("E_STATE", "expand while paused")
      const prevExpand = active.permissions.expand
      const grows = permissions.expand.length > prevExpand.length &&
        prevExpand.every((id) => permissions.expand.includes(id))
      if (!grows) fail("E_SCOPE", "expand must strictly grow")

      const packet = compileContext(loaded.snapshot, taskId, active.role, expectedRev, active.budget, permissions)
      const packetBytes = new TextEncoder().encode(canonical(packet))
      const packetH = await put(join(loaded.ledgerDir, "objects"), packetBytes)
      writePacketTrace(loaded.ledgerDir, packetH, packet, active.budget)
      const body = { op: "expand" as const, grant: active.id, permissions, packet: packetH }
      const deltaId = hash({ op: "expand", task: taskId, expected_rev: expectedRev, body })
      const delta: Delta = {
        schema: "dw/1",
        id: deltaId,
        task: taskId,
        actor: "maintainer",
        principal: "owner",
        expected_rev: expectedRev,
        contract: task.contract,
        grant: active.id,
        policy: packet.contract.policy,
        body,
      }
      const result = await ledgerAppend(loaded.ledgerDir, delta, {
        actor: "maintainer", principal: "owner", grant: null,
      })
      materializePacket(outAbs, packetBytes)
      return { kind: "write", receipt: result.receipt, run: null, packet: packetH }
    }
    default:
      return fail("E_USAGE", "usage")
  }
}

function encRun(run: unknown): Uint8Array {
  return new TextEncoder().encode(canonical(run))
}

function printOutcome(outcome: Outcome, json: boolean, bannerText: string): void {
  if (outcome.kind === "read") {
    const rows = taskRows(outcome.result, outcome.filterTask)
    if (json) {
      const out = {
        ok: true,
        rev: outcome.result.state.rev,
        head: outcome.result.state.head,
        state_hash: outcome.result.state_hash,
        recovered_bytes: outcome.result.recovered_bytes,
        tasks: rows,
      }
      process.stdout.write(canonical(out) + "\n")
      return
    }
    process.stdout.write(bannerText)
    process.stdout.write(
      "ok true rev=" + outcome.result.state.rev +
      " head=" + outcome.result.state.head +
      " state_hash=" + outcome.result.state_hash +
      " recovered_bytes=" + outcome.result.recovered_bytes + "\n",
    )
    for (const t of rows) {
      process.stdout.write(
        t.id + " " + t.status + " target=" + t.target +
        " release=" + (t.release ?? "null") +
        " paused=" + (t.paused ? "true" : "false") + "\n",
      )
      process.stdout.write("next " + t.id + " " + nextAction(t) + "\n")
      if (t.status === "accepted") process.stdout.write("VERIFIED " + t.id + " software\n")
    }
    if (outcome.obligations !== null) {
      if (outcome.obligations.length === 0) {
        process.stdout.write("release_obligation none\n")
      } else {
        for (const gateId of outcome.obligations) process.stdout.write("release_obligation " + gateId + "\n")
      }
    }
    return
  }
  if (outcome.kind === "write") {
    if (json) {
      process.stdout.write(canonical({ ok: true, receipt: outcome.receipt, run: outcome.run, packet: outcome.packet }) + "\n")
      return
    }
    process.stdout.write(bannerText)
    process.stdout.write(
      "ok true receipt_rev=" + outcome.receipt.rev +
      " receipt_id=" + outcome.receipt.id +
      " run=" + (outcome.run ?? "null") +
      " packet=" + (outcome.packet ?? "null") + "\n",
    )
    return
  }
  if (outcome.kind === "export") {
    if (json) {
      process.stdout.write(canonical({
        ok: true,
        rev: outcome.result.state.rev,
        head: outcome.result.state.head,
        state_hash: outcome.result.state_hash,
      }) + "\n")
      return
    }
    process.stdout.write(bannerText)
    process.stdout.write(
      "ok true rev=" + outcome.result.state.rev +
      " head=" + outcome.result.state.head +
      " state_hash=" + outcome.result.state_hash + "\n",
    )
    return
  }
  // gate
  if (json) {
    process.stdout.write(canonical({
      ok: false,
      code: "E_GATE",
      rev: outcome.rev,
      line: null,
      offset: null,
      receipt: outcome.receipt,
      run: outcome.run,
      packet: outcome.packet,
    }) + "\n")
    return
  }
  process.stdout.write(bannerText)
  process.stdout.write("code=E_GATE\n")
  process.stdout.write(
    "receipt_rev=" + outcome.receipt.rev +
    " run=" + (outcome.run ?? "null") +
    " packet=" + (outcome.packet ?? "null") + "\n",
  )
}

export async function main(argv: string[]): Promise<number> {
  const json = argv.includes("--json")
  const bannerText = banner(process.stdout.isTTY === true, json, process.env.DELTA_WOVEN_NO_BANNER)
  try {
    loadSchemaAtStartup()
    const args = [...argv]
    if (args.includes("--json")) {
      if (args[args.length - 1] !== "--json") fail("E_USAGE", "usage")
      if (args.filter((a) => a === "--json").length !== 1) fail("E_USAGE", "usage")
      args.pop()
    }
    const outcome = await handle(args)
    printOutcome(outcome, json, bannerText)
    return outcome.kind === "gate" ? 4 : 0
  } catch (e) {
    if (e instanceof DwError) {
      const errObj = {
        ok: false,
        code: e.code,
        rev: e.rev,
        line: e.line,
        offset: e.offset,
      }
      if (json) {
        process.stdout.write(canonical(errObj) + "\n")
      } else {
        process.stdout.write(bannerText)
        process.stdout.write("code=" + e.code + "\n")
      }
      return e.exit
    }
    const errObj = { ok: false, code: "E_IO", rev: null, line: null, offset: null }
    if (json) process.stdout.write(canonical(errObj) + "\n")
    else {
      process.stdout.write(bannerText)
      process.stdout.write("code=E_IO\n")
    }
    return 5
  }
}

const entry = process.argv[1]
if (entry && import.meta.url === pathToFileURL(resolve(entry)).href) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code
  })
}
