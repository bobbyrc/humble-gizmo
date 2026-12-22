import { describe, expect, it } from 'vitest'
import { classifyOwnership } from '../../src/core/ownership'
import type { HttpClient } from '../../src/main/net/httpClient'
import {
  WebTokenOwnedNames,
  createOwnedNamesSource,
  type OwnedNamesSource
} from '../../src/main/steam/ownedNames'
import { SteamApi } from '../../src/main/steam/steamApi'
import {
  accessTokenFromLoginCookie,
  loginTokenExpired,
  steamIdFromLoginCookie
} from '../../src/main/steam/steamId'
import { ServiceChangedError, SessionExpiredError } from '../../src/shared/errors'
import type { HumbleKey } from '../../src/shared/types'

type Res = { status: number; body: string }
type Call = {
  method: 'GET' | 'POST'
  url: string
  form?: [string, string][]
  headers?: Record<string, string>
}

const STORE = 'https://store.steampowered.com'
const ID = '76561198000000001'
const TOKEN = 'head.pay-load_1.sig'

class FakeHttp implements HttpClient {
  calls: Call[] = []
  cookies: Record<string, string | undefined> = {
    sessionid: 'sess-1',
    steamLoginSecure: `${ID}%7C%7C${TOKEN}`
  }
  constructor(private handler: (call: Call) => Res) {}
  async get(url: string, headers?: Record<string, string>): Promise<Res> {
    const call: Call = { method: 'GET', url, headers }
    this.calls.push(call)
    return this.handler(call)
  }
  async postForm(url: string, form: [string, string][]): Promise<Res> {
    const call: Call = { method: 'POST', url, form }
    this.calls.push(call)
    return this.handler(call)
  }
  async post(): Promise<Res> {
    throw new Error('post is not used')
  }
  async getCookie(_url: string, name: string): Promise<string | undefined> {
    return this.cookies[name]
  }
}

const ok = (body: unknown): Res => ({ status: 200, body: JSON.stringify(body) })
const names = (m: [number, string][]): OwnedNamesSource => ({ fetch: async () => new Map(m) })
const ownedList = (games: { appid: number; name?: string }[], gameCount = games.length): Res =>
  ok({ response: { game_count: gameCount, games } })
const appIds = (ids: unknown): Res => ok({ rgWishlist: [], rgOwnedApps: ids })
const askedIds = (c: Call): number[] =>
  JSON.parse(new URL(c.url).searchParams.get('input_json') ?? '').ids.map(
    (i: { appid: number }) => i.appid
  )
const isLookup = (c: Call): boolean => c.url.includes('/IStoreBrowseService/GetItems/')
// Shapes seen live: a hidden app comes back with `appid: 0`, so only `id` says which one it was.
const item = (id: number, name: string, type = 4): object => ({
  item_type: 0,
  id,
  success: 1,
  visible: true,
  name,
  appid: id,
  type
})
const hidden = (id: number): object => ({
  item_type: 0,
  id,
  success: 15,
  visible: false,
  name: '',
  appid: 0
})
const items = (list: object[]): Res => ok({ response: { store_items: list } })
/** Steam as the app sees it: GetOwnedGames, then the app ids, then the name lookups. */
const steamWith =
  (games: Res, ids: Res, lookup: (asked: number[], c: Call) => Res = () => items([])) =>
  (c: Call): Res => {
    if (c.url === `${STORE}/dynamicstore/userdata/`) return ids
    return isLookup(c) ? lookup(askedIds(c), c) : games
  }
const failing = (e: unknown): OwnedNamesSource => ({
  fetch: async () => {
    throw e
  }
})

describe('steamIdFromLoginCookie', () => {
  it('reads both separators', () => {
    expect(steamIdFromLoginCookie(`${ID}%7C%7Cabc`)).toBe(ID)
    expect(steamIdFromLoginCookie(`${ID}||abc`)).toBe(ID)
  })
  it('returns null otherwise', () => {
    expect(steamIdFromLoginCookie('garbage')).toBeNull()
    expect(steamIdFromLoginCookie('')).toBeNull()
  })
})

describe('accessTokenFromLoginCookie', () => {
  it('reads the JWT after either separator', () => {
    expect(accessTokenFromLoginCookie(`${ID}%7C%7C${TOKEN}`)).toBe(TOKEN)
    expect(accessTokenFromLoginCookie(`${ID}||${TOKEN}`)).toBe(TOKEN)
  })
  it('returns null for anything that is not a JWT', () => {
    for (const v of [`${ID}%7C%7Cabc`, `${ID}%7C%7C`, `${ID}||a.b`, TOKEN, 'garbage', '']) {
      expect(accessTokenFromLoginCookie(v)).toBeNull()
    }
  })
})

