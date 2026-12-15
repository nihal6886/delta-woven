#!/usr/bin/env node
import { readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { DwError, canonical, fail } from "./canonical.js"
import { replay } from "./ledger.js"

function loadSchemaAtStartup(): void {
  const here = dirname(fileURLToPath(import.meta.url))
  const raw = readFileSync(join(here, "..", "schemas", "wire.v1.json"), "utf8")
  const parsed = JSON.parse(raw) as Record<string, unknown>
  const defs = parsed["$defs"] as Record<string, unknown> | undefined
  if (!defs || typeof defs !== "object") fail("E_IO", "schema unreadable")
}

export async function main(argv: string[]): Promise<number> {
  const json = argv.includes("--json")
  try {
    loadSchemaAtStartup()
    const args = [...argv]
    // --json only allowed as final argument
    if (args.includes("--json")) {
      if (args[args.length - 1] !== "--json") fail("E_USAGE", "usage")
      if (args.filter((a) => a === "--json").length !== 1) fail("E_USAGE", "usage")
      args.pop()
    }
    if (args.length !== 2 || args[0] !== "replay") fail("E_USAGE", "usage")
    const dir = args[1] as string
    if (dir.length === 0 || dir.startsWith("-")) fail("E_USAGE", "usage")
    const result = await replay(resolve(dir))
    const tasks = [...result.state.tasks]
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((t) => ({
        id: t.id,
        status: t.status,
        target: t.target,
        release: t.release,
        paused: t.pause !== null,
      }))
    if (json) {
      const out = {
        ok: true,
        rev: result.state.rev,
        head: result.state.head,
        state_hash: result.state_hash,
        recovered_bytes: result.recovered_bytes,
        tasks,
      }
      process.stdout.write(canonical(out) + "\n")
    } else {
      process.stdout.write(
        "ok true rev=" + result.state.rev +
        " head=" + result.state.head +
        " state_hash=" + result.state_hash +
        " recovered_bytes=" + result.recovered_bytes + "\n",
      )
      for (const t of tasks) {
        process.stdout.write(
          t.id + " " + t.status + " target=" + t.target +
          " release=" + (t.release ?? "null") +
          " paused=" + (t.paused ? "true" : "false") + "\n",
        )
      }
    }
    return 0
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
        process.stdout.write("code=" + e.code + "\n")
      }
      return e.exit
    }
    const errObj = { ok: false, code: "E_IO", rev: null, line: null, offset: null }
    if (json) process.stdout.write(canonical(errObj) + "\n")
    else process.stdout.write("code=E_IO\n")
    return 5
  }
}

const entry = process.argv[1]
if (entry && import.meta.url === pathToFileURL(resolve(entry)).href) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code
  })
}
