import { readFile, readdir, stat } from "node:fs/promises"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { init, append } from "../dist/ledger.js"
import { put, fileRef } from "../dist/objects.js"
import { hash, sha, normalizeText, textLines } from "../dist/canonical.js"

const args = process.argv.slice(2)
if (args.length !== 1) {
  console.log(JSON.stringify({ ok: false, code: "E_USAGE", rev: null, line: null, offset: null }))
  process.exit(2)
}
const dir = args[0]
if (!isAbsolute(dir)) {
  console.log(JSON.stringify({ ok: false, code: "E_USAGE", rev: null, line: null, offset: null }))
  process.exit(2)
}
try {
  const st = await stat(dir).catch(() => null)
  if (st && st.isDirectory()) {
    const entries = await readdir(dir)
    if (entries.length > 0) {
      console.log(JSON.stringify({ ok: false, code: "E_USAGE", rev: null, line: null, offset: null }))
      process.exit(2)
    }
  }
} catch {
  console.log(JSON.stringify({ ok: false, code: "E_USAGE", rev: null, line: null, offset: null }))
  process.exit(2)
}

const here = dirname(fileURLToPath(import.meta.url))
const fixturesDir = join(here, "..", "fixtures", "mpv")
const names = ["BUILD_LOG.md", "PROGRESS.md", "QA_REPORT.md", "SPEC.md"]

await init(dir)
const objectsDir = join(dir, "objects")
const files = []
const byPath = new Map()
for (const name of names) {
  const bytes = await readFile(join(fixturesDir, name))
  const ref = fileRef(name, bytes)
  const stored = await put(objectsDir, bytes)
  if (stored !== ref.raw) throw new Error("blob store mismatch")
  files.push(ref)
  byPath.set(name, ref)
}
files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))

const linesByPath = new Map()
for (const name of names) {
  const bytes = await readFile(join(fixturesDir, name))
  linesByPath.set(name, textLines(normalizeText(bytes)))
}
function makeSpan(path, lineNo) {
  const ref = byPath.get(path)
  const line = linesByPath.get(path)[lineNo - 1]
  return { file: ref, first: lineNo, last: lineNo, digest: sha(new TextEncoder().encode(line)) }
}

const cases = [
  { wp: "WP-02", file: "QA_REPORT.md", line: 1, label: "FAIL_BUILDER_FIX", revision: "e3fabfd", scope: "software", pending: [] },
  { wp: "WP-03", file: "PROGRESS.md", line: 1, label: "ORDER_VIOLATION", revision: "unknown", scope: "software", pending: ["dependency"] },
  { wp: "WP-02", file: "QA_REPORT.md", line: 2, label: "PASS", revision: "ba9fb1c", scope: "software", pending: ["browser"] },
  { wp: "WP-27", file: "QA_REPORT.md", line: 3, label: "HOLD", revision: "unknown", scope: "default", pending: ["measurements", "priming"] },
  { wp: "WP-27", file: "QA_REPORT.md", line: 4, label: "PASS", revision: "0f8e6b8", scope: "opt-in", pending: ["audio", "browser", "display", "return", "reveal", "samples"] },
].map((r) => ({
  wp: r.wp,
  source: makeSpan(r.file, r.line),
  label: r.label,
  revision: r.revision,
  scope: r.scope,
  pending: r.pending,
}))

const P = { rules: [], deny: [], gates: [], max_fixes: 2, spend_micros: 0 }
const delta = {
  schema: "dw/1",
  id: "import-1",
  task: "archive",
  actor: "maintainer",
  principal: "owner",
  expected_rev: 0,
  contract: null,
  grant: null,
  policy: hash(P),
  body: { op: "archive", files, items: [], cases },
}
const result = await append(dir, delta, { actor: "maintainer", principal: "owner", grant: null })
console.log(JSON.stringify(result.receipt))