const jwt = (exp: number): string =>
  `h.${Buffer.from(JSON.stringify({ exp })).toString('base64url')}.sig`
const NOW = Date.UTC(2026, 10, 5)
const loginCookie = (expSec: number): string => `${ID}%7C%7C${jwt(expSec)}`

describe('loginTokenExpired', () => {
  it('is true for a past or nearly past exp and false for a later one', () => {
    expect(loginTokenExpired(loginCookie(NOW / 1000 - 1), NOW)).toBe(true)
    expect(loginTokenExpired(loginCookie(NOW / 1000 + 30), NOW)).toBe(true)
    expect(loginTokenExpired(loginCookie(NOW / 1000 + 3600), NOW)).toBe(false)
    expect(loginTokenExpired(`${ID}||${jwt(NOW / 1000 + 3600)}`, NOW)).toBe(false)
  })
  it('treats an unreadable token as unexpired', () => {
    for (const v of [`${ID}%7C%7Cjwt`, 'garbage', '%E0%A4%A', `${ID}||a.b.c`]) {
      expect(loginTokenExpired(v, NOW)).toBe(false)
    }
  })
})

describe('SteamApi expired login token', () => {
  const expired = loginCookie(Date.now() / 1000 - 60)
  const fresh = loginCookie(Date.now() / 1000 + 3600)

  it('refreshes the session and then reads the names', async () => {
    const http = new FakeHttp(() => ok({ success: 1 }))
    http.cookies.steamLoginSecure = expired
    let refreshes = 0
    const refresh = async (): Promise<boolean> => {
      refreshes++
      http.cookies.steamLoginSecure = fresh
      return true
    }
    const owned = await new SteamApi(http, names([[7, 'Seven']]), refresh).getOwned()
    expect(refreshes).toBe(1)
    expect(owned.names.get(7)).toBe('Seven')
  })

  it('is session expired without a names request when the refresh fails', async () => {
    const http = new FakeHttp(() => ok({ success: 1 }))
    http.cookies.steamLoginSecure = expired
    let fetched = 0
    const counting: OwnedNamesSource = {
      fetch: async () => (fetched++, new Map())
    }
    const api = new SteamApi(http, counting, async () => false)
    await expect(api.getOwned()).rejects.toBeInstanceOf(SessionExpiredError)
    await expect(api.registerKey('K')).rejects.toBeInstanceOf(SessionExpiredError)
    expect(http.calls).toHaveLength(0)
    expect(fetched).toBe(0)
  })

  it('is session expired when the refresh reports success but the token is still old', async () => {
    const http = new FakeHttp(() => ok({ success: 1 }))
    http.cookies.steamLoginSecure = expired
    const api = new SteamApi(http, names([]), async () => true)
    await expect(api.getOwned()).rejects.toBeInstanceOf(SessionExpiredError)
    expect(http.calls).toHaveLength(0)
  })

  it('does not refresh a live token', async () => {
    const http = new FakeHttp(() => ok({ success: 1 }))
    http.cookies.steamLoginSecure = fresh
    let refreshes = 0
    const api = new SteamApi(http, names([]), async () => (refreshes++, true))
    expect(await api.registerKey('K')).toBe(0)
    expect(refreshes).toBe(0)
  })
})

describe('SteamApi.getOwned', () => {
  it('returns the names from the names source', async () => {
    const owned = await new SteamApi(new FakeHttp(() => ok({})), names([[1, 'One']])).getOwned()
    expect(owned).toEqual({ names: new Map([[1, 'One']]) })
  })

  it('rejects when the names source rejects, so nothing reads as unowned', async () => {
    const api = new SteamApi(
      new FakeHttp(() => ok({})),
      failing(new ServiceChangedError('steam', 'owned games'))
    )
    await expect(api.getOwned()).rejects.toBeInstanceOf(ServiceChangedError)
  })

  it('without a login cookie it is session expired and makes no request', async () => {
    for (const v of [undefined, 'garbage']) {
      const http = new FakeHttp(() => ok({}))
      http.cookies.steamLoginSecure = v
      await expect(new SteamApi(http, names([])).getOwned()).rejects.toBeInstanceOf(
        SessionExpiredError
      )
      expect(http.calls).toHaveLength(0)
    }
  })
})

