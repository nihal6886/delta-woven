import { mkdir, open, readFile, rename, unlink } from "node:fs/promises"
import { randomBytes } from "node:crypto"
import { dirname } from "node:path"
import type { FileRef, H, Span } from "./wire.js"
import type { Snapshot } from "./api.js"
import { decodeUtf8, fail, normalizeText, sha, textLines } from "./canonical.js"
import { safePath } from "./paths.js"

export function fileRef(path: string, bytes: Uint8Array): FileRef {
  const raw = sha(bytes)
  const decoded = decodeUtf8(bytes)
  if (decoded === null) {
    return { path, raw, text: null, bytes: bytes.length }
  }
  const text = normalizeText(bytes)
  return { path, raw, text: sha(new TextEncoder().encode(text)), bytes: bytes.length }
}

export async function put(dir: string, bytes: Uint8Array): Promise<H> {
  const h = sha(bytes)
  const dest = await safePath(dir, h.slice(0, 2) + "/" + h).catch(async () => {
    await mkdir(dir, { recursive: true })
    return safePath(dir, h.slice(0, 2) + "/" + h)
  })
  const parent = dirname(dest)
  await mkdir(parent, { recursive: true })
  // Existing identical object
  try {
    const existing = await readFile(dest)
    if (sha(existing) === h) return h
    return fail("E_CORRUPT", "object collision with different bytes")
  } catch (e) {
    if (e instanceof Error && (e as { code?: string }).code !== "ENOENT") {
      if ((e as { code?: string }).code === "E_CORRUPT") throw e
      // fall through to write when missing
      if ((e as Error).name === "DwError") throw e
    }
  }
  const tmpName = ".tmp-" + process.pid + "-" + randomBytes(16).toString("hex")
  const tmpPath = parent + "/" + tmpName
  const fh = await open(tmpPath, "wx")
  try {
    let off = 0
    while (off < bytes.length) {
      const { bytesWritten } = await fh.write(bytes, off, bytes.length - off)
      if (bytesWritten === 0) return fail("E_IO", "short write")
      off += bytesWritten
    }
    await fh.sync()
  } finally {
    await fh.close()
  }
  const written = await readFile(tmpPath)
  if (sha(written) !== h) {
    await unlink(tmpPath).catch(() => undefined)
    return fail("E_IO", "object digest mismatch after write")
  }
  try {
    await rename(tmpPath, dest)
  } catch {
    // Collision path: verify existing bytes
    try {
      const existing = await readFile(dest)
      if (sha(existing) === h) {
        await unlink(tmpPath).catch(() => undefined)
        return h
      }
    } catch { /* ignore */ }
    await unlink(tmpPath).catch(() => undefined)
    return fail("E_IO", "object rename failed")
  }
  return h
}

export function readSpan(s: Snapshot, span: Span): string {
  return readSpanBytes(s, span)
}

export function readSpanBytes(s: Snapshot, span: Span): string {
  let rawBytes: Uint8Array
  try {
    rawBytes = s.object(span.file.raw)
  } catch {
    return fail("E_EVIDENCE", "missing span blob")
  }
  if (sha(rawBytes) !== span.file.raw) fail("E_EVIDENCE", "span file raw mismatch")
  if (rawBytes.length !== span.file.bytes) fail("E_EVIDENCE", "span file bytes mismatch")
  if (span.file.text === null) fail("E_EVIDENCE", "binary span")
  const text = normalizeText(rawBytes)
  if (sha(new TextEncoder().encode(text)) !== span.file.text) fail("E_EVIDENCE", "span file text mismatch")
  const lines = textLines(text)
  if (!Number.isSafeInteger(span.first) || !Number.isSafeInteger(span.last)) fail("E_EVIDENCE", "bad span range")
  if (span.first < 1 || span.last < span.first || span.last > lines.length) fail("E_EVIDENCE", "span range")
  const joined = lines.slice(span.first - 1, span.last).join("\n")
  if (sha(new TextEncoder().encode(joined)) !== span.digest) fail("E_EVIDENCE", "span digest mismatch")
  return joined
}
