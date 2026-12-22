import { describe, expect, it } from 'vitest'
import { ServiceChangedError } from '../../src/shared/errors'
import { findPageKey, parseGroupPage, parseListPage } from '../../src/main/humble/libraryData'

const ITEM = '11111111-1111-4111-8111-111111111111'
const PRODUCT = '22222222-2222-4222-8222-222222222222'
const KEY_A = '33333333-3333-4333-8333-333333333333'
const KEY_B = '44444444-4444-4444-8444-444444444444'
const GROUP = '55555555-5555-4555-8555-555555555555'
const FAKE_KEY = 'AAAAA-BBBBB-CCCCC'

const key = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: KEY_A,
  keyIntegrationId: 'steam',
  ...over
})

const item = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: ITEM,
  title: 'Game Title',
  subTitle: 'Bundle One',
  itemType: 'content-entitlement',
  contentId: 'game_title',
  productEntitlementId: PRODUCT,
  entitlements: {
    keys: [key({ title: 'Game Title', redemptionData: { keyFormatted: FAKE_KEY } })]
  },
  ...over
})

const listing = (results: unknown[], over: Record<string, unknown> = {}): unknown => ({
  success: true,
  requestId: 'req-1',
  pagination: { page: 1, totalPages: 1, totalDocs: results.length },
  results,
  ...over
})

// A Next.js page: row 0 is the element carrying the item as a prop, row 2 names the component.
const page = (userLibraryItem: unknown): string =>
  [
    `0:["$","$L2",null,{"userLibraryItem":${JSON.stringify(userLibraryItem)}}]`,
    '2:I["123",[],"ProductKeysDownloads"]'
  ].join('\n')

const pageItem = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  title: 'Bundle Page',
  subTitle: 'Bundle Sub',
  entitlements: { keys: [] },
  ...over
})

const pickKey = (id: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id,
  keyIntegrationId: 'steam',
  giftStatus: 'unused',
  redemptionData: {},
  ...over
})

const revealed = { keyFormatted: FAKE_KEY }

describe('parseListPage', () => {
  it('treats a listing with no documents as empty and valid', () => {
    expect(
      parseListPage(listing([], { pagination: { page: 1, totalPages: 0, totalDocs: 0 } }))
    ).toEqual({
      rows: [],
      page: 1,
      totalPages: 0,
      totalDocs: 0,
      requestId: 'req-1'
    })
  })

  it('gives zero keys for an item whose keys array is empty', () => {
    const { rows } = parseListPage(listing([item({ entitlements: { keys: [] } })]))
    expect(rows).toEqual([{ id: ITEM, keys: [], groupPath: null }])
  })

  it('maps a group to a group path with no keys', () => {
    const { rows } = parseListPage(
      listing([item({ itemType: 'entitlement-group', entitlements: { keys: [] } })])
    )
    expect(rows).toEqual([{ id: ITEM, keys: [], groupPath: `/home/library/group/${ITEM}` }])
  })

  it('maps a key to a HumbleKey', () => {
    const [row] = parseListPage(listing([item()])).rows
    expect(row).toEqual({
      id: ITEM,
      groupPath: null,
      keys: [
        {
          id: KEY_A,
          libraryPath: `/home/library/${PRODUCT}`,
          machineName: 'game_title',
          name: 'Game Title',
          keyTypeName: 'Steam',
          isSteam: true,
          revealedKey: FAKE_KEY,
          isGift: false,
          isExpired: false,
          redeemable: false,
          bundle: 'Bundle One'
        }
      ]
    })
  })

  it('trims names, omits an empty bundle and reads gift, expiry and unrevealed state', () => {
    const [row] = parseListPage(
      listing([
        item({
          title: '  Game  ',
          subTitle: '   ',
          contentId: undefined,
          entitlements: {
            keys: [key({ title: ' Other ', giftStatus: 'gifted', expired: true, type: 'steam' })]
          }
        })
      ])
    ).rows
    expect(row.keys[0]).toEqual({
      id: KEY_A,
      libraryPath: `/home/library/${PRODUCT}`,
      machineName: null,
      name: 'Other',
      keyTypeName: 'Steam',
      isSteam: true,
      revealedKey: null,
      isGift: true,
      isExpired: true,
      redeemable: false
    })
  })

  it('names the storefront from its integration id, dropping _keyless', () => {
    const names = [
      'steam',
      'gog_keyless',
      'epic',
      'uplay',
      'origin_key',
      'nintendo_direct',
      'blizzard_keyless',
      'humble'
    ]
    const keys = names.map((n, i) =>
      key({ id: `00000000-0000-4000-8000-00000000000${i}`, keyIntegrationId: n })
    )
    const { rows } = parseListPage(listing([item({ entitlements: { keys } })]))
    expect(rows[0].keys.map((k) => k.keyTypeName)).toEqual([
      'Steam',
      'GOG',
      'Epic Games',
      'Ubisoft Connect',
      'EA App',
      'Nintendo',
      'Battle.net',
      'Other'
    ])
  })

  it('rejects a listing that does not fit, without echoing its content', () => {
    const bad: unknown[] = [
      listing([item({ itemType: 'mystery' })]),
      listing([], { pagination: undefined }),
      listing([], { success: false }),
      listing([item({ productEntitlementId: null })]),
      listing([item({ entitlements: undefined })]),
      listing([item({ entitlements: { keys: undefined } })]),
      listing([item({ entitlements: { keys: null } })])
    ]
    for (const result of bad) {
      let error: unknown
      try {
        parseListPage(result)
      } catch (e) {
        error = e
      }
      expect(error).toBeInstanceOf(ServiceChangedError)
      expect((error as ServiceChangedError).detail).toBe('library list')
      expect(String(error)).not.toContain('Game Title')
    }
  })
})

