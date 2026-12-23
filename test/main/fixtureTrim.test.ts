import { describe, expect, it } from 'vitest'
import { trimLibrary, trimOwnedNames } from '../../src/main/dev/fixtureTrim'

type Obj = Record<string, unknown>
const SALT = 'test-salt'
const EMAIL = 'buyer@example.org'

const key = (id: string, extra: Obj = {}): Obj => ({
  id,
  title: 'Alpha',
  type: 'steam',
  keyIntegrationId: 'steam',
  redeemedAt: null,
  redeemable: true,
  giftStatus: null,
  expired: false,
  redemptionData: { keyFormatted: null },
  ...extra
})

const item = (id: string, keys: Obj[], extra: Obj = {}): Obj => ({
  id,
  title: 'Bundle',
  subTitle: 'Sub',
  itemType: 'content-entitlement',
  type: 'game',
  contentId: 'alpha_steam',
  productEntitlementId: `pe-${id}`,
  entitlements: { keys },
  ...extra
})

const group = (id: string, keys: Obj[], options: Obj[]): Obj => ({
  id,
  title: 'Choice',
  subTitle: 'Month',
  entitlements: { keys, redemptionGroups: [{ maxRedemptions: 1, state: 'open', options }] }
})

const keysIn = (row: unknown): Obj[] => (row as { entitlements: { keys: Obj[] } }).entitlements.keys
const keyText = (k: Obj): unknown => (k.redemptionData as Obj).keyFormatted

describe('trimLibrary allow-list', () => {
  it('drops unknown fields with an email at every level', () => {
    const row = item(
      'a1',
      [key('k1', { email: EMAIL, redemptionData: { keyFormatted: null, email: EMAIL } })],
      { email: EMAIL }
    )
    const page = group(
      'g1',
      [key('k2', { email: EMAIL })],
      [{ entitlementId: 'pe-a1', eligible: true, outOfStock: false, email: EMAIL }]
    )
    const out = trimLibrary([row, item('g1', [], { itemType: 'entitlement-group' })], [page], SALT)
    expect(JSON.stringify(out)).not.toContain(EMAIL)
    expect(JSON.stringify(out)).not.toContain('email')
  })

  it('keeps only the listed fields on items and keys', () => {
    const row = item('a1', [key('k1', { giftStatus: 'gifted', expired: true, secret: 'x' })])
    const [out] = trimLibrary([row], [], SALT).items as Obj[]
    expect(Object.keys(out).sort()).toEqual(
      [
        'contentId',
        'entitlements',
        'id',
        'itemType',
        'productEntitlementId',
        'subTitle',
        'title',
        'type'
      ].sort()
    )
    expect(Object.keys(keysIn(out)[0]).sort()).toEqual(
      [
        'expired',
        'giftStatus',
        'id',
        'keyIntegrationId',
        'redeemable',
        'redeemedAt',
        'title',
        'type',
        'redemptionData'
      ].sort()
    )
  })

  it('copies a field only when the source has it', () => {
    const [out] = trimLibrary([{ id: 'a1', title: 'Bundle' }], [], SALT).items as Obj[]
    expect(out).toEqual({ id: expect.any(String), title: 'Bundle' })
  })
})

describe('trimLibrary ids', () => {
  it('gives the same fake for the same real id across a row, its group page and its options', () => {
    const row = item('a1', [key('k1')])
    const page = group('g1', [key('k1')], [{ entitlementId: 'pe-a1', eligible: true }])
    const groupRow = item('g1', [], { itemType: 'entitlement-group' })
    const out = trimLibrary([row, groupRow], [page], SALT)
    const [fakeRow] = out.items as Obj[]
    const fakeGroup = out.groups[0] as Obj
    const fakeOption = ((fakeGroup.entitlements as Obj).redemptionGroups as { options: Obj[] }[])[0]
      .options[0]
    expect(keysIn(fakeRow)[0].id).toBe(keysIn(fakeGroup)[0].id)
    expect(fakeRow.productEntitlementId).toBe(fakeOption.entitlementId)
    expect(fakeRow.id).not.toBe('a1')
    expect(keysIn(fakeRow)[0].id).not.toBe('k1')
  })

  it('shapes fake ids as uuids and gives different fakes under another salt', () => {
    const row = item('a1', [key('k1')])
    const [a] = trimLibrary([row], [], SALT).items as Obj[]
    const [b] = trimLibrary([row], [], 'other-salt').items as Obj[]
    expect(a.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4fab-8fab-[0-9a-f]{12}$/)
    expect(a.id).not.toBe(b.id)
  })
})

