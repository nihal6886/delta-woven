import { lstat, readdir, realpath } from "node:fs/promises"
import { join, relative, resolve, sep } from "node:path"
import { fail } from "./canonical.js"

const PRIVATE_ROOTS = new Set([".git", ".delta-woven", "node_modules", "dist"])
const RESERVED = new Set([
  "CON", "PRN", "AUX", "NUL",
  "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
  "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
])

export function assertWirePath(p: string): void {
  if (typeof p !== "string" || p.length === 0) fail("E_PATH", "empty path")
  if (p.includes("\\")) fail("E_PATH", "backslash in wire path")
  if (p.includes(":")) fail("E_PATH", "drive or ADS path")
  if (p.startsWith("/") || p.startsWith("//")) fail("E_PATH", "absolute path")
  if (/^[A-Za-z]:/.test(p)) fail("E_PATH", "drive path")
  const segs = p.split("/")
  for (const seg of segs) {
    if (seg === "" || seg === "." || seg === "..") fail("E_PATH", "bad segment")
    if (seg.endsWith(".") || seg.endsWith(" ")) fail("E_PATH", "trailing dot or space")
    const stem = seg.split(".")[0] as string
    if (RESERVED.has(stem.toUpperCase())) fail("E_PATH", "reserved path")
  }
  const first = segs[0] as string
  if (PRIVATE_ROOTS.has(first)) fail("E_PATH", "private root")
}

export function assertPathList(paths: string[]): void {
  const seen = new Map<string, string>()
  let prev: string | null = null
  for (const p of paths) {
    assertWirePath(p)
    const lower = p.toLowerCase()
    if (seen.has(lower)) fail("E_PATH", "duplicate or case-alias path")
    seen.set(lower, p)
    if (prev !== null && !(prev < p)) fail("E_PATH", "path list not ascending")
    prev = p
  }
}

export async function safePath(root: string, relativePath: string): Promise<string> {
  if (typeof relativePath !== "string" || relativePath.length === 0) fail("E_PATH", "empty path")
  const converted = relativePath.split(sep).join("/")
  // Native separators converted above; wire semantics now enforced
  if (converted.includes(":")) fail("E_PATH", "drive or ADS path")
  if (converted.startsWith("/")) fail("E_PATH", "absolute path")
  const segs = converted.split("/")
  for (const seg of segs) {
    if (seg === "" || seg === "." || seg === "..") fail("E_PATH", "bad segment")
    if (seg.endsWith(".") || seg.endsWith(" ")) fail("E_PATH", "trailing dot or space")
    if (/[<>"|?*\u0000-\u001f]/.test(seg)) fail("E_PATH", "bad segment character")
    const stem = seg.split(".")[0] as string
    if (RESERVED.has(stem.toUpperCase())) fail("E_PATH", "reserved path")
  }
  if (PRIVATE_ROOTS.has(segs[0] as string)) fail("E_PATH", "private root")

  const rootAbs = resolve(root)
  let rootReal = rootAbs
  try {
    rootReal = await realpath(rootAbs)
  } catch {
    // root may not exist yet; resolve nearest existing parent below
  }
  // Walk segments, checking lstat, symlinks, junctions, case aliases
  let cur = rootReal
  let existing = true
  try {
    await lstat(cur)
  } catch {
    existing = false
  }
  const resolvedParts: string[] = []
  for (const seg of segs) {
    resolvedParts.push(seg)
    if (!existing) continue
    let entries: string[] = []
    try {
      entries = await readdir(cur)
    } catch {
      existing = false
      continue
    }
    const exact = entries.includes(seg)
    const ci = entries.find((e) => e.toLowerCase() === seg.toLowerCase())
    if (ci !== undefined && ci !== seg) fail("E_PATH", "case alias path")
    if (!exact) {
      existing = false
      continue
    }
    const next = join(cur, seg)
    let st
    try {
      st = await lstat(next)
    } catch {
      existing = false
      continue
    }
    if (st.isSymbolicLink()) fail("E_PATH", "symlink path")
    // Junctions surface as symlinks on Windows; also refuse via realpath mismatch below
    cur = next
  }
  // Nearest existing parent realpath containment
  let nearest = rootReal
  // Find nearest existing ancestor of the full resolved target
  const targetAbs = resolve(rootReal, ...segs)
  let probe = targetAbs
  for (;;) {
    try {
      const rp = await realpath(probe)
      nearest = rp
      break
    } catch {
      const parent = resolve(probe, "..")
      if (parent === probe) break
      probe = parent
    }
  }
  const relNearest = relative(rootReal, nearest)
  if (relNearest.startsWith("..") || relNearest === "..") fail("E_PATH", "escape from root")
  // If existing chain resolved beyond root via junction, realpath of target differs structurally
  try {
    const rpTarget = await realpath(targetAbs)
    const relT = relative(rootReal, rpTarget)
    if (relT.startsWith("..") || relT === "..") fail("E_PATH", "escape from root")
    // Junction check: reparse point would make final segment differ except case; previous lstat catches links
  } catch (e) {
    if (e instanceof Error && (e as { code?: string }).code === "E_PATH") throw e
    // ENOENT for not-yet-created tail is fine
  }
  const rel = relative(rootAbs, targetAbs)
  if (rel.startsWith("..") || rel === "..") fail("E_PATH", "escape from root")
  return targetAbs
}
