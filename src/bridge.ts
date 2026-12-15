import { randomBytes, timingSafeEqual } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { lstat, mkdir, readFile, readdir, writeFile } from "node:fs/promises"
import { dirname, join, relative, resolve, sep } from "node:path"
import type { Caller, Replay, Result, Snapshot } from "./api.js"
import type {
  Contract, Delta, Event, Grant, H, Id, Permissions, Policy, Run, Task, Tree,
} from "./wire.js"
import {
  canonical, decodeUtf8, fail, hash, normalizeText, parseStrict, sha, DwError,
} from "./canonical.js"
import { assertWire } from "./schema.js"
import { assertPathList } from "./paths.js"
import { put } from "./objects.js"
import { init as ledgerInit, replay as ledgerReplay, append as ledgerAppend } from "./ledger.js"
import { compileContext } from "./context.js"
import { capture, runGate } from "./capture.js"

const SEAT: Record<string, string> = {
  maintainer: "owner",
  architect: "astra",
  builder: "ember",
  qa: "particle",
  kernel: "local",
}
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/
const HEX64_RE = /^[0-9a-f]{64}$/
const GIT_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const INGEST_ACTORS: Record<string, string[]> = {
  archive: ["maintainer"],
  plan: ["architect"],
  pause: ["maintainer"],
  resume: ["maintainer"],
  invalidate: ["maintainer"],
  release: ["maintainer"],
  build: ["builder"],
  judge: ["qa"],
}

function enc(s: string): Uint8Array {
  return new TextEncoder().encode(s)
}

export function ledgerDirOf(root: string): string {
  return join(resolve(root), ".delta-woven")
}

function ownerKeyPath(root: string): string {
  return join(ledgerDirOf(root), "private", "owner.key")
}

function grantSecretPath(root: string, grantId: string): string {
  if (!ID_RE.test(grantId)) fail("E_AUTH", "bad grant id")
  return join(ledgerDirOf(root), "private", "grants", grantId)
}

export async function requireOwner(root: string): Promise<string> {
  const fp = ownerKeyPath(root)
  let st
  try {
    st = await lstat(fp)
  } catch {
    return fail("E_AUTH", "owner secret missing")
  }
  if (st.isSymbolicLink() || !st.isFile()) fail("E_AUTH", "owner secret invalid")
  const text = (await readFile(fp, "utf8")).trim()
  if (!HEX64_RE.test(text)) fail("E_AUTH", "owner secret malformed")
  return text
}

export async function initProject(root: string): Promise<Replay> {
  const result = await ledgerInit(ledgerDirOf(root))
  const fp = ownerKeyPath(root)
  if (!existsSync(fp)) {
    const secret = randomBytes(32).toString("hex")
    await writeFile(fp, secret + "\n", { mode: 0o600, flag: "wx" })
  } else {
    await requireOwner(root)
  }
  return result
}

export type LoadedSnapshot = {
  snapshot: Snapshot
  result: Replay
  ledgerDir: string
  events: Event[]
}

export async function loadSnapshot(root: string): Promise<LoadedSnapshot> {
  const ledgerDir = ledgerDirOf(root)
  const result = await ledgerReplay(ledgerDir)
  const eventMap = new Map<H, Event>()
  const events: Event[] = []
  try {
    const raw = readFileSync(join(ledgerDir, "events.jsonl"))
    const text = new TextDecoder().decode(raw)
    for (const line of text.split("\n")) {
      const trimmed = line.endsWith("\r") ? line.slice(0, -1) : line
      if (!trimmed) continue
      const ev = parseStrict(enc(trimmed)) as Event
      eventMap.set(ev.hash, ev)
      events.push(ev)
    }
  } catch (e) {
    if (e instanceof DwError) fail("E_CORRUPT", "ledger events unreadable")
    // replay already validated; a missing file surfaces as corrupt there
    if (events.length !== result.state.rev) fail("E_CORRUPT", "ledger events unreadable")
  }
  events.sort((a, b) => a.rev - b.rev)
  const objectsDir = join(ledgerDir, "objects")
  const snapshot: Snapshot = {
    state: result.state,
    object: (id: H) => readFileSync(join(objectsDir, id.slice(0, 2), id)),
    event: (h: H) => {
      const ev = eventMap.get(h)
      if (!ev) throw new Error("missing event")
      return ev
    },
  }
  return { snapshot, result, ledgerDir, events }
}

function plainObject(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) fail("E_JSON", "object expected")
  return JSON.parse(canonical(value)) as Record<string, unknown>
}

