import { app, BrowserWindow, session } from 'electron'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { extractKeys } from '../../core/keys'
import { fetchManual } from '../net/sessionHttpClient'
import { isAllowedSignInNavigation, PARTITIONS } from '../windows/signInUrls'
import {
  componentProps,
  describeValues,
  idFormat,
  isReadOnlyRequest,
  multipartNames,
  parseFlight,
  propertyNames,
  READ_ACTION,
  safePath,
  serverActions,
  stringKind,
  tally,
  type ComponentProps,
  type Shape
} from './discoverHelpers'

/**
 * Dev tool (GIZMO_DISCOVER=sign-in, resume, follow-up or signed-out): maps Humble's signed-in site without changing anything on it.
 * After sign-in a guard cancels every request that is not a read. The report holds only paths,
 * statuses, field names, types and counts; raw responses stay in memory and are never logged.
 */
const HUMBLE = 'https://www.humblebundle.com'
const PAGE_LIMIT = 100
const ORDER_FIELDS = /entitle|gamekey|purchase|order|choice|redeem|subscription|bundle/i

type Obj = Record<string, unknown>
type Res = { status: number; body: string }
type LogEntry = { method: string; path: string; status: number | 'blocked'; type?: string }

const report: Obj = {}
const siteNames = new Set<string>()
const actions = new Map<string, string>()
const readScripts = new Set<string>()
let inspecting = false
let readActionId: string | null = null
let log: LogEntry[] | null = null
let uploads: string[][] | null = null

const ses = (): Electron.Session => session.fromPartition(PARTITIONS.humble)
const isRecord = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])
const describe = (values: unknown[]): Shape => describeValues(values, siteNames)

async function step(name: string, fn: () => Promise<unknown>): Promise<void> {
  try {
    report[name] = await fn()
  } catch (e) {
    report[name] = { error: e instanceof Error ? e.name : 'unknown' }
  }
  console.log(`discover: ${name} done`)
}

function installGuard(): void {
  ses().webRequest.onBeforeRequest((d, callback) => {
    if (d.method === 'POST' && uploads && safePath(d.url).endsWith('/home/library')) {
      const body = (d.uploadData ?? []).map((u) => u.bytes?.toString('latin1') ?? '').join('')
      uploads.push(multipartNames(body))
    }
    callback({})
  })
  ses().webRequest.onBeforeSendHeaders((d, callback) => {
    const ok =
      !inspecting ||
      isReadOnlyRequest({ method: d.method, url: d.url, headers: d.requestHeaders }, readActionId)
    if (!ok) log?.push({ method: d.method, path: safePath(d.url), status: 'blocked' })
    callback({ cancel: !ok })
  })
  ses().webRequest.onCompleted((d) => {
    const type = Object.entries(d.responseHeaders ?? {}).find(
      ([k]) => k.toLowerCase() === 'content-type'
    )?.[1]?.[0]
    log?.push({
      method: d.method,
      path: safePath(d.url),
      status: d.statusCode,
      type: type?.split(';')[0]
    })
  })
}

/** Proves the guard cancels a write before any page is inspected. The path does not exist. */
async function assertGuardWorks(): Promise<void> {
  let blocked = false
  try {
    await ses().fetch(`${HUMBLE}/gizmo-guard-check`, { method: 'POST' })
  } catch {
    blocked = true
  }
  if (!blocked) throw new Error('GuardNotWorking')
}

async function sessionStatus(): Promise<string> {
  const res = await fetchManual(ses(), `${HUMBLE}/api/auth/session-status`, { method: 'GET' })
  if (res.status !== 200) return `http ${res.status}`
  const json: unknown = JSON.parse(res.body)
  return isRecord(json) && typeof json.status === 'string' ? stringKind(json.status) : 'no status'
}

/**
 * Humble's own login page in a window. The user types; this only watches the address. Resolves with
 * the pages it passed through (ids removed) and why it closed, so a failed sign-in can be explained.
 */
