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

/** Uses the access token in Steam's login cookie (valid about a day) with the public Web API. */
export class WebTokenOwnedNames implements OwnedNamesSource {
  constructor(private readonly http: HttpClient) {}

  async fetch(): Promise<Map<number, string>> {
    const cookie = await this.http.getCookie(STORE, 'steamLoginSecure')
    const steamId = cookie ? steamIdFromLoginCookie(cookie) : null
    if (!cookie || !steamId) throw new SessionExpiredError('steam')
    const token = accessTokenFromLoginCookie(cookie)
    if (!token) throw new ServiceChangedError('steam', 'login token')
    return getOwnedGames(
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
  }
}

export function createOwnedNamesSource(http: HttpClient): OwnedNamesSource {
  return new WebTokenOwnedNames(http)
}