describe('SteamApi.registerKey', () => {
  it('sends the exact form and returns 0 on success', async () => {
    const http = new FakeHttp(() => ok({ success: 1 }))
    const code = await new SteamApi(http, names([])).registerKey('AAAAA-BBBBB-CCCCC')
    expect(code).toBe(0)
    expect(http.calls[0].url).toBe(`${STORE}/account/ajaxregisterkey/`)
    expect(http.calls[0].form).toEqual([
      ['product_key', 'AAAAA-BBBBB-CCCCC'],
      ['sessionid', 'sess-1']
    ])
  })

  it('returns the Steam result code', async () => {
    const http = new FakeHttp(() => ok({ success: 2, purchase_result_details: 9 }))
    expect(await new SteamApi(http, names([])).registerKey('K')).toBe(9)
  })

  it('a 302 is session expired, not rate limited', async () => {
    const http = new FakeHttp(() => ({ status: 302, body: '' }))
    await expect(new SteamApi(http, names([])).registerKey('K')).rejects.toBeInstanceOf(
      SessionExpiredError
    )
  })

  it('status 0 is session expired, not rate limited', async () => {
    const http = new FakeHttp(() => ({ status: 0, body: '' }))
    await expect(new SteamApi(http, names([])).registerKey('K')).rejects.toBeInstanceOf(
      SessionExpiredError
    )
  })

  it('a missing sessionid cookie is session expired and sends nothing', async () => {
    const http = new FakeHttp(() => ok({ success: 1 }))
    http.cookies.sessionid = undefined
    await expect(new SteamApi(http, names([])).registerKey('K')).rejects.toBeInstanceOf(
      SessionExpiredError
    )
    expect(http.calls).toHaveLength(0)
  })
})

describe('WebTokenOwnedNames', () => {
  it('sends the login cookie token and steamid, mapping appid and name', async () => {
    const http = new FakeHttp(
      steamWith(
        ownedList([
          { appid: 10, name: 'Ten' },
          { appid: 11, name: 'Eleven' }
        ]),
        appIds([10, 11])
      )
    )
    const result = await new WebTokenOwnedNames(http).fetch()
    expect([...result]).toEqual([
      [10, 'Ten'],
      [11, 'Eleven']
    ])
    // Both apps are already named, so there is nothing to look up.
    expect(http.calls).toHaveLength(2)
    const u = new URL(http.calls[0].url)
    expect(u.origin + u.pathname).toBe(
      'https://api.steampowered.com/IPlayerService/GetOwnedGames/v1/'
    )
    expect(u.searchParams.get('access_token')).toBe(TOKEN)
    expect(u.searchParams.get('steamid')).toBe(ID)
    expect(u.searchParams.get('include_appinfo')).toBe('1')
    expect(u.searchParams.get('include_played_free_games')).toBe('1')
    expect(u.searchParams.get('skip_unvetted_apps')).toBe('false')
  })

  it('rejects a bad list: failed, empty, short, or mostly nameless', async () => {
    const twenty = (named: number): { appid: number; name?: string }[] =>
      Array.from({ length: 20 }, (_, i) => ({ appid: i, name: i < named ? `G${i}` : undefined }))
    const cases: [string, () => Res][] = [
      ['HTTP 500', () => ({ status: 500, body: '' })],
      ['no game_count', () => ok({ response: { games: [{ appid: 1, name: 'A' }] } })],
      ['empty', () => ownedList([], 0)],
      ['short', () => ownedList([{ appid: 1, name: 'A' }], 2)],
      ['mostly nameless', () => ownedList([{ appid: 1, name: 'A' }, { appid: 2 }], 2)],
      ['over 5% nameless', () => ownedList(twenty(18), 20)]
    ]
    for (const [, body] of cases) {
      const http = new FakeHttp(body)
      await expect(new WebTokenOwnedNames(http).fetch()).rejects.toBeInstanceOf(Error)
    }
  })

  it('accepts a full list with up to 5% nameless games', async () => {
    const games = Array.from({ length: 20 }, (_, i) => ({
      appid: i,
      name: i === 0 ? undefined : `G${i}`
    }))
    const http = new FakeHttp(steamWith(ownedList(games), appIds([1, 2])))
    expect((await new WebTokenOwnedNames(http).fetch()).size).toBe(19)
  })

  it('throws ServiceChangedError and sends nothing when the cookie holds no token', async () => {
    const http = new FakeHttp(() => ownedList([{ appid: 1, name: 'A' }]))
    http.cookies.steamLoginSecure = `${ID}%7C%7Cabc`
    await expect(new WebTokenOwnedNames(http).fetch()).rejects.toBeInstanceOf(ServiceChangedError)
    expect(http.calls).toHaveLength(0)
  })

  it('an HTML page instead of the list is ServiceChangedError', async () => {
    const http = new FakeHttp(() => ({ status: 200, body: '<!DOCTYPE html><title>Store</title>' }))
    await expect(new WebTokenOwnedNames(http).fetch()).rejects.toBeInstanceOf(ServiceChangedError)
  })

  it('a token Steam rejects is session expired', async () => {
    const http = new FakeHttp(() => ({ status: 401, body: '' }))
    await expect(new WebTokenOwnedNames(http).fetch()).rejects.toBeInstanceOf(SessionExpiredError)
  })

  it('error messages carry no token or steamid', async () => {
    const http = new FakeHttp(() => ({ status: 500, body: TOKEN }))
    const err = await new WebTokenOwnedNames(http).fetch().catch((e: Error) => e)
    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message).not.toMatch(/pay-load|7656/)
  })

  it('a missing login cookie is session expired', async () => {
    const http = new FakeHttp(() => ownedList([{ appid: 1, name: 'A' }]))
    http.cookies.steamLoginSecure = undefined
    await expect(new WebTokenOwnedNames(http).fetch()).rejects.toBeInstanceOf(SessionExpiredError)
  })
})

