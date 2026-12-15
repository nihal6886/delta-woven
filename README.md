<img src="assets/dither-rose.svg" alt="Dithered rose" width="96" height="96">

# delta-woven

A local-first TypeScript project for carrying engineering work between coding assistants. Each handoff pins the task, permitted files, source revision and evidence so a fresh session can resume the work.

**Status** · Phase 1 manual bridge is implemented: offline replay, strict ingest, scoped dispatch packets, gate capture with receipts, byte-exact export and the static rose banner. Optional retrieval and expansion are disabled until Phase 2 (`expand` currently refuses with `E_UNSUPPORTED`).

- [Architecture and execution orders](.docs/.multi-harness-ecosystem-swarm/spec.md)
- [Milestones and active work](.docs/.multi-harness-ecosystem-swarm/progress.md)

Target runtime is Node.js 20 or newer on Windows 11 x64 with PowerShell 5.1 or 7. The kernel uses Node built-ins only at runtime: no network access, no provider calls and no shell. Git and npm are operator/build tools.

## Build

```powershell
npm.cmd ci --ignore-scripts --no-audit --no-fund
node node_modules/typescript/bin/tsc -p tsconfig.json
```

Before linking the package bin, run the CLI as `node dist/cli.js ...` from the project root. Every command accepts a final `--json` flag, which makes stdout exactly one canonical JSON object followed by LF.

## Project store

All commands except `replay` run from the project root (the CLI working directory). The ledger lives in `.delta-woven/` inside that root:

- `events.jsonl` — the authoritative ordered history
- `objects/<first-two-hex>/<sha256>` — immutable raw bytes
- `state.json` — a disposable projection rebuilt by replay
- `private/owner.key` — a local random owner secret created by `init`, never exported
- `private/grants/<grant-id>` — the one-turn return secret for a dispatched grant
- `private/packets/<packet-hash>.json` — the non-prompt compile trace for a dispatch

Replay takes a ledger directory directly and is the only command that works on a portable export without the owner secret.

## Commands

```text
delta-woven replay <ledger-dir>
delta-woven init
delta-woven ingest <file> --as <maintainer|architect|builder|qa> [--objects <dir>]
delta-woven dispatch --task <Id> --role <builder|qa|architect> --grant <file> --expected-rev <N> --out <dir>
delta-woven verify --task <Id> [--run <gateId> --tree <H> --objects <dir> --expected-rev <N>]
delta-woven status [--task <Id>]
delta-woven export --out <dir>
```

Output directories (`--out` for dispatch and export) must be new and outside the source tree; an export is never overwritten.

### init and status

`init` creates the private directories, the default policy object, an empty ledger and the empty state. Running it again on a complete store revalidates it and returns the existing state. `status` reports the same projection with per-task status rows and the next legal action. Human-readable status prints `VERIFIED <task> software` only for an accepted task with a current passing verdict; a software PASS never implies a release.

### ingest

`ingest` accepts either one strict Delta JSON object or one English Markdown report containing exactly one fenced block:

````text
~~~delta-woven-v1
{ "...one dw/1 Delta object..." }
~~~
````

The same pair with three backticks instead of tildes is also accepted. Delimiters must match, there must be no other fence and no trailing JSON; prose outside the fence is discarded as untrusted commentary. Plans, builds and verdicts are never inferred from historical Markdown.

`--objects` points at a flat directory of lowercase SHA-256-named files (for example an export staging folder). Every reachable object is rehashed, only reachable objects are copied into the ledger, and a missing reference that is not already stored fails with `E_EVIDENCE`.

Only `archive`, `plan`, `pause`, `resume`, `invalidate`, `release`, `build` and `judge` travel through ingest. The `--as` channel is bound to the fixed seat principal (`owner`, `astra`, `ember` or `particle`); a mismatch fails with `E_AUTH` before any id lookup.

Builder and QA returns must be paired with the one-turn secret created at dispatch. The operator reads `.delta-woven/private/grants/<grant-id>` and delivers that hex value to the designated seat out of band; the seat returns its proposal with the environment variable `DW_RETURN_KEY` set to the lowercase hex secret. The bridge compares fixed-size bytes in constant time, removes the variable from its own environment, and replaces the secret with a consumed verifier hash after the first successful ingest. An exact duplicate return can be looked up again through that verifier without a second effect; reusing the id with a different payload fails with `E_ID`.

