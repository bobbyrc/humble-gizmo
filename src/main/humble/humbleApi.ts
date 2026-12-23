import { RevealUnknownError } from '../../core/revealUnknown'
import { ServiceChangedError, SessionExpiredError } from '../../shared/errors'
import type { HumbleKey } from '../../shared/types'
import type { HttpClient } from '../net/httpClient'
import { actionResult, scriptPaths, serverActions } from './flight'
import {
  findPageKey,
  parseGroupPage,
  parseListPage,
  type LibraryRow,
  type ListPage
} from './libraryData'

const ORIGIN = 'https://www.humblebundle.com'
const LIBRARY_PATH = '/home/library'
// These two names are the only server actions this class may ever send.
const LIST_ACTION = 'filterUserLibrary'
const REVEAL_ACTION = 'redeemEntitlementAction'
type ActionName = typeof LIST_ACTION | typeof REVEAL_ACTION
const PAGE_CONCURRENCY = 4
const SCRIPT_CONCURRENCY = 8
const READ_ATTEMPTS = 3
const ACTION_NOT_FOUND = 'Server action not found.'
const REVEAL_PATH = /^\/home\/library\/(group\/)?[0-9a-f-]{36}$/
const KEY_ID = /^[0-9a-f-]{36}$/
// Humble's refusals that grant nothing. Any other error kind may mean the key was revealed.
const KNOWN_REFUSALS = [
  'already_owned',
  'already_owned_on_provider',
  'region_blocked',
  'account_not_linked',
  'selection_already_made',
  'out_of_stock',
  'out_of_stock_notified',
  'sold_out',
  'expired',
  'base_game_required',
  'age_requirement_not_met',
  'not_available_yet'
]

type Res = { status: number; body: string }

export interface HumbleApiOptions {
  /** Injectable so tests do not wait. */
  sleep?: (ms: number) => Promise<void>
}

export type Library = { keys: HumbleKey[]; unpickedMonths: number; failedOrders: number }

const realSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

const isActionNotFound = (res: Res): boolean =>
  res.status === 404 && res.body.trim() === ACTION_NOT_FOUND

const isRedirect = (res: Res): boolean => res.status >= 300 && res.status < 400

const isBlocked = (e: unknown): boolean =>
  e instanceof Error && e.message.startsWith('blocked host')

/** Errors a repeated read cannot fix: expired session, changed site, or a blocked host. */
function isFatal(e: unknown): boolean {
  return e instanceof SessionExpiredError || e instanceof ServiceChangedError || isBlocked(e)
}

/**
 * Runs task(0..count-1) with at most `limit` in flight. The first error stops new tasks and is
 * rethrown once the tasks already running have settled.
 */
async function runPool(
  count: number,
  limit: number,
  task: (i: number) => Promise<void>
): Promise<void> {
  let next = 0
  // Assigned inside the workers, so TypeScript cannot follow it; the cast keeps it from narrowing to never.
  let failure = null as { error: unknown } | null
  const worker = async (): Promise<void> => {
    while (failure === null && next < count) {
      try {
        await task(next++)
      } catch (error) {
        failure ??= { error }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, count) }, worker))
  if (failure !== null) throw failure.error
}

/** The list request body. The `_1_` prefix is what makes the server honour the page number. */
function listForm(n: number): FormData {
  const form = new FormData()
  const fields: [string, string][] = [
    ['requestId', String(n)],
    ['query', ''],
    ['sort', 'aToZ'],
    ['cursor', String(50 * n)],
    ['page', String(n)],
    ['limit', '50'],
    ['hideRevealed', 'false'],
    ['hideExpired', 'false'],
    ['dateExpires', '']
  ]
  for (const [name, value] of fields) form.append('_1_' + name, value)
  form.append(
    '0',
    JSON.stringify([
      { results: [], pagination: { page: 1, totalPages: 1, totalDocs: 0 }, success: true },
      '$K1'
    ])
  )
  return form
}

export class HumbleApi {
  private readonly sleep: (ms: number) => Promise<void>
  /** Action ids by script path. A script's file name changes with its content, so the path is a safe key. */
  private readonly scripts = new Map<string, Map<string, string>>()

  constructor(
    private readonly http: HttpClient,
    opts: HumbleApiOptions = {}
  ) {
    this.sleep = opts.sleep ?? realSleep
  }

  private async session(): Promise<'authenticated' | 'anonymous'> {
    const res = await this.http.get(`${ORIGIN}/api/auth/session-status`)
    if (res.status !== 200) throw new Error(`humble session status returned HTTP ${res.status}`)
    let body: unknown = null
    try {
      body = JSON.parse(res.body)
    } catch {
      // not JSON: falls through to the changed-service error below
    }
    const status =
      typeof body === 'object' && body !== null ? (body as { status?: unknown }).status : undefined
    if (status === 'authenticated' || status === 'anonymous') return status
    throw new ServiceChangedError('humble', 'session status')
  }

  /** For a response we cannot use: a signed-out session explains it, otherwise the site changed. */
  private async unexpected(label: string): Promise<never> {
    if ((await this.session()) === 'anonymous') throw new SessionExpiredError('humble')
    throw new ServiceChangedError('humble', label)
  }

