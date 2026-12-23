import { describe, expect, it } from 'vitest'
import { HumbleApi } from '../../src/main/humble/humbleApi'
import type { HttpClient } from '../../src/main/net/httpClient'
import { RevealUnknownError } from '../../src/core/revealUnknown'
import { ServiceChangedError, SessionExpiredError } from '../../src/shared/errors'
import type { HumbleKey } from '../../src/shared/types'

type Res = { status: number; body: string }
type Obj = Record<string, unknown>
type Call = {
  method: 'GET' | 'POST'
  url: string
  headers?: Record<string, string>
  body?: string | FormData
}

const ORIGIN = 'https://www.humblebundle.com'
const KEY_TEXT = 'AAAAA-BBBBB-CCCCC'
const NOT_FOUND: Res = { status: 404, body: 'Server action not found.' }
const REDIRECT: Res = { status: 302, body: '' }
const ok = (body: string): Res => ({ status: 200, body })

const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const product = (n: number, keys: Obj[] = [keyObj(n)]): Obj => ({
  id: uuid(n),
  title: `Game ${n}`,
  subTitle: 'Bundle',
  itemType: 'content-entitlement',
  contentId: `game_${n}`,
  productEntitlementId: uuid(n + 1000),
  entitlements: { keys }
})
const keyObj = (n: number, extra: Obj = {}): Obj => ({
  id: uuid(n + 2000),
  keyIntegrationId: 'steam',
  giftStatus: 'not_gifted',
  redeemable: true,
  redeemedAt: null,
  redemptionData: null,
  expired: false,
  ...extra
})
const groupItem = (n: number): Obj => ({
  id: uuid(n),
  title: `Group ${n}`,
  itemType: 'entitlement-group',
  entitlements: { keys: [] }
})
const revealedKey = { keyFormatted: KEY_TEXT }

/** Flight text for one page object: the component props carry it as `userLibraryItem`. */
const pageFlight = (item: Obj): string =>
  `1:${JSON.stringify(['$', '$L2', null, { userLibraryItem: item }])}\n`
const actionFlight = (result: unknown): string =>
  `0:${JSON.stringify({ a: '$@1' })}\n1:${JSON.stringify(result)}\n`

/** A fake Humble that answers like the server: a fixed set of server action ids, and a version per id set. */
class FakeHumble implements HttpClient {
  calls: Call[] = []
  signedIn = true
  sessionReply: Res | null = null
  items: Obj[] = []
  groups = new Map<string, Obj>()
  listId = ''
  revealId = ''
  revealName = 'redeemEntitlementAction'
  version = 0
  private ids = 0
  /** Runs before each list request is checked, so a test can change the library or the ids mid-load. */
  beforeList?: (page: number) => void
  listReply?: (page: number) => Res | undefined
  /** Returns a reply, throws to simulate a lost connection, or undefined for a success. */
  revealReply?: (body: string) => Res | Error | undefined
  groupFailures = 0

  constructor() {
    this.rotate('list')
    this.rotate('reveal')
  }

  rotate(which: 'list' | 'reveal'): void {
    this.ids += 1
    const id = this.ids.toString(16).padStart(40, '0')
    if (which === 'list') this.listId = id
    else this.revealId = id
    this.version += 1
  }

  async postForm(): Promise<Res> {
    throw new Error('not used by HumbleApi')
  }

  async getCookie(): Promise<string | undefined> {
    return undefined
  }

  revealPosts(): Call[] {
    return this.calls.filter(
      (c) => c.method === 'POST' && c.url.startsWith(`${ORIGIN}/home/library/`)
    )
  }

  private script(): string {
    return (
      `(0,r.createServerReference)("${this.listId}",r.callServer,void 0,r.findSourceMapURL,"filterUserLibrary")` +
      `(0,r.createServerReference)("${this.revealId}",r.callServer,void 0,r.findSourceMapURL,"${this.revealName}")`
    )
  }