describe('toKey redeemable', () => {
  it('maps true, false and a missing flag (false)', () => {
    const redeemableOf = (over: Record<string, unknown>): boolean | undefined =>
      parseListPage(listing([item({ entitlements: { keys: [key(over)] } })])).rows[0].keys[0]
        .redeemable
    expect(redeemableOf({ redeemable: true })).toBe(true)
    expect(redeemableOf({ redeemable: false })).toBe(false)
    expect(redeemableOf({})).toBe(false)
  })
})

describe('parseGroupPage', () => {
  const groupPath = `/home/library/group/${GROUP}`

  it('returns null when no component carries the item', () => {
    expect(parseGroupPage('0:["$","$L2",null,{"other":1}]\n2:I["1",[],"X"]', groupPath)).toBeNull()
  })

  it('throws when the item does not fit the schema', () => {
    expect(() => parseGroupPage(page({ entitlements: {} }), groupPath)).toThrow(ServiceChangedError)
  })

  it('returns only the revealed keys, named and placed on the group path', () => {
    const result = parseGroupPage(
      page(
        pageItem({
          entitlements: {
            keys: [
              pickKey(KEY_A, { redemptionData: revealed }),
              pickKey(KEY_B, { title: 'Second' })
            ],
            redemptionGroups: [
              {
                maxRedemptions: 2,
                options: [
                  { entitlementId: KEY_A, eligible: true },
                  { entitlementId: KEY_B, eligible: true }
                ]
              }
            ]
          }
        })
      ),
      groupPath
    )
    expect(result?.keys).toEqual([
      {
        id: KEY_A,
        libraryPath: groupPath,
        machineName: null,
        name: 'Bundle Page',
        keyTypeName: 'Steam',
        isSteam: true,
        revealedKey: FAKE_KEY,
        isGift: false,
        isExpired: false,
        redeemable: false,
        bundle: 'Bundle Page'
      }
    ])
    expect(result?.unpicked).toBe(true)
  })

  it('reports no pick left when every pick is used', () => {
    const result = parseGroupPage(
      page(
        pageItem({
          entitlements: {
            keys: [pickKey(KEY_A, { redemptionData: revealed }), pickKey(KEY_B)],
            redemptionGroups: [
              {
                maxRedemptions: 1,
                options: [
                  { entitlementId: KEY_A, eligible: true },
                  { entitlementId: KEY_B, eligible: true }
                ]
              }
            ]
          }
        })
      ),
      groupPath
    )
    expect(result?.unpicked).toBe(false)
    expect(result?.keys.map((k) => k.id)).toEqual([KEY_A])
  })

  it('reports a pick when an eligible option is still in stock and no pick is used', () => {
    const result = parseGroupPage(
      page(
        pageItem({
          entitlements: {
            keys: [pickKey(KEY_A)],
            redemptionGroups: [
              { options: [{ entitlementId: KEY_A, eligible: true, outOfStock: false }] }
            ]
          }
        })
      ),
      groupPath
    )
    expect(result).toEqual({ keys: [], unpicked: true })
  })

  it('reports no pick when the open options are ineligible or out of stock', () => {
    const result = parseGroupPage(
      page(
        pageItem({
          entitlements: {
            keys: [pickKey(KEY_A), pickKey(KEY_B)],
            redemptionGroups: [
              {
                options: [
                  { entitlementId: KEY_A, eligible: false },
                  { entitlementId: KEY_B, eligible: true, outOfStock: true }
                ]
              }
            ]
          }
        })
      ),
      groupPath
    )
    expect(result).toEqual({ keys: [], unpicked: false })
  })

  it('treats a truthy redeemedAt as used but does not return that key', () => {
    const result = parseGroupPage(
      page(
        pageItem({
          entitlements: {
            keys: [pickKey(KEY_A, { redeemedAt: '2026-01-01' }), pickKey(KEY_B)],
            redemptionGroups: [
              {
                maxRedemptions: 1,
                options: [{ entitlementId: KEY_A }, { entitlementId: KEY_B, eligible: true }]
              }
            ]
          }
        })
      ),
      groupPath
    )
    expect(result).toEqual({ keys: [], unpicked: false })
  })

  it('reports a pick for an unrevealed key that is in no group, unless it is gifted', () => {
    const loose = parseGroupPage(
      page(pageItem({ entitlements: { keys: [pickKey(KEY_A)] } })),
      groupPath
    )
    expect(loose).toEqual({ keys: [], unpicked: true })

    const expired = parseGroupPage(
      page(pageItem({ entitlements: { keys: [pickKey(KEY_A, { expired: true })] } })),
      groupPath
    )
    expect(expired).toEqual({ keys: [], unpicked: false })

    const gifted = parseGroupPage(
      page(pageItem({ entitlements: { keys: [pickKey(KEY_A, { giftStatus: 'gifted' })] } })),
      groupPath
    )
    expect(gifted).toEqual({ keys: [], unpicked: false })
  })
})