  private async readPage(path: string, label: string): Promise<string> {
    const res = await this.http.get(`${ORIGIN}${path}?_rsc`, { RSC: '1' })
    if (res.status === 200) return res.body
    if (isRedirect(res) || [401, 403, 404].includes(res.status)) return this.unexpected(label)
    throw new Error(`humble ${label} returned HTTP ${res.status}`)
  }

  private async scriptActions(path: string): Promise<Map<string, string>> {
    const cached = this.scripts.get(path)
    if (cached) return cached
    const res = await this.http.get(ORIGIN + path)
    if (res.status !== 200) throw new Error(`humble script returned HTTP ${res.status}`)
    const actions = serverActions(res.body)
    this.scripts.set(path, actions)
    return actions
  }

  /** The id of the server action with this name, or null when none or several different ids carry it. */
  private async actionId(pageText: string, name: ActionName): Promise<string | null> {
    const paths = scriptPaths(pageText)
    const found = new Set<string>()
    let next = 0
    const worker = async (): Promise<void> => {
      while (found.size === 0 && next < paths.length) {
        for (const [id, actionName] of await this.scriptActions(paths[next++])) {
          if (actionName === name) found.add(id)
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(SCRIPT_CONCURRENCY, paths.length) }, worker))
    return found.size === 1 ? [...found][0] : null
  }