export function parseFence(bytesIn: Uint8Array): Delta {
  let bytes = bytesIn
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    bytes = bytes.subarray(3)
  }
  const decoded = decodeUtf8(bytes)
  if (decoded === null) fail("E_JSON", "invalid utf-8")
  const text = decoded.replace(/\r\n/g, "\n").replace(/\r/g, "\n")
  const lines = text.split("\n")
  const isOpening = (line: string): "tilde" | "backtick" | null => {
    if (line === "~~~delta-woven-v1") return "tilde"
    if (line === "```delta-woven-v1") return "backtick"
    return null
  }
  const openingIdx: number[] = []
  const fenceLikeIdx: number[] = []
  lines.forEach((line, idx) => {
    if (isOpening(line)) openingIdx.push(idx)
    if (/^\s*(~~~|```)/.test(line)) fenceLikeIdx.push(idx)
  })

  let jsonText: string
  if (openingIdx.length === 0) {
    if (fenceLikeIdx.length > 0) fail("E_FENCE", "unrecognized fence")
    jsonText = text
  } else {
    if (openingIdx.length > 1) fail("E_FENCE", "multiple openings")
    const openIdx = openingIdx[0] as number
    const kind = isOpening(lines[openIdx] as string)
    const closing = kind === "tilde" ? "~~~" : "```"
    const closingIdx: number[] = []
    lines.forEach((line, idx) => {
      if (idx > openIdx && line === closing) closingIdx.push(idx)
    })
    if (closingIdx.length !== 1) fail("E_FENCE", "matching closing fence required")
    const closeIdx = closingIdx[0] as number
    for (const idx of fenceLikeIdx) {
      if (idx !== openIdx && idx !== closeIdx) fail("E_FENCE", "extra fence")
    }
    jsonText = lines.slice(openIdx + 1, closeIdx).join("\n")
  }
  const value = parseStrict(enc(jsonText))
  const plain = plainObject(value)
  assertWire("Delta", plain)
  return plain as unknown as Delta
}

type SecretRecord =
  | { kind: "plain", hex: string }
  | { kind: "consumed", hashHex: string }

async function readSecretRecord(root: string, grantId: string): Promise<SecretRecord> {
  const fp = grantSecretPath(root, grantId)
  let text: string
  try {
    const st = await lstat(fp)
    if (st.isSymbolicLink() || !st.isFile()) fail("E_AUTH", "grant secret invalid")
    text = (await readFile(fp, "utf8")).trim()
  } catch (e) {
    if (e instanceof DwError) throw e
    return fail("E_AUTH", "grant secret missing")
  }
  if (text.startsWith("consumed:")) {
    const h = text.slice("consumed:".length)
    if (!HEX64_RE.test(h)) fail("E_AUTH", "grant verifier malformed")
    return { kind: "consumed", hashHex: h }
  }
  if (!HEX64_RE.test(text)) fail("E_AUTH", "grant secret malformed")
  return { kind: "plain", hex: text }
}

function envKeyBytes(envKey: string | undefined): Buffer {
  if (envKey === undefined || !HEX64_RE.test(envKey)) fail("E_AUTH", "return key missing or malformed")
  return Buffer.from(envKey, "hex")
}

function verifyPlainSecret(envKey: string | undefined, hex: string): void {
  const presented = envKeyBytes(envKey)
  const stored = Buffer.from(hex, "hex")
  if (presented.length !== stored.length || !timingSafeEqual(presented, stored)) {
    fail("E_AUTH", "return key mismatch")
  }
}

function verifyDuplicateSecret(envKey: string | undefined, record: SecretRecord): void {
  if (envKey === undefined) return
  const presented = envKeyBytes(envKey)
  if (record.kind === "plain") {
    const stored = Buffer.from(record.hex, "hex")
    if (!timingSafeEqual(presented, stored)) fail("E_AUTH", "return key mismatch")
    return
  }
  const verifier = Buffer.from(sha(presented), "hex")
  const stored = Buffer.from(record.hashHex, "hex")
  if (verifier.length !== stored.length || !timingSafeEqual(verifier, stored)) {
    fail("E_AUTH", "return key mismatch")
  }
}

async function ensureObjectFrom(
  poolDir: string | null, ledgerObjects: string, h: H,
): Promise<Uint8Array> {
  const ledgerPath = join(ledgerObjects, h.slice(0, 2), h)
  try {
    const bytes = await readFile(ledgerPath)
    if (sha(bytes) !== h) fail("E_CORRUPT", "stored object digest mismatch")
    return bytes
  } catch (e) {
    if (e instanceof DwError) throw e
  }
  if (poolDir !== null) {
    const external = join(poolDir, h)
    try {
      const st = await lstat(external)
      if (st.isSymbolicLink() || !st.isFile()) fail("E_PATH", "external object invalid")
      const bytes = await readFile(external)
      if (sha(bytes) !== h) fail("E_EVIDENCE", "external object digest mismatch")
      await put(ledgerObjects, bytes)
      return bytes
    } catch (e) {
      if (e instanceof DwError) throw e
    }
  }
  return fail("E_EVIDENCE", "missing object")
}

export type IngestDetailed = {
  result: Result
  op: string
  verdict: string | null
  outcome: string | null
}

export async function ingestDetailed(
  root: string, file: string, caller: Caller, objects: string | null,
): Promise<IngestDetailed> {
  const envKey = process.env.DW_RETURN_KEY
  delete process.env.DW_RETURN_KEY
  const rootAbs = resolve(root)
  await requireOwner(rootAbs)

  const fileAbs = resolve(rootAbs, file)
  let fileStat
  try {
    fileStat = await lstat(fileAbs)
  } catch {
    return fail("E_IO", "ingest file missing")
  }
  if (fileStat.isSymbolicLink() || !fileStat.isFile()) fail("E_PATH", "ingest file invalid")
  const bytes = await readFile(fileAbs)
  if (bytes.length > 16777216) fail("E_JSON", "ingest file too large")
  const delta = parseFence(bytes)

  // Caller binding and channel authorization happen before any id lookup.
  if (SEAT[caller.actor] !== caller.principal) fail("E_AUTH", "caller seat")
  if (caller.actor !== delta.actor || caller.principal !== delta.principal) fail("E_AUTH", "caller identity")
  const op = delta.body.op
  const allowedActors = INGEST_ACTORS[op]
  if (!allowedActors || !allowedActors.includes(caller.actor)) fail("E_AUTH", "operation not permitted via ingest")
  const needsGrant = caller.actor === "builder" || caller.actor === "qa"
  if (needsGrant) {
    if (delta.grant === null) fail("E_AUTH", "grant required")
    if (caller.grant !== null && caller.grant !== delta.grant) fail("E_AUTH", "caller grant")
  } else if (caller.grant !== null) {
    fail("E_AUTH", "caller grant")
  }
  const effectiveCaller: Caller = needsGrant
    ? { actor: caller.actor, principal: caller.principal, grant: delta.grant as string }
    : { actor: caller.actor, principal: caller.principal, grant: null }

  const loaded = await loadSnapshot(rootAbs)
  const state = loaded.result.state
  const seen = state.seen.find((x) => x.id === delta.id)

  if (seen) {
    if (seen.input !== hash(delta)) fail("E_ID", "delta id reuse with different input")
    if (needsGrant) {
      const record = await readSecretRecord(rootAbs, delta.grant as string)
      verifyDuplicateSecret(envKey, record)
    }
    const result = await ledgerAppend(loaded.ledgerDir, delta, effectiveCaller)
    return { result, op, verdict: op === "judge" ? delta.body.verdict : null, outcome: null }
  }

  let plainSecretHex: string | null = null
  if (needsGrant) {
    const task = state.tasks.find((x) => x.id === delta.task)
    if (!task || !task.active || task.active.id !== delta.grant || task.active.role !== caller.actor) {
      fail("E_AUTH", "no active session for grant")
    }
    const record = await readSecretRecord(rootAbs, delta.grant as string)
    if (record.kind !== "plain") fail("E_AUTH", "grant already consumed")
    verifyPlainSecret(envKey, record.hex)
    plainSecretHex = record.hex
  }

  // Stage every reachable structured object and blob before appending.
  const poolDir = objects === null ? null : resolve(rootAbs, objects)
  const ledgerObjects = join(loaded.ledgerDir, "objects")
  const eventHashes = new Set<string>(state.seen.map((x) => x.hash))
  const ensure = (h: H) => ensureObjectFrom(poolDir, ledgerObjects, h)
  const ensureTree = async (h: H): Promise<Tree> => {
    const treeBytes = await ensure(h)
    let parsed: unknown
    try {
      parsed = parseStrict(treeBytes)
    } catch {
      return fail("E_EVIDENCE", "bad tree object")
    }
    try {
      assertWire("Tree", parsed)
    } catch {
      return fail("E_EVIDENCE", "bad tree object")
    }
    const tree = parsed as unknown as Tree
    for (const f of tree.files) await ensure(f.raw)
    return tree
  }
  const ensureDecision = async (parts: { facts: { file: { raw: H } }[], evidence: H[] }): Promise<void> => {
    for (const fact of parts.facts) await ensure(fact.file.raw)
    for (const ev of parts.evidence) {
      if (eventHashes.has(ev)) continue
      await ensure(ev)
    }
  }
  await ensure(delta.policy)
  const body = delta.body
  switch (body.op) {
    case "archive": {
      for (const f of body.files) await ensure(f.raw)
      for (const item of body.items) await ensure(item.span.file.raw)
      for (const c of body.cases) await ensure(c.source.file.raw)
      break
    }
    case "plan": {
      await ensureTree(body.contract.base)
      await ensureDecision(body.decision)
      break
    }
    case "pause":
    case "resume": {
      await ensure((body as { checkpoint: H }).checkpoint)
      break
    }
    case "invalidate": {
      await ensure(body.proof)
      break
    }
    case "release": {
      await ensureDecision(body.decision)
      break
    }
    case "build": {
      await ensureTree(body.target)
      for (const ch of body.changes) {
        if (ch.before !== null) await ensure(ch.before)
        if (ch.after !== null) await ensure(ch.after)
      }
      await ensureDecision(body.decision)
      break
    }
    case "judge": {
      await ensureDecision(body.decision)
      break
    }
    default:
      fail("E_AUTH", "operation not permitted via ingest")
  }

  const result = await ledgerAppend(loaded.ledgerDir, delta, effectiveCaller)
  if (!result.duplicate && plainSecretHex !== null) {
    const fp = grantSecretPath(rootAbs, delta.grant as string)
    const verifier = sha(Buffer.from(plainSecretHex, "hex"))
    await writeFile(fp, "consumed:" + verifier + "\n", { mode: 0o600 })
  }
  return {
    result,
    op,
    verdict: op === "judge" ? (delta.body as { verdict: string }).verdict : null,
    outcome: op === "release" ? (delta.body as { decision: { outcome: string } }).decision.outcome : null,
  }
}

export async function ingest(
  root: string, file: string, caller: Caller, objects: string | null,
): Promise<Result> {
  const detailed = await ingestDetailed(root, file, caller, objects)
  return detailed.result
}

function checkOutDir(rootAbs: string, outAbs: string): void {
  if (existsSync(outAbs)) fail("E_USAGE", "output directory exists")
  const rel = relative(rootAbs, outAbs)
  if (rel === "" || !(rel.startsWith(".." + sep) || rel === "..")) {
    fail("E_USAGE", "output directory must be outside the source tree")
  }
}

async function materialize(outAbs: string, packetBytes: Uint8Array): Promise<void> {
  await mkdir(dirname(outAbs), { recursive: true })
  await mkdir(outAbs)
  await writeFile(join(outAbs, "packet.json"), packetBytes, { flag: "wx" })
  await writeFile(join(outAbs, "prompt.txt"), packetBytes, { flag: "wx" })
}

async function ensureGrantSecret(rootAbs: string, grantId: string): Promise<void> {
  const fp = grantSecretPath(rootAbs, grantId)
  if (existsSync(fp)) return
  await mkdir(dirname(fp), { recursive: true })
  const secret = randomBytes(32).toString("hex")
  await writeFile(fp, secret + "\n", { mode: 0o600, flag: "wx" })
}

export async function dispatchForTask(
  root: string, taskId: string, grantIn: Grant, expectedRev: number, out: string,
): Promise<Result> {
  const rootAbs = resolve(root)
  const outAbs = resolve(rootAbs, out)
  checkOutDir(rootAbs, outAbs)
  if (!Number.isSafeInteger(expectedRev) || expectedRev < 0) fail("E_USAGE", "expected-rev")
  const grant = JSON.parse(canonical(grantIn)) as Grant
  assertWire("Grant", grant)
  await requireOwner(rootAbs)
  const loaded = await loadSnapshot(rootAbs)
  const state = loaded.result.state
  const task = state.tasks.find((x) => x.id === taskId)
  if (!task) fail("E_STATE", "unknown task")
  const t = task as Task
  if (SEAT[grant.role] !== grant.principal) fail("E_AUTH", "grant principal seat")
  if (grant.contract !== t.contract) fail("E_PIN", "grant contract pin")
  if (grant.target !== t.target) fail("E_PIN", "grant target pin")

  if (expectedRev !== state.rev) {
    // Retried dispatch after a materialization failure: regenerate the
    // retained packet by digest without another grant or call.
    let found: Event | null = null
    for (const ev of loaded.events) {
      if (ev.delta.task !== taskId) continue
      if (ev.delta.body.op !== "dispatch") continue
      if (ev.delta.body.grant.id === grant.id && ev.delta.expected_rev === expectedRev &&
        canonical(ev.delta.body.grant) === canonical(grant)) {
        found = ev
      }
    }
    if (!found) fail("E_REV", "expected-rev stale")
    const f = found as Event
    if (f.delta.body.op !== "dispatch") fail("E_REV", "expected-rev stale")
    const packetH = f.delta.body.packet
    const seen = state.seen.find((x) => x.id === f.delta.id)
    if (!seen) fail("E_CORRUPT", "dispatch receipt missing")
    let packetBytes: Uint8Array
    try {
      packetBytes = readFileSync(join(loaded.ledgerDir, "objects", packetH.slice(0, 2), packetH))
    } catch {
      return fail("E_EVIDENCE", "retained packet missing")
    }
    if (sha(packetBytes) !== packetH) fail("E_CORRUPT", "retained packet corrupt")
    await ensureGrantSecret(rootAbs, grant.id)
    await materialize(outAbs, packetBytes)
    return { receipt: seen, state, duplicate: true }
  }

  const secretPath = grantSecretPath(rootAbs, grant.id)
  if (existsSync(secretPath)) fail("E_ID", "grant already used")

  const packet = compileContext(loaded.snapshot, taskId, grant.role, expectedRev, grant.budget, grant.permissions)
  const packetBytes = enc(canonical(packet))
  const packetH = await put(join(loaded.ledgerDir, "objects"), packetBytes)
  const capacity = grant.budget - Math.ceil(grant.budget / 4) - Math.ceil(grant.budget / 8)
  const trace = {
    rev: expectedRev,
    role: grant.role,
    packet: packetH,
    required: packet.required.map((e) => e.id),
    selected: [] as string[],
    omitted: [...packet.omitted],
    bytes: packetBytes.length,
    capacity,
  }
  const traceDir = join(loaded.ledgerDir, "private", "packets")
  await mkdir(traceDir, { recursive: true })
  try {
    await writeFile(join(traceDir, packetH + ".json"), canonical(trace) + "\n", { flag: "wx", mode: 0o600 })
  } catch (e) {
    if ((e as { code?: string }).code !== "EEXIST") throw e
  }

  const body = { op: "dispatch" as const, grant, packet: packetH }
  const deltaId = hash({ op: "dispatch", task: taskId, expected_rev: expectedRev, body })
  const delta: Delta = {
    schema: "dw/1",
    id: deltaId,
    task: taskId,
    actor: "maintainer",
    principal: "owner",
    expected_rev: expectedRev,
    contract: t.contract,
    grant: grant.id,
    policy: hash(packet.policy),
    body,
  }
  const result = await ledgerAppend(loaded.ledgerDir, delta, {
    actor: "maintainer", principal: "owner", grant: null,
  })
  await ensureGrantSecret(rootAbs, grant.id)
  await materialize(outAbs, packetBytes)
  return result
}

export async function dispatch(
  root: string, grant: Grant, expectedRev: number, out: string,
): Promise<Result> {
  const rootAbs = resolve(root)
  await requireOwner(rootAbs)
  const loaded = await loadSnapshot(rootAbs)
  const task = loaded.result.state.tasks.find((x) => x.contract === grant.contract)
  if (!task) fail("E_PIN", "grant contract matches no task")
  return dispatchForTask(rootAbs, task.id, grant, expectedRev, out)
}

export async function expand(
  root: string, taskId: string, permissions: Permissions, expectedRev: number, out: string,
): Promise<Result> {
  void taskId; void permissions; void expectedRev; void out
  await requireOwner(root)
  return fail("E_UNSUPPORTED", "expansion disabled in phase 1")
}

function resolveTypedLocal<T>(snapshot: Snapshot, h: H, name: string): T {
  let bytes: Uint8Array
  try {
    bytes = snapshot.object(h)
  } catch {
    return fail("E_EVIDENCE", "missing object")
  }
  let parsed: unknown
  try {
    parsed = parseStrict(bytes)
  } catch {
    return fail("E_EVIDENCE", "bad structured object")
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) fail("E_EVIDENCE", "structured object expected")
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

function validateTreeLocal(snapshot: Snapshot, h: H): Tree {
  const tree = resolveTypedLocal<Tree>(snapshot, h, "Tree")
  let prev: string | null = null
  for (const f of tree.files) {
    if (prev !== null && !(prev < f.path)) fail("E_PATH", "tree files not ascending")
    prev = f.path
    let bytes: Uint8Array
    try {
      bytes = snapshot.object(f.raw)
    } catch {
      return fail("E_EVIDENCE", "missing file blob")
    }
    if (sha(bytes) !== f.raw || bytes.length !== f.bytes) fail("E_EVIDENCE", "file ref mismatch")
    const decoded = decodeUtf8(bytes)
    if (decoded === null) {
      if (f.text !== null) fail("E_EVIDENCE", "file text mismatch")
    } else if (f.text !== sha(enc(normalizeText(bytes)))) {
      fail("E_EVIDENCE", "file text mismatch")
    }
  }
  return tree
}

function computeChangePaths(before: Tree, after: Tree): string[] {
  const bm = new Map(before.files.map((f) => [f.path, f.raw] as const))
  const am = new Map(after.files.map((f) => [f.path, f.raw] as const))
  const paths = [...new Set([...bm.keys(), ...am.keys()])].sort()
  return paths.filter((p) => (bm.get(p) ?? null) !== (am.get(p) ?? null))
}

function builderBaseGit(loaded: LoadedSnapshot, task: Task): string {
  if (task.build === null) fail("E_EVIDENCE", "build missing")
  const buildEvent = loaded.events.find((e) => e.hash === task.build)
  if (!buildEvent) fail("E_EVIDENCE", "build event missing")
  let best: Event | null = null
  for (const ev of loaded.events) {
    if (ev.delta.task !== task.id || ev.rev >= buildEvent.rev) continue
    if (ev.delta.body.op === "dispatch" && ev.delta.body.grant.role === "builder") best = ev
  }
  if (!best) fail("E_EVIDENCE", "builder dispatch missing")
  const b = best as Event
  if (b.delta.body.op !== "dispatch") fail("E_EVIDENCE", "builder dispatch")
  return validateTreeLocal(loaded.snapshot, b.delta.body.grant.target).git
}

export type VerifyRunResult = { run: Run, result: Result }

export async function verifyRun(
  root: string, taskId: string, gateId: string, treeH: string, objects: string, expectedRev: number,
): Promise<VerifyRunResult> {
  const rootAbs = resolve(root)
  await requireOwner(rootAbs)
  const loaded = await loadSnapshot(rootAbs)
  const state = loaded.result.state
  if (expectedRev !== state.rev) fail("E_REV", "expected-rev stale")
  const task = state.tasks.find((x) => x.id === taskId) as Task | undefined
  if (!task) fail("E_STATE", "unknown task")
  if (!task.active) fail("E_STATE", "no active grant")
  if (task.pause !== null) fail("E_STATE", "verify while paused")
  const active = task.active as Grant
  if (active.role === "builder" && !["building"].includes(task.status)) fail("E_STATE", "builder verify status")
  if (active.role === "qa" && task.status !== "checking") fail("E_STATE", "qa verify status")
  if (active.role === "architect") fail("E_STATE", "architect session cannot run gates")

  const contract = resolveTypedLocal<Contract>(loaded.snapshot, task.contract, "Contract")
  const policy = resolveTypedLocal<Policy>(loaded.snapshot, contract.policy, "Policy")
  const gates = new Map<string, { id: string, lane: string, argv: string[] }>()
  for (const g of [...policy.gates, ...contract.gates]) gates.set(g.id, g as { id: string, lane: string, argv: string[] })
  const gateObj = gates.get(gateId)
  if (!gateObj) fail("E_EVIDENCE", "unknown gate")
  if (gateObj.lane !== "test") fail("E_STATE", "human gate cannot run")
  if (active.role === "builder" && gateId === "qa.disprove") fail("E_SCOPE", "builder cannot run qa gate")

  const poolDir = resolve(rootAbs, objects)
  const ledgerObjects = join(loaded.ledgerDir, "objects")
  const stage = (h: H) => ensureObjectFrom(poolDir, ledgerObjects, h)

  // Stage the receipt first; canonical bytes are what replay resolves by H.
  let receiptFileBytes: Buffer
  try {
    const st = await lstat(join(poolDir, "receipt.json"))
    if (st.isSymbolicLink() || !st.isFile()) fail("E_PATH", "receipt invalid")
    receiptFileBytes = await readFile(join(poolDir, "receipt.json"))
  } catch (e) {
    if (e instanceof DwError) throw e
    return fail("E_EVIDENCE", "receipt missing")
  }
  let receiptValue: unknown
  let receiptBytesIn = new Uint8Array(receiptFileBytes)
  if (receiptBytesIn.length >= 3 && receiptBytesIn[0] === 0xef && receiptBytesIn[1] === 0xbb && receiptBytesIn[2] === 0xbf) {
    receiptBytesIn = receiptBytesIn.subarray(3)
  }
  try {
    receiptValue = parseStrict(receiptBytesIn)
  } catch {
    return fail("E_EVIDENCE", "receipt malformed")
  }
  if (receiptValue === null || typeof receiptValue !== "object" || Array.isArray(receiptValue)) {
    fail("E_EVIDENCE", "receipt shape")
  }
  const receipt = receiptValue as Record<string, unknown>
  const receiptKeys = Object.keys(receipt).sort()
  if (canonical(receiptKeys) !== canonical(["base", "clean", "head", "paths"])) fail("E_EVIDENCE", "receipt shape")
  if (typeof receipt["base"] !== "string" || !GIT_RE.test(receipt["base"] as string)) fail("E_EVIDENCE", "receipt base")
  if (typeof receipt["head"] !== "string" || !GIT_RE.test(receipt["head"] as string)) fail("E_EVIDENCE", "receipt head")
  if (typeof receipt["clean"] !== "boolean") fail("E_EVIDENCE", "receipt clean")
  if (!Array.isArray(receipt["paths"])) fail("E_EVIDENCE", "receipt paths")
  assertPathList(receipt["paths"] as string[])
  const receiptCanonical = canonical(receipt)
  await put(ledgerObjects, enc(receiptCanonical))

  // Stage the candidate tree and every blob it names.
  const treeBytes = await stage(treeH)
  let treeParsed: unknown
  try {
    treeParsed = parseStrict(treeBytes)
  } catch {
    return fail("E_EVIDENCE", "bad candidate tree")
  }
  try {
    assertWire("Tree", treeParsed)
  } catch {
    return fail("E_EVIDENCE", "bad candidate tree")
  }
  const candidateTree = treeParsed as unknown as Tree
  for (const f of candidateTree.files) await stage(f.raw)

  const captured = await capture(rootAbs, candidateTree.git)
  if (hash(captured) !== treeH) fail("E_EVIDENCE", "sealed checkout does not match candidate tree")

  // Receipt must match the candidate for this role before anything runs.
  const currentTree = validateTreeLocal(loaded.snapshot, task.target)
  const diffPaths = computeChangePaths(currentTree, candidateTree)
  const receiptPaths = receipt["paths"] as string[]
  let redShape = false
  if (active.role === "qa") {
    if (task.build === null) fail("E_STATE", "qa verify without build")
    const buildEvent = loaded.events.find((e) => e.hash === task.build)
    if (!buildEvent || buildEvent.delta.body.op !== "build") fail("E_EVIDENCE", "build event")
    const expectedPaths = buildEvent.delta.body.changes.map((c) => c.path)
    if (receipt["clean"] !== true) fail("E_EVIDENCE", "qa receipt must be clean")
    if (receipt["head"] !== candidateTree.git) fail("E_EVIDENCE", "qa receipt head")
    if (receipt["base"] !== builderBaseGit(loaded, task)) fail("E_EVIDENCE", "qa receipt base")
    if (canonical(receiptPaths) !== canonical(expectedPaths)) fail("E_EVIDENCE", "qa receipt paths")
  } else {
    const normal = receipt["clean"] === true && receipt["head"] === candidateTree.git &&
      receipt["base"] === currentTree.git && canonical(receiptPaths) === canonical(diffPaths)
    redShape = receipt["clean"] === false && receipt["head"] === currentTree.git &&
      receipt["base"] === currentTree.git && canonical(receiptPaths) === canonical(diffPaths)
    if (!normal && !redShape) fail("E_EVIDENCE", "builder receipt mismatch")
  }

  const privateDir = join(loaded.ledgerDir, "private")
  await mkdir(privateDir, { recursive: true })
  await writeFile(join(privateDir, "run-receipt.json"), receiptCanonical, { mode: 0o600 })

  const run = await runGate(rootAbs, active, gateId, treeH)
  if (redShape && !(run.outcome === "FAIL" && run.exit === 1)) {
    fail("E_EVIDENCE", "red receipt requires a failing run")
  }

  const runBody = { op: "run" as const, run }
  const deltaId = hash({ op: "run", task: taskId, expected_rev: expectedRev, body: runBody })
  const delta: Delta = {
    schema: "dw/1",
    id: deltaId,
    task: taskId,
    actor: "kernel",
    principal: "local",
    expected_rev: expectedRev,
    contract: task.contract,
    grant: active.id,
    policy: contract.policy,
    body: runBody,
  }
  const result = await ledgerAppend(loaded.ledgerDir, delta, {
    actor: "kernel", principal: "local", grant: null,
  })
  return { run, result }
}

export type VerifyTaskResult = { result: Replay, task: Task, obligations: string[] }

export async function verifyTask(root: string, taskId: string): Promise<VerifyTaskResult> {
  const rootAbs = resolve(root)
  await requireOwner(rootAbs)
  const loaded = await loadSnapshot(rootAbs)
  const task = loaded.result.state.tasks.find((x) => x.id === taskId) as Task | undefined
  if (!task) fail("E_STATE", "unknown task")
  const contract = resolveTypedLocal<Contract>(loaded.snapshot, task.contract, "Contract")
  const policy = resolveTypedLocal<Policy>(loaded.snapshot, contract.policy, "Policy")
  const humanGates = [...policy.gates, ...contract.gates].filter((g) => g.lane === "human").map((g) => g.id).sort()
  const obligations = task.release === null ? humanGates : []
  try {
    if (task.status !== "accepted") fail("E_GATE", "task not accepted")
    if (task.verdict === null || task.build === null) fail("E_GATE", "verdict missing")
    const judgeEvent = loaded.events.find((e) => e.hash === task.verdict)
    if (!judgeEvent || judgeEvent.delta.body.op !== "judge" || judgeEvent.delta.body.verdict !== "PASS") {
      fail("E_GATE", "judge pass missing")
    }
    const buildEvent = loaded.events.find((e) => e.hash === task.build)
    if (!buildEvent || buildEvent.delta.body.op !== "build") fail("E_GATE", "build missing")
    if (judgeEvent.delta.grant === buildEvent.delta.grant) fail("E_GATE", "judge not independent")
    validateTreeLocal(loaded.snapshot, task.target)
    const evidence = (judgeEvent.delta.body as { decision: { evidence: H[] } }).decision.evidence
    for (const h of evidence) {
      const runObj = resolveTypedLocal<Run>(loaded.snapshot, h, "Run")
      if (runObj.outcome !== "PASS") fail("E_GATE", "independent evidence not passing")
    }
    const checkDep = (depTask: string, depContract: H, depTarget: H, depVerdict: H, seen: Set<string>): void => {
      if (seen.has(depTask)) fail("E_GATE", "dependency cycle")
      seen.add(depTask)
      const dt = loaded.result.state.tasks.find((x) => x.id === depTask)
      if (!dt || dt.status !== "accepted" || dt.contract !== depContract || dt.target !== depTarget || dt.verdict !== depVerdict) {
        fail("E_GATE", "dependency stale")
      }
      const dc = resolveTypedLocal<Contract>(loaded.snapshot, dt.contract, "Contract")
      for (const sub of dc.deps) checkDep(sub.task, sub.contract, sub.target, sub.verdict, seen)
    }
    for (const dep of contract.deps) checkDep(dep.task, dep.contract, dep.target, dep.verdict, new Set<string>([taskId]))
  } catch (e) {
    if (e instanceof DwError && e.code === "E_GATE") throw e
    if (e instanceof DwError) fail("E_GATE", "current evidence unmet")
    throw e
  }
  return { result: loaded.result, task, obligations }
}

export async function exportStore(root: string, out: string): Promise<Replay> {
  const rootAbs = resolve(root)
  const outAbs = resolve(rootAbs, out)
  checkOutDir(rootAbs, outAbs)
  await requireOwner(rootAbs)
  const loaded = await loadSnapshot(rootAbs)
  const ledgerDir = loaded.ledgerDir
  await mkdir(dirname(outAbs), { recursive: true })
  await mkdir(outAbs)
  await writeFile(join(outAbs, "events.jsonl"), await readFile(join(ledgerDir, "events.jsonl")), { flag: "wx" })
  await writeFile(join(outAbs, "state.json"), await readFile(join(ledgerDir, "state.json")), { flag: "wx" })

  const objectsDir = join(ledgerDir, "objects")
  const subEntries = (await readdir(objectsDir)).sort()
  for (const sub of subEntries) {
    if (!/^[0-9a-f]{2}$/.test(sub)) continue
    const subAbs = join(objectsDir, sub)
    const st = await lstat(subAbs)
    if (!st.isDirectory() || st.isSymbolicLink()) continue
    const names = (await readdir(subAbs)).sort()
    for (const name of names) {
      if (!HEX64_RE.test(name)) continue
      const bytes = await readFile(join(subAbs, name))
      if (sha(bytes) !== name) fail("E_CORRUPT", "stored object corrupt")
      const destDir = join(outAbs, "objects", sub)
      await mkdir(destDir, { recursive: true })
      await writeFile(join(destDir, name), bytes, { flag: "wx" })
    }
  }

  const seenPairs = new Set<string>()
  for (const f of loaded.result.state.files) {
    const key = f.path + "\u0000" + f.raw
    if (seenPairs.has(key)) continue
    seenPairs.add(key)
    const bytes = await readFile(join(objectsDir, f.raw.slice(0, 2), f.raw))
    if (sha(bytes) !== f.raw) fail("E_CORRUPT", "original blob corrupt")
    const dest = join(outAbs, "originals", f.raw, ...f.path.split("/"))
    await mkdir(dirname(dest), { recursive: true })
    await writeFile(dest, bytes, { flag: "wx" })
  }

  const receipt = {
    rev: loaded.result.state.rev,
    head: loaded.result.state.head,
    state_hash: loaded.result.state_hash,
  }
  await writeFile(join(outAbs, "receipt.json"), canonical(receipt) + "\n", { flag: "wx" })
  return loaded.result
}
