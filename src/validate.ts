import type {
  Contract, Decision, Event, FileRef, Gate, Grant, H, Id, Outcome, Path, Permissions,
  Policy, Span, Task, Tree,
} from "./wire.js"
import type { Snapshot, Validated } from "./api.js"
import {
  canonical, decodeUtf8, fail, hash, normalizeText, parseStrict, sha, DwError,
} from "./canonical.js"
import { assertWire } from "./schema.js"
import { assertPathList, assertWirePath } from "./paths.js"
import { readSpanBytes } from "./objects.js"
import { ALL_TRIGGERS, DEFAULT_POLICY } from "./reduce.js"

const H_RE = /^[0-9a-f]{64}$/
const GIT_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

function prose(x: unknown): string {
  if (typeof x !== "string" || x.trim().length === 0) fail("E_SCHEMA", "empty prose")
  return x as string
}

function sortedUnique(arr: string[], code: "E_SCHEMA" | "E_PATH" = "E_SCHEMA"): void {
  for (let i = 0; i < arr.length; i++) {
    const v = arr[i] as string
    if (typeof v !== "string" || v.length === 0) fail(code, "bad list entry")
    if (i > 0 && !((arr[i - 1] as string) < v)) fail(code, "list not strictly ascending")
  }
}

function unique(arr: string[]): void {
  if (new Set(arr).size !== arr.length) fail("E_EVIDENCE", "duplicate entries")
}

function deepEq(a: unknown, b: unknown): boolean {
  return canonical(a) === canonical(b)
}

function resolveBytes(s: Snapshot, h: H): Uint8Array {
  try {
    return s.object(h)
  } catch {
    return fail("E_EVIDENCE", "missing object " + h)
  }
}

function resolveJson(s: Snapshot, h: H): Record<string, unknown> {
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
  // stored structured objects are canonical without terminal newline
  const text = decodeUtf8(bytes)
  if (text === null || text !== canonical(parsed)) fail("E_EVIDENCE", "structured object not canonical")
  return parsed as Record<string, unknown>
}

function resolveAnyJson(s: Snapshot, h: H): unknown {
  const bytes = resolveBytes(s, h)
  let parsed: unknown
  try {
    parsed = parseStrict(bytes)
  } catch {
    return fail("E_EVIDENCE", "bad json object")
  }
  const text = decodeUtf8(bytes)
  if (text === null || text !== canonical(parsed)) fail("E_EVIDENCE", "json object not canonical")
  return parsed
}

function resolveTyped<T>(s: Snapshot, h: H, name: string): T {
  const obj = resolveJson(s, h)
  // hash check before schema name field differences: parsed canonical hash must match
  if (hash(obj) !== h) fail("E_EVIDENCE", "digest mismatch for " + name)
  try {
    assertWire(name, obj)
  } catch (e) {
    if (e instanceof DwError && e.code === "E_DIGEST") throw e
    if (e instanceof DwError) fail("E_EVIDENCE", "bad " + name + " object")
    throw e
  }
  return obj as unknown as T
}

function resolveEventByHash(s: Snapshot, h: H): Event {
  try {
    return s.event(h)
  } catch {
    return fail("E_EVIDENCE", "missing event " + h)
  }
}

function collectEvents(s: Snapshot): Event[] {
  const out: Event[] = []
  let head = s.state.head
  let guard = s.state.rev + 2
  while (guard-- > 0) {
    const cur = s.state.rev - out.length
    if (cur === 0) break
    const e = resolveEventByHash(s, head)
    out.unshift(e)
    head = e.prev
    if (out.length >= s.state.rev) break
  }
  return out
}

function findTask(s: Snapshot, id: Id): Task {
  const t = s.state.tasks.find((x) => x.id === id)
  if (!t) fail("E_STATE", "unknown task")
  return t as Task
}

function taskContract(s: Snapshot, t: Task): Contract {
  return resolveTyped<Contract>(s, t.contract, "Contract")
}

function validateFileRef(s: Snapshot, f: FileRef): Uint8Array {
  assertWirePath(f.path)
  const bytes = resolveBytes(s, f.raw)
  if (sha(bytes) !== f.raw) fail("E_EVIDENCE", "file raw mismatch")
  if (bytes.length !== f.bytes) fail("E_EVIDENCE", "file bytes mismatch")
  const decoded = decodeUtf8(bytes)
  if (decoded === null) {
    if (f.text !== null) fail("E_EVIDENCE", "file text mismatch")
  } else {
    const th = sha(new TextEncoder().encode(normalizeText(bytes)))
    if (f.text !== th) fail("E_EVIDENCE", "file text mismatch")
  }
  return bytes
}

function validateSpan(s: Snapshot, span: Span, allowed?: FileRef[]): void {
  validateFileRef(s, span.file)
  if (allowed) {
    if (!allowed.some((f) => deepEq(f, span.file))) fail("E_EVIDENCE", "span file not allowed")
  }
  readSpanBytes(s, span)
}

function validateTree(s: Snapshot, h: H): Tree {
  const tree = resolveTyped<Tree>(s, h, "Tree")
  let prev: string | null = null
  for (const f of tree.files) {
    assertWirePath(f.path)
    if (prev !== null && !(prev < f.path)) fail("E_PATH", "tree files not ascending")
    prev = f.path
    validateFileRef(s, f)
  }
  return tree
}

function computeChanges(before: Tree, after: Tree): { path: Path, before: H | null, after: H | null }[] {
  const bm = new Map(before.files.map((f) => [f.path, f.raw] as const))
  const am = new Map(after.files.map((f) => [f.path, f.raw] as const))
  const paths = [...new Set([...bm.keys(), ...am.keys()])].sort()
  const out: { path: Path, before: H | null, after: H | null }[] = []
  for (const p of paths) {
    const b = bm.get(p) ?? null
    const a = am.get(p) ?? null
    if (b !== a) out.push({ path: p, before: b, after: a })
  }
  return out
}

