import { describe, expect, it } from 'vitest'
import {
  componentProps,
  describeValues,
  idFormat,
  isReadOnlyRequest,
  multipartNames,
  parseFlight,
  propertyNames,
  safeFieldName,
  safePath,
  serverActions,
  stringKind
} from '../../src/main/dev/discoverHelpers'

const LIST_ID = '60'.padEnd(42, 'a')
const REVEAL_ID = '70'.padEnd(42, 'b')

describe('isReadOnlyRequest', () => {
  const library = 'https://www.humblebundle.com/home/library'
  const post = (url: string, headers: Record<string, string> = {}): boolean =>
    isReadOnlyRequest({ method: 'POST', url, headers }, LIST_ID)
  const get = (url: string): boolean => isReadOnlyRequest({ method: 'GET', url, headers: {} }, null)

  it('allows page reads and the library listing', () => {
    expect(get(library)).toBe(true)
    expect(get('https://www.humblebundle.com/_next/static/chunks/a.js')).toBe(true)
    expect(get('https://www.humblebundle.com/api/v1/user/order')).toBe(true)
    expect(get('https://www.humblebundle.com/order/confirmation')).toBe(false)
    expect(post(library, { 'Next-Action': LIST_ID })).toBe(true)
    expect(post(library, { 'next-action': LIST_ID })).toBe(true)
  })
  it('blocks every other write, including reveal and the old endpoints', () => {
    expect(post(library, { 'Next-Action': REVEAL_ID })).toBe(false)
    expect(post(library)).toBe(false)
    expect(post('https://www.humblebundle.com/humbler/redeemkey')).toBe(false)
    expect(post('https://www.humblebundle.com/humbler/choosecontent')).toBe(false)
    expect(post('https://www.humblebundle.com/home/library/x', { 'Next-Action': REVEAL_ID })).toBe(
      false
    )
    expect(
      isReadOnlyRequest({ method: 'POST', url: library, headers: { 'Next-Action': LIST_ID } }, null)
    ).toBe(false)
    expect(isReadOnlyRequest({ method: 'DELETE', url: library, headers: {} }, LIST_ID)).toBe(false)
  })
  it('blocks sign-out, gift, account link and checkout pages, and other hosts', () => {
    for (const path of [
      '/gift/claim/x',
      '/api/auth/steam/link',
      '/membership/checkout',
      '/logout'
    ]) {
      expect(get(`https://www.humblebundle.com${path}`)).toBe(false)
    }
    expect(get('https://auth.humblebundle.com/self-service/logout')).toBe(false)
    expect(get('https://example.com/')).toBe(false)
    expect(get('not a url')).toBe(false)
  })
})

describe('describeValues', () => {
  it('never repeats a value or a private field name', () => {
    const secrets = {
      key: 'AB1CD-EF2GH-IJ3KL',
      gamekey: 'aB3dE5gH7jK9mN1p',
      email: 'someone@example.com',
      steamId: '76561198000000000',
      title: 'My Secret Game',
      machine: 'mysecretgame_steam',
      link: 'https://example.com/private',
      id: '1782dd15-ca1f-4618-89af-b83379320d6c'
    }
    const names = new Set(propertyNames('e.title;a.id;b.keyFormatted;({redemptionData:1})'))
    const text = JSON.stringify(
      describeValues(
        [
          {
            id: secrets.id,
            title: secrets.title,
            gamekey: secrets.gamekey,
            redemptionData: { keyFormatted: secrets.key },
            userEmail: secrets.email,
            steamId: secrets.steamId,
            machineName: secrets.machine,
            list: [secrets.link],
            [secrets.gamekey]: { title: secrets.title },
            [secrets.machine]: { title: secrets.title }
          }
        ],
        names
      )
    )
    for (const s of Object.values(secrets)) expect(text).not.toContain(s)
    expect(text).toContain('string:steam-key-format')
    expect(text).toContain('string:machine-name-format')
    expect(text).toContain('"unnamed"')
  })
  it('counts types across items', () => {
    const shape = describeValues([{ id: null }, { id: 3 }, {}], new Set(['id']))
    expect(shape.types).toEqual({ object: 3 })
    expect(shape.fields?.id.types).toEqual({ null: 1, number: 1 })
  })
})

describe('names, paths and kinds', () => {
  it('reports only names that cannot be an id', () => {
    const none = new Set<string>()
    expect(safeFieldName('productEntitlementId', none)).toBe('productEntitlementId')
    expect(safeFieldName('keyindex', none)).toBe('keyindex')
    expect(safeFieldName('braid', none)).toBeNull()
    expect(safeFieldName('aBcDeFgHiJkLmNoP', none)).toBeNull()
  })
  it('removes ids from paths', () => {
    expect(safePath('https://www.humblebundle.com/home/library/1782dd15-ca1f?x=secret')).toBe(
      'www.humblebundle.com/home/library/:id'
    )
    expect(safePath('nope')).toBe('(unparseable)')
  })
  it('describes an id without repeating it', () => {
    expect(idFormat('aB3dE5gH7jK9mN1p')).toBe('16 lower+upper+digit')
    expect(idFormat(null)).toBe('null')
  })
  it('reads only the field names of an upload', () => {
    const body = 'Content-Disposition: form-data; name="1_page"\r\n\r\nsecret\r\n'
    expect(multipartNames(body)).toEqual(['1_page'])
  })
  it('names a string by kind', () => {
    expect(stringKind('steam')).toBe('word:steam')
    expect(stringKind('Some title')).toBe('text')
    expect(stringKind('$D2026-01-01T00:00:00.000Z')).toBe('date')
  })
})

describe('page data', () => {
  const flight = [
    '1:"$Sreact.fragment"',
    '2:I[523832,["$1"],"AuthProvider"]',
    '3:T9,caf\u00e9: x\n4:["$","$L2",null,{"authStatus":"anonymous","children":["$","$L2",null,{"user":null}]}]',
    '5:E{"digest":"x"}',
    ''
  ].join('\n')
  it('reads rows after a text row whose length is in bytes', () => {
    const rows = parseFlight(flight)
    expect(rows.get('3')).toBe('caf\u00e9: x\n')
    expect(rows.has('5')).toBe(false)
    expect(componentProps(rows).map((c) => [c.component, Object.keys(c.props)])).toEqual([
      ['AuthProvider', ['authStatus', 'children']],
      ['AuthProvider', ['user']]
    ])
  })
  it('finds server action ids', () => {
    const js = `(0,a.createServerReference)("${LIST_ID}",a.callServer,void 0,a.findSourceMapURL,"filterUserLibrary")`
    expect(serverActions(js).get(LIST_ID)).toBe('filterUserLibrary')
  })
})
