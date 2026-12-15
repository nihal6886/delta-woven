import type { Actor, Contract, Delta, Event, FileRef, Grant, H, Id, Item, N, Packet, Permissions, Role, Run, Seen, Span, State, Tree } from "./wire.js"
export type Snapshot = { state: State, object: (id: H) => Uint8Array, event: (hash: H) => Event }
export type Validated = { event: Event, contract: Contract | null, grant: Grant | null }
export type Replay = { state: State, state_hash: H, recovered_bytes: N }
export type Caller = { actor: Actor, principal: Id, grant: Id | null }
export type Result = { receipt: Seen, state: State, duplicate: boolean }
export type Posting = { term: string, ids: Id[] }