function validateGate(g: Gate, read: Path[]): void {
  prose(g.criterion)
  if (g.lane === "human") {
    if (g.argv.length !== 0) fail("E_SCHEMA", "human gate argv")
    if (g.timeout_ms !== 0) fail("E_SCHEMA", "human gate timeout")
    return
  }
  if (!Number.isSafeInteger(g.timeout_ms) || g.timeout_ms < 1 || g.timeout_ms > 240000) {
    fail("E_SCHEMA", "gate timeout")
  }
  if (g.argv.length !== 4) fail("E_SCHEMA", "test gate argv")
  if (g.argv[0] !== "node" || g.argv[1] !== "--test" || g.argv[2] !== "--test-reporter=tap") {
    fail("E_SCHEMA", "test gate argv")
  }
  const p = g.argv[3] as string
  assertWirePath(p)
  if (!read.includes(p)) fail("E_SCOPE", "gate path not in read")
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

function outcomePrecedence(outcomes: Outcome[]): Outcome {
  if (outcomes.includes("UNKNOWN")) return "UNKNOWN"
  if (outcomes.includes("SKIPPED")) return "SKIPPED"
  if (outcomes.includes("FAIL")) return "FAIL"
  return "PASS"
}

function consumersOf(s: Snapshot, taskId: Id): Id[] {
  const rev = new Map<string, string[]>()
  for (const t of s.state.tasks) {
    let c: Contract
    try {
      c = taskContract(s, t)
    } catch {
      continue
    }
    for (const dep of c.deps) {
      const arr = rev.get(dep.task) ?? []
      arr.push(t.id)
      rev.set(dep.task, arr)
    }
  }
  const seen = new Set<string>([taskId])
  const queue: string[] = [taskId]
  const out: string[] = []
  while (queue.length > 0) {
    const cur = queue.shift() as string
    for (const nxt of (rev.get(cur) ?? []).sort()) {
      if (!seen.has(nxt)) {
        seen.add(nxt)
        out.push(nxt)
        queue.push(nxt)
      }
    }
  }
  return out.sort()
}

function withAffected(v: Validated, affected: string[]): Validated {
  Object.defineProperty(v, "affected", { value: affected, enumerable: false })
  return v
}

function checkDecisionCommon(dec: Decision, expectedClaim: string, expectedScope: string): void {
  prose(dec.claim)
  if (dec.claim !== expectedClaim) fail("E_CLAIM", "decision claim mismatch")
  if (dec.scope !== expectedScope) fail("E_CLAIM", "decision scope mismatch")
  if (dec.assumptions.length < 1) fail("E_CLAIM", "decision assumptions")
  for (const a of dec.assumptions) prose(a)
  if (dec.facts.length < 1) fail("E_CLAIM", "decision facts")
  if (dec.evidence.length < 1) fail("E_EVIDENCE", "decision evidence")
  unique(dec.evidence)
  if (!deepEq(dec.invalidate_on, ALL_TRIGGERS)) fail("E_CLAIM", "decision triggers")
}

const SEAT: Record<string, string> = {
  maintainer: "owner",
  architect: "astra",
  builder: "ember",
  qa: "particle",
  kernel: "local",
}

function checkPacket(
  s: Snapshot,
  packetH: H,
  ctx: {
    task: Id, role: string, rev: number, target: H, contract: Contract, policy: Policy,
    rights: Permissions, changesExpected: unknown,
  },
): void {
  const pkt = resolveTyped<Record<string, unknown>>(s, packetH, "Packet") as unknown as Record<string, unknown>
  if (pkt["task"] !== ctx.task) fail("E_PIN", "packet task")
  if (pkt["role"] !== ctx.role) fail("E_PIN", "packet role")
  if (pkt["rev"] !== ctx.rev) fail("E_PIN", "packet rev")
  if (pkt["target"] !== ctx.target) fail("E_PIN", "packet target")
  if (!deepEq(pkt["contract"], ctx.contract)) fail("E_PIN", "packet contract")
  if (!deepEq(pkt["policy"], ctx.policy)) fail("E_PIN", "packet policy")
  if (!deepEq(pkt["rights"], ctx.rights)) fail("E_PIN", "packet rights")
  if (!deepEq(pkt["deps"], ctx.contract.deps)) fail("E_PIN", "packet deps")
  if (!deepEq(pkt["changes"], ctx.changesExpected)) fail("E_PIN", "packet changes")
  const expectedInstruction = ctx.role === "builder"
    ? "Implement only modify. Return build evidence."
    : ctx.role === "qa"
      ? "Disprove each criterion independently. Return judge evidence."
      : "Review constraints. Return a contract proposal."
  if (pkt["instruction"] !== expectedInstruction) fail("E_CLAIM", "packet instruction")
  const ids = new Set<string>()
  const checkEntries = (entries: unknown, sorted: boolean): void => {
    if (!Array.isArray(entries)) fail("E_EVIDENCE", "packet entries")
    let prevId: string | null = null
    for (const en of entries) {
      const e = en as Record<string, unknown>
      const id = e["id"] as string
      const digest = e["digest"] as string
      const text = e["text"] as string
      if (typeof id !== "string" || typeof digest !== "string" || typeof text !== "string") fail("E_EVIDENCE", "packet entry")
      if (ids.has(id)) fail("E_EVIDENCE", "packet duplicate entry id")
      ids.add(id)
      if (sha(new TextEncoder().encode(text)) !== digest) fail("E_EVIDENCE", "packet entry digest")
      if (sorted && prevId !== null && !(prevId < id)) fail("E_EVIDENCE", "packet required not sorted")
      prevId = id
    }
  }
  checkEntries(pkt["rules"], false)
  checkEntries(pkt["required"], true)
  checkEntries(pkt["optional"], false)
  const omitted = pkt["omitted"]
  if (!Array.isArray(omitted)) fail("E_EVIDENCE", "packet omitted")
  for (const o of omitted) {
    if (typeof o !== "string" || ids.has(o)) fail("E_EVIDENCE", "packet omitted id")
    ids.add(o)
  }
  const blockers = pkt["blockers"]
  if (!Array.isArray(blockers)) fail("E_EVIDENCE", "packet blockers")
  for (const b of blockers) {
    if (typeof b !== "string" || b.trim().length === 0) fail("E_EVIDENCE", "packet blocker")
  }
}

function dispatchInfo(s: Snapshot, taskId: Id, grantId: Id): { packet: H, contract: H, policy: H, rev: number } | null {
  const events = collectEvents(s)
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i] as Event
    if (e.delta.task !== taskId) continue
    if (e.delta.body.op === "dispatch" && e.delta.body.grant.id === grantId) {
      return { packet: e.delta.body.packet, contract: e.delta.contract as H, policy: e.delta.policy, rev: e.rev }
    }
  }
  return null
}

function checkNonManualAcked(s: Snapshot, task: Task, grant: Grant): void {
  if (grant.transport === "manual") return
  const info = dispatchInfo(s, task.id, grant.id)
  if (!info) fail("E_EVIDENCE", "dispatch not found")
  const key = hash({ contract: info.contract, grant: grant.id, packet: info.packet })
  const mail = s.state.outbox.find((m) => m.key === key)
  if (!mail) fail("E_EVIDENCE", "mail not found")
  if ((mail as { state: string }).state !== "acked") fail("E_STATE", "mail not acked")
}

