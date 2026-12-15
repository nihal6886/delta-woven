import type { Item } from "./wire.js"
import type { Posting, Snapshot } from "./api.js"
import { readSpanBytes } from "./objects.js"

export function tokenizeWords(text: string): string[] {
  const matches = text.match(/[A-Za-z0-9_]+/g) ?? []
  const folded = matches.map((token) =>
    token.replace(/[A-Z]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 32)),
  )
  return [...new Set(folded)].sort()
}

export function index(S: Snapshot, items: Item[]): Posting[] {
  const byTerm = new Map<string, Set<string>>()
  const add = (term: string, id: string): void => {
    let set = byTerm.get(term)
    if (!set) {
      set = new Set<string>()
      byTerm.set(term, set)
    }
    set.add(id)
  }
  const indexedIds = new Set(items.map((i) => i.id))
  for (const item of items) {
    add(item.id, item.id)
    add(item.task, item.id)
    add(item.kind, item.id)
    add(item.span.file.path, item.id)
    add(item.span.file.raw, item.id)
    add(String(item.span.first) + "-" + String(item.span.last), item.id)
    for (const tag of item.tags) add(tag, item.id)
    // Links to items outside the indexed set are not exposed as terms, so a
    // visibility-filtered index cannot reveal excluded identifiers.
    for (const link of item.links) {
      if (indexedIds.has(link)) add(link, item.id)
    }
    const text = readSpanBytes(S, item.span)
    for (const word of tokenizeWords(text)) add(word, item.id)
  }
  return [...byTerm.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([term, ids]) => ({ term, ids: [...ids].sort() }))
}
