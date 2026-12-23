import { z } from 'zod'
import { ServiceChangedError, SessionExpiredError } from '../../shared/errors'
import type { HttpClient } from '../net/httpClient'
import { accessTokenFromLoginCookie, steamIdFromLoginCookie } from './steamId'

/** Resolves appid -> game name for the signed-in user's library. */
export interface OwnedNamesSource {
  fetch(): Promise<Map<number, string>>
}

const STORE = 'https://store.steampowered.com'
const API = 'https://api.steampowered.com'

type Res = { status: number; body: string }

const gameSchema = z.object({ appid: z.number(), name: z.string().optional() }).passthrough()
const ownedGamesSchema = z
  .object({
    response: z.object({ game_count: z.number(), games: z.array(gameSchema) }).passthrough()
  })
  .passthrough()

const userdataSchema = z
  .object({ rgOwnedApps: z.array(z.number().int().positive()).min(1) })
  .passthrough()

const FOUND = 1
const NOT_FOUND = 15
// `id` repeats the id asked for; `appid` is 0 when the app is not found.
const storeItemsSchema = z
  .object({
    response: z
      .object({
        store_items: z.array(
          z.discriminatedUnion('success', [
            z.object({
              success: z.literal(FOUND),
              id: z.number(),
              name: z.string().min(1),
              type: z.number()
            }),
            z.object({ success: z.literal(NOT_FOUND), id: z.number() })
          ])
        )
      })
      .passthrough()
  })
  .passthrough()

// Demo, beta and advertising apps can carry a game's exact name without the game being owned.
// Every other type (game, DLC, soundtrack, software...) is something a Humble key can grant.
const NOT_THE_PRODUCT = new Set([1, 12, 14])
// Steam rejects a 300-id lookup because the URL is too long.
const BATCH = 200
const PARALLEL = 4

// Errors carry only the endpoint label: the URLs here can contain the token, steamid or key.
/** Throws SessionExpiredError for status 0 (opaque redirect), 3xx, 401, 403; a plain Error for other non-2xx. */
export function checkOk(res: Res, endpoint: string): void {
  if (
    res.status === 0 ||
    (res.status >= 300 && res.status < 400) ||
    res.status === 401 ||
    res.status === 403
  ) {
    throw new SessionExpiredError('steam')
  }
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`steam ${endpoint} returned HTTP ${res.status}`)
  }
}

function parseJson<T>(body: string, schema: z.ZodType<T>, endpoint: string): T {
  let raw: unknown
  try {
    raw = JSON.parse(body)
  } catch {
    throw new ServiceChangedError('steam', endpoint)
  }
  const parsed = schema.safeParse(raw)
  if (!parsed.success) throw new ServiceChangedError('steam', endpoint)
  return parsed.data
}

/** Steam's name list is the only ownership signal, so a short or unnamed list must fail, not read as unowned. */
function toMap(
  games: { appid: number; name?: string }[],
  gameCount: number,
  label: string
): Map<number, string> {
  const nameless = games.filter((g) => !g.name).length
  // shortcut: up to 5% nameless games are tolerated, tighten if Steam ever returns many
  if (games.length === 0 || games.length < gameCount || nameless * 20 > games.length) {
    throw new ServiceChangedError('steam', label)
  }
  const out = new Map<number, string>()
  for (const g of games) if (g.name) out.set(g.appid, g.name)
  return out
}

async function getOwnedGames(
  http: HttpClient,
  query: URLSearchParams,
  label: string
): Promise<Map<number, string>> {
  const res = await http.get(`${API}/IPlayerService/GetOwnedGames/v1/?${query.toString()}`)
  checkOk(res, label)
  const { game_count, games } = parseJson(res.body, ownedGamesSchema, label).response
  return toMap(games, game_count, label)
}