export function validate(s: Snapshot, e: Event): Validated {
  assertWire("Event", e)
  const d = e.delta
  if (e.rev !== s.state.rev + 1) fail("E_REV", "event rev")
  if (e.prev !== s.state.head) fail("E_PIN", "event prev")
  if (hash({ rev: e.rev, prev: e.prev, delta: d }) !== e.hash) fail("E_DIGEST", "event hash")
  if (s.state.seen.some((x) => x.id === d.id)) fail("E_ID", "duplicate delta id")
  if (d.expected_rev !== s.state.rev) fail("E_REV", "expected_rev")
  if (SEAT[d.actor] !== d.principal) fail("E_AUTH", "principal seat")
  const policy = resolveTyped<Policy>(s, d.policy, "Policy")
  const body = d.body

  const issuerOk = (allowed: string[]): void => {
    if (!allowed.includes(d.actor)) fail("E_AUTH", "wrong role for op")
  }

  const currentPins = (task: Task): Contract => {
    const c = taskContract(s, task)
    if (d.contract !== task.contract) fail("E_PIN", "delta contract pin")
    if (d.policy !== c.policy) fail("E_PIN", "delta policy pin")
    if (c.policy !== d.policy) fail("E_PIN", "policy pin")
    return c
  }

  switch (body.op) {
    case "archive": {
      issuerOk(["maintainer"])
      if (d.task !== "archive") fail("E_STATE", "archive task")
      if (d.contract !== null || d.grant !== null) fail("E_AUTH", "archive pins")
      // files sorted by (path, raw) unique
      let prevKey: string | null = null
      for (const f of body.files) {
        assertWirePath(f.path)
        const k = f.path + "\u0000" + f.raw
        if (prevKey !== null && !(prevKey < k)) fail("E_PATH", "archive files order")
        prevKey = k
        validateFileRef(s, f)
      }
      if (body.files.length < 1) fail("E_EVIDENCE", "archive files")
      const batchIds = new Set(body.items.map((i) => i.id))
      const existingIds = new Set(s.state.items.map((i) => i.id))
      let prevItem: string | null = null
      for (const it of body.items) {
        if (existingIds.has(it.id)) fail("E_ID", "reused item id")
        if (prevItem !== null && !(prevItem < it.id)) fail("E_SCHEMA", "items order")
        prevItem = it.id
        sortedUnique(it.tags)
        sortedUnique(it.links)
        if (new Set(it.roles).size !== it.roles.length) fail("E_SCHEMA", "item roles")
        validateSpan(s, it.span, body.files)
        for (const link of it.links) {
          if (!existingIds.has(link) && !batchIds.has(link)) fail("E_EVIDENCE", "item link unknown")
        }
        void batchIds
      }
      const allowedCaseFiles = [...body.files, ...s.state.files]
      for (const c of body.cases) {
        prose(c.revision)
        sortedUnique(c.pending)
        validateSpan(s, c.source, allowedCaseFiles)
      }
      return { event: e, contract: null, grant: null }
    }
    case "plan": {
      issuerOk(["architect"])
      if (d.grant !== null) fail("E_AUTH", "plan grant")
      const contract = body.contract
      if (d.contract !== hash(contract)) fail("E_PIN", "plan contract hash")
      if (contract.task !== d.task) fail("E_PIN", "contract task")
      if (d.policy !== contract.policy) fail("E_PIN", "plan policy")
      prose(contract.request)
      prose(contract.rollback)
      assertPathList(contract.read)
      assertPathList(contract.modify)
      assertPathList(contract.protect)
      assertPathList(policy.deny)
      sortedUnique(contract.must)
      sortedUnique(contract.terms)
      sortedUnique(policy.rules)
      if (contract.read.length < 1 || contract.modify.length < 1) fail("E_SCOPE", "contract scope empty")
      if (contract.must.length < 1) fail("E_SCHEMA", "contract must empty")
      for (const m of contract.modify) {
        if (!contract.read.includes(m)) fail("E_SCOPE", "modify not subset of read")
        if (contract.protect.includes(m)) fail("E_SCOPE", "modify protected")
        if (policy.deny.includes(m)) fail("E_SCOPE", "modify denied")
      }
      const existingTask = s.state.tasks.find((t) => t.id === d.task)
      let affected: string[] = []
      if (!existingTask) {
        if (contract.version !== 1 || contract.previous !== null) fail("E_PIN", "initial version")
      } else {
        if (!["ready", "fix", "blocked", "stale", "accepted"].includes(existingTask.status)) {
          fail("E_STATE", "plan replacement status")
        }
        const oldContract = resolveTyped<Contract>(s, existingTask.contract, "Contract")
        if (contract.version !== oldContract.version + 1) fail("E_PIN", "replacement version")
        if (contract.previous !== existingTask.contract) fail("E_PIN", "replacement previous")
        affected = consumersOf(s, d.task)
      }
      const baseTree = validateTree(s, contract.base)
      // gates
      const basePaths = new Set(baseTree.files.map((f) => f.path))
      const allIds = new Set<string>()
      for (const g of [...policy.gates, ...contract.gates]) {
        if (allIds.has(g.id)) fail("E_SCHEMA", "duplicate gate id")
        allIds.add(g.id)
        validateGate(g, contract.read)
        const gp = g.lane === "test" ? (g.argv[3] as string) : null
        if (gp !== null && basePaths.has(gp) && contract.modify.includes(gp)) {
          fail("E_SCOPE", "original test in modify")
        }
      }
      for (const g of policy.gates) {
        if (g.lane === "test") {
          const gp = g.argv[3] as string
          if (contract.modify.includes(gp)) fail("E_SCOPE", "policy test in modify")
          if (!basePaths.has(gp)) fail("E_EVIDENCE", "policy test missing from base")
        }
      }
      if (contract.modify.includes("package-lock.json") && basePaths.has("package-lock.json")) {
        fail("E_SCOPE", "lockfile in modify")
      }
      const testGates = [...policy.gates, ...contract.gates].filter((g) => g.lane === "test")
      if (testGates.length < 1) fail("E_SCHEMA", "no test gate")
      if (!allIds.has("qa.disprove")) fail("E_SCHEMA", "missing qa.disprove")
      if (!testGates.some((g) => g.id !== "qa.disprove")) fail("E_SCHEMA", "no local test gate")
      if (!policy.gates.some((g) => g.lane === "test")) fail("E_SCHEMA", "no protected global test")
      if (contract.release === "default") {
        const hasHuman = [...policy.gates, ...contract.gates].some((g) => g.lane === "human")
        if (!hasHuman) fail("E_EVIDENCE", "default release needs human gate")
      }
      // must / rules resolve
      const itemById = new Map(s.state.items.map((i) => [i.id, i] as const))
      for (const mid of contract.must) {
        const it = itemById.get(mid)
        if (!it) fail("E_EVIDENCE", "must item unknown")
        for (const link of (it as { links: string[] }).links) {
          if (!itemById.has(link)) fail("E_EVIDENCE", "must link unknown")
        }
      }
      for (const rid of policy.rules) {
        const it = itemById.get(rid)
        if (!it) fail("E_EVIDENCE", "rule item unknown")
        if ((it as { kind: string }).kind !== "rule") fail("E_EVIDENCE", "rule kind")
      }
      // deps: sorted, no self, cycle + accepted/current
      let prevDep: string | null = null
      for (const dep of contract.deps) {
        if (dep.task === d.task) fail("E_DEP", "self dependency")
        if (prevDep !== null && !(prevDep < dep.task)) fail("E_DEP", "deps order")
        prevDep = dep.task
      }
      const visitGraph = (tid: Id, stack: Set<string>): void => {
        if (stack.has(tid)) fail("E_DEP", "dependency cycle")
        const tt = s.state.tasks.find((x) => x.id === tid)
        if (!tt) fail("E_DEP", "dependency task unknown")
        const cc = taskContract(s, tt as Task)
        stack.add(tid)
        for (const sub of cc.deps) visitGraph(sub.task, stack)
        stack.delete(tid)
      }
      {
        const stack = new Set<string>([d.task])
        for (const dep of contract.deps) visitGraph(dep.task, stack)
      }
      const checkDepCurrent = (depTask: Id, depContract: H, depTarget: H, depVerdict: H): void => {
        const tt = s.state.tasks.find((x) => x.id === depTask)
        if (!tt) fail("E_DEP", "dependency task unknown")
        if (tt.status !== "accepted") fail("E_DEP", "dependency not accepted")
        if (tt.contract !== depContract || tt.target !== depTarget || tt.verdict !== depVerdict) {
          fail("E_DEP", "dependency pin stale")
        }
        if (depVerdict === null) fail("E_DEP", "dependency verdict")
        const ve = resolveEventByHash(s, depVerdict)
        if (ve.delta.body.op !== "judge" || ve.delta.body.verdict !== "PASS") fail("E_DEP", "dependency verdict not pass")
        void depContract
      }
      for (const dep of contract.deps) {
        checkDepCurrent(dep.task, dep.contract, dep.target, dep.verdict)
        const dc = taskContract(s, findTask(s, dep.task))
        for (const sub of dc.deps) checkDepCurrent(sub.task, sub.contract, sub.target, sub.verdict)
      }
      // decision
      const dec = body.decision
      checkDecisionCommon(dec, "Approve contract.", contract.release)
      if (dec.outcome !== "PASS") fail("E_CLAIM", "plan outcome")
      if (dec.evidence.length !== 1) fail("E_EVIDENCE", "plan evidence")
      const approvalH = dec.evidence[0] as H
      const approval = resolveJson(s, approvalH)
      if (!deepEq(Object.keys(approval).sort(), ["approved", "base", "contract", "policy"])) fail("E_EVIDENCE", "approval shape")
      if (approval["approved"] !== true) fail("E_EVIDENCE", "approval flag")
      if (approval["contract"] !== hash(contract)) fail("E_EVIDENCE", "approval contract")
      if (approval["policy"] !== contract.policy) fail("E_EVIDENCE", "approval policy")
      if (approval["base"] !== contract.base) fail("E_EVIDENCE", "approval base")
      const allowedFacts = [...s.state.files, ...baseTree.files]
      for (const f of dec.facts) validateSpan(s, f, allowedFacts)
      const mustSpans = contract.must.map((mid) => (itemById.get(mid) as { span: unknown }).span)
      const hasSourceSpan = dec.facts.some((f) =>
        mustSpans.some((sp) => deepEq(sp, f)) || contract.read.includes(f.file.path))
      if (!hasSourceSpan) fail("E_EVIDENCE", "plan source span")
      return withAffected({ event: e, contract, grant: null }, affected)
    }
    case "dispatch": {
      issuerOk(["maintainer"])
      const task = findTask(s, d.task)
      const contract = currentPins(task)
      const grant = body.grant
      if (d.grant !== grant.id) fail("E_AUTH", "dispatch grant id")
      if (task.active !== null) fail("E_STATE", "grant already active")
      if (grant.role === "builder") {
        if (!(task.status === "ready" || task.status === "fix")) fail("E_STATE", "builder dispatch status")
      } else if (grant.role === "qa") {
        if (task.status !== "review") fail("E_STATE", "qa dispatch status")
      } else {
        if (!(task.status === "ready" || task.status === "blocked" || task.status === "stale")) {
          fail("E_STATE", "architect dispatch status")
        }
      }
      if (SEAT[grant.role] !== grant.principal) fail("E_AUTH", "grant principal seat")
      if (grant.contract !== task.contract) fail("E_PIN", "grant contract")
      if (grant.target !== task.target) fail("E_PIN", "grant target")
      if (grant.budget < 4096 || grant.budget > 1048576) fail("E_BUDGET", "grant budget")
      if (grant.calls !== 1 || grant.spend_micros !== 0) fail("E_BUDGET", "grant calls/spend")
      // fresh grant id across history
      for (const ev of collectEvents(s)) {
        if (ev.delta.body.op === "dispatch" && ev.delta.body.grant.id === grant.id) fail("E_ID", "grant reuse")
      }
      assertPathList(grant.permissions.read)
      assertPathList(grant.permissions.write)
      sortedUnique(grant.permissions.items)
      sortedUnique(grant.permissions.expand)
      for (const p of grant.permissions.read) {
        if (!contract.read.includes(p)) fail("E_SCOPE", "grant read outside contract")
      }
      if (grant.role === "builder") {
        if (!deepEq(grant.permissions.write, contract.modify)) fail("E_SCOPE", "builder write must equal modify")
      } else if (grant.permissions.write.length !== 0) {
        fail("E_SCOPE", "non-builder write")
      }
      for (const iid of grant.permissions.items) {
        if (!s.state.items.some((i) => i.id === iid)) fail("E_EVIDENCE", "grant item unknown")
      }
      if (grant.permissions.expand.length !== 0) fail("E_SCOPE", "dispatch expand not empty")
      if (grant.permissions.reason !== null) fail("E_SCOPE", "dispatch reason")
      let changesExpected: unknown = []
      if (grant.role === "qa") {
        const be = resolveEventByHash(s, task.build as H)
        if (be.delta.body.op !== "build") fail("E_EVIDENCE", "build event")
        changesExpected = be.delta.body.changes
      } else if (grant.role === "architect") {
        const targetTree = validateTree(s, task.target)
        changesExpected = computeChanges(baseTreeOf(s, contract), targetTree)
      }
      checkPacket(s, body.packet, {
        task: d.task, role: grant.role, rev: d.expected_rev, target: grant.target,
        contract, policy, rights: grant.permissions, changesExpected,
      })
      return { event: e, contract, grant }
    }
    case "expand": {
      issuerOk(["maintainer"])
      const task = findTask(s, d.task)
      activateCheck(task, d)
      const contract = currentPins(task)
      const active = task.active as Grant
      if (body.grant !== active.id) fail("E_AUTH", "expand grant")
      if (task.pause !== null) fail("E_STATE", "expand while paused")
      if (!deepEq(body.permissions.read, active.permissions.read)) fail("E_SCOPE", "expand read")
      if (!deepEq(body.permissions.write, active.permissions.write)) fail("E_SCOPE", "expand write")
      if (!deepEq(body.permissions.items, active.permissions.items)) fail("E_SCOPE", "expand items")
      const prevExpand = new Set(active.permissions.expand)
      const newExpand = body.permissions.expand
      sortedUnique(newExpand)
      for (const prev of prevExpand) {
        if (!newExpand.includes(prev)) fail("E_SCOPE", "expand not superset")
      }
      if (newExpand.length <= prevExpand.size) fail("E_SCOPE", "expand not strict")
      for (const nid of newExpand) {
        if (!active.permissions.items.includes(nid)) fail("E_SCOPE", "expand item not authorized")
      }
      prose(body.permissions.reason)
      let changesExpected: unknown = []
      if (active.role === "qa") {
        const be = resolveEventByHash(s, task.build as H)
        if (be.delta.body.op !== "build") fail("E_EVIDENCE", "build event")
        changesExpected = be.delta.body.changes
      } else if (active.role === "architect") {
        changesExpected = computeChanges(baseTreeOf(s, contract), validateTree(s, task.target))
      }
      checkPacket(s, body.packet, {
        task: d.task, role: active.role, rev: d.expected_rev, target: active.target,
        contract, policy, rights: body.permissions, changesExpected,
      })
      return { event: e, contract, grant: active }
    }
    case "run": {
      issuerOk(["kernel"])
      const task = findTask(s, d.task)
      activateCheck(task, d)
      const contract = currentPins(task)
      if (task.status !== "building" && task.status !== "checking") fail("E_STATE", "run status")
      if (task.pause !== null) fail("E_STATE", "run while paused")
      const active = task.active as Grant
      const run = body.run
      if (run.grant !== active.id) fail("E_AUTH", "run grant")
      const gates = combinedGates(policy, contract)
      const gate = gates.get(run.gate)
      if (!gate) fail("E_EVIDENCE", "run gate unknown")
      if ((gate as Gate).lane !== "test") fail("E_STATE", "run human gate")
      if (active.role === "builder" && run.gate === "qa.disprove") fail("E_SCOPE", "builder qa gate")
      if (hash(gate) !== run.command) fail("E_EVIDENCE", "run command")
      // duplicate final run per gate/candidate/grant
      for (const rh of task.runs) {
        const prev = resolveTyped<Record<string, unknown>>(s, rh, "Run") as unknown as Record<string, unknown>
        // Run objects stored by append canonical; resolveTyped works if present, else stored via event chain fallback
        if (prev["grant"] === run.grant && prev["gate"] === run.gate && prev["target"] === run.target) {
          fail("E_STATE", "duplicate run")
        }
      }
      const targetTree = validateTree(s, run.target)
      const stdout = resolveBytes(s, run.stdout)
      resolveBytes(s, run.stderr)
      const envObj = resolveJson(s, run.env)
      checkEnv(envObj)
      const receiptH = envObj["git_receipt"] as H
      const receipt = resolveJson(s, receiptH)
      const receiptPaths = checkReceipt(receipt)
      const derived = classifyRun(run.exit, run.timed_out, stdout)
      if (derived !== run.outcome) fail("E_EVIDENCE", "run outcome classification")
      const currentTree = validateTree(s, task.target)
      if (active.role === "qa") {
        if (run.target !== task.target) fail("E_PIN", "qa run target")
        if (receipt["clean"] !== true) fail("E_EVIDENCE", "qa receipt clean")
        const be = resolveEventByHash(s, task.build as H)
        if (be.delta.body.op !== "build") fail("E_EVIDENCE", "build event")
        const expectedPaths = be.delta.body.changes.map((c) => c.path)
        if (!deepEq(receiptPaths, expectedPaths)) fail("E_EVIDENCE", "qa receipt paths")
        if (receipt["head"] !== targetTree.git) fail("E_EVIDENCE", "qa receipt head")
        const baseGit = builderDispatchBaseGit(s, task)
        if (receipt["base"] !== baseGit) fail("E_EVIDENCE", "qa receipt base")
      } else {
        const diffPaths = computeChanges(currentTree, targetTree).map((c) => c.path)
        const normal = receipt["clean"] === true && receipt["head"] === targetTree.git &&
          receipt["base"] === currentTree.git && deepEq(receiptPaths, diffPaths)
        const red = receipt["clean"] === false && receipt["head"] === currentTree.git &&
          receipt["base"] === currentTree.git && deepEq(receiptPaths, diffPaths) &&
          run.outcome === "FAIL" && run.exit === 1
        if (!normal && !red) fail("E_EVIDENCE", "builder receipt")
      }
      return { event: e, contract, grant: active }
    }
    case "build": {
      issuerOk(["builder"])
      const task = findTask(s, d.task)
      activateCheck(task, d)
      const contract = currentPins(task)
      if (task.status !== "building") fail("E_STATE", "build status")
      if (task.pause !== null) fail("E_STATE", "build while paused")
      const active = task.active as Grant
      if (active.role !== "builder") fail("E_AUTH", "build role")
      checkNonManualAcked(s, task, active)
      const beforeTree = validateTree(s, task.target)
      const candTree = validateTree(s, body.target)
      const computed = computeChanges(beforeTree, candTree)
      if (!deepEq(body.changes, computed)) fail("E_SCOPE", "changes mismatch")
      if (computed.length < 1) fail("E_STATE", "empty build")
      for (const ch of computed) {
        if (!contract.modify.includes(ch.path)) fail("E_SCOPE", "change outside modify")
        if (!active.permissions.write.includes(ch.path)) fail("E_SCOPE", "change outside write")
        if (contract.protect.includes(ch.path) || policy.deny.includes(ch.path)) fail("E_SCOPE", "change protected")
      }
      const dec = body.decision
      checkDecisionCommon(dec, "Submit implementation.", contract.release)
      if (dec.outcome !== "PASS") fail("E_CLAIM", "build outcome")
      const gates = combinedGates(policy, contract)
      const evidenceExpected = expectedRunEvidence(s, task, active.id, body.target, gates, false)
      if (!deepEq(dec.evidence, evidenceExpected)) fail("E_EVIDENCE", "build evidence")
      for (const rh of evidenceExpected) {
        const r = resolveRunHash(s, task, rh)
        if (r.outcome !== "PASS") fail("E_EVIDENCE", "build run not pass")
      }
      if (!hasRedProof(s, task, active, contract, beforeTree, candTree)) fail("E_EVIDENCE", "build red proof")
      const allowedFacts = [...s.state.files, ...candTree.files, ...beforeTree.files]
      for (const f of dec.facts) validateSpan(s, f, allowedFacts)
      return { event: e, contract, grant: active }
    }
    case "judge": {
      issuerOk(["qa"])
      const task = findTask(s, d.task)
      activateCheck(task, d)
      const contract = currentPins(task)
      if (task.status !== "checking") fail("E_STATE", "judge status")
      if (task.pause !== null) fail("E_STATE", "judge while paused")
      if (task.build === null) fail("E_STATE", "judge without build")
      const active = task.active as Grant
      if (active.role !== "qa") fail("E_AUTH", "judge role")
      const be = resolveEventByHash(s, task.build)
      if (be.delta.body.op !== "build") fail("E_EVIDENCE", "build event")
      if (active.id === be.delta.grant) fail("E_AUTH", "judge same grant as builder")
      checkNonManualAcked(s, task, active)
      const dec = body.decision
      checkDecisionCommon(dec, body.verdict, contract.release)
      const gates = combinedGates(policy, contract)
      const evidenceExpected = expectedRunEvidence(s, task, active.id, task.target, gates, true)
      if (!deepEq(dec.evidence, evidenceExpected)) fail("E_EVIDENCE", "judge evidence")
      const runs = evidenceExpected.map((rh) => resolveRunHash(s, task, rh))
      const derived = outcomePrecedence(runs.map((r) => r.outcome))
      if (dec.outcome !== derived) fail("E_CLAIM", "judge outcome")
      const allPass = runs.every((r) => r.outcome === "PASS")
      if (body.verdict === "PASS") {
        if (!allPass) fail("E_CLAIM", "judge pass with failures")
      } else if (body.verdict === "FAIL_BUILDER_FIX") {
        const hasUnknownSkipped = runs.some((r) => r.outcome === "UNKNOWN" || r.outcome === "SKIPPED")
        const scopeConflict = hasScopeConflict(s, task, contract, dec, runs, gates)
        const inside = runs.some((r, idx) => {
          if (r.outcome !== "PASS" && r.outcome !== "FAIL") return false
          if (r.outcome !== "FAIL") return false
          const g = gates.get(r.gate) as Gate
          const gp = g.argv[3] as string
          if (contract.modify.includes(gp)) return true
          if (r.gate === "qa.disprove" && dec.facts.some((f) => contract.modify.includes(f.file.path))) return true
          void idx
          return false
        })
        if (hasUnknownSkipped || scopeConflict || task.fixes >= 2 || !inside) fail("E_CLAIM", "builder fix conditions")
      } else {
        const hasUnknownSkipped = runs.some((r) => r.outcome === "UNKNOWN" || r.outcome === "SKIPPED")
        const scopeConflict = hasScopeConflict(s, task, contract, dec, runs, gates)
        if (!(hasUnknownSkipped || task.fixes >= 2 || scopeConflict)) fail("E_CLAIM", "escalation conditions")
      }
      const targetTree = validateTree(s, task.target)
      const allowedFacts = [...s.state.files, ...targetTree.files]
      for (const f of dec.facts) validateSpan(s, f, allowedFacts)
      return { event: e, contract, grant: active }
    }
    case "pause": {
      issuerOk(["kernel", "maintainer"])
      const task = findTask(s, d.task)
      const contract = currentPins(task)
      if (!task.active) fail("E_STATE", "pause without grant")
      const active = task.active
      if (d.grant !== active.id) fail("E_AUTH", "pause grant")
      if (body.reason !== "cancel" && task.pause !== null) fail("E_STATE", "already paused")
      if (body.retry_at !== null && (body.retry_at as number) < 1) fail("E_SCHEMA", "retry_at")
      const cp = resolveJson(s, body.checkpoint)
      checkCheckpoint(cp, task, body.reason, body.retry_at)
      return { event: e, contract, grant: active }
    }
    case "resume": {
      issuerOk(["maintainer"])
      const task = findTask(s, d.task)
      const contract = currentPins(task)
      if (!task.active) fail("E_STATE", "resume without grant")
      const active = task.active
      if (d.grant !== active.id) fail("E_AUTH", "resume grant")
      if (task.pause === null) fail("E_STATE", "resume not paused")
      if (body.checkpoint !== task.pause) fail("E_PIN", "resume checkpoint")
      const cp = resolveJson(s, body.checkpoint)
      const reason = cp["reason"] as string
      const retryAt = (cp["retry_at"] as number | null) ?? null
      checkCheckpoint(cp, task, reason as never, retryAt)
      // unknown delivery must be reconciled first
      const info = dispatchInfo(s, task.id, active.id)
      if (info) {
        const key = hash({ contract: info.contract, grant: active.id, packet: info.packet })
        const mail = s.state.outbox.find((m) => m.key === key)
        if (mail && mail.state === "unknown") fail("E_STATE", "unknown delivery pending")
      }
      return { event: e, contract, grant: active }
    }
    case "invalidate": {
      issuerOk(["kernel", "maintainer"])
      const task = findTask(s, d.task)
      const contract = currentPins(task)
      if (d.grant !== null) fail("E_AUTH", "invalidate grant")
      const proof = resolveJson(s, body.proof)
      if (!deepEq(Object.keys(proof).sort(), ["current", "old", "trigger"])) fail("E_EVIDENCE", "proof shape")
      if (proof["trigger"] !== body.trigger) fail("E_PIN", "proof trigger")
      const old = proof["old"]
      const current = proof["current"]
      if (typeof old !== "string" || !H_RE.test(old)) fail("E_PIN", "proof old")
      if (!(current === null || (typeof current === "string" && H_RE.test(current)))) fail("E_PIN", "proof current")
      if (current === old) fail("E_PIN", "proof unchanged")
      const bound = new Set<string>()
      const addBound = (x: unknown): void => { if (typeof x === "string") bound.add(x) }
      addBound(task.contract); addBound(task.target); addBound(task.packet); addBound(task.build)
      addBound(task.verdict); addBound(task.release); addBound(task.pause); addBound(d.policy)
      addBound(contract.base); addBound(contract.policy)
      for (const r of task.runs) addBound(r)
      for (const dep of contract.deps) { addBound(dep.contract); addBound(dep.target); addBound(dep.verdict) }
      if (!bound.has(old as string)) fail("E_PIN", "proof old not bound")
      const affected = [d.task, ...consumersOf(s, d.task)]
      return withAffected({ event: e, contract, grant: null }, affected)
    }
    case "release": {
      issuerOk(["maintainer"])
      const task = findTask(s, d.task)
      const contract = currentPins(task)
      if (d.grant !== null) fail("E_AUTH", "release grant")
      if (task.status !== "accepted") fail("E_STATE", "release status")
      if (task.verdict === null) fail("E_EVIDENCE", "release verdict")
      const je = resolveEventByHash(s, task.verdict)
      if (je.delta.body.op !== "judge" || je.delta.body.verdict !== "PASS") fail("E_EVIDENCE", "release judge pass")
      const dec = body.decision
      const expectedClaim = body.verdict === "allow" ? "Allow release." : "Hold release."
      checkDecisionCommon(dec, expectedClaim, contract.release)
      const gates = combinedGates(policy, contract)
      const human = [...gates.values()].filter((g) => g.lane === "human").sort((a, b) => (a.id < b.id ? -1 : 1))
      const expectedLen = 1 + human.length
      if (dec.evidence.length !== expectedLen) fail("E_EVIDENCE", "release evidence length")
      if (dec.evidence[0] !== task.verdict) fail("E_EVIDENCE", "release evidence judge")
      const outcomes: Outcome[] = []
      for (let i = 0; i < human.length; i++) {
        const hh = dec.evidence[i + 1] as H
        const ho = resolveJson(s, hh)
        if (!deepEq(Object.keys(ho).sort(), ["contract", "gate", "outcome", "proof", "target"])) fail("E_EVIDENCE", "human shape")
        if (ho["gate"] !== (human[i] as Gate).id) fail("E_EVIDENCE", "human gate order")
        if (ho["contract"] !== task.contract) fail("E_EVIDENCE", "human contract")
        if (ho["target"] !== task.target) fail("E_EVIDENCE", "human target")
        const oc = ho["outcome"]
        if (oc !== "PASS" && oc !== "FAIL" && oc !== "UNKNOWN" && oc !== "SKIPPED" && oc !== "NEEDS_MAINTAINER") {
          fail("E_EVIDENCE", "human outcome")
        }
        const proof = ho["proof"]
        if (oc === "NEEDS_MAINTAINER") {
          if (proof !== null) fail("E_EVIDENCE", "human proof for needs")
        } else {
          if (typeof proof !== "string" || !H_RE.test(proof)) fail("E_EVIDENCE", "human proof")
          resolveAnyJson(s, proof)
        }
        outcomes.push(oc as Outcome)
        void hh
      }
      let derived: Outcome
      if (outcomes.includes("NEEDS_MAINTAINER")) derived = "NEEDS_MAINTAINER"
      else if (outcomes.includes("UNKNOWN")) derived = "UNKNOWN"
      else if (outcomes.includes("SKIPPED")) derived = "SKIPPED"
      else if (outcomes.includes("FAIL")) derived = "FAIL"
      else derived = "PASS"
      if (body.verdict === "allow") {
        if (derived !== "PASS" || dec.outcome !== "PASS") fail("E_EVIDENCE", "release allow evidence")
      } else {
        if (dec.outcome !== derived) fail("E_CLAIM", "release hold outcome")
      }
      const targetTree = validateTree(s, task.target)
      const allowedFacts = [...s.state.files, ...targetTree.files]
      for (const f of dec.facts) validateSpan(s, f, allowedFacts)
      return { event: e, contract, grant: null }
    }
    case "delivery": {
      issuerOk(["kernel"])
      const mail = s.state.outbox.find((m) => m.key === body.key)
      if (!mail) fail("E_STATE", "delivery unknown key")
      const allowedT: Record<string, string[]> = {
        pending: ["sent", "cancelled"],
        sent: ["acked", "unknown", "cancelled"],
        unknown: ["acked", "cancelled"],
        acked: [],
        cancelled: [],
      }
      if (!((allowedT[mail.state] ?? []).includes(body.state))) fail("E_STATE", "delivery transition")
      const receipt = resolveAnyJson(s, body.receipt)
      if (receipt === null || typeof receipt !== "object" || Array.isArray(receipt)) fail("E_EVIDENCE", "delivery receipt")
      if ((receipt as Record<string, unknown>)["key"] !== body.key) fail("E_EVIDENCE", "delivery receipt key")
      // bind to original dispatch
      let found: { deltaTask: string, contract: H | null, policy: H, grantId: string } | null = null
      for (const ev of collectEvents(s)) {
        if (ev.delta.body.op !== "dispatch") continue
        const key = hash({ contract: ev.delta.contract, grant: ev.delta.body.grant.id, packet: ev.delta.body.packet })
        if (key === body.key) found = { deltaTask: ev.delta.task, contract: ev.delta.contract, policy: ev.delta.policy, grantId: ev.delta.body.grant.id }
      }
      if (!found) fail("E_EVIDENCE", "delivery dispatch not found")
      const f = found as { deltaTask: string, contract: H | null, policy: H, grantId: string }
      if (d.task !== f.deltaTask) fail("E_PIN", "delivery task")
      if (d.contract !== f.contract) fail("E_PIN", "delivery contract")
      if (d.policy !== f.policy) fail("E_PIN", "delivery policy")
      if (d.grant !== null && d.grant !== f.grantId) fail("E_AUTH", "delivery grant")
      return { event: e, contract: null, grant: null }
    }
    case "measure": {
      issuerOk(["kernel"])
      const task = findTask(s, d.task)
      const contract = currentPins(task)
      if (d.grant !== null) fail("E_AUTH", "measure grant")
      const sample = resolveAnyJson(s, body.sample)
      if (sample === null || typeof sample !== "object" || Array.isArray(sample)) fail("E_EVIDENCE", "sample shape")
      if (s.state.samples.includes(body.sample)) fail("E_ID", "duplicate sample")
      return { event: e, contract, grant: null }
    }
    default:
      return fail("E_UNSUPPORTED", "unknown operation")
  }
}

