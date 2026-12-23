import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { isValidSteamKeyFormat } from '../../src/core/keys'
import { buildReviewList } from '../../src/core/review'
import { hasLeaks } from '../../src/core/sanitize'
import { parseGroupPage, parseListPage } from '../../src/main/humble/libraryData'
import type { HumbleKey, OwnedData } from '../../src/shared/types'

const DIR = join(__dirname, '../fixtures/captured')
const fileText = (name: string): string | undefined => {
  const path = join(DIR, name)
  return existsSync(path) ? readFileSync(path, 'utf8') : undefined
}
const hasFile = (name: string): boolean => fileText(name) !== undefined

type Group = { id: string; [field: string]: unknown }
type Library = { items: unknown[]; groups: Group[] }

// One flight row holding the group page's userLibraryItem, as Humble's pages send it.
const groupPageText = (g: Group): string =>
  `0:${JSON.stringify(['$', '$L2', null, { userLibraryItem: g }])}`

describe.skipIf(!hasFile('owned-names.json'))('captured owned names', () => {
  it('owned-names.json has a games array', () => {
    const owned = JSON.parse(fileText('owned-names.json') as string) as {
      response?: { games?: unknown }
    }
    expect(Array.isArray(owned.response?.games)).toBe(true)
  })
})

describe.skipIf(!hasFile('library.json'))('captured library', () => {
  // Read inside each test: the describe body also runs while the suite is skipped.
  const text = (): string => fileText('library.json') as string
  const library = (): Library => JSON.parse(text())
  const parse = (): ReturnType<typeof parseListPage> => {
    const { items } = library()
    return parseListPage({
      success: true,
      requestId: 'captured',
      pagination: { page: 1, totalPages: 1, totalDocs: items.length },
      results: items
    })
  }
  const keysOf = (): HumbleKey[] => parse().rows.flatMap((r) => r.keys)

  it('every item parses through parseListPage', () => {
    expect(parse().rows).toHaveLength(library().items.length)
  })

  it('every group page parses through parseGroupPage', () => {
    for (const g of library().groups) {
      expect(parseGroupPage(groupPageText(g), `/home/library/group/${g.id}`)).not.toBeNull()
    }
  })

  it('key ids are distinct', () => {
    const keys = keysOf()
    expect(new Set(keys.map((k) => k.id)).size).toBe(keys.length)
  })

  it('every revealed Steam key has a valid Steam key format', () => {
    const revealed = keysOf().filter((k) => k.isSteam && k.revealedKey !== null)
    expect(revealed.every((k) => isValidSteamKeyFormat(k.revealedKey))).toBe(true)
  })

  it('buildReviewList with owned-names.json gives some owned and some not owned', () => {
    const owned = JSON.parse(fileText('owned-names.json') as string) as {
      response: { games: { appid: number; name: string }[] }
    }
    const data: OwnedData = {
      names: new Map(owned.response.games.map((g) => [g.appid, g.name]))
    }
    const review = buildReviewList(keysOf(), data, new Map())
    expect(review.some((i) => i.group === 'owned')).toBe(true)
    expect(review.some((i) => i.group !== 'owned')).toBe(true)
  })

  it('keeps unrevealed gifted or expired keys out of the review list', () => {
    const keys = keysOf()
    const blocked = keys.filter((k) => k.revealedKey === null && (k.isGift || k.isExpired))
    expect(blocked.length).toBeGreaterThan(0)
    const review = buildReviewList(keys, { names: new Map() }, new Map())
    const listed = new Set(review.map((i) => i.key.id))
    expect(blocked.some((k) => listed.has(k.id))).toBe(false)
  })

  it('every unrevealed Steam key Humble will not reveal is absent or untickable', () => {
    const keys = keysOf()
    const review = buildReviewList(keys, { names: new Map() }, new Map())
    for (const k of keys) {
      if (!k.isSteam || k.revealedKey !== null || k.redeemable) continue
      const item = review.find((i) => i.key.id === k.id)
      if (item) expect(item).toMatchObject({ ticked: false, tickable: false })
      else expect(k.isGift || k.isExpired).toBe(true)
    }
  })

  it('library.json has no leaks', () => {
    expect(hasLeaks(text(), new Set())).toBe(false)
  })
})
