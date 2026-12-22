import { describe, expect, it } from 'vitest'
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

type Res = { status: number; body: string }
type Call = { method: 'GET' | 'POST'; url: string; form?: [string, string][] }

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
  async get(url: string): Promise<Res> {
    const call: Call = { method: 'GET', url }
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
  // Steam's store answers its old token address with an HTML page, so only the list is requested.
  it('uses the login cookie token and steamid in one request, mapping appid and name', async () => {
    const http = new FakeHttp((c) =>
      c.url.startsWith(STORE)
        ? { status: 200, body: '<!DOCTYPE html><title>Store</title>' }
        : ownedList([
            { appid: 10, name: 'Ten' },
            { appid: 11, name: 'Eleven' }
          ])
    )
    const result = await new WebTokenOwnedNames(http).fetch()
    expect([...result]).toEqual([
      [10, 'Ten'],
      [11, 'Eleven']
    ])
    expect(http.calls).toHaveLength(1)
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
    const http = new FakeHttp(() => ownedList(games))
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

describe('createOwnedNamesSource', () => {
  it('reads names through the web token', async () => {
    const http = new FakeHttp(() => ownedList([{ appid: 1, name: 'A' }]))
    const result = await createOwnedNamesSource(http).fetch()
    expect(result.get(1)).toBe('A')
    expect(http.calls).toHaveLength(1)
  })
})