### dispatch

`dispatch` takes an owner-approved Grant JSON file. It validates the grant against the task contract, target tree and role seat, compiles the mandatory-only packet (optional retrieval and expansion stay disabled in Phase 1), persists the packet bytes in the object store, appends the dispatch event, and materializes two files into the new output directory:

- `prompt.txt` — exactly the canonical packet bytes, UTF-8 without a trailing LF. Send this once.
- `packet.json` — the same packet bytes as JSON.

Retrying the identical dispatch into a different new output directory regenerates the same packet files from the retained packet without another grant or event. A stale `--expected-rev` with a fresh grant fails with `E_REV`; a grant whose role disagrees with `--role` fails with `E_AUTH`. If the canonical packet exceeds the grant budget after the output/tool reserves are subtracted, compilation refuses with `E_BUDGET` and no event is issued.

QA packets are built by positive allowlist: frozen rules, contracts and gates, approved source bytes, the immutable diff and neutral target identifiers. Builder rationale, decisions, run logs and historical judgments for the target are omitted, and forcing such an item through a required link fails closed with `E_BLIND`.

### verify

`verify --task <Id>` (read form) rechecks the head, state, current target, dependencies and independent judge evidence. It succeeds only for an accepted, current task; otherwise it reports `E_GATE`. Outstanding human release obligations are listed separately in human output.

`verify --task <Id> --run <gateId> --tree <H> --objects <dir> --expected-rev <N>` runs one approved test gate against a sealed candidate:

1. `--objects` must contain `receipt.json` (the operator Git receipt `{base, head, paths, clean}`) alongside flat SHA-256-named files for the candidate tree object and its blobs. The candidate tree and blobs are staged into the ledger and the canonical receipt is persisted by hash.
2. The project checkout is re-captured and must reproduce `--tree` byte-for-byte, before and after the run.
3. The receipt must match the candidate for the active role: clean with matching head/base/paths for QA and for a committed Builder candidate; a red pre-commit receipt (`clean: false`, head and base equal to the dispatched base) is accepted only when the run actually fails.
4. The gate runs as `node --test --test-reporter=tap <path>` via `process.execPath`, with no shell, a minimal environment and the gate timeout. Stdout and stderr are capped at 1 MiB each; timeouts and overflows are captured as blocked runs, never as passes.
5. The resulting `Run` (with its environment digest, including the receipt hash) is appended even when the gate fails, and the run digest is returned with exit code 4 (`E_GATE`). A PASS gives exit code 0.

### export and replay

`export --out <dir>` writes a portable copy containing `events.jsonl`, `state.json`, every stored object under `objects/`, the exact original bytes of every archived file under `originals/<raw>/<path>`, and `receipt.json` with `rev`, `head` and `state_hash`. Secrets, locks, quarantine and transient caches are excluded. Running `replay` on an exported directory revalidates the chain, every referenced object and the receipt, and rewrites `state.json`.

## Banner

On an interactive terminal the CLI prints a fixed two-tone half-block rose before human-readable output. It is suppressed when stdout is not a TTY, when `--json` appears anywhere in the arguments, or when the environment variable `DELTA_WOVEN_NO_BANNER` is exactly `1`. JSON and redirected output are always plain.

## Errors and exit codes

Errors are a single canonical JSON object `{ok:false,code,rev,line,offset}` with `--json`, or `code=<CODE>` in human form. Exit codes: 5 storage faults (`E_BUSY`, `E_IO`, `E_UNCERTAIN`, `E_CACHE`, `E_CORRUPT`), 2 usage and parsing (`E_USAGE`, `E_FENCE`, `E_JSON`, `E_VERSION`, `E_DIGEST`, `E_SCHEMA`), 3 authorization and semantic refusals (`E_AUTH` … `E_UNSUPPORTED`), 4 valid recorded non-PASS results (`E_GATE`), 0 success.

## Development

```powershell
powershell.exe -NoProfile -NonInteractive -File .\scripts\check.ps1
pwsh.exe -NoProfile -NonInteractive -File .\scripts\check.ps1
```

Each script run reinstalls from the lockfile offline-capable cache, regenerates and compares the wire schema, compiles TypeScript, and runs the full Node test suite with TAP output. Files are stored as UTF-8 without BOM with CRLF line endings.