  private page(body: string): string {
    return `9:"/_next/static/chunks/v${this.version}.js"\n${body}`
  }

  async get(url: string, headers?: Record<string, string>): Promise<Res> {
    this.calls.push({ method: 'GET', url, headers })
    if (url === `${ORIGIN}/api/auth/session-status`) {
      if (this.sessionReply) return this.sessionReply
      return ok(JSON.stringify({ status: this.signedIn ? 'authenticated' : 'anonymous' }))
    }
    if (url === `${ORIGIN}/_next/static/chunks/v${this.version}.js`) return ok(this.script())
    if (!url.startsWith(`${ORIGIN}/home/library`) || !url.endsWith('?_rsc'))
      return { status: 404, body: '' }
    if (!this.signedIn) return REDIRECT
    if (headers?.RSC !== '1') return ok('<html></html>')
    const path = url.slice(ORIGIN.length, -'?_rsc'.length)
    if (path === '/home/library') return ok(this.page(''))
    const group = /^\/home\/library\/group\/(.+)$/.exec(path)
    const item = group ? this.groups.get(group[1]) : undefined
    const found = item ?? this.items.find((i) => path === `/home/library/${i.productEntitlementId}`)
    if (!found) return { status: 404, body: '' }
    if (group && this.groupFailures > 0) {
      this.groupFailures -= 1
      return { status: 500, body: 'oops' }
    }
    return ok(this.page(pageFlight(found)))
  }

  async post(url: string, body: string | FormData, headers: Record<string, string>): Promise<Res> {
    this.calls.push({ method: 'POST', url, headers, body })
    if (url === `${ORIGIN}/home/library`) return this.list(body as FormData, headers)
    if (url.startsWith(`${ORIGIN}/home/library/`)) return this.reveal(body as string, headers)
    return { status: 404, body: '' }
  }

  private list(form: FormData, headers: Record<string, string>): Res {
    const prefixed = form.has('_1_page')
    const page = prefixed ? Number(form.get('_1_page')) : 1
    this.beforeList?.(page)
    if (headers['Next-Action'] !== this.listId) return NOT_FOUND
    const reply = this.listReply?.(page)
    if (reply) return reply
    if (!this.signedIn) return REDIRECT
    const requestId = prefixed ? String(form.get('_1_requestId')) : '1'
    const results = this.items.slice(50 * (page - 1), 50 * page)
    const totalPages = Math.ceil(this.items.length / 50)
    return ok(
      actionFlight({
        success: true,
        requestId,
        pagination: { page, totalPages, totalDocs: this.items.length },
        results
      })
    )
  }

  private reveal(body: string, headers: Record<string, string>): Res {
    if (headers['Next-Action'] !== this.revealId) return NOT_FOUND
    const reply = this.revealReply?.(body)
    if (reply instanceof Error) throw reply
    if (reply) return reply
    return ok(actionFlight({ success: true, key: KEY_TEXT }))
  }
}

/** A library with 51 product keys and one group that holds a revealed key and an unpicked one. */
function library(): FakeHumble {
  const http = new FakeHumble()
  http.items = Array.from({ length: 51 }, (_, i) => product(i + 1))
  http.items.push(groupItem(700))
  http.groups.set(uuid(700), {
    title: 'Group 700',
    entitlements: {
      keys: [keyObj(700, { redemptionData: revealedKey }), keyObj(701)]
    }
  })
  return http
}

const hk = (n: number): HumbleKey => ({
  id: uuid(n + 2000),
  libraryPath: `/home/library/${uuid(n + 1000)}`,
  machineName: `game_${n}`,
  name: `Game ${n}`,
  keyTypeName: 'Steam',
  isSteam: true,
  revealedKey: null,
  isGift: false,
  isExpired: false,
  redeemable: true,
  bundle: 'Bundle'
})

