import { randomBytes } from "node:crypto"
import {
  mkdir, open, readFile, readdir, rename, unlink,
} from "node:fs/promises"
import { existsSync, readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import type { Caller, Replay, Result, Snapshot } from "./api.js"
import type { Delta, Event, H, State } from "./wire.js"
import {
  DwError, canonical, fail, hash, parseStrict, sha,
} from "./canonical.js"
import { assertWire } from "./schema.js"
import { put } from "./objects.js"
import { empty, reduce, DEFAULT_POLICY } from "./reduce.js"
import { validate } from "./validate.js"

const SEAT: Record<string, string> = {
  maintainer: "owner",
  architect: "astra",
  builder: "ember",
  qa: "particle",
  kernel: "local",
}

function paths(dir: string) {
  const root = resolve(dir)
  return {
    root,
    events: join(root, "events.jsonl"),
    state: join(root, "state.json"),
    objects: join(root, "objects"),
    tmp: join(root, "tmp"),
    quarantine: join(root, "quarantine"),
    privateDir: join(root, "private"),
    lock: join(root, "writer.lock"),
  }
}

async function ensureDirs(p: ReturnType<typeof paths>): Promise<void> {
  await mkdir(p.root, { recursive: true })
  await mkdir(p.objects, { recursive: true })
  await mkdir(p.tmp, { recursive: true })
  await mkdir(p.quarantine, { recursive: true })
  await mkdir(p.privateDir, { recursive: true })
}

async function delay(ms: number): Promise<void> {
  await new Promise((r) => setTimeout(r, ms))
}

async function writeAllHandle(fh: Awaited<ReturnType<typeof open>>, buf: Uint8Array): Promise<void> {
  let off = 0
  while (off < buf.length) {
    const { bytesWritten } = await fh.write(buf, off, buf.length - off)
    if (bytesWritten === 0) fail("E_IO", "short write")
    off += bytesWritten
  }
}

export async function writeCacheAtomic(dest: string, bytes: Uint8Array): Promise<void> {
  const dir = dirname(dest)
  const tmp = join(dir, ".state-" + process.pid + "-" + randomBytes(16).toString("hex") + ".tmp")
  const fh = await open(tmp, "wx")
  try {
    await writeAllHandle(fh, bytes)
    await fh.sync()
  } finally {
    await fh.close()
  }
  const waits = [25, 50, 100]
  let attempt = 0
  for (;;) {
    try {
      await rename(tmp, dest)
      break
    } catch (e) {
      const code = (e as { code?: string }).code
      if ((code === "EPERM" || code === "EBUSY" || code === "EISDIR" || code === "ENOTEMPTY" || code === "EACCES") && attempt < waits.length) {
        await delay(waits[attempt] as number)
        attempt++
        continue
      }
      await unlink(tmp).catch(() => undefined)
      return fail("E_CACHE", "cache rename failed")
    }
  }
  // sync parent where supported
  try {
    const dfh = await open(dir, "r")
    try { await dfh.sync() } finally { await dfh.close() }
  } catch { /* unsupported on Windows */ }
}

async function acquireLock(p: ReturnType<typeof paths>): Promise<string> {
  const nonce = randomBytes(32).toString("hex")
  const record = canonical({ pid: process.pid, nonce }) + "\n"
  try {
    const fh = await open(p.lock, "wx")
    try {
      await writeAllHandle(fh, new TextEncoder().encode(record))
      await fh.sync()
    } finally {
      await fh.close()
    }
  } catch (e) {
    if ((e as { code?: string }).code === "EEXIST") fail("E_BUSY", "ledger busy")
    throw e
  }
  return nonce
}

async function releaseLock(p: ReturnType<typeof paths>, nonce: string): Promise<void> {
  try {
    const raw = await readFile(p.lock, "utf8")
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (parsed["nonce"] === nonce) await unlink(p.lock)
  } catch { /* lock already gone */ }
}

async function withLock<T>(p: ReturnType<typeof paths>, fn: () => Promise<T>): Promise<T> {
  const nonce = await acquireLock(p)
  try {
    return await fn()
  } finally {
    await releaseLock(p, nonce)
  }
}

type Folded = {
  state: State
  recovered: number
  events: Event[]
  eventMap: Map<H, Event>
}

async function quarantineSuffix(p: ReturnType<typeof paths>, offset: number, suffix: Uint8Array): Promise<void> {
  const h = sha(suffix)
  const dest = join(p.quarantine, offset + "-" + h + ".tail")
  try {
    const fh = await open(dest, "wx")
    try {
      await writeAllHandle(fh, suffix)
      await fh.sync()
    } finally {
      await fh.close()
    }
    return
  } catch (e) {
    if ((e as { code?: string }).code !== "EEXIST") throw e
  }
  const existing = await readFile(dest)
  if (sha(existing) !== h) fail("E_CORRUPT", "quarantine mismatch")
}

async function foldLedger(p: ReturnType<typeof paths>, recoverTail: boolean): Promise<Folded> {
  let data: Buffer
  try {
    data = await readFile(p.events)
  } catch {
    return fail("E_CORRUPT", "ledger missing", { line: 1, offset: 0 })
  }
  const events: Event[] = []
  const records: { event: Event, line: number, offset: number }[] = []
  let offset = 0
  let line = 1
  let suffix: Uint8Array | null = null
  let suffixOffset = 0
  while (offset < data.length) {
    const lf = data.indexOf(0x0a, offset)
    if (lf === -1) {
      suffix = data.subarray(offset)
      suffixOffset = offset
      break
    }
    let contentEnd = lf
    if (contentEnd > offset && data[contentEnd - 1] === 0x0d) contentEnd--
    const content = data.subarray(offset, contentEnd)
    if (content.length === 0) {
      fail("E_CORRUPT", "empty ledger line", { line, offset })
    }
    let parsed: unknown
    try {
      parsed = parseStrict(content)
    } catch {
      fail("E_CORRUPT", "malformed ledger record", { line, offset })
    }
    let canon: string
    try {
      canon = canonical(parsed)
    } catch {
      fail("E_CORRUPT", "noncanonical ledger record", { line, offset })
    }
    const text = new TextDecoder().decode(content)
    if (text !== canon) fail("E_CORRUPT", "noncanonical ledger record", { line, offset })
    try {
      assertWire("Event", parsed)
    } catch (e) {
      if (e instanceof DwError) fail("E_CORRUPT", "invalid ledger record", { line, offset })
      throw e
    }
    records.push({ event: parsed as Event, line, offset })
    events.push(parsed as Event)
    offset = lf + 1
    line++
  }
  let recovered = 0
  if (suffix !== null && suffix.length > 0) {
    if (!recoverTail) fail("E_CORRUPT", "unterminated tail", { line, offset: suffixOffset })
    await quarantineSuffix(p, suffixOffset, suffix)
    const fh = await open(p.events, "r+")
    try {
      await fh.truncate(suffixOffset)
      await fh.sync()
    } finally {
      await fh.close()
    }
    recovered = suffix.length
  }
  const objectResolver = (id: H): Uint8Array => {
    const fp = join(p.objects, id.slice(0, 2), id)
    return readFileSync(fp)
  }
  let state = empty()
  const eventMap = new Map<H, Event>()
  const foldOnce = (): { st: State, map: Map<H, Event> } => {
    let st = empty()
    const map = new Map<H, Event>()
    for (const rec of records) {
      const ev = rec.event
      if (ev.rev !== st.rev + 1 || ev.prev !== st.head || hash({ rev: ev.rev, prev: ev.prev, delta: ev.delta }) !== ev.hash) {
        fail("E_CORRUPT", "ledger chain", { line: rec.line, offset: rec.offset })
      }
      const snapshot: Snapshot = {
        state: st,
        object: objectResolver,
        event: (h: H) => {
          const found = map.get(h)
          if (!found) throw new Error("missing event")
          return found
        },
      }
      let validated
      try {
        validated = validate(snapshot, ev)
      } catch (e) {
        if (e instanceof DwError) fail("E_CORRUPT", "invalid transition", { line: rec.line, offset: rec.offset })
        throw e
      }
      st = reduce(st, validated)
      map.set(ev.hash, ev)
    }
    return { st, map }
  }
  const first = foldOnce()
  const second = foldOnce()
  if (canonical(first.st) !== canonical(second.st)) fail("E_CORRUPT", "fold mismatch")
  state = first.st
  return { state, recovered, events, eventMap: first.map }
}

async function writeStateCache(p: ReturnType<typeof paths>, st: State): Promise<void> {
  const bytes = new TextEncoder().encode(canonical(st) + "\n")
  await writeCacheAtomic(p.state, bytes)
  const back = await readFile(p.state)
  if (sha(back) !== sha(bytes)) fail("E_CACHE", "state readback mismatch")
}

async function replayLocked(p: ReturnType<typeof paths>): Promise<Replay> {
  await ensureDirs(p)
  const folded = await foldLedger(p, true)
  await writeStateCache(p, folded.state)
  return { state: folded.state, state_hash: hash(folded.state), recovered_bytes: folded.recovered }
}

export async function init(dir: string): Promise<Replay> {
  const p = paths(dir)
  await mkdir(p.root, { recursive: true })
  return withLock(p, async () => {
    await ensureDirs(p)
    const hasEvents = existsSync(p.events)
    const hasState = existsSync(p.state)
    if (hasEvents) {
      // Existing (possibly partial-cache) store: revalidate like replay
      return replayLocked(p)
    }
    if (hasState) fail("E_CORRUPT", "partial initialization")
    // Refuse nonempty partial initialization: objects/tmp/quarantine/private contents without ledger
    for (const d of [p.objects, p.tmp, p.quarantine, p.privateDir]) {
      try {
        const entries = await readdir(d)
        if (entries.length > 0) fail("E_CORRUPT", "partial initialization")
      } catch (e) {
        if (e instanceof DwError) throw e
      }
    }
    const fh = await open(p.events, "wx")
    try {
      await fh.sync()
    } finally {
      await fh.close()
    }
    await put(p.objects, new TextEncoder().encode(canonical(DEFAULT_POLICY)))
    const st = empty()
    await writeStateCache(p, st)
    return { state: st, state_hash: hash(st), recovered_bytes: 0 }
  })
}

export async function replay(dir: string): Promise<Replay> {
  const p = paths(dir)
  await mkdir(p.root, { recursive: true })
  return withLock(p, async () => {
    await ensureDirs(p)
    if (!existsSync(p.events)) {
      // A zero-length ledger is valid after init; a missing ledger on replay is corruption unless
      // this is a fresh empty directory handled by init. Treat missing as corruption.
      fail("E_CORRUPT", "ledger missing", { line: 1, offset: 0 })
    }
    return replayLocked(p)
  })
}

function checkCaller(caller: Caller, d: Delta): void {
  if (SEAT[caller.actor] !== caller.principal) fail("E_AUTH", "caller seat")
  if (caller.actor !== d.actor || caller.principal !== d.principal) fail("E_AUTH", "caller identity")
  const op = d.body.op
  if (caller.actor === "builder" || caller.actor === "qa") {
    if (caller.grant !== d.grant) fail("E_AUTH", "caller grant")
  } else {
    if (caller.grant !== null) fail("E_AUTH", "caller grant")
  }
  void op
}

export async function append(dir: string, dIn: Delta, caller: Caller): Promise<Result> {
  const p = paths(dir)
  await mkdir(p.root, { recursive: true })
  return withLock(p, async () => {
    await ensureDirs(p)
    if (!existsSync(p.events)) fail("E_CORRUPT", "ledger missing", { line: 1, offset: 0 })
    const folded = await foldLedger(p, true)
    const st = folded.state
    checkCaller(caller, dIn)
    // Normalize through canonical wire bytes
    let canon: string
    try {
      canon = canonical(dIn)
    } catch {
      return fail("E_JSON", "delta not canonicalizable")
    }
    let plain: unknown
    try {
      plain = parseStrict(new TextEncoder().encode(canon))
    } catch {
      return fail("E_JSON", "delta parse")
    }
    // plain-object deep copy (parseStrict gives null-prototype objects; reparse via JSON for plain)
    const delta = JSON.parse(canon) as Delta
    void plain
    if ((delta as { schema?: unknown }).schema !== "dw/1") fail("E_VERSION", "delta schema")
    assertWire("Delta", delta)
    const inputHash = hash(delta)
    const seen = st.seen.find((x) => x.id === delta.id)
    if (seen) {
      if (seen.input === inputHash) {
        return { receipt: seen, state: st, duplicate: true }
      }
      return fail("E_ID", "delta id reuse with different input")
    }
    if (delta.expected_rev !== st.rev) fail("E_REV", "expected_rev")
    const rev = st.rev + 1
    const ev: Event = {
      rev,
      prev: st.head,
      delta,
      hash: hash({ rev, prev: st.head, delta }),
    }
    const snapshot: Snapshot = {
      state: st,
      object: (id: H) => readFileSync(join(p.objects, id.slice(0, 2), id)),
      event: (h: H) => {
        const found = folded.eventMap.get(h)
        if (!found) throw new Error("missing event")
        return found
      },
    }
    const validated = validate(snapshot, ev)
    const next = reduce(st, validated)
    // Persist inline contract/run (and grant) objects before ledger append
    if (delta.body.op === "plan") {
      await put(p.objects, new TextEncoder().encode(canonical(delta.body.contract)))
    } else if (delta.body.op === "run") {
      await put(p.objects, new TextEncoder().encode(canonical(delta.body.run)))
    } else if (delta.body.op === "dispatch") {
      await put(p.objects, new TextEncoder().encode(canonical(delta.body.grant)))
    }
    const record = new TextEncoder().encode(canonical(ev) + "\n")
    const fh = await open(p.events, "a")
    try {
      let off = 0
      while (off < record.length) {
        const { bytesWritten } = await fh.write(record, off, record.length - off)
        if (bytesWritten === 0) fail("E_UNCERTAIN", "short append")
        off += bytesWritten
      }
      await fh.sync()
    } catch (e) {
      if (e instanceof DwError && e.code === "E_UNCERTAIN") throw e
      const err = new DwError("E_UNCERTAIN", "ledger append uncertain")
      throw err
    } finally {
      await fh.close()
    }
    const receipt = { id: delta.id, input: inputHash, rev, hash: ev.hash }
    try {
      await writeStateCache(p, next)
    } catch (e) {
      if (e instanceof DwError && e.code === "E_CACHE") {
        e.receipt = receipt
        e.state = next
        e.rev = rev
        throw e
      }
      throw e
    }
    return { receipt, state: next, duplicate: false }
  })
}