function openLogin(): Promise<{ closedBy: string; trail: string[] }> {
  return new Promise((resolve) => {
    const trail: string[] = []
    let closedBy = 'user'
    const win = new BrowserWindow({
      width: 520,
      height: 760,
      title: 'Sign in to Humble Bundle',
      webPreferences: {
        partition: PARTITIONS.humble,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        spellcheck: false
      }
    })
    const guard = (event: { preventDefault: () => void }, url: string): void => {
      if (isAllowedSignInNavigation(url)) return
      event.preventDefault()
      trail.push(`blocked ${safePath(url)}`)
    }
    win.webContents.on('will-navigate', guard)
    win.webContents.on('will-redirect', guard)
    win.webContents.setWindowOpenHandler(({ url }) => {
      trail.push(`popup ${safePath(url)}`)
      if (isAllowedSignInNavigation(url)) void win.loadURL(url)
      return { action: 'deny' }
    })
    win.webContents.on('did-navigate', (_e, url, status) => {
      trail.push(`${status} ${safePath(url)}`)
      if (!url.startsWith(HUMBLE)) return
      // Reaching a page is not proof: the library page loads for signed-out visitors too.
      void sessionStatus().then(
        (s) => {
          trail.push(`session ${s}`)
          const unproven = s === 'word:anonymous' || s === 'no status' || s.startsWith('http ')
          if (unproven || win.isDestroyed()) return
          closedBy = 'signed in'
          win.close()
        },
        () => trail.push('session check failed')
      )
    })
    win.on('closed', () => resolve({ closedBy, trail }))
    win.loadURL(`${HUMBLE}/home/purchases`).catch(() => undefined)
  })
}