const noSleep = async (): Promise<void> => {}
const apiFor = (http: FakeHumble): HumbleApi => new HumbleApi(http, { sleep: noSleep })

describe('loadLibrary', () => {
  it('lists every page, then the groups, without repeated keys', async () => {
    const http = library()
    const progress: [number, number][] = []
    const lib = await apiFor(http).loadLibrary((done, total) => progress.push([done, total]))
    expect(lib.keys).toHaveLength(52)
    expect(new Set(lib.keys.map((k) => k.id)).size).toBe(52)
    expect(lib.keys[0].id).toBe(uuid(2001))
    expect(lib.unpickedMonths).toBe(1)
    expect(lib.failedOrders).toBe(0)
    expect(
      http.calls.filter((c) => c.url === `${ORIGIN}/home/library` && c.method === 'POST')
    ).toHaveLength(2)
    expect(progress.every(([done, total]) => done <= total)).toBe(true)
    expect(progress.at(-1)).toEqual([53, 53])
  })

  it('shares one id lookup when several pages in flight hit a stale id', async () => {
    const http = library()
    http.items = Array.from({ length: 201 }, (_, i) => product(i + 1))
    let rotated = false
    http.beforeList = (page) => {
      if (page >= 2 && !rotated) {
        rotated = true
        http.rotate('list')
      }
    }
    const lib = await apiFor(http).loadLibrary()
    expect(lib.keys).toHaveLength(201)
    const libraryReads = http.calls.filter((c) => c.url === `${ORIGIN}/home/library?_rsc`)
    expect(libraryReads).toHaveLength(2)
  })

  it('loads the whole list once more when the library changed during the load', async () => {
    const http = library()
    let changed = false
    http.beforeList = (page) => {
      if (page === 2 && !changed) {
        changed = true
        http.items.push(product(99))
      }
    }
    const lib = await apiFor(http).loadLibrary()
    expect(lib.keys).toHaveLength(53)
  })

  it('fails with a changed library count when two loads are inconsistent', async () => {
    const http = library()
    http.beforeList = (page) => {
      if (page === 2) http.items.push(product(99 + http.items.length))
    }
    const err = await apiFor(http)
      .loadLibrary()
      .catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ServiceChangedError)
    expect((err as ServiceChangedError).detail).toBe('library count')
  })

  it('looks up a stale list action id again and carries on', async () => {
    const http = library()
    let rotated = false
    http.beforeList = (page) => {
      if (page === 1 && !rotated) {
        rotated = true
        http.rotate('list')
      }
    }
    const lib = await apiFor(http).loadLibrary()
    expect(lib.keys).toHaveLength(52)
  })

  it('fails with a changed site when a stale id is still stale after the lookup', async () => {
    const http = library()
    http.beforeList = () => http.rotate('list')
    const err = await apiFor(http)
      .loadLibrary()
      .catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ServiceChangedError)
  })

  it('is a session error when signed out before listing', async () => {
    const http = library()
    http.signedIn = false
    await expect(apiFor(http).loadLibrary()).rejects.toBeInstanceOf(SessionExpiredError)
  })

  it('is a session error when signed out during listing', async () => {
    const http = library()
    http.beforeList = () => {
      http.signedIn = false
    }
    await expect(apiFor(http).loadLibrary()).rejects.toBeInstanceOf(SessionExpiredError)
  })

  it('is a changed site when a signed-in list answer is not recognised', async () => {
    const http = library()
    http.listReply = () => ok('not page data')
    await expect(apiFor(http).loadLibrary()).rejects.toBeInstanceOf(ServiceChangedError)
  })

  it('accepts an empty library', async () => {
    const http = new FakeHumble()
    expect(await apiFor(http).loadLibrary()).toEqual({
      keys: [],
      unpickedMonths: 0,
      failedOrders: 0
    })
  })

  it('retries a temporary group page failure', async () => {
    const http = library()
    http.groupFailures = 1
    const lib = await apiFor(http).loadLibrary()
    expect(lib.keys).toHaveLength(52)
    expect(lib.failedOrders).toBe(0)
  })

  it('counts a group page that keeps failing and goes on', async () => {
    const http = library()
    http.groupFailures = 99
    const lib = await apiFor(http).loadLibrary()
    expect(lib.keys).toHaveLength(51)
    expect(lib.failedOrders).toBe(1)
  })
})

