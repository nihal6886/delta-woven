<img src="assets/dither-rose.svg" alt="Dithered rose" width="96" height="96">

# delta-woven

A local-first TypeScript project for carrying engineering work between coding assistants. Each handoff pins the task, permitted files, source revision and evidence so a fresh session can resume the work.

**Status** · Phases 0–2 are implemented: offline replay, strict ingest, the deterministic context compiler with blind QA and authorized expansion, gate capture with receipts, byte-exact export and the static rose banner. Independent QA for Phase 2 is reserved for Particle-1; no live self-hosting cutover has been performed.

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
delta-woven expand --task <Id> --permissions <file> --expected-rev <N> --out <dir>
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

`dispatch` takes an owner-approved Grant JSON file. It validates the grant against the task contract, target tree and role seat, compiles the packet deterministically (mandatory closure first, then budgeted optional packing as described below), persists the packet bytes in the object store, appends the dispatch event, and materializes two files into the new output directory:

- `prompt.txt` — exactly the canonical packet bytes, UTF-8 without a trailing LF. Send this once.
- `packet.json` — the same packet bytes as JSON.

Retrying the identical dispatch into a different new output directory regenerates the same packet files from the retained packet without another grant or event. A stale `--expected-rev` with a fresh grant fails with `E_REV`; a grant whose role disagrees with `--role` fails with `E_AUTH`. If the canonical packet exceeds the grant budget after the output/tool reserves are subtracted, compilation refuses with `E_BUDGET` and no event is issued.

QA packets are built by positive allowlist: frozen rules, contracts and gates, approved source bytes, the immutable diff and neutral target identifiers. Builder rationale, decisions, run logs and historical judgments for the target are omitted, and forcing such an item through a required link fails closed with `E_BLIND`.

### Deterministic compilation, retrieval and budgeting

Compilation is a pure function of the replayed snapshot, task, role, revision, budget and permissions: identical pins always produce byte-identical packets, and no filesystem, clock, randomness or network is consulted. The stages run in order — Pin, Mandatory Closure, Retrieve, Budget, Deliver, Expand.

- **Pin.** The revision must equal the current state revision. Rights must stay inside the contract (`read` ⊆ contract read; `write` exactly the contract modify list for Builder and empty otherwise), every `items` id must exist, and `expand` must be a subset of `items`. A fresh dispatch has `expand: []` and `reason: null`.
- **Mandatory closure.** Policy rules, contract `must` items, transitive dependency rules and criteria, and all linked items are traversed depth-first in sorted order and always included (rules first). Synthetic entries pin the base and target GitIds, each dependency contract (`dw.dep.N`), and the full normalized text of each changed side (`dw.before.N` / `dw.after.N`) for QA and architect packets. A mandatory item that is denied or invisible to the role fails closed instead of being silently dropped.
- **Retrieve.** Remaining owner-approved items are filtered by visibility and grant read rights *before* scoring, counting, omission reporting or indexing, then scored once: 64 for the exact task, 32 for a direct dependency task, 16 for a path in modify, 8 for a tag in contract terms, 4 for a regression item, plus `min(3, distinct words shared with the request)`. Words are tokenized with `/[A-Za-z0-9_]+/g`, folding only A–Z to lowercase. Zero-score items are dropped. Ranking is descending score, then ascending path, first line, last line, span digest and id. The companion `index` function builds sorted postings (term → sorted ids) over id, task, kind, path, raw digest, line interval, tags, in-set links and span words, and rebuilds identically from replayed state regardless of input order.
- **Budget.** Cost is exact UTF-8 byte length (`Buffer.byteLength`) of the canonical packet. From grant budget `B` (4096…1048576), capacity is `B − ceil(B/4) − ceil(B/8)` (output and tool reserves). Mandatory content that exceeds capacity refuses with `E_BUDGET` and issues no event. Optional candidates are then trial-packed once in rank order: a candidate is kept only if the re-serialized packet still fits (exact equality fits); a nonfitting candidate is skipped and smaller later candidates may still fit. Everything not packed is listed in `omitted`, in rank order. Nothing is truncated or substituted.
- **Deliver.** Each dispatch or expansion writes a private trace at `.delta-woven/private/packets/<packet-hash>.json` containing revision, role, packet hash, required/selected/omitted id arrays and byte/capacity sizes. Traces contain ids and sizes only, never prompt text.

### Blind QA projection

QA packets are built by positive allowlist: frozen architect rules, contracts and gates, approved source bytes, the immutable diff, neutral target identifiers, necessary dependency pins and prior independent regression criteria. Builder rationale, self-reports, decisions, run logs, predicted outcomes and historical judgments for the target — including their ids in omissions or search results — are excluded before retrieval and indexing. QA grants must be restricted to accessible item ids. Adding a forbidden builder item to the archive leaves the QA packet byte-identical, while forcing one through a required link or an expansion fails closed with `E_BLIND`.

### Expansion (`expand`)

`expand` recompiles a packet for the already-active grant when the owner authorizes additional context. It takes a Permissions JSON file whose `read`, `write` and `items` must equal the active grant's, whose `expand` list is a strict superset of the previous expansion, and whose `reason` is nonempty. The promoted ids and their linked closure move to required; the packet is rebuilt at the current revision with the same role and budget, appended as an `expand` event under the same grant (no new model call and no new return secret), and materialized as `packet.json`/`prompt.txt` in a new output directory with its delivery trace. Retrying an identical expand into a new directory regenerates the retained packet. Unauthorized ids, non-growing lists and missing reasons are refused (`E_SCOPE`/`E_REV`) with no event.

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

Each script run reinstalls from the lockfile offline-capable cache, regenerates and compares the wire schema, compiles TypeScript, and runs the full Node test suite (eleven suites) with TAP output. The blind suite can also be rerun with a fresh `$env:DW_CANARY` suffix to confirm the planted builder/gold markers still never reach QA packets. Files are stored as UTF-8 without BOM with CRLF line endings.