function activateCheck(task: Task, d: Event["delta"]): void {
  if (!task.active) fail("E_STATE", "no active grant")
  if (d.grant !== (task.active as Grant).id) fail("E_AUTH", "delta grant mismatch")
}

function baseTreeOf(s: Snapshot, contract: Contract): Tree {
  return validateTree(s, contract.base)
}

function combinedGates(policy: Policy, contract: Contract): Map<string, Gate> {
  const m = new Map<string, Gate>()
  for (const g of [...policy.gates, ...contract.gates]) m.set(g.id, g)
  return m
}

function checkEnv(env: Record<string, unknown>): void {
  if (!deepEq(Object.keys(env).sort(), ["arch", "git_receipt", "lock", "node", "os", "runner"])) fail("E_EVIDENCE", "env shape")
  for (const k of ["node", "os", "arch"]) {
    if (typeof env[k] !== "string" || (env[k] as string).length < 1) fail("E_EVIDENCE", "env field")
  }
  const lock = env["lock"]
  if (!(lock === null || (typeof lock === "string" && H_RE.test(lock)))) fail("E_EVIDENCE", "env lock")
  for (const k of ["runner", "git_receipt"]) {
    if (typeof env[k] !== "string" || !H_RE.test(env[k] as string)) fail("E_EVIDENCE", "env digest")
  }
}

