import { parseRegisterKeyResponse } from '../../core/steamCodes'
import { SessionExpiredError } from '../../shared/errors'
import type { OwnedData } from '../../shared/types'
import type { HttpClient } from '../net/httpClient'
import { loginTokenExpired, steamIdFromLoginCookie } from './steamId'
import type { OwnedNamesSource } from './ownedNames'

const STORE = 'https://store.steampowered.com'
const POST_HEADERS = {
  'Content-Type': 'application/x-www-form-urlencoded',
  Accept: 'application/json, text/javascript, */*; q=0.01'
}

export class SteamApi {
  constructor(
    private readonly http: HttpClient,
    private readonly names: OwnedNamesSource,
    private readonly refreshSession: () => Promise<boolean> = async () => false
  ) {}

  /**
   * Steam's store token lasts about a day and only Steam's own pages renew it, so an expired one
   * is refreshed before use. Logged-out requests can answer HTTP 200 with empty data, which would make
   * every key look unowned, so no request goes out without a live token.
   */
  private async requireLogin(): Promise<void> {
    const live = async (): Promise<boolean> => {
      const v = await this.http.getCookie(STORE, 'steamLoginSecure')
      return !!v && steamIdFromLoginCookie(v) !== null && !loginTokenExpired(v)
    }
    if (await live()) return
    if ((await this.refreshSession()) && (await live())) return
    throw new SessionExpiredError('steam')
  }

  async getOwned(): Promise<OwnedData> {
    await this.requireLogin()
    return { names: await this.names.fetch() }
  }

  /** Redeems a key. Returns 0 on success, otherwise the Steam result code. */
  async registerKey(key: string): Promise<number> {
    await this.requireLogin()
    const sessionId = await this.http.getCookie(STORE, 'sessionid')
    if (!sessionId) throw new SessionExpiredError('steam')
    const res = await this.http.postForm(
      `${STORE}/account/ajaxregisterkey/`,
      [
        ['product_key', key],
        ['sessionid', sessionId]
      ],
      POST_HEADERS
    )
    return parseRegisterKeyResponse(res.status, res.body)
  }
}