async function readScriptsOf(html: string): Promise<void> {
  for (const [path] of html.matchAll(/\/_next\/static\/[^"'\\\s]+?\.js/g)) {
    if (readScripts.has(path)) continue
    readScripts.add(path)
    const js = (await fetchManual(ses(), HUMBLE + path, { method: 'GET' })).body
    for (const name of propertyNames(js)) siteNames.add(name)
    for (const [id, name] of serverActions(js)) actions.set(id, name)
  }
}

const hasOrderFields = (c: ComponentProps): boolean =>
  ORDER_FIELDS.test(Object.keys(c.props).join(' '))

/** One page's data, fetched the way the site's own router does. */
async function readPage(path: string): Promise<{ res: Res; components: ComponentProps[] }> {
  const res = await fetchManual(ses(), `${HUMBLE}${path}?_rsc`, {
    method: 'GET',
    headers: { RSC: '1' }
  })
  await readScriptsOf(res.body)
  return { res, components: componentProps(parseFlight(res.body)) }
}

function describePage(page: { res: Res; components: ComponentProps[] }): Obj {
  const auth = page.components.find((c) => 'authStatus' in c.props)?.props
  return {
    status: page.res.status,
    authStatus: typeof auth?.authStatus === 'string' ? stringKind(auth.authStatus) : null,
    needsStepUp: auth?.needsStepUp === true,
    redirectsInside: page.res.body.includes('NEXT_REDIRECT'),
    notFound: page.res.body.includes('NEXT_HTTP_ERROR_FALLBACK;404'),
    components: page.components
      .filter(hasOrderFields)
      .map((c) => ({ component: c.component, props: describe([c.props]) }))
  }
}

async function listLibrary(
  page: number,
  sort: 'mostRecent' | 'aToZ' = 'mostRecent'
): Promise<{ status: number; result: Obj | null }> {
  if (readActionId === null) return { status: 0, result: null }
  // The same fields, in the same order, as the site's own library list.
  const form: [string, string][] = [
    ['requestId', String(page)],
    ['query', ''],
    ['sort', sort],
    ['cursor', String(50 * page)],
    ['page', String(page)],
    ['limit', '50'],
    ['hideRevealed', 'false'],
    ['hideExpired', 'false'],
    ['dateExpires', '']
  ]
  const initial = {
    results: [],
    pagination: { page: 1, totalPages: 1, totalDocs: 0 },
    success: true
  }
  // The site's own encoding: with any other prefix the server ignores the fields and sends page 1.
  const body = new FormData()
  for (const [k, v] of form) body.append(`_1_${k}`, v)
  body.append('0', JSON.stringify([initial, '$K1']))
  const headers: Record<string, string> = {
    'Next-Action': readActionId,
    Accept: 'text/x-component',
    Origin: HUMBLE
  }
  const res = await ses().fetch(`${HUMBLE}/home/library`, { method: 'POST', headers, body })
  const rows = [...parseFlight(await res.text()).values()]
  const result = rows.find((r) => isRecord(r) && 'results' in r)
  return { status: res.status, result: isRecord(result) ? result : null }
}

/** Loads the library in a hidden window to see which requests the site itself makes. */
async function watchLibraryLoad(): Promise<Obj> {
  const win = new BrowserWindow({
    show: false,
    webPreferences: {
      partition: PARTITIONS.humble,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false
    }
  })
  log = []
  uploads = []
  try {
    await win.loadURL(`${HUMBLE}/home/library?page=2`).catch(() => undefined)
    await new Promise((r) => setTimeout(r, 6_000))
    return { sent: uploads, requests: log.filter((e) => e.method === 'POST') }
  } finally {
    log = null
    uploads = null
    win.destroy()
  }
}

const keysOf = (item: unknown): Obj[] =>
  isRecord(item) && isRecord(item.entitlements) ? list(item.entitlements.keys).filter(isRecord) : []

const CATEGORIES: Record<string, (item: Obj, keys: Obj[]) => boolean> = {
  group: (i) => i.itemType === 'entitlement-group',
  bundle: (i) => i.type === 'bundle',
  choice: (i) => i.type === 'subscriptioncontent',
  gifted: (_i, k) => k.some((e) => e.giftStatus === 'gifted'),
  redeemed: (_i, k) => k.some((e) => Boolean(e.redeemedAt)),
  redeemable: (_i, k) => k.some((e) => e.redeemable === true && !e.redeemedAt),
  severalKeys: (_i, k) => k.length > 1
}

/** Runs `task` over `values`, four at a time. */
async function each<T>(values: T[], task: (v: T) => Promise<void>): Promise<void> {
  const queue = [...values]
  await Promise.all(
    [0, 1, 2, 3].map(async () => {
      for (let v = queue.shift(); v !== undefined; v = queue.shift()) await task(v)
    })
  )
}

/** The whole library as [page, item] rows in list order. */
async function listAll(
  sort: 'mostRecent' | 'aToZ'
): Promise<{ total: unknown; rows: [number, Obj][] }> {
  const first = (await listLibrary(1, sort)).result
  const pagination = isRecord(first?.pagination) ? first.pagination : {}
  const byPage = new Map<number, unknown[]>([[1, list(first?.results)]])
  const count = Math.min(Number(pagination.totalPages) || 1, PAGE_LIMIT)
  await each(
    Array.from({ length: count - 1 }, (_, i) => i + 2),
    async (page) => {
      byPage.set(page, list((await listLibrary(page, sort)).result?.results))
    }
  )
  const rows = [...byPage]
    .sort((a, b) => a[0] - b[0])
    .flatMap(([page, items]) => items.filter(isRecord).map((i): [number, Obj] => [page, i]))
  return { total: pagination.totalDocs, rows }
}

const STEAM_APP_URL =
  /(?:steampowered\.com|steamcommunity\.com|steamstatic\.com|akamaihd\.net)\/(?:[a-z_]+\/)*apps?\/(\d+)/i

/** Three follow-up questions: Steam app ids, old Choice months, and repeated rows. */
async function followUp(): Promise<void> {
  await assertGuardWorks()
  await readPage('/home/library')
  readActionId = [...actions].find(([, name]) => name === READ_ACTION)?.[0] ?? null
  const old = extractKeys(
    JSON.parse(
      readFileSync(join(process.cwd(), 'test', 'fixtures', 'captured', 'orders.json'), 'utf8')
    ) as unknown[]
  )
  let rows: [number, Obj][] = []

  await step('repeated rows', async () => {
    const lists = {
      recent: await listAll('mostRecent'),
      aToZ: await listAll('aToZ'),
      recentAgain: await listAll('mostRecent')
    }
    rows = lists.recent.rows
    const ids = Object.fromEntries(
      Object.entries(lists).map(([k, l]) => [k, new Set(l.rows.map(([, i]) => i.id))])
    )
    const missing = (a: Set<unknown>, b: Set<unknown>): number =>
      [...a].filter((x) => !b.has(x)).length
    const out: Obj = {}
    for (const [name, l] of Object.entries(lists)) {
      const seen = new Map<unknown, [number, Obj][]>()
      for (const row of l.rows) seen.set(row[1].id, [...(seen.get(row[1].id) ?? []), row])
      const repeats = [...seen.values()].filter((r) => r.length > 1)
      out[name] = {
        serverTotal: l.total,
        rows: l.rows.length,
        distinct: seen.size,
        repeats: repeats.map((r) => ({
          times: r.length,
          samePage: new Set(r.map(([page]) => page)).size === 1,
          identical: new Set(r.map(([, i]) => JSON.stringify(i))).size === 1,
          kind: r[0][1].itemType === 'entitlement-group' ? 'group' : 'content',
          hasKey: keysOf(r[0][1]).length > 0
        }))
      }
    }
    return {
      ...out,
      inRecentNotAToZ: missing(ids.recent, ids.aToZ),
      inAToZNotRecent: missing(ids.aToZ, ids.recent),
      inRecentNotAgain: missing(ids.recent, ids.recentAgain),
      inAgainNotRecent: missing(ids.recentAgain, ids.recent)
    }
  })

  await step('old choice months', async () => {
    const out: Obj = {}
    for (const month of ['march-2022', 'april-2024']) {
      const html = await fetchManual(ses(), `${HUMBLE}/membership/${month}`, { method: 'GET' })
      const page = await readPage(`/membership/${month}`)
      out[month] = {
        htmlStatus: html.status,
        oldDataScript: html.body.includes('webpack-monthly-product-data'),
        ...describePage(page),
        allComponents: tally(page.components.map((c) => c.component))
      }
    }
    const unique = [...new Map(rows.map(([, i]) => [i.id, i])).values()]
    const inMonth = (re: RegExp): Obj[] =>
      unique.filter((i) => re.test(String(i.subTitle)) || re.test(String(i.title)))
    const months = tally(
      unique
        .map((i) => /([A-Z][a-z]+ 20\d\d) (?:Humble )?Choice/i.exec(String(i.subTitle))?.[1])
        .filter((m) => m !== undefined)
    )
    const describeMonth = (re: RegExp): Obj => {
      const found = inMonth(re)
      const keys = found.flatMap(keysOf)
      return {
        rows: found.length,
        keys: keys.length,
        revealed: keys.filter((k) => Boolean(k.redeemedAt)).length,
        expired: keys.filter((k) => k.expired === true).length,
        platforms: tally(keys.map((k) => stringKind(String(k.type)))),
        oldKeysInFixture: old.filter((k) => re.test(k.bundle ?? '')).length
      }
    }
    return {
      ...out,
      rowsPerMonth: months,
      march2022: describeMonth(/march 2022/i),
      april2024: describeMonth(/april 2024/i),
      april2020: describeMonth(/april 2020/i),
      anyChoiceOrMonthly: describeMonth(/humble (choice|monthly)/i)
    }
  })

  await step('groups', async () => {
    const unique = [...new Map(rows.map(([, i]) => [i.id, i])).values()]
    const now = new Set(unique.map((i) => i.contentId))
    const missing = old.filter((k) => !now.has(k.machineName))
    const groups = unique.filter((i) => i.itemType === 'entitlement-group')
    const pages: Obj[] = []
    const shell = new Set((await readPage('/home/coupons')).components.map((c) => c.component))
    const bodies: string[] = []
    await each(groups, async (g) => {
      const page = await readPage(`/home/library/group/${encodeURIComponent(String(g.id))}`)
      bodies.push(page.res.body)
      const own = page.components.filter((c) => !shell.has(c.component))
      const item = own.find((c) => isRecord(c.props.userLibraryItem))?.props.userLibraryItem
      const keys = keysOf(item)
      const ids = new Set(unique.flatMap(keysOf).map((k) => k.id))
      const picks = list(
        isRecord(item) && isRecord(item.entitlements) ? item.entitlements.redemptionGroups : []
      ).filter(isRecord)
      pages.push({
        keys: keys.length,
        revealed: keys.filter((k) => Boolean(k.redeemedAt)).length,
        platforms: tally(keys.map((k) => stringKind(String(k.type)))),
        alsoInMainList: keys.filter((k) => ids.has(k.id)).length,
        pickGroups: picks.map((g) => ({
          maxRedemptions: typeof g.maxRedemptions === 'number' ? g.maxRedemptions : null,
          options: list(g.options).length,
          eligible: list(g.options).filter((o) => isRecord(o) && o.eligible === true).length,
          state: stringKind(String(g.state))
        })),
        status: page.res.status,
        notFound: page.res.body.includes('NEXT_HTTP_ERROR_FALLBACK;404'),
        components: tally(own.map((c) => c.component)),
        links: [...page.res.body.matchAll(/"\/home\/library\/(?:content\/)?[0-9a-f-]{36}"/g)]
          .length,
        props: describe(own.map((c) => c.props))
      })
    })
    const all = bodies.join('\n')
    const march = unique.filter((i) => /march 2022/i.test(String(i.subTitle))).flatMap(keysOf)
    return {
      groupRows: describe(groups),
      groupsNamedByMonth: groups.filter((g) => /20\d\d/.test(`${g.title} ${g.subTitle}`)).length,
      pages,
      missingOldKeys: missing.length,
      missingFromChoice: missing.filter((k) => /choice/i.test(k.bundle ?? '')).length,
      missingRevealedBefore: missing.filter((k) => k.revealedKey !== null).length,
      missingMonths: tally(
        missing.map((k) => /[A-Z][a-z]+ 20\d\d/.exec(k.bundle ?? '')?.[0] ?? 'other')
      ),
      missingNamesOnGroupPages: missing.filter((k) => all.includes(k.machineName)).length,
      missingTitlesOnGroupPages: missing.filter((k) => all.includes(JSON.stringify(k.name))).length,
      missingTitlesElsewhereInLibrary: missing.filter((k) =>
        unique.some((i) => String(i.title).trim() === k.name)
      ).length,
      march2022Unrevealed: march
        .filter((k) => !k.redeemedAt)
        .map((k) => ({
          redeemable: k.redeemable === true,
          expired: k.expired === true,
          gifted: k.giftStatus === 'gifted',
          platform: stringKind(String(k.type))
        })),
      april2024Unrevealed: unique
        .filter((i) => /april 2024/i.test(String(i.subTitle)))
        .flatMap(keysOf)
        .filter((k) => !k.redeemedAt)
        .map((k) => ({ redeemable: k.redeemable === true, platform: stringKind(String(k.type)) }))
    }
  })

  await step('steam app ids', async () => {
    const steam = [...new Map(rows.map(([, i]) => [i.id, i])).values()].filter(
      (i) => i.type === 'steam'
    )
    const known = new Map(
      old.flatMap((k): [string, number][] =>
        k.steamAppId === null ? [] : [[k.machineName, k.steamAppId]]
      )
    )
    const hasNumber = (text: string, n: number): boolean =>
      new RegExp(`(^|\\D)${n}(\\D|$)`).test(text)
    const compared = steam.filter((i) => known.has(String(i.contentId)))
    const appUrl = { rows: 0, itemPages: 0, contentPages: 0 }
    const agree = { rows: 0, rowsControl: 0, itemPages: 0, itemPagesControl: 0 }
    const urlFields: string[] = []
    for (const i of steam) {
      if (STEAM_APP_URL.test(JSON.stringify(i))) appUrl.rows++
      const key = keysOf(i)[0] ?? {}
      urlFields.push(typeof key.customCtaUrl === 'string' ? safePath(key.customCtaUrl) : 'none')
    }
    const pageOf = new Map<unknown, string>()
    const products = [...new Set(steam.map((i) => i.productEntitlementId))].filter(
      (p) => typeof p === 'string'
    )
    await each(products, async (id) => {
      const { res, components } = await readPage(`/home/library/${encodeURIComponent(id)}`)
      if (STEAM_APP_URL.test(res.body)) appUrl.itemPages++
      const item = components.find((c) => isRecord(c.props.userLibraryItem))?.props.userLibraryItem
      pageOf.set(id, JSON.stringify(item ?? null))
    })
    for (const i of compared) {
      const id = known.get(String(i.contentId)) ?? 0
      const row = JSON.stringify(i)
      const page = pageOf.get(i.productEntitlementId) ?? ''
      if (hasNumber(row, id)) agree.rows++
      if (hasNumber(row, id + 1)) agree.rowsControl++
      if (hasNumber(page, id)) agree.itemPages++
      if (hasNumber(page, id + 1)) agree.itemPagesControl++
    }
    const sample = compared.slice(0, 20)
    const content = { status: {} as Record<string, number>, idFound: 0, control: 0 }
    const shapes: ComponentProps[] = []
    await each(sample, async (i) => {
      const { res, components } = await readPage(
        `/home/library/content/${encodeURIComponent(String(i.id))}`
      )
      content.status[res.status] = (content.status[res.status] ?? 0) + 1
      if (STEAM_APP_URL.test(res.body)) appUrl.contentPages++
      const id = known.get(String(i.contentId)) ?? 0
      if (hasNumber(res.body, id)) content.idFound++
      if (hasNumber(res.body, id + 1)) content.control++
      shapes.push(...components.filter((c) => isRecord(c.props.userLibraryItem)))
    })
    return {
      steamKeys: steam.length,
      itemPagesRead: products.length,
      withSteamAppUrl: appUrl,
      customCtaUrl: tally(urlFields),
      instructionsWithAnyLink: steam.filter((i) =>
        /https?:/.test(String(keysOf(i)[0]?.instructionsHtml))
      ).length,
      contentIdWithLongNumber: steam.filter((i) => /\d{4,}/.test(String(i.contentId))).length,
      comparedWithFixtures: compared.length,
      knownIdFound: agree,
      contentPages: {
        read: sample.length,
        ...content,
        components: tally(shapes.map((c) => c.component))
      }
    }
  })
}

async function inspect(): Promise<void> {
  await step('guard', async () => {
    await assertGuardWorks()
    return 'writes are cancelled'
  })
  if (report.guard !== 'writes are cancelled') return

  const items: Obj[] = []
  const pages = new Map<string, Awaited<ReturnType<typeof readPage>>>()
  for (const path of ['/home/library', '/home/purchases', '/membership', '/membership/home']) {
    await step(`page ${path}`, async () => {
      const page = await readPage(path)
      pages.set(path, page)
      return describePage(page)
    })
  }
  readActionId = [...actions].find(([, name]) => name === READ_ACTION)?.[0] ?? null
  report.libraryActionFound = readActionId !== null

  await step('library list', async () => {
    const statuses: Record<string, number> = {}
    let total = 1
    const others: Obj[] = []
    let docs: unknown = null
    for (let page = 1; page <= Math.min(total, PAGE_LIMIT); page++) {
      const { status, result } = await listLibrary(page)
      statuses[status] = (statuses[status] ?? 0) + 1
      if (!result) break
      const { results, ...rest } = result
      others.push(rest)
      items.push(...list(results).filter(isRecord))
      const { pagination } = rest
      if (isRecord(pagination) && typeof pagination.totalPages === 'number') {
        total = pagination.totalPages
        docs = pagination.totalDocs
      }
      await new Promise((r) => setTimeout(r, 150))
    }
    return {
      statuses,
      totalPages: total,
      totalDocs: docs,
      items: items.length,
      distinctIds: new Set(items.map((i) => i.id)).size,
      keys: items.flatMap(keysOf).length,
      response: describe(others),
      item: describe(items)
    }
  })

  await step('identity', async () => {
    const bundles = list(
      pages.get('/home/library')?.components.find((c) => c.component === 'UserLibrary')?.props
        .bundleItems
    ).filter(isRecord)
    const entitlements = items.flatMap(keysOf)
    const contentIds = items.map((i) => i.contentId)
    const orders = list(
      ((
        pages.get('/home/purchases')?.components.find((c) => c.component === 'OrderHistory')?.props
          .data as Obj | undefined
      )?.results as unknown[]) ?? []
    ).filter(isRecord)
    const custom = orders.map((o) =>
      isRecord(o.custom) && isRecord(o.custom.fields) ? o.custom.fields : {}
    )
    const inBundle: Obj[] = []
    let bundlePages = 0
    const groupShapes: unknown[] = []
    await Promise.all(
      [0, 1, 2].map(async (lane) => {
        for (const b of bundles.filter((_, i) => i % 3 === lane)) {
          const page = await readPage(
            `/home/library/${encodeURIComponent(String(b.productEntitlementId))}`
          )
          const item = page.components.find((c) => isRecord(c.props.userLibraryItem))?.props
            .userLibraryItem
          if (!isRecord(item)) continue
          bundlePages++
          inBundle.push(...keysOf(item))
          if (isRecord(item.entitlements)) groupShapes.push(item.entitlements.redemptionGroups)
        }
      })
    )
    const listed = new Set(entitlements.map((e) => e.id))
    const revealed = entitlements.flatMap((e) =>
      isRecord(e.redemptionData) && typeof e.redemptionData.keyFormatted === 'string'
        ? [e.redemptionData.keyFormatted]
        : []
    )
    return {
      items: items.length,
      distinctContentIds: new Set(contentIds).size,
      contentIdLooksLikeMachineName: tally(
        contentIds.map((c) => /^[a-z0-9]+(_[a-z0-9]+)+$/.test(String(c)))
      ),
      contentIdEndsWithSteam: tally(contentIds.map((c) => /_steam$/.test(String(c)))),
      distinctProductEntitlements: new Set(items.map((i) => i.productEntitlementId)).size,
      productEntitlementsThatAreBundles: new Set(
        items
          .map((i) => i.productEntitlementId)
          .filter((id) => bundles.some((b) => b.productEntitlementId === id))
      ).size,
      entitlementIdFoundTwice: entitlements.length - listed.size,
      revealedKeys: { total: revealed.length, distinct: new Set(revealed).size },
      keyFormats: tally(revealed.map(stringKind)),
      storeLinks: tally(
        entitlements.map((e) =>
          /\/app\/\d+/.test(String(e.customCtaUrl) + String(e.instructionsHtml))
        )
      ),
      bundles: {
        listed: bundles.length,
        pagesRead: bundlePages,
        namedChoiceOrMonthly: bundles.filter((b) => /choice|monthly/i.test(String(b.title))).length,
        keys: inBundle.length,
        keysAlsoInList: inBundle.filter((e) => listed.has(e.id)).length,
        redemptionGroups: describe(groupShapes)
      },
      orders: {
        count: orders.length,
        orderNumber: tally(orders.map((o) => idFormat(o.orderNumber))),
        legacyOrderId: tally(custom.map((c) => idFormat(c.legacyOrderId)))
      }
    }
  })

  // The committed fixtures keep this account's real machine names (order keys are faked).
  await step('compared with old orders', async () => {
    const path = join(process.cwd(), 'test', 'fixtures', 'captured', 'orders.json')
    const old = extractKeys(JSON.parse(readFileSync(path, 'utf8')) as unknown[])
    const now = new Map<unknown, Obj[]>()
    for (const i of items) now.set(i.contentId, [...(now.get(i.contentId) ?? []), i])
    const bundleTitles = new Set(
      list(
        pages.get('/home/library')?.components.find((c) => c.component === 'UserLibrary')?.props
          .bundleItems
      ).map((b) => (isRecord(b) ? String(b.title).trim() : ''))
    )
    const found = old.filter((k) => now.has(k.machineName))
    const steam = items.filter((i) => i.type === 'steam')
    const perName = Object.values(tally(steam.map((i) => i.contentId)))
    const oldBundles = [...new Set(old.map((k) => k.bundle))]
    return {
      oldKeys: old.length,
      oldKeyIndexes: tally(old.map((k) => k.keyindex)),
      machineNameStillPresent: found.length,
      missingByType: tally(
        old.filter((k) => !now.has(k.machineName)).map((k) => (k.isSteam ? 'steam' : 'other'))
      ),
      titleMatches: found.filter((k) =>
        now.get(k.machineName)?.some((i) => String(i.title).trim() === k.name)
      ).length,
      subTitleIsBundleName: found.filter((k) =>
        now.get(k.machineName)?.some((i) => String(i.subTitle).trim() === k.bundle)
      ).length,
      oldBundleNames: oldBundles.length,
      oldBundleNamesStillListed: oldBundles.filter((b) => b !== undefined && bundleTitles.has(b))
        .length,
      steamKeys: steam.length,
      steamNamesUsedOnce: perName.filter((n) => n === 1).length,
      steamKeysSharingAName: perName.filter((n) => n > 1).reduce((a, b) => a + b, 0),
      fieldsOnEveryItem: Object.keys(items[0] ?? {}).filter(
        (k) => /^[a-z][A-Za-z0-9]{0,23}$/.test(k) && items.every((i) => k in i)
      ),
      // Equal in two runs only when no entitlement id changed.
      idSetDigest: createHash('sha256')
        .update(
          items
            .map((i) => String(i.id))
            .sort()
            .join()
        )
        .digest('hex')
        .slice(0, 12)
    }
  })

  await step('library item pages', async () => {
    const out: Obj = {}
    for (const [name, matches] of Object.entries(CATEGORIES)) {
      const all = items.filter((i) => matches(i, keysOf(i)))
      const seen: Obj[] = []
      for (const item of all.slice(0, 1)) {
        const id = encodeURIComponent(String(item.productEntitlementId ?? item.id))
        const group = item.itemType === 'entitlement-group' ? 'group/' : ''
        seen.push(describePage(await readPage(`/home/library/${group}${id}`)))
      }
      out[name] = { items: all.length, pages: seen }
    }
    return out
  })

  await step('linked pages', async () => {
    const hrefs = new Set<string>()
    for (const { res } of pages.values()) {
      for (const m of res.body.matchAll(/"(\/(?:home\/purchases|membership)\/[^"/?#]+)"/g)) {
        if (!/checkout|membership\/home/.test(m[1])) hrefs.add(m[1])
      }
    }
    const pick = (prefix: string): string[] => [...hrefs].filter((h) => h.startsWith(prefix))
    const out: Obj = {}
    for (const prefix of ['/home/purchases/', '/membership/']) {
      const seen: Obj[] = []
      for (const href of pick(prefix).slice(0, 3)) seen.push(describePage(await readPage(href)))
      out[prefix] = { links: pick(prefix).length, pages: seen }
    }
    return out
  })

  await step('old order API', async () => {
    const read = async (path: string): Promise<{ status: number; json: unknown }> => {
      const res = await fetchManual(ses(), HUMBLE + path, { method: 'GET' })
      try {
        return { status: res.status, json: JSON.parse(res.body) }
      } catch {
        return { status: res.status, json: undefined }
      }
    }
    const orders = await read('/api/v1/user/order')
    const fromOrders = list(orders.json).flatMap((o) => (isRecord(o) ? [o.gamekey] : []))
    const fromLibrary = items.flatMap(keysOf).map((k) => k.gameKey)
    const gamekey = [...fromOrders, ...fromLibrary].find((k) => typeof k === 'string')
    const one =
      typeof gamekey === 'string'
        ? await read(`/api/v1/order/${encodeURIComponent(gamekey)}?all_tpkds=true`)
        : null
    return {
      list: { status: orders.status, json: orders.json !== undefined, orders: fromOrders.length },
      one: one && { status: one.status, shape: describe(one.json === undefined ? [] : [one.json]) }
    }
  })

  await step('library window', watchLibraryLoad)
  report.actions = [...new Set(actions.values())].sort()
  report.scripts = [...readScripts].sort()
}

export async function runDiscover(): Promise<void> {
  try {
    installGuard()
    report.sessionBefore = await sessionStatus()
    // Only `sign-in` may open a window; `resume` reuses the profile's session or stops.
    if (report.sessionBefore === 'word:anonymous' && process.env.GIZMO_DISCOVER === 'sign-in') {
      report.signIn = await openLogin()
    }
    report.sessionAfter = await sessionStatus()
    const cookies = await ses().cookies.get({ domain: 'humblebundle.com' })
    report.cookies = { total: cookies.length, endWithApp: cookies.filter((c) => c.session).length }
    await ses().cookies.flushStore()
    inspecting = true
    if (process.env.GIZMO_DISCOVER === 'follow-up') {
      if (report.sessionAfter === 'word:authenticated') await followUp()
    } else if (
      report.sessionAfter !== 'word:anonymous' ||
      process.env.GIZMO_DISCOVER === 'signed-out'
    ) {
      await inspect()
    }
  } catch (e) {
    report.fatal = { error: e instanceof Error ? e.name : 'unknown' }
  } finally {
    const path = join(mkdtempSync(join(tmpdir(), 'gizmo-discover-')), 'report.json')
    writeFileSync(path, JSON.stringify(report, null, 1) + '\n')
    console.log(`Discovery report written to ${path}`)
    app.quit()
  }
}
