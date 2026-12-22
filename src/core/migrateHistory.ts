import type { HumbleKey, KeyRecord } from '../shared/types'

// Old ids are `${gamekey}:${keyindex}:${machineName}`, split at the first two colons.
const OLD_ID = /^[^:]*:[^:]*:(.+)$/

/** Maps each old record id to the new id of the library key it belongs to. Ambiguous matches are left out. */
export function planHistoryMoves(
  records: Map<string, KeyRecord>,
  keys: HumbleKey[]
): Map<string, string> {
  const old = [...records].flatMap(([id, r]) => {
    const m = OLD_ID.exec(id)
    return m ? [{ id, r, machine: m[1] }] : []
  })
  const moves = new Map<string, string>()
  const taken = new Set<string>()

  // 1. The same revealed key text, when each side has exactly one.
  for (const o of old) {
    const text = o.r.revealedKey
    if (text === null) continue
    const oldSame = old.filter((x) => x.r.revealedKey === text)
    const keySame = keys.filter((k) => k.revealedKey === text)
    if (oldSame.length === 1 && keySame.length === 1) {
      moves.set(o.id, keySame[0].id)
      taken.add(keySame[0].id)
    }
  }

  // 2. The same machine name, when unique on both sides. A record with key text moves only to a
  // library key showing that same text, so it never attaches to another copy of the game.
  for (const o of old) {
    if (moves.has(o.id)) continue
    const oldSame = old.filter((x) => x.machine === o.machine)
    const keySame = keys.filter((k) => k.machineName === o.machine)
    if (oldSame.length !== 1 || keySame.length !== 1 || taken.has(keySame[0].id)) continue
    const k = keySame[0]
    if (o.r.revealedKey !== null && o.r.revealedKey !== k.revealedKey) {
      continue
    }
    moves.set(o.id, k.id)
    taken.add(k.id)
  }

  // Never overwrite a record that already has the new id.
  return new Map([...moves].filter(([, to]) => !records.has(to)))
}

/** Returns a new map with the moved records under their new ids. Skipped moves leave records in place. */
export function applyHistoryMoves(
  records: Map<string, KeyRecord>,
  moves: Map<string, string>
): Map<string, KeyRecord> {
  const out = new Map<string, KeyRecord>()
  for (const [id, r] of records) {
    const to = moves.get(id)
    if (to !== undefined && !records.has(to) && !out.has(to)) {
      out.set(to, { ...r, id: to })
    } else {
      out.set(id, r)
    }
  }
  return out
}
