export type H = string
export type Id = string
export type Path = string
export type GitId = string
export type N = number
export type Role = "architect" | "builder" | "qa"
export type Actor = Role | "maintainer" | "kernel"
export type Outcome = "PASS" | "FAIL" | "UNKNOWN" | "SKIPPED" | "NEEDS_MAINTAINER"
export type Scope = "software" | "opt-in" | "default"
export type Status = "ready" | "building" | "review" | "checking" | "fix" | "blocked" | "accepted" | "stale"
export type FileRef = { path: Path, raw: H, text: H | null, bytes: N }
export type Tree = { git: GitId, files: FileRef[] }
export type Change = { path: Path, before: H | null, after: H | null }
export type Span = { file: FileRef, first: N, last: N, digest: H }
export type Source = "rule" | "contract" | "source" | "regression" | "decision" | "builder" | "qa" | "history"
export type Item = { id: Id, task: Id, kind: Source, span: Span, tags: Id[], links: Id[], roles: Role[] }
export type Gate = { id: Id, criterion: string, lane: "test" | "human", argv: string[], timeout_ms: N }
export type Dep = { task: Id, contract: H, target: H, verdict: H }
export type Policy = { rules: Id[], deny: Path[], gates: Gate[], max_fixes: N, spend_micros: N }
export type Contract = {
  task: Id, version: N, previous: H | null, request: string, base: H, policy: H,
  deps: Dep[], read: Path[], modify: Path[], protect: Path[], must: Id[], terms: Id[],
  gates: Gate[], release: Scope, rollback: string
}
export type Permissions = { read: Path[], write: Path[], items: Id[], expand: Id[], reason: string | null }
export type Grant = {
  id: Id, principal: Id, role: Role, contract: H, target: H, budget: N,
  permissions: Permissions, transport: "manual" | "opencode" | "acp" | "a2a", calls: N, spend_micros: N
}
export type Run = {
  grant: Id, gate: Id, target: H, env: H, command: H, exit: N | null,
  stdout: H, stderr: H, timed_out: boolean, outcome: Outcome
}
export type Trigger = "contract" | "tree" | "dependency" | "policy" | "environment" | "command" | "evidence"
export type Decision = {
  claim: string, assumptions: string[], facts: Span[], evidence: H[],
  outcome: Outcome, invalidate_on: Trigger[], scope: Scope
}
export type Verdict = "PASS" | "FAIL_BUILDER_FIX" | "FAIL_ESCALATE_TO_ASTRA"
export type RecordCase = { wp: Id, source: Span, label: Id, revision: string, scope: Scope, pending: Id[] }
export type Reason = "quota" | "429" | "503" | "context" | "cancel" | "disconnect" | "denied" | "unknown"
export type Op =
  | { op: "archive", files: FileRef[], items: Item[], cases: RecordCase[] }
  | { op: "plan", contract: Contract, decision: Decision }
  | { op: "dispatch", grant: Grant, packet: H }
  | { op: "expand", grant: Id, permissions: Permissions, packet: H }
  | { op: "run", run: Run }
  | { op: "build", target: H, changes: Change[], decision: Decision }
  | { op: "judge", verdict: Verdict, decision: Decision }
  | { op: "pause", reason: Reason, retry_at: N | null, checkpoint: H }
  | { op: "resume", checkpoint: H }
  | { op: "invalidate", trigger: Trigger, proof: H }
  | { op: "release", verdict: "allow" | "hold", decision: Decision }
  | { op: "delivery", key: H, state: "sent" | "acked" | "unknown" | "cancelled", receipt: H }
  | { op: "measure", sample: H }
export type Delta = {
  schema: "dw/1", id: Id, task: Id, actor: Actor, principal: Id, expected_rev: N,
  contract: H | null, grant: Id | null, policy: H, body: Op
}
export type Event = { rev: N, prev: H, delta: Delta, hash: H }
export type Task = {
  id: Id, contract: H, target: H, status: Status, active: Grant | null, packet: H | null,
  fixes: N, runs: H[], build: H | null, verdict: H | null, release: H | null,
  pause: H | null, invalid: Trigger[]
}
export type Mail = { key: H, packet: H, state: "pending" | "sent" | "acked" | "unknown" | "cancelled" }
export type Seen = { id: Id, input: H, rev: N, hash: H }
export type State = {
  schema: "dw/1", rev: N, head: H, seen: Seen[], files: FileRef[], items: Item[],
  cases: RecordCase[], tasks: Task[], outbox: Mail[], samples: H[]
}
export type Entry = { id: Id, digest: H, text: string }
export type Packet = {
  schema: "packet/1", rules: Entry[], task: Id, role: Role, rev: N, contract: Contract,
  policy: Policy, target: H, changes: Change[], deps: Dep[], blockers: string[],
  rights: Permissions, required: Entry[], optional: Entry[], omitted: Id[], instruction: string
}
export type Layer = "Orchestration" | "Architecture" | "Builder" | "QA" | "Release_Maintenance"
export type PortSpec = { name: Id, type: Id }
export type Capability = {
  id: Id, layer: Layer, sources: Id[], handler: Id, triggers: Id[], manual: boolean,
  inputs: PortSpec[], outputs: PortSpec[], rights: Id[], timeout_ms: N, tests: Id[]
}
export type CIR = { schema: "cir/1", heads: HSource[], nodes: Capability[], edges: Edge[] }
export type HSource = { name: Id, head: GitId, license: "MIT" }
export type Edge = { from: Id, output: Id, to: Id, input: Id }