describe('WebTokenOwnedNames, apps GetOwnedGames leaves out', () => {
  const game = ownedList([{ appid: 1, name: 'Game' }])
  const nameAll = (asked: number[]): Res => items(asked.map((id) => item(id, `App ${id}`)))

  it('adds the names of the other owned apps, with no token or steamid in that URL', async () => {
    const http = new FakeHttp(steamWith(game, appIds([1, 2, 3]), nameAll))
    const result = await new WebTokenOwnedNames(http).fetch()
    expect([...result]).toEqual([
      [1, 'Game'],
      [2, 'App 2'],
      [3, 'App 3']
    ])
    const lookups = http.calls.filter(isLookup)
    expect(lookups.map(askedIds)).toEqual([[2, 3]])
    expect(new URL(lookups[0].url).origin).toBe('https://api.steampowered.com')
    expect(lookups[0].url).not.toMatch(/pay-load|7656/)
  })

  it('asks for the app ids past the HTTP cache', async () => {
    const http = new FakeHttp(steamWith(game, appIds([1])))
    await new WebTokenOwnedNames(http).fetch()
    const call = http.calls.find((c) => c.url.includes('userdata'))
    expect(call?.headers).toEqual({ 'Cache-Control': 'no-cache' })
  })

  it('accepts a listed game that is missing from the app ids (a played free game)', async () => {
    const http = new FakeHttp(steamWith(game, appIds([2]), nameAll))
    expect([...(await new WebTokenOwnedNames(http).fetch()).keys()]).toEqual([1, 2])
  })

  it('leaves out demos, betas and adverts, and keeps every other type', async () => {
    const types = [0, 1, 2, 3, 4, 6, 11, 12, 13, 14]
    const ids = types.map((t) => 100 + t)
    const http = new FakeHttp(
      steamWith(game, appIds(ids), (asked) =>
        items(asked.map((id) => item(id, `Type ${id - 100}`, id - 100)))
      )
    )
    const result = await new WebTokenOwnedNames(http).fetch()
    expect(types.filter((t) => result.has(100 + t))).toEqual([0, 2, 3, 4, 6, 11, 13])
  })

  it('an owned demo does not make a key for the game of the same name owned', async () => {
    const http = new FakeHttp(
      steamWith(game, appIds([1, 2, 3]), () => items([item(2, 'Sable', 1), item(3, 'Kiln', 4)]))
    )
    const owned = { names: await new WebTokenOwnedNames(http).fetch() }
    const key = (name: string): HumbleKey => ({ name }) as HumbleKey
    expect(classifyOwnership(key('Sable'), owned).ownership).toBe('not_owned')
    expect(classifyOwnership(key('Kiln'), owned).ownership).toBe('owned')
  })

  it('tolerates an app Steam says has no public page', async () => {
    const http = new FakeHttp(
      steamWith(game, appIds([1, 2, 3]), () => items([item(2, 'Two'), hidden(3)]))
    )
    expect([...(await new WebTokenOwnedNames(http).fetch()).keys()]).toEqual([1, 2])
  })

  it('asks in batches of at most 200 and covers every app', async () => {
    const ids = Array.from({ length: 1001 }, (_, i) => i + 2)
    const http = new FakeHttp(steamWith(game, appIds(ids), nameAll))
    const result = await new WebTokenOwnedNames(http).fetch()
    expect(result.size).toBe(1002)
    const asked = http.calls.filter(isLookup).map(askedIds)
    expect(asked.map((a) => a.length)).toEqual([200, 200, 200, 200, 200, 1])
    expect(asked.flat()).toEqual(ids)
  })

  it('fails the whole load when only a late batch fails, after one retry of that batch', async () => {
    const ids = Array.from({ length: 1001 }, (_, i) => i + 2)
    const http = new FakeHttp(
      steamWith(game, appIds(ids), (asked) =>
        asked.length === 1 ? { status: 500, body: '' } : nameAll(asked)
      )
    )
    await expect(new WebTokenOwnedNames(http).fetch()).rejects.toThrow('HTTP 500')
    const asked = http.calls.filter(isLookup).map((c) => askedIds(c).length)
    expect(asked).toEqual([200, 200, 200, 200, 200, 1, 1])
  })

  it('asks again for an app Steam could not find, so a passing miss is not kept', async () => {
    let n = 0
    const http = new FakeHttp(
      steamWith(game, appIds([2]), () => items([n++ === 0 ? hidden(2) : item(2, 'Two')]))
    )
    const source = new WebTokenOwnedNames(http)
    expect((await source.fetch()).has(2)).toBe(false)
    expect((await source.fetch()).get(2)).toBe('Two')
  })

  it('looks each name up once, but reads the owned apps every time', async () => {
    let ids = [1, 2, 3]
    const http = new FakeHttp((c) =>
      steamWith(game, appIds(ids), (asked) =>
        items(asked.map((id) => item(id, `App ${id}`, id === 3 ? 1 : 4)))
      )(c)
    )
    const source = new WebTokenOwnedNames(http)
    await source.fetch()
    ids = [1, 4]
    expect([...(await source.fetch()).keys()]).toEqual([1, 4])
    ids = [1, 2, 3, 4]
    expect([...(await source.fetch()).keys()]).toEqual([1, 2, 4])
    expect(http.calls.filter(isLookup).map(askedIds)).toEqual([[2, 3], [4]])
  })

  const badAnswers: [string, Res][] = [
    ['HTTP 500', { status: 500, body: '' }],
    ['HTTP 403', { status: 403, body: '' }],
    ['a web page', { status: 200, body: '<!DOCTYPE html>' }],
    ['an app missing from the answer', items([item(2, 'Two')])],
    ['an unknown result code', items([item(2, 'Two'), { ...hidden(3), success: 2 }])],
    ['a named app without a name', items([item(2, 'Two'), item(3, '')])]
  ]
  it.each(badAnswers)('retries a lookup once after %s', async (_, bad) => {
    let n = 0
    const http = new FakeHttp(
      steamWith(game, appIds([2, 3]), (asked) => (n++ === 0 ? bad : nameAll(asked)))
    )
    expect((await new WebTokenOwnedNames(http).fetch()).size).toBe(3)
    expect(n).toBe(2)
  })

  it.each(badAnswers)('fails when the retry also gets %s', async (_, bad) => {
    let n = 0
    const http = new FakeHttp(steamWith(game, appIds([2, 3]), () => (n++, bad)))
    const err = await new WebTokenOwnedNames(http).fetch().catch((e: unknown) => e)
    expect(err).toBeInstanceOf(Error)
    // No sign-in is involved in the lookup, so signing in again would not help.
    expect(err).not.toBeInstanceOf(SessionExpiredError)
    expect(n).toBe(2)
  })

  it('an empty or wrongly shaped app list is ServiceChangedError', async () => {
    for (const ids of [appIds([]), appIds({}), appIds(['1']), ok({}), ok([])]) {
      const http = new FakeHttp(steamWith(game, ids))
      await expect(new WebTokenOwnedNames(http).fetch()).rejects.toBeInstanceOf(ServiceChangedError)
    }
  })

  it('an empty app list after Steam dropped the login cookie is session expired', async () => {
    const http: FakeHttp = new FakeHttp((c) => {
      if (c.url.includes('userdata')) http.cookies.steamLoginSecure = undefined
      return steamWith(game, appIds([]))(c)
    })
    await expect(new WebTokenOwnedNames(http).fetch()).rejects.toBeInstanceOf(SessionExpiredError)
  })

  it('a redirect or refusal of the app list is session expired', async () => {
    for (const status of [0, 302, 401, 403]) {
      const http = new FakeHttp(steamWith(game, { status, body: '' }))
      await expect(new WebTokenOwnedNames(http).fetch()).rejects.toBeInstanceOf(SessionExpiredError)
    }
  })
})

describe('createOwnedNamesSource', () => {
  it('reads names through the web token', async () => {
    const http = new FakeHttp(steamWith(ownedList([{ appid: 1, name: 'A' }]), appIds([1])))
    const result = await createOwnedNamesSource(http).fetch()
    expect(result.get(1)).toBe('A')
  })
})
