import test from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtemp, readFile, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { tmpdir } from "node:os"
import { fileURLToPath } from "node:url"
import { banner } from "../dist/banner.js"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")

function expectedBanner() {
  const pink = "\x1b[38;5;205m"
  const leaf = "\x1b[38;5;108m"
  const reset = "\x1b[0m"
  return [
    pink + "    ▄██▄██▄",
    pink + "  ▄█▀▄██▄▀█▄",
    pink + "  ▀██▄▀▀▄██▀" + reset + "  delta-woven",
    pink + "    ▀████▀",
    leaf + "   ▀█▄ ██ ▄█▀",
    leaf + "       ██",
  ].map((row) => row + reset + "\n").join("")
}

function cli(cwd, args, envExtra = {}) {
  const env = { ...process.env, ...envExtra }
  delete env.NODE_TEST_CONTEXT
  if (envExtra.DELTA_WOVEN_NO_BANNER === undefined) delete env.DELTA_WOVEN_NO_BANNER
  return spawnSync(process.execPath, [join(root, "dist", "cli.js"), ...args], {
    cwd, shell: false, encoding: "utf8", env,
  })
}

test("banner byte-matches the fixed rose for tty without json or off", { timeout: 240000 }, () => {
  assert.equal(banner(true, false, undefined), expectedBanner())
  assert.equal(banner(true, false, "0"), expectedBanner())
  assert.equal(banner(true, false, ""), expectedBanner())
  assert.equal(banner(true, false, "yes"), expectedBanner())
})

test("banner suppression for all eight boolean combinations", { timeout: 240000 }, () => {
  for (const tty of [true, false]) {
    for (const json of [true, false]) {
      for (const off of ["1", undefined]) {
        const out = banner(tty, json, off)
        if (!tty || json || off === "1") {
          assert.equal(out, "", `tty=${tty} json=${json} off=${String(off)}`)
        } else {
          assert.equal(out, expectedBanner())
        }
      }
    }
  }
})

test("no banner in redirected stdout, JSON output or JSON errors", { timeout: 240000 }, async () => {
  const proj = await mkdtemp(join(tmpdir(), "dw-banner-proj-"))
  const init = cli(proj, ["init", "--json"])
  assert.equal(init.status, 0, init.stdout + init.stderr)
  assert.ok(!init.stdout.includes("\x1b[38;5;205m"))

  const statusJson = cli(proj, ["status", "--json"])
  assert.equal(statusJson.status, 0, statusJson.stdout + statusJson.stderr)
  assert.ok(statusJson.stdout.startsWith("{"), statusJson.stdout)
  assert.ok(!statusJson.stdout.includes("\x1b["), statusJson.stdout)
  assert.equal(statusJson.stdout.trim().split("\n").length, 1)

  const statusHuman = cli(proj, ["status"])
  assert.equal(statusHuman.status, 0, statusHuman.stdout + statusHuman.stderr)
  assert.ok(!statusHuman.stdout.includes("\x1b["), "redirected human output must be plain")

  const errJson = cli(proj, ["frobnicate", "--json"])
  assert.equal(errJson.status, 2)
  assert.ok(!errJson.stdout.includes("\x1b["), errJson.stdout)
  const parsed = JSON.parse(errJson.stdout.trim())
  assert.equal(parsed.ok, false)
  assert.equal(parsed.code, "E_USAGE")

  const errHuman = cli(proj, ["frobnicate"])
  assert.equal(errHuman.status, 2)
  assert.ok(!errHuman.stdout.includes("\x1b["), errHuman.stdout)
  assert.ok(errHuman.stdout.includes("code=E_USAGE"), errHuman.stdout)
})

test("supplied rose asset bytes are unchanged", { timeout: 240000 }, async () => {
  const bytes = await readFile(join(root, "assets", "dither-rose.svg"))
  const h = createHash("sha256").update(bytes).digest("hex")
  assert.equal(h, "aceb78f9ae24db605c6c2777d2aa2b15bdf3fa6c90aaba624bdce3631d6823b3")
})

test("banner env suppression variable is honoured by the unit function only for exact 1", { timeout: 240000 }, async () => {
  assert.equal(banner(true, false, "1"), "")
  assert.notEqual(banner(true, false, "0"), "")
  const dir = await mkdtemp(join(tmpdir(), "dw-banner-env-"))
  const file = join(dir, "note.txt")
  await writeFile(file, "x\n")
  assert.equal(await readFile(file, "utf8"), "x\n")
})