function checkReceipt(receipt: Record<string, unknown>): string[] {
  if (!deepEq(Object.keys(receipt).sort(), ["base", "clean", "head", "paths"])) fail("E_EVIDENCE", "receipt shape")
  for (const k of ["base", "head"]) {
    if (typeof receipt[k] !== "string" || !GIT_RE.test(receipt[k] as string)) fail("E_EVIDENCE", "receipt git")
  }
  if (typeof receipt["clean"] !== "boolean") fail("E_EVIDENCE", "receipt clean")
  const paths = receipt["paths"]
  if (!Array.isArray(paths)) fail("E_EVIDENCE", "receipt paths")
  assertPathList(paths as string[])
  return paths as string[]
}

function checkCheckpoint(cp: Record<string, unknown>, task: Task, reason: string, retryAt: number | null): void {
  if (!deepEq(Object.keys(cp).sort(), ["contract", "grant", "packet", "reason", "retry_at", "runs", "target"])) {
    fail("E_PIN", "checkpoint shape")
  }
  if (cp["contract"] !== task.contract) fail("E_PIN", "checkpoint contract")
  if (cp["target"] !== task.target) fail("E_PIN", "checkpoint target")
  if (cp["packet"] !== task.packet) fail("E_PIN", "checkpoint packet")
  if (cp["grant"] !== (task.active as Grant).id) fail("E_PIN", "checkpoint grant")
  if (!deepEq(cp["runs"], task.runs)) fail("E_PIN", "checkpoint runs")
  if (cp["reason"] !== reason) fail("E_PIN", "checkpoint reason")
  if (!deepEq(cp["retry_at"] ?? null, retryAt)) fail("E_PIN", "checkpoint retry")
}