describe('trimLibrary keyFormatted and redeemedAt', () => {
  const textOf = (value: unknown): unknown => {
    const row = item('a1', [key('k1', { redemptionData: { keyFormatted: value } })])
    const [out] = trimLibrary([row], [], SALT).items as Obj[]
    return keyText(keysIn(out)[0])
  }

  it('keeps null', () => {
    expect(textOf(null)).toBeNull()
  })

  it('turns a key into a FAKE1 key of the same shape', () => {
    expect(textOf('AAAAA-BBBBB-CCCCC')).toMatch(/^FAKE1-[A-Z0-9]{5}-[A-Z0-9]{5}$/)
    expect(textOf('AAAAA-BBBBB-CCCCC-DDDDD')).toMatch(/^FAKE1-[A-Z0-9]{5}-[A-Z0-9]{5}$/)
    expect(textOf('AAAAA-BBBBB-CCCCC')).toBe(textOf('AAAAA-BBBBB-CCCCC'))
  })

  it('replaces a link with a fixed claim link', () => {
    expect(textOf('https://humble.example/claim?token=1')).toBe('https://example.com/claim')
  })

  it('replaces any other text with FAKE TEXT', () => {
    expect(textOf('Redeem on Steam by hand')).toBe('FAKE TEXT')
  })

  it('turns redeemedAt into a fixed date or null', () => {
    const row = item('a1', [
      key('k1', { redeemedAt: '2023-03-04T05:06:07.000Z' }),
      key('k2', { redeemedAt: null })
    ])
    const [out] = trimLibrary([row], [], SALT).items as Obj[]
    expect(keysIn(out).map((k) => k.redeemedAt)).toEqual(['2020-01-01T00:00:00.000Z', null])
  })
})

describe('trimLibrary sampling', () => {
  it('keeps at most two group pages with their rows, in list order', () => {
    const rows = [
      item('g1', [], { itemType: 'entitlement-group' }),
      item('g2', [], { itemType: 'entitlement-group' }),
      item('g3', [], { itemType: 'entitlement-group' })
    ]
    const pages = ['g1', 'g2', 'g3'].map((id) => group(id, [], []))
    const out = trimLibrary(rows, pages, SALT)
    expect(out.groups).toHaveLength(2)
    expect(out.items).toHaveLength(2)
  })

  it('keeps at most 8 rows per distinct first-key signature', () => {
    const rows = Array.from({ length: 10 }, (_, i) => item(`a${i}`, [key(`k${i}`)]))
    const giftRows = Array.from({ length: 3 }, (_, i) =>
      item(`b${i}`, [key(`m${i}`, { giftStatus: 'gifted' })])
    )
    const out = trimLibrary([...rows, ...giftRows], [], SALT)
    expect(out.items).toHaveLength(8 + 3)
  })

  it('counts rows that differ only in redeemable as separate signatures', () => {
    const yes = Array.from({ length: 10 }, (_, i) =>
      item(`y${i}`, [key(`ky${i}`, { redeemable: true })])
    )
    const no = Array.from({ length: 10 }, (_, i) =>
      item(`n${i}`, [key(`kn${i}`, { redeemable: false })])
    )
    const out = trimLibrary([...yes, ...no], [], SALT)
    expect(out.items).toHaveLength(16)
  })

  it('keeps 5 rows without keys', () => {
    const rows = Array.from({ length: 7 }, (_, i) => item(`n${i}`, []))
    const out = trimLibrary(rows, [], SALT)
    expect(out.items).toHaveLength(5)
  })

  it('keeps list order', () => {
    const rows = [
      item('n1', [], { title: 'First' }),
      item('a1', [key('k1')], { title: 'Second' }),
      item('n2', [], { title: 'Third' })
    ]
    const out = trimLibrary(rows, [], SALT).items as Obj[]
    expect(out.map((r) => r.title)).toEqual(['First', 'Second', 'Third'])
    expect(keysIn(out[1])).toHaveLength(1)
  })
})

describe('trimOwnedNames', () => {
  it('keeps only appid and name per game', () => {
    const out = trimOwnedNames({
      response: {
        game_count: 2,
        games: [
          {
            appid: 10,
            name: 'Alpha',
            playtime_forever: 5,
            rtime_last_played: 9,
            img_icon_url: 'x'
          },
          { appid: 20, name: 'Beta', playtime_2weeks: 1 }
        ]
      }
    })
    expect(out).toEqual({
      response: {
        game_count: 2,
        games: [
          { appid: 10, name: 'Alpha' },
          { appid: 20, name: 'Beta' }
        ]
      }
    })
  })

  it('uses games.length when game_count is not a number', () => {
    const out = trimOwnedNames({ response: { games: [{ appid: 1, name: 'A' }] } })
    expect(out).toEqual({ response: { game_count: 1, games: [{ appid: 1, name: 'A' }] } })
  })

  it('returns an empty response for missing or invalid input', () => {
    const empty = { response: { game_count: 0, games: [] } }
    expect(trimOwnedNames(undefined)).toEqual(empty)
    expect(trimOwnedNames('text')).toEqual(empty)
    expect(trimOwnedNames({ response: 'bad' })).toEqual(empty)
    expect(trimOwnedNames({ response: { games: 'bad' } })).toEqual(empty)
  })
})
