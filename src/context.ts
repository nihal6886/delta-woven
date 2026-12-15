import type {
  Change, Contract, Event, FileRef, H, Id, Item, Packet, Permissions, Policy, Role, Task, Tree,
} from "./wire.js"
import type { Snapshot } from "./api.js"
import {
  canonical, decodeUtf8, fail, hash, normalizeText, parseStrict, sha, DwError,
} from "./canonical.js"
import { assertWire } from "./schema.js"
import { assertPathList } from "./paths.js"
import { readSpanBytes } from "./objects.js"

const BUDGET_MIN = 4096
const BUDGET_MAX = 1048576

function enc(s: string): Uint8Array {
  return new TextEncoder().encode(s)
}

function deepEq(a: unknown, b: unknown): boolean {
  return canonical(a) === canonical(b)
}

function sortedUnique(arr: string[]): void {
  for (let i = 0; i < arr.length; i++) {
    const v = arr[i] as string
    if (typeof v !== "string" || v.length === 0) fail("E_SCHEMA", "bad list entry")
    if (i > 0 && !((arr[i - 1] as string) < v)) fail("E_SCHEMA", "list not strictly ascending")
  }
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
  const text = decodeUtf8(bytes)
  if (text === null || text !== canonical(parsed)) fail("E_EVIDENCE", "structured object not canonical")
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

function resolveEvent(s: Snapshot, h: H): Event {
  try {
    return s.event(h)
  } catch {
    return fail("E_EVIDENCE", "missing event")
  }
}

function collectEvents(s: Snapshot): Event[] {
  const out: Event[] = []
  let head = s.state.head
  for (let i = 0; i < s.state.rev; i++) {
    const ev = resolveEvent(s, head)
    out.unshift(ev)
    head = ev.prev
  }
  return out
}

function findTask(s: Snapshot, id: Id): Task {
  const t = s.state.tasks.find((x) => x.id === id)
  if (!t) fail("E_STATE", "unknown task")
  return t as Task
}

function validateFileRef(s: Snapshot, f: FileRef): void {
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

function validateTree(s: Snapshot, h: H): Tree {
  const tree = resolveTyped<Tree>(s, h, "Tree")
  let prev: string | null = null
  for (const f of tree.files) {
    if (prev !== null && !(prev < f.path)) fail("E_PATH", "tree files not ascending")
    prev = f.path
    validateFileRef(s, f)
  }
  return tree
}

function computeChanges(before: Tree, after: Tree): Change[] {
  const bm = new Map(before.files.map((f) => [f.path, f.raw] as const))
  const am = new Map(after.files.map((f) => [f.path, f.raw] as const))
  const paths = [...new Set([...bm.keys(), ...am.keys()])].sort()
  const out: Change[] = []
  for (const p of paths) {
    const b = bm.get(p) ?? null
    const a = am.get(p) ?? null
    if (b !== a) out.push({ path: p, before: b, after: a })
  }
  return out
}

function contractOf(s: Snapshot, contractH: H): Contract {
  return resolveTyped<Contract>(s, contractH, "Contract")
}

function policyOf(s: Snapshot, contract: Contract): Policy {
  const policy = resolveTyped<Policy>(s, contract.policy, "Policy")
  if (hash(policy) !== contract.policy) fail("E_PIN", "policy pin")
  return policy
}

function checkDeps(s: Snapshot, contract: Contract, stack: Set<string>): void {
  for (const dep of contract.deps) {
    if (stack.has(dep.task)) fail("E_DEP", "dependency cycle")
    const dt = s.state.tasks.find((x) => x.id === dep.task)
    if (!dt) fail("E_DEP", "dependency task unknown")
    const t = dt as unknown as { status: string, contract: H, target: H, verdict: H | null }
    if (t.status !== "accepted") fail("E_DEP", "dependency not accepted")
    if (t.contract !== dep.contract || t.target !== dep.target || t.verdict !== dep.verdict) {
      fail("E_DEP", "dependency pin stale")
    }
    const ve = resolveEvent(s, dep.verdict as H)
    if (ve.delta.body.op !== "judge" || ve.delta.body.verdict !== "PASS") fail("E_DEP", "dependency verdict not pass")
    const dc = contractOf(s, dep.contract)
    stack.add(dep.task)
    checkDeps(s, dc, stack)
    stack.delete(dep.task)
  }
}

function assertVisible(item: Item, role: Role): void {
  if (item.id.startsWith("dw.")) fail("E_BLIND", "reserved identifier collision")
  if (!item.roles.includes(role)) fail("E_BLIND", "item not visible to role")
  if (role === "qa" && (item.kind === "builder" || item.kind === "qa" || item.kind === "decision" || item.kind === "history")) {
    fail("E_BLIND", "item outside QA allowlist")
  }
  if (role === "builder" && item.kind === "qa") fail("E_BLIND", "item not visible to builder")
}

function builderParentTree(s: Snapshot, taskId: Id, buildRev: number): Tree {
  const events = collectEvents(s)
  let best: Event | null = null
  for (const ev of events) {
    if (ev.delta.task !== taskId) continue
    if (ev.rev >= buildRev) continue
    if (ev.delta.body.op === "dispatch" && ev.delta.body.grant.role === "builder") best = ev
  }
  if (!best) fail("E_EVIDENCE", "builder dispatch not found")
  const b = best as Event
  if (b.delta.body.op !== "dispatch") fail("E_EVIDENCE", "builder dispatch")
  return validateTree(s, b.delta.body.grant.target)
}

export function compileContext(
  S: Snapshot, task: Id, role: Role, rev: number, tokenBudget: number, permissions: Permissions,
): Packet {
  if (rev !== S.state.rev) fail("E_REV", "packet revision stale")
  if (!Number.isSafeInteger(tokenBudget) || tokenBudget < BUDGET_MIN || tokenBudget > BUDGET_MAX) {
    fail("E_BUDGET", "token budget out of range")
  }
  const taskRow = findTask(S, task)
  const contract = contractOf(S, taskRow.contract)
  if (contract.task !== task) fail("E_PIN", "contract task mismatch")
  const policy = policyOf(S, contract)
  const baseTree = validateTree(S, contract.base)
  const targetTree = validateTree(S, taskRow.target)

  assertWire("Permissions", permissions)
  assertPathList(permissions.read)
  assertPathList(permissions.write)
  sortedUnique(permissions.items)
  sortedUnique(permissions.expand)
  if (permissions.expand.length > 0) fail("E_UNSUPPORTED", "expansion disabled in phase 1")
  if (permissions.reason !== null) fail("E_SCOPE", "initial permissions reason must be null")
  for (const p of permissions.read) {
    if (!contract.read.includes(p)) fail("E_SCOPE", "read outside contract")
  }
  if (role === "builder") {
    if (!deepEq(permissions.write, contract.modify)) fail("E_SCOPE", "builder write must equal modify")
  } else if (permissions.write.length !== 0) {
    fail("E_SCOPE", "non-builder write must be empty")
  }
  const itemById = new Map(S.state.items.map((i) => [i.id, i] as const))
  for (const iid of permissions.items) {
    if (!itemById.has(iid)) fail("E_EVIDENCE", "permission item unknown")
  }
  checkDeps(S, contract, new Set<string>([task]))

  // Mandatory closure: rules first, then must items and their links, then
  // transitive dependency contracts. Regression items tagged with this task
  // are included when the grant authorizes them.
  const ruleIds = new Set<string>()
  const requiredIds = new Set<string>()
  const visited = new Set<string>()
  function visit(id: string, target: "rules" | "required", deny: string[]): void {
    if (visited.has(id)) return
    const item = itemById.get(id)
    if (!item) fail("E_EVIDENCE", "mandatory item unknown")
    const it = item as Item
    assertVisible(it, role)
    if (deny.includes(it.span.file.path)) fail("E_SCOPE", "denied mandatory bytes")
    visited.add(id)
    if (target === "rules") ruleIds.add(id)
    else requiredIds.add(id)
    for (const link of [...it.links].sort()) visit(link, "required", deny)
  }
  function processContract(c: Contract, p: Policy): void {
    for (const rid of [...p.rules].sort()) visit(rid, "rules", p.deny)
    for (const mid of [...c.must].sort()) visit(mid, "required", p.deny)
  }
  processContract(contract, policy)
  const visitedTasks = new Set<string>([task])
  function processDeps(c: Contract): void {
    const deps = [...c.deps].sort((a, b) => (a.task < b.task ? -1 : a.task > b.task ? 1 : 0))
    for (const dep of deps) {
      if (visitedTasks.has(dep.task)) continue
      visitedTasks.add(dep.task)
      const dc = contractOf(S, dep.contract)
      const dp = policyOf(S, dc)
      processContract(dc, dp)
      processDeps(dc)
    }
  }
  processDeps(contract)
  const regressions = S.state.items
    .filter((i) => i.kind === "regression" && i.task === task && permissions.items.includes(i.id))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  for (const item of regressions) visit(item.id, "required", policy.deny)

  let changes: Change[] = []
  let beforeTree: Tree | null = null
  if (role === "qa") {
    if (taskRow.build === null) fail("E_STATE", "qa compile without build")
    const be = resolveEvent(S, taskRow.build)
    if (be.delta.body.op !== "build") fail("E_EVIDENCE", "build event")
    changes = JSON.parse(canonical(be.delta.body.changes)) as Change[]
    beforeTree = builderParentTree(S, task, be.rev)
  } else if (role === "architect") {
    changes = computeChanges(baseTree, targetTree)
    beforeTree = baseTree
  }

  const synthetic: { id: string, digest: string, text: string }[] = []
  const synth = (id: string, text: string): void => {
    synthetic.push({ id, digest: sha(enc(text)), text })
  }
  synth("dw.base", baseTree.git)
  synth("dw.target", targetTree.git)
  const sortedDeps = [...contract.deps].sort((a, b) => (a.task < b.task ? -1 : a.task > b.task ? 1 : 0))
  sortedDeps.forEach((dep, idx) => {
    const dc = contractOf(S, dep.contract)
    synth("dw.dep." + (idx + 1), canonical(dc))
  })
  function sideText(tree: Tree, ch: Change, raw: H): string {
    const ref = tree.files.find((f) => f.path === ch.path && f.raw === raw)
    if (!ref) fail("E_EVIDENCE", "changed side not in tree")
    const bytes = resolveBytes(S, raw)
    if (decodeUtf8(bytes) === null) fail("E_EVIDENCE", "binary changed file")
    const text = normalizeText(bytes)
    return text === "" ? "[empty file]" : text
  }
  changes.forEach((ch, idx) => {
    if (policy.deny.includes(ch.path)) fail("E_SCOPE", "denied changed file")
    if (!permissions.read.includes(ch.path)) fail("E_SCOPE", "changed file outside grant read")
    const n = idx + 1
    if (ch.before !== null) {
      if (!beforeTree) fail("E_EVIDENCE", "before tree missing")
      synth("dw.before." + n, sideText(beforeTree as Tree, ch, ch.before))
    }
    if (ch.after !== null) synth("dw.after." + n, sideText(targetTree, ch, ch.after))
  })

  const blockerSet = new Set<string>()
  if (taskRow.status === "blocked" || taskRow.status === "stale") blockerSet.add(taskRow.status)
  for (const t of taskRow.invalid) blockerSet.add(t)
  for (const c of S.state.cases) {
    if (c.wp === task && c.scope !== "software") {
      for (const p of c.pending) blockerSet.add(p)
    }
  }
  const blockers = [...blockerSet].sort()

  const ruleEntries = [...ruleIds].sort().map((id) => {
    const item = itemById.get(id) as Item
    const text = readSpanBytes(S, item.span)
    return { id, digest: sha(enc(text)), text }
  })
  const itemEntries = [...requiredIds].map((id) => {
    const item = itemById.get(id) as Item
    const text = readSpanBytes(S, item.span)
    return { id, digest: sha(enc(text)), text }
  })
  const required = [...itemEntries, ...synthetic].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))

  const instruction = role === "builder"
    ? "Implement only modify. Return build evidence."
    : role === "qa"
      ? "Disprove each criterion independently. Return judge evidence."
      : "Review constraints. Return a contract proposal."

  const packet: Packet = {
    schema: "packet/1",
    rules: ruleEntries,
    task,
    role,
    rev,
    contract,
    policy,
    target: taskRow.target,
    changes,
    deps: contract.deps,
    blockers,
    rights: permissions,
    required,
    optional: [],
    omitted: [],
    instruction,
  }
  assertWire("Packet", packet)
  const bytes = Buffer.byteLength(canonical(packet), "utf8")
  const capacity = tokenBudget - Math.ceil(tokenBudget / 4) - Math.ceil(tokenBudget / 8)
  if (bytes > capacity) fail("E_BUDGET", `required bytes ${bytes} capacity ${capacity}`)
  return JSON.parse(canonical(packet)) as Packet
}