function resolveRunHash(
  s: Snapshot,
  task: Task,
  rh: H,
): { grant: string, gate: string, target: H, exit: number | null, timed_out: boolean, outcome: Outcome } {
  // Runs are stored as objects by append; fall back to event chain bodies
  try {
    const obj = resolveTyped<Record<string, unknown>>(s, rh, "Run") as unknown as Record<string, unknown>
    return {
      grant: obj["grant"] as string,
      gate: obj["gate"] as string,
      target: obj["target"] as H,
      exit: obj["exit"] as number | null,
      timed_out: obj["timed_out"] as boolean,
      outcome: obj["outcome"] as Outcome,
    }
  } catch (err) {
    if (!(err instanceof DwError)) throw err
    for (const ev of collectEvents(s)) {
      if (ev.delta.task !== task.id) continue
      if (ev.delta.body.op === "run" && hash(ev.delta.body.run) === rh) {
        const r = ev.delta.body.run
        return { grant: r.grant, gate: r.gate, target: r.target, exit: r.exit, timed_out: r.timed_out, outcome: r.outcome }
      }
    }
    throw err
  }
}

function expectedRunEvidence(
  s: Snapshot,
  task: Task,
  grantId: string,
  target: H,
  gates: Map<string, Gate>,
  includeQa: boolean,
): H[] {
  const wanted = [...gates.values()]
    .filter((g) => g.lane === "test")
    .filter((g) => includeQa || g.id !== "qa.disprove")
    .map((g) => g.id)
    .sort()
  const byGate = new Map<string, H>()
  for (const rh of task.runs) {
    const r = resolveRunHash(s, task, rh)
    if (r.grant !== grantId) continue
    if (r.target !== target) continue
    if (byGate.has(r.gate)) fail("E_STATE", "duplicate final run")
    byGate.set(r.gate, rh)
  }
  const out: H[] = []
  for (const gid of wanted) {
    const rh = byGate.get(gid)
    if (!rh) fail("E_EVIDENCE", "missing run for gate " + gid)
    out.push(rh)
  }
  // No extra final runs for unwated gates
  for (const gid of byGate.keys()) {
    if (!wanted.includes(gid)) fail("E_EVIDENCE", "unexpected final run gate")
  }
  return out
}