  /** Repeats a read after a temporary failure: 2s, then 4s. */
  private async withRetry<T>(fn: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await fn()
      } catch (e) {
        if (isFatal(e) || attempt >= READ_ATTEMPTS) throw e
        await this.sleep(2000 * attempt)
      }
    }
  }

  private async readAction(
    path: string,
    name: ActionName,
    label: string
  ): Promise<{ page: string; id: string }> {
    return this.withRetry(async () => {
      const page = await this.readPage(path, label)
      const id = await this.actionId(page, name)
      if (id === null) return this.unexpected(label)
      return { page, id }
    })
  }

  private post(
    path: string,
    id: string,
    body: string | FormData,
    extra: Record<string, string>
  ): Promise<Res> {
    return this.http.post(ORIGIN + path, body, {
      'Next-Action': id,
      Accept: 'text/x-component',
      Origin: ORIGIN,
      ...extra
    })
  }

  /** One list page. A stale action id is looked up once per loadLibrary, shared by all pages. */
  private async listPage(n: number, state: ListState): Promise<ListPage> {
    return this.withRetry(async () => {
      let looked = false
      for (;;) {
        const sentId = state.id
        const res = await this.post(LIBRARY_PATH, sentId, listForm(n), {})
        if (!isActionNotFound(res)) return this.listAnswer(res, n)
        if (looked) return this.unexpected('library list')
        looked = true
        if (state.id === sentId) {
          state.lookup ??= this.readAction(LIBRARY_PATH, LIST_ACTION, 'library list').then((r) => {
            state.id = r.id
          })
          await state.lookup
        }
      }
    })
  }

  private async listAnswer(res: Res, n: number): Promise<ListPage> {
    if (res.status !== 200) {
      if (isRedirect(res) || [401, 403, 404].includes(res.status)) {
        return this.unexpected('library list')
      }
      throw new Error(`humble library list returned HTTP ${res.status}`)
    }
    const result = actionResult(res.body)
    if (result === null) return this.unexpected('library list')
    if (result.success === false) {
      if (result.retryable === true) throw new Error('humble library list failed, retryable')
      return this.unexpected('library list')
    }
    const page = parseListPage(result)
    if (page.page !== n || page.requestId !== String(n)) {
      throw new ServiceChangedError('humble', 'library list')
    }
    return page
  }

  /**
   * Loads every list page. `consistent` means the distinct row ids match totalDocs and every
   * page reports the same totals, so the library did not change under the load.
   */
  private async listAll(
    state: ListState,
    onRows: (loaded: number, totalDocs: number) => void
  ): Promise<{ rows: LibraryRow[]; consistent: boolean }> {
    state.id = (await this.readAction(LIBRARY_PATH, LIST_ACTION, 'library list')).id
    const first = await this.listPage(1, state)
    const pages: ListPage[] = [first]
    let loaded = first.rows.length
    onRows(loaded, first.totalDocs)
    await runPool(Math.max(0, first.totalPages - 1), PAGE_CONCURRENCY, async (i) => {
      const page = await this.listPage(i + 2, state)
      pages[i + 1] = page
      loaded += page.rows.length
      onRows(loaded, first.totalDocs)
    })
    const rows = pages.flatMap((p) => p.rows)
    const consistent =
      new Set(rows.map((r) => r.id)).size === first.totalDocs &&
      pages.every((p) => p.totalDocs === first.totalDocs && p.totalPages === first.totalPages)
    return { rows, consistent }
  }

  /** Loads the whole library and then each group page. Session and changed-site errors throw. */
  async loadLibrary(onProgress?: (done: number, total: number) => void): Promise<Library> {
    if ((await this.session()) !== 'authenticated') throw new SessionExpiredError('humble')
    const state: ListState = { id: '', lookup: null }
    let rowsDone = 0
    let totalDocs = 0
    let groupCount = 0
    let groupsDone = 0
    const report = (): void => {
      const total = totalDocs + groupCount
      onProgress?.(Math.min(rowsDone + groupsDone, total), total)
    }
    const onRows = (loaded: number, docs: number): void => {
      rowsDone = loaded
      totalDocs = docs
      report()
    }

    let list = await this.listAll(state, onRows)
    if (!list.consistent) {
      rowsDone = 0
      list = await this.listAll(state, onRows)
      if (!list.consistent) throw new ServiceChangedError('humble', 'library count')
    }

    const groupPaths = list.rows.flatMap((r) => (r.groupPath === null ? [] : [r.groupPath]))
    groupCount = groupPaths.length
    report()
    const groups: ({ keys: HumbleKey[]; unpicked: boolean } | null)[] = new Array(
      groupPaths.length
    ).fill(null)
    let failedOrders = 0
    await runPool(groupPaths.length, PAGE_CONCURRENCY, async (i) => {
      try {
        const text = await this.withRetry(() => this.readPage(groupPaths[i], 'group page'))
        const parsed = parseGroupPage(text, groupPaths[i])
        if (parsed === null) return this.unexpected('group page')
        groups[i] = parsed
      } catch (e) {
        if (isFatal(e)) throw e
        failedOrders++
      }
      groupsDone++
      report()
    })

    const byId = new Map<string, HumbleKey>()
    const all = [...list.rows.flatMap((r) => r.keys), ...groups.flatMap((g) => g?.keys ?? [])]
    for (const k of all) if (!byId.has(k.id)) byId.set(k.id, k)
    return {
      keys: [...byId.values()],
      unpickedMonths: groups.filter((g) => g?.unpicked).length,
      failedOrders
    }
  }

  /**
   * Reveals one key on Humble. IRREVERSIBLE on a real account: a reveal uses up the key.
   * - A key that is already revealed, or that must not be revealed, is answered without a POST.
   * - A key with redeemable false is never sent to Humble at all: it answers null.
   * - The reveal POST is sent once. Only "action not found" (nothing ran) allows a second one.
   * - Any answer we cannot read, or a lost connection, is RevealUnknownError: never retry it.
   */
  async revealKey(k: HumbleKey): Promise<string | null> {
    if (!REVEAL_PATH.test(k.libraryPath) || !KEY_ID.test(k.id)) {
      throw new ServiceChangedError('humble', 'reveal')
    }
    if (!k.redeemable) return null
    let staleId: string | null = null
    for (;;) {
      const page = await this.readPage(k.libraryPath, 'key page')
      const key = findPageKey(page, k.id)
      if (key === null) return this.unexpected('key page')
      if (key.keyText !== null) return key.keyText
      const integration = key.integration
      // A "_keyless" integration would grant the game to a linked account, not show a key.
      if (
        !key.redeemable ||
        key.gifted ||
        key.pick ||
        integration === null ||
        integration.endsWith('_keyless')
      ) {
        return null
      }
      const id = await this.actionId(page, REVEAL_ACTION)
      if (id === null || id === staleId) return this.unexpected('reveal action')
      const res = await this.sendReveal(k.libraryPath, id, JSON.stringify([k.id, integration]))
      if (!isActionNotFound(res)) return this.revealOutcome(res)
      if (staleId !== null) throw new ServiceChangedError('humble', 'reveal action')
      staleId = id
    }
  }

  /** The only place the reveal POST is sent. Any failure here may have revealed the key. */
  private async sendReveal(path: string, id: string, body: string): Promise<Res> {
    try {
      return await this.post(path, id, body, { 'Content-Type': 'text/plain;charset=UTF-8' })
    } catch (e) {
      if (isBlocked(e)) throw e
      throw new RevealUnknownError()
    }
  }

  private async revealOutcome(res: Res): Promise<string | null> {
    if (isRedirect(res) || res.status === 401 || res.status === 403) {
      let state: 'authenticated' | 'anonymous'
      try {
        state = await this.session()
      } catch {
        throw new RevealUnknownError()
      }
      if (state === 'anonymous') throw new SessionExpiredError('humble')
      throw new RevealUnknownError()
    }
    if (res.status !== 200) throw new RevealUnknownError()
    const result = actionResult(res.body)
    if (result === null || typeof result.success !== 'boolean') throw new RevealUnknownError()
    if (result.success) {
      if (typeof result.key === 'string' && result.key !== '') return result.key
      // Granted, but the key text is not there yet: it may be revealed, so do not send again.
      throw new RevealUnknownError()
    }
    if (result.errorKind === 'sign_in_required') {
      if ((await this.session()) === 'anonymous') throw new SessionExpiredError('humble')
      return null
    }
    if (typeof result.errorKind === 'string' && KNOWN_REFUSALS.includes(result.errorKind)) {
      return null
    }
    throw new RevealUnknownError()
  }
}

type ListState = { id: string; lookup: Promise<void> | null }