describe('findPageKey', () => {
  const itemPage = (over: Record<string, unknown> = {}): string =>
    page(
      pageItem({
        entitlements: {
          keys: [
            pickKey(KEY_A, { redeemable: true, redemptionData: revealed }),
            pickKey(KEY_B, { giftStatus: 'gifted', keyIntegrationId: 'gog_keyless' })
          ],
          redemptionGroups: [
            { maxRedemptions: 1, options: [{ entitlementId: KEY_A }, { entitlementId: KEY_B }] }
          ]
        },
        ...over
      })
    )

  it('reads the key state and whether it is a pick', () => {
    expect(findPageKey(itemPage(), KEY_A)).toEqual({
      integration: 'steam',
      keyText: FAKE_KEY,
      redeemable: true,
      gifted: false,
      pick: true
    })
    expect(findPageKey(itemPage(), KEY_B)).toEqual({
      integration: 'gog_keyless',
      keyText: null,
      redeemable: false,
      gifted: true,
      pick: true
    })
  })

  it('is not a pick when the group has no more options than redemptions', () => {
    const text = page(
      pageItem({
        entitlements: {
          keys: [pickKey(KEY_A)],
          redemptionGroups: [{ maxRedemptions: 1, options: [{ entitlementId: KEY_A }] }]
        }
      })
    )
    expect(findPageKey(text, KEY_A)?.pick).toBe(false)
  })

  it('returns null for no item, a misfit item, or an unknown key id', () => {
    expect(findPageKey('0:["$","$L2",null,{}]\n2:I["1",[],"X"]', KEY_A)).toBeNull()
    expect(findPageKey(page({ entitlements: {} }), KEY_A)).toBeNull()
    expect(findPageKey(itemPage(), GROUP)).toBeNull()
  })
})