describe('revealKey', () => {
  it('sends one reveal with the key id and integration, and returns the key', async () => {
    const http = library()
    expect(await apiFor(http).revealKey(hk(1))).toBe(KEY_TEXT)
    const posts = http.revealPosts()
    expect(posts).toHaveLength(1)
    expect(posts[0].body).toBe(JSON.stringify([uuid(2001), 'steam']))
    expect(posts[0].headers?.['Next-Action']).toBe(http.revealId)
  })

  it('returns an already revealed key without sending', async () => {
    const http = library()
    http.items[0] = product(1, [keyObj(1, { redemptionData: revealedKey })])
    expect(await apiFor(http).revealKey(hk(1))).toBe(KEY_TEXT)
    expect(http.revealPosts()).toHaveLength(0)
  })

  it.each([
    ['not redeemable', { redeemable: false }],
    ['gifted', { giftStatus: 'gifted' }],
    ['keyless', { keyIntegrationId: 'steam_keyless' }],
    ['no integration', { keyIntegrationId: null }]
  ])('sends nothing for a key that is %s', async (_, extra) => {
    const http = library()
    http.items[0] = product(1, [keyObj(1, extra)])
    expect(await apiFor(http).revealKey(hk(1))).toBeNull()
    expect(http.revealPosts()).toHaveLength(0)
  })

  it('sends nothing for a pick the user has not made', async () => {
    const http = library()
    http.items[0] = product(1, [keyObj(1)])
    http.items[0].entitlements = {
      keys: [keyObj(1)],
      redemptionGroups: [
        {
          maxRedemptions: 1,
          options: [{ entitlementId: uuid(2001) }, { entitlementId: uuid(9999) }]
        }
      ]
    }
    expect(await apiFor(http).revealKey(hk(1))).toBeNull()
    expect(http.revealPosts()).toHaveLength(0)
  })

  it('does not use an action whose name only contains the reveal name', async () => {
    const http = library()
    http.revealName = 'redeemEntitlementActionOld'
    await expect(apiFor(http).revealKey(hk(1))).rejects.toBeInstanceOf(ServiceChangedError)
    expect(http.revealPosts()).toHaveLength(0)
  })

  it('never sends a reveal for a key Humble will not reveal', async () => {
    const http = library()
    expect(await apiFor(http).revealKey({ ...hk(1), redeemable: false })).toBeNull()
    expect(http.calls).toHaveLength(0)
  })

  it('refuses a key path that does not look like Humble', async () => {
    const http = library()
    await expect(
      apiFor(http).revealKey({ ...hk(1), libraryPath: '/home/library/x' })
    ).rejects.toBeInstanceOf(ServiceChangedError)
    expect(http.calls).toHaveLength(0)
  })

  it('is a session error, with no reveal, when signed out on the key page', async () => {
    const http = library()
    http.signedIn = false
    await expect(apiFor(http).revealKey(hk(1))).rejects.toBeInstanceOf(SessionExpiredError)
    expect(http.revealPosts()).toHaveLength(0)
  })

  it('looks up a stale reveal id once and reveals with the new one', async () => {
    const http = library()
    let first = true
    http.revealReply = () => {
      if (!first) return undefined
      first = false
      http.rotate('reveal')
      return NOT_FOUND
    }
    expect(await apiFor(http).revealKey(hk(1))).toBe(KEY_TEXT)
    expect(http.revealPosts()).toHaveLength(2)
  })

  it('fails with a changed site when the reveal id is stale twice, with nothing revealed', async () => {
    const http = library()
    http.revealReply = () => {
      http.rotate('reveal')
      return NOT_FOUND
    }
    await expect(apiFor(http).revealKey(hk(1))).rejects.toBeInstanceOf(ServiceChangedError)
    expect(http.revealPosts()).toHaveLength(2)
  })

  it('treats a rejection that is not a blocked host as unknown', async () => {
    const http = library()
    http.revealReply = () => new Error('socket hang up')
    await expect(apiFor(http).revealKey(hk(1))).rejects.toBeInstanceOf(RevealUnknownError)
    expect(http.revealPosts()).toHaveLength(1)
  })

  it('rethrows a blocked host without calling it unknown', async () => {
    const http = library()
    http.revealReply = () => new Error('blocked host: evil.example.com')
    const err = await apiFor(http)
      .revealKey(hk(1))
      .catch((e: unknown) => e)
    expect(err).not.toBeInstanceOf(RevealUnknownError)
    expect((err as Error).message).toBe('blocked host: evil.example.com')
    expect(http.revealPosts()).toHaveLength(1)
  })

  it.each<[string, Res | null]>([
    ['a 500', { status: 500, body: 'oops' }],
    ['a page that is not data', ok('nope')],
    ['a success without a key', ok(actionFlight({ success: true }))],
    ['a success with a non-boolean flag', ok(actionFlight({ success: 'yes' }))],
    ['a failure with the generic kind', ok(actionFlight({ success: false, errorKind: 'generic' }))],
    [
      'a failure with provider_failure',
      ok(actionFlight({ success: false, errorKind: 'provider_failure' }))
    ],
    ['a failure with no kind', ok(actionFlight({ success: false }))],
    [
      'a failure with a kind nobody has seen',
      ok(actionFlight({ success: false, errorKind: 'made_up' }))
    ],
    ['a redirect while signed in', REDIRECT]
  ])('treats %s as unknown and sends once', async (_, reply) => {
    const http = library()
    http.revealReply = () => reply ?? undefined
    await expect(apiFor(http).revealKey(hk(1))).rejects.toBeInstanceOf(RevealUnknownError)
    expect(http.revealPosts()).toHaveLength(1)
  })

  it('treats a redirect as unknown when the session status cannot be read', async () => {
    const http = library()
    http.revealReply = () => REDIRECT
    http.sessionReply = { status: 500, body: '' }
    await expect(apiFor(http).revealKey(hk(1))).rejects.toBeInstanceOf(RevealUnknownError)
    expect(http.revealPosts()).toHaveLength(1)
  })

  it('is a session error when a redirect comes with a signed-out session', async () => {
    const http = library()
    http.revealReply = () => {
      http.signedIn = false
      return REDIRECT
    }
    await expect(apiFor(http).revealKey(hk(1))).rejects.toBeInstanceOf(SessionExpiredError)
    expect(http.revealPosts()).toHaveLength(1)
  })

  it('is a session error for sign_in_required when signed out, and null when signed in', async () => {
    const http = library()
    http.revealReply = () => {
      http.signedIn = false
      return ok(actionFlight({ success: false, errorKind: 'sign_in_required' }))
    }
    await expect(apiFor(http).revealKey(hk(1))).rejects.toBeInstanceOf(SessionExpiredError)

    const signedIn = library()
    signedIn.revealReply = () => ok(actionFlight({ success: false, errorKind: 'sign_in_required' }))
    expect(await apiFor(signedIn).revealKey(hk(1))).toBeNull()
    expect(signedIn.revealPosts()).toHaveLength(1)
  })

  it('returns null for a known refusal', async () => {
    const http = library()
    http.revealReply = () => ok(actionFlight({ success: false, errorKind: 'sold_out' }))
    expect(await apiFor(http).revealKey(hk(1))).toBeNull()
    expect(http.revealPosts()).toHaveLength(1)
  })
})
