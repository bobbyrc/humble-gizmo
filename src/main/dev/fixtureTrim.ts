import { createHmac } from 'node:crypto'

// The repo is public: keep only the fields the captured-fixture tests read, so no personal data is saved.

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

const hmac = (salt: string, value: string): string =>
  createHmac('sha256', salt).update(value).digest('hex')

/** Copies the listed fields that are plain scalars; anything else (objects, arrays, emails) is dropped. */
function scalars(src: Record<string, unknown>, fields: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const f of fields) {
    const v = src[f]
    if (v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      out[f] = v
    }
  }
  return out
}

/** Maps the records of a list through `f`; undefined when the source is not a list. */
function trimList(
  v: unknown,
  f: (r: Record<string, unknown>) => Record<string, unknown>
): Record<string, unknown>[] | undefined {
  return Array.isArray(v) ? v.filter(isRecord).map(f) : undefined
}

/** The same real id always gives the same fake, so a row, its group page and its options still match. */
function fakeId(salt: string, real: string): string {
  const h = hmac(salt, real)
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4fab-8fab-${h.slice(12, 24)}`
}

const KEY_TEXT = /^[A-Z0-9]{5}(-[A-Z0-9]{5}){2,4}$/i

function fakeKeyText(salt: string, text: unknown): string | null {
  if (text === null) return null
  if (typeof text === 'string' && KEY_TEXT.test(text)) {
    const h = hmac(salt, text).toUpperCase()
    return `FAKE1-${h.slice(0, 5)}-${h.slice(5, 10)}`
  }
  if (typeof text === 'string' && text.startsWith('http')) return 'https://example.com/claim'
  return 'FAKE TEXT'
}

function trimKey(k: Record<string, unknown>, salt: string): Record<string, unknown> {
  const out = scalars(k, [
    'id',
    'title',
    'subTitle',
    'type',
    'keyIntegrationId',
    'redeemedAt',
    'redeemable',
    'giftStatus',
    'expired'
  ])
  if (typeof out.id === 'string') out.id = fakeId(salt, out.id)
  if ('redeemedAt' in out) out.redeemedAt = out.redeemedAt ? '2020-01-01T00:00:00.000Z' : null
  if (isRecord(k.redemptionData)) {
    const rd = scalars(k.redemptionData, ['keyFormatted'])
    if ('keyFormatted' in rd) rd.keyFormatted = fakeKeyText(salt, rd.keyFormatted)
    out.redemptionData = rd
  }
  return out
}

function trimGroup(g: Record<string, unknown>, salt: string): Record<string, unknown> {
  const out = scalars(g, ['maxRedemptions', 'state'])
  const options = trimList(g.options, (o) => {
    const opt = scalars(o, ['entitlementId', 'eligible', 'outOfStock'])
    if (typeof opt.entitlementId === 'string') opt.entitlementId = fakeId(salt, opt.entitlementId)
    return opt
  })
  if (options) out.options = options
  return out
}

/** Group pages also carry redemptionGroups; list rows do not. */
function trimEntitlements(
  src: unknown,
  salt: string,
  groupPage: boolean
): Record<string, unknown> | undefined {
  if (!isRecord(src)) return undefined
  const out: Record<string, unknown> = {}
  const keys = trimList(src.keys, (k) => trimKey(k, salt))
  if (keys) out.keys = keys
  if (groupPage) {
    const groups = trimList(src.redemptionGroups, (g) => trimGroup(g, salt))
    if (groups) out.redemptionGroups = groups
  }
  return out
}

function trimLibraryItem(
  src: Record<string, unknown>,
  salt: string,
  groupPage: boolean
): Record<string, unknown> {
  const out = scalars(
    src,
    groupPage
      ? ['id', 'title', 'subTitle']
      : ['id', 'title', 'subTitle', 'itemType', 'type', 'contentId', 'productEntitlementId']
  )
  if (typeof out.id === 'string') out.id = fakeId(salt, out.id)
  if (typeof out.productEntitlementId === 'string') {
    out.productEntitlementId = fakeId(salt, out.productEntitlementId)
  }
  const entitlements = trimEntitlements(src.entitlements, salt, groupPage)
  if (entitlements) out.entitlements = entitlements
  return out
}

const keysOf = (row: Record<string, unknown>): Record<string, unknown>[] =>
  isRecord(row.entitlements) && Array.isArray(row.entitlements.keys)
    ? row.entitlements.keys.filter(isRecord)
    : []

const keySignature = (k: Record<string, unknown>): string => {
  const revealed = isRecord(k.redemptionData) && !!k.redemptionData.keyFormatted
  return `${k.keyIntegrationId}|${revealed}|${k.giftStatus}|${k.expired}|${k.redeemable}`
}

/**
 * Keeps two group pages with their rows, up to 8 rows per distinct first-key signature
 * (integration, revealed, gift, expired, redeemable) and 5 rows without keys, in list order.
 */
export function trimLibrary(
  items: unknown[],
  groups: unknown[],
  salt: string
): { items: unknown[]; groups: unknown[] } {
  const rows = items.filter(isRecord)
  const pages = groups.filter(isRecord).slice(0, 2)
  const groupIds = new Set(pages.map((g) => g.id))
  const picked = new Set<Record<string, unknown>>()
  const perSignature = new Map<string, number>()
  let withoutKeys = 0
  for (const row of rows) {
    if (groupIds.has(row.id)) {
      picked.add(row)
      continue
    }
    if (row.itemType === 'entitlement-group') continue
    const keys = keysOf(row)
    if (keys.length === 0) {
      if (withoutKeys < 5) {
        withoutKeys++
        picked.add(row)
      }
      continue
    }
    const sig = keySignature(keys[0])
    const n = perSignature.get(sig) ?? 0
    if (n < 8) {
      perSignature.set(sig, n + 1)
      picked.add(row)
    }
  }
  return {
    items: rows.filter((r) => picked.has(r)).map((r) => trimLibraryItem(r, salt, false)),
    groups: pages.map((g) => trimLibraryItem(g, salt, true))
  }
}

/** Keeps only appid and name per game from Steam's GetOwnedGames response. */
export function trimOwnedNames(raw: unknown): unknown {
  const response = isRecord(raw) && isRecord(raw.response) ? raw.response : {}
  const games = Array.isArray(response.games)
    ? response.games.filter(isRecord).map((g) => ({ appid: g.appid, name: g.name }))
    : []
  return {
    response: {
      game_count: typeof response.game_count === 'number' ? response.game_count : games.length,
      games
    }
  }
}