function hasScopeConflict(
  s: Snapshot,
  task: Task,
  contract: Contract,
  dec: Decision,
  runs: { gate: string, outcome: Outcome }[],
  gates: Map<string, Gate>,
): boolean {
  void s; void task
  const qaFail = runs.some((r) => r.gate === "qa.disprove" && r.outcome === "FAIL")
  if (!qaFail) return false
  void gates
  return dec.facts.some((f) => !contract.modify.includes(f.file.path) || contract.protect.includes(f.file.path))
}

function hasRedProof(
  s: Snapshot,
  task: Task,
  active: Grant,
  contract: Contract,
  beforeTree: Tree,
  candTree: Tree,
): boolean {
  // (a) current-grant red run on test-addition tree
  for (const rh of task.runs) {
    const r = resolveRunHash(s, task, rh)
    if (r.grant !== active.id) continue
    if (r.outcome !== "FAIL" || r.exit !== 1 || r.timed_out) continue
    const gate = contract.gates.find((g) => g.id === r.gate)
    if (!gate || gate.lane !== "test") continue
    let redTree: Tree
    try {
      redTree = validateTree(s, r.target)
    } catch {
      continue
    }
    const diff = computeChanges(beforeTree, redTree)
    if (diff.length < 1) continue
    const gp = gate.argv[3] as string
    if (!diff.every((c) => c.path === gp && contract.modify.includes(c.path))) continue
    const candFile = candTree.files.find((f) => f.path === gp)
    const redFile = redTree.files.find((f) => f.path === gp)
    if (candFile && redFile && candFile.raw === redFile.raw) return true
    if (!candFile && !redFile) return true
  }
  // (b) previous QA failure retained on baseline tree
  const events = collectEvents(s)
  const dispatchRev = (() => {
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i] as Event
      if (ev.delta.task === task.id && ev.delta.body.op === "dispatch" && ev.delta.body.grant.id === active.id) return ev.rev
    }
    return Number.MAX_SAFE_INTEGER
  })()
  for (const ev of events) {
    if (ev.rev >= dispatchRev) continue
    if (ev.delta.task !== task.id) continue
    if (ev.delta.body.op !== "run") continue
    const r = ev.delta.body.run
    if (r.outcome !== "FAIL" || r.exit !== 1) continue
    if (r.target !== task.target) continue
    const gatePathFile = beforeTree.files.find((f) => f.path === (combinedGatePath(s, task, contract, r.gate) ?? ""))
    const candFile = candTree.files.find((f) => f.path === (combinedGatePath(s, task, contract, r.gate) ?? ""))
    if (gatePathFile && candFile && gatePathFile.raw === candFile.raw) return true
  }
  return false
}

function combinedGatePath(s: Snapshot, task: Task, contract: Contract, gateId: string): string | null {
  void s; void task
  const g = [...contract.gates].find((x) => x.id === gateId)
  // policy gates resolved by caller context unavailable here; contract gates cover fallback in tests
  if (g && g.lane === "test") return g.argv[3] as string
  return null
}

function builderDispatchBaseGit(s: Snapshot, task: Task): string {
  const events = collectEvents(s)
  const buildEvent = resolveEventByHash(s, task.build as H)
  let best: Event | null = null
  for (const ev of events) {
    if (ev.delta.task !== task.id) continue
    if (ev.rev >= buildEvent.rev) continue
    if (ev.delta.body.op === "dispatch" && ev.delta.body.grant.role === "builder") best = ev
  }
  if (!best) fail("E_EVIDENCE", "builder dispatch not found")
  const b = best as Event
  if (b.delta.body.op !== "dispatch") fail("E_EVIDENCE", "builder dispatch")
  const tree = validateTree(s, (b.delta.body.grant as Grant).target)
  return tree.git
}
