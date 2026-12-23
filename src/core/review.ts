import type {
  HumbleKey,
  KeyRecord,
  OwnedData,
  ReviewGroup,
  ReviewItem,
  ReviewReason
} from '../shared/types'
import { buildTitleIndex, classifyOwnershipIndexed } from './ownership'
import type { TitleIndex } from './ownership'
import { isRetryableError } from './steamCodes'
import { normalizeTitle } from './titles'

/** runId of the placeholder records the CSV export writes when it reveals a key. */
export const EXPORT_RUN_ID = 'export'

const GROUP_ORDER: ReviewGroup[] = [
  'will_redeem',
  'maybe_owned',
  'owned',
  'failed_before',
  'done_before'
]

// A key has text when Humble shows it or a saved record holds it.
function hasText(key: HumbleKey, record: KeyRecord | undefined): boolean {
  return (key.revealedKey ?? record?.revealedKey ?? null) !== null
}

function unrevealable(key: HumbleKey, record: KeyRecord | undefined): boolean {
  return (key.isGift || key.isExpired) && !hasText(key, record)
}

function classify(key: HumbleKey, record: KeyRecord | undefined, index: TitleIndex): ReviewItem {
  const item = (
    group: ReviewGroup,
    ticked: boolean,
    tickable: boolean,
    reasons: ReviewReason[] = [],
    matchedName?: string
  ): ReviewItem => {
    const r: ReviewItem = { key, group, ticked, tickable, reasons }
    if (matchedName !== undefined) r.matchedName = matchedName
    return r
  }

  // An export-only placeholder says the key was revealed, not that anything was attempted.
  if (record && !(record.outcome === 'pending' && record.runId === EXPORT_RUN_ID)) {
    if (record.outcome === 'redeemed' || record.outcome === 'owned') {
      return item('done_before', false, false)
    }
    if (record.outcome === 'error') {
      // A null result code means the attempt never reached Steam: retryable.
      const retryable = record.resultCode === null || isRetryableError(record.resultCode)
      return retryable
        ? item('failed_before', false, true, ['retryable_error'])
        : item('failed_before', false, false, ['terminal_error'])
    }
    if (record.outcome === 'pending') return item('will_redeem', true, true)
  }

  const { ownership, matchedName } = classifyOwnershipIndexed(key, index)
  if (ownership === 'owned') return item('owned', false, true)
  if (ownership === 'maybe') return item('maybe_owned', false, true, [], matchedName)
  return item('will_redeem', true, true)
}

function markDuplicates(items: ReviewItem[]): void {
  const buckets = new Map<string, ReviewItem[]>()
  const add = (k: string, it: ReviewItem): void => {
    const b = buckets.get(k)
    if (b) b.push(it)
    else buckets.set(k, [it])
  }
  for (const it of items) {
    if (it.group !== 'will_redeem' || !it.ticked) continue
    // Titles that normalize to nothing (e.g. CJK) must not all share one bucket.
    const tokens = normalizeTitle(it.key.name)
    if (tokens.length > 0) add(`t:${tokens.join(' ')}`, it)
  }
  // An item can sit in two buckets (same id and same title). Only items still
  // ticked count as candidates, so an item unticked by one bucket is never kept
  // by another.
  for (const b of buckets.values()) {
    const live = b.filter((it) => it.ticked)
    if (live.length < 2) continue
    const keep = live.find((it) => it.key.revealedKey !== null) ?? live[0]
    for (const it of live) {
      if (it === keep) continue
      it.ticked = false
      it.reasons.push('duplicate')
    }
  }
}

export function buildReviewList(
  keys: HumbleKey[],
  owned: OwnedData,
  records: Map<string, KeyRecord>
): ReviewItem[] {
  const index = buildTitleIndex(owned)
  // Given-away or expired keys cannot be revealed on Humble: left out unless the key text is known.
  const items = keys
    .filter((k) => k.isSteam && !unrevealable(k, records.get(k.id)))
    .map((k) => classify(k, records.get(k.id), index))

  // Before duplicate marking, so an unusable copy never keeps the place of a usable one.
  for (const it of items) {
    if (!it.tickable || it.key.redeemable || hasText(it.key, records.get(it.key.id))) continue
    it.ticked = false
    it.tickable = false
    it.reasons = ['unavailable']
  }

  markDuplicates(items)

  for (const it of items) {
    if (it.key.revealedKey === null && !it.reasons.includes('unavailable')) {
      it.reasons.push('unrevealed')
    }
  }

  const rank = (g: ReviewGroup): number => GROUP_ORDER.indexOf(g)
  return items
    .map((it, i) => ({ it, i }))
    .sort(
      (a, b) =>
        rank(a.it.group) - rank(b.it.group) ||
        a.it.key.name.localeCompare(b.it.key.name) ||
        a.i - b.i
    )
    .map((x) => x.it)
}
