import type { Event, Policy, State, Trigger } from "./wire.js"
import type { Validated } from "./api.js"
import { hash } from "./canonical.js"

export const DEFAULT_POLICY: Policy = { rules: [], deny: [], gates: [], max_fixes: 2, spend_micros: 0 }

export const ALL_TRIGGERS: Trigger[] = ["command", "contract", "dependency", "environment", "evidence", "policy", "tree"]

export function empty(): State {
  return {
    schema: "dw/1",
    rev: 0,
    head: "0".repeat(64),
    seen: [],
    files: [],
    items: [],
    cases: [],
    tasks: [],
    outbox: [],
    samples: [],
  }
}

function clone<T>(x: T): T {
  return structuredClone(x)
}

function sortTasks(s: State): void {
  s.tasks.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}
function sortOutbox(s: State): void {
  s.outbox.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
}
function addInvalid(task: { invalid: Trigger[] }, t: Trigger): void {
  if (!task.invalid.includes(t)) {
    task.invalid.push(t)
    task.invalid.sort()
  }
}

export function reduce(sIn: State, v: Validated): State {
  const s = clone(sIn)
  const e: Event = v.event
  const d = e.delta
  const body = d.body
  const affected: string[] = ((v as unknown as Record<string, unknown>)["affected"] as string[] | undefined) ?? []

  // Common rev/head/seen update
  s.rev = e.rev
  s.head = e.hash
  s.seen.push({ id: d.id, input: hash(d), rev: e.rev, hash: e.hash })

  const findTask = (id: string) => s.tasks.find((t) => t.id === id)

  switch (body.op) {
    case "archive": {
      const pairKey = (f: { path: string, raw: string }) => f.path + "\u0000" + f.raw
      const existing = new Set(s.files.map(pairKey))
      for (const f of body.files) {
        const k = pairKey(f)
        if (!existing.has(k)) {
          s.files.push(clone(f))
          existing.add(k)
        }
      }
      s.files.sort((a, b) => {
        if (a.path !== b.path) return a.path < b.path ? -1 : 1
        return a.raw < b.raw ? -1 : a.raw > b.raw ? 1 : 0
      })
      const itemIds = new Set(s.items.map((i) => i.id))
      for (const it of body.items) {
        if (!itemIds.has(it.id)) {
          s.items.push(clone(it))
          itemIds.add(it.id)
        }
      }
      s.items.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      for (const c of body.cases) s.cases.push(clone(c))
      break
    }
    case "plan": {
      const contract = v.contract ?? body.contract
      const ch = hash(contract)
      const existing = findTask(contract.task)
      if (existing) {
        existing.contract = ch
        existing.target = contract.base
        existing.status = "ready"
        existing.active = null
        existing.packet = null
        existing.fixes = 0
        existing.runs = []
        existing.build = null
        existing.verdict = null
        existing.release = null
        existing.pause = null
        existing.invalid = []
      } else {
        s.tasks.push({
          id: contract.task,
          contract: ch,
          target: contract.base,
          status: "ready",
          active: null,
          packet: null,
          fixes: 0,
          runs: [],
          build: null,
          verdict: null,
          release: null,
          pause: null,
          invalid: [],
        })
      }
      // Invalidate transitive consumers of replaced pin
      for (const cid of affected) {
        const ct = findTask(cid)
        if (!ct) continue
        ct.status = "stale"
        addInvalid(ct, "contract")
        ct.verdict = null
        ct.release = null
        const pkt = ct.packet
        ct.active = null
        ct.packet = null
        ct.pause = null
        void pkt
      }
      break
    }
    case "dispatch": {
      const t = findTask(d.task)
      if (t) {
        if (body.grant.role === "builder") t.status = "building"
        else if (body.grant.role === "qa") t.status = "checking"
        // architect leaves status unchanged
        t.active = clone(body.grant)
        t.packet = body.packet
        t.runs = []
        if (body.grant.transport !== "manual") {
          const key = hash({ contract: t.contract, grant: body.grant.id, packet: body.packet })
          if (!s.outbox.some((m) => m.key === key)) {
            s.outbox.push({ key, packet: body.packet, state: "pending" })
          }
        }
      }
      break
    }
    case "expand": {
      const t = findTask(d.task)
      if (t && t.active) {
        t.active = { ...clone(t.active), permissions: clone(body.permissions) }
        t.packet = body.packet
      }
      break
    }
    case "run": {
      const t = findTask(d.task)
      if (t) t.runs.push(hash(body.run))
      break
    }
    case "build": {
      const t = findTask(d.task)
      if (t) {
        const oldPacket = t.packet
        const oldGrant = t.active?.id
        t.target = body.target
        t.build = e.hash
        t.verdict = null
        t.release = null
        t.status = "review"
        t.active = null
        t.packet = null
        t.pause = null
        cancelPendingFor(s, t.contract, oldGrant, oldPacket)
      }
      break
    }
    case "judge": {
      const t = findTask(d.task)
      if (t) {
        const oldPacket = t.packet
        const oldGrant = t.active?.id
        t.verdict = e.hash
        if (body.verdict === "PASS") t.status = "accepted"
        else if (body.verdict === "FAIL_BUILDER_FIX") {
          t.fixes = t.fixes + 1
          t.status = "fix"
        } else t.status = "blocked"
        t.active = null
        t.packet = null
        t.pause = null
        cancelPendingFor(s, t.contract, oldGrant, oldPacket)
      }
      break
    }
    case "pause": {
      const t = findTask(d.task)
      if (t) {
        if (body.reason === "cancel") {
          const oldPacket = t.packet
          const oldGrant = t.active?.id
          const st = t.status
          t.active = null
          t.packet = null
          t.pause = null
          if (st === "building") t.status = t.fixes === 0 ? "ready" : "fix"
          else if (st === "checking") t.status = "review"
          // architect (and others) keep previous status
          cancelPendingFor(s, t.contract, oldGrant, oldPacket)
        } else {
          t.pause = body.checkpoint
        }
      }
      break
    }
    case "resume": {
      const t = findTask(d.task)
      if (t) t.pause = null
      break
    }
    case "invalidate": {
      for (const tid of affected) {
        const t = findTask(tid)
        if (!t) continue
        const oldPacket = t.packet
        const oldGrant = t.active?.id
        t.status = "stale"
        addInvalid(t, tid === d.task ? body.trigger : "dependency")
        t.verdict = null
        t.release = null
        t.active = null
        t.packet = null
        t.pause = null
        cancelPendingFor(s, t.contract, oldGrant, oldPacket)
      }
      break
    }
    case "release": {
      const t = findTask(d.task)
      if (t) t.release = e.hash
      break
    }
    case "delivery": {
      const m = s.outbox.find((x) => x.key === body.key)
      if (m) m.state = body.state
      break
    }
    case "measure": {
      s.samples.push(body.sample)
      break
    }
  }
  sortTasks(s)
  sortOutbox(s)
  return s
}

function cancelPendingFor(s: State, contract: string, grantId: string | undefined, packet: string | null): void {
  if (!grantId || !packet) return
  const key = hash({ contract, grant: grantId, packet })
  const m = s.outbox.find((x) => x.key === key)
  if (m && m.state === "pending") m.state = "cancelled"
}