/** Every app id on the account, including the DLC and delisted games GetOwnedGames leaves out. */
async function getOwnedAppIds(http: HttpClient): Promise<number[]> {
  const label = 'owned app ids'
  // Steam lets this answer be cached for an hour, which would hide a game redeemed a minute ago.
  const res = await http.get(`${STORE}/dynamicstore/userdata/`, { 'Cache-Control': 'no-cache' })
  checkOk(res, label)
  try {
    return parseJson(res.body, userdataSchema, label).rgOwnedApps
  } catch (e) {
    // A signed-out request also gets HTTP 200 with an empty list; Steam then drops the login cookie.
    if (!(await http.getCookie(STORE, 'steamLoginSecure'))) throw new SessionExpiredError('steam')
    throw e
  }
}

/** Looks up public store names: null for an app that is not a product, no entry for one Steam cannot find. */
async function lookUpNames(http: HttpClient, ids: number[]): Promise<Map<number, string | null>> {
  const label = 'app names'
  const query = new URLSearchParams({
    input_json: JSON.stringify({
      ids: ids.map((appid) => ({ appid })),
      context: { language: 'english', country_code: 'US' }
    })
  })
  const res = await http.get(`${API}/IStoreBrowseService/GetItems/v1/?${query.toString()}`)
  // No sign-in is involved here, so a refusal is not an expired session.
  if (res.status !== 200) throw new Error(`steam ${label} returned HTTP ${res.status}`)
  const items = parseJson(res.body, storeItemsSchema, label).response.store_items
  const answered = new Set(items.map((item) => item.id))
  if (!ids.every((id) => answered.has(id))) throw new ServiceChangedError('steam', label)
  const out = new Map<number, string | null>()
  for (const item of items) {
    if (item.success === FOUND) out.set(item.id, NOT_THE_PRODUCT.has(item.type) ? null : item.name)
  }
  return out
}

/**
 * Names from two Steam lists: GetOwnedGames (games only), then the public name of every other app on
 * the account. Uses the access token in Steam's login cookie (valid about a day).
 */
export class WebTokenOwnedNames implements OwnedNamesSource {
  // Public store names, so they stay valid across refreshes and accounts. Never holds ownership.
  // Apps Steam could not find are left out and asked again, in case the miss was a passing one.
  private readonly looked = new Map<number, string | null>()

  constructor(private readonly http: HttpClient) {}

  async fetch(): Promise<Map<number, string>> {
    const cookie = await this.http.getCookie(STORE, 'steamLoginSecure')
    const steamId = cookie ? steamIdFromLoginCookie(cookie) : null
    if (!cookie || !steamId) throw new SessionExpiredError('steam')
    const token = accessTokenFromLoginCookie(cookie)
    if (!token) throw new ServiceChangedError('steam', 'login token')
    const names = await getOwnedGames(
      this.http,
      new URLSearchParams({
        access_token: token,
        steamid: steamId,
        include_appinfo: '1',
        include_played_free_games: '1',
        // Steam otherwise leaves some owned games out of the list
        skip_unvetted_apps: 'false'
      }),
      'owned games (token)'
    )
    const others = (await getOwnedAppIds(this.http)).filter((id) => !names.has(id))
    await this.lookUp(others.filter((id) => !this.looked.has(id)))
    for (const id of others) {
      const name = this.looked.get(id)
      if (name) names.set(id, name)
    }
    return names
  }

  private async lookUp(ids: number[]): Promise<void> {
    const batches: number[][] = []
    for (let i = 0; i < ids.length; i += BATCH) batches.push(ids.slice(i, i + BATCH))
    for (let i = 0; i < batches.length; i += PARALLEL) {
      await Promise.all(
        batches.slice(i, i + PARALLEL).map(async (batch) => {
          const found = await lookUpNames(this.http, batch).catch(() =>
            lookUpNames(this.http, batch)
          )
          for (const [id, name] of found) this.looked.set(id, name)
        })
      )
    }
  }
}

export function createOwnedNamesSource(http: HttpClient): OwnedNamesSource {
  return new WebTokenOwnedNames(http)
}
