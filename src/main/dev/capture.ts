import { app } from 'electron'
import { randomBytes } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { hasLeaks, sanitizeWithOriginals } from '../../core/sanitize'
import { componentProps, actionResult, parseFlight } from '../humble/flight'
import { HumbleApi } from '../humble/humbleApi'
import type { HttpClient } from '../net/httpClient'
import { SessionHttpClient } from '../net/sessionHttpClient'
import { createHumbleHttpClient } from '../net/transportConfig'
import { steamIdFromLoginCookie } from '../steam/steamId'
import { checkSignedIn, openSignInWindow } from '../windows/signIn'
import { trimLibrary, trimOwnedNames } from './fixtureTrim'

/**
 * Dev tool (npm run capture): saves SANITIZED Humble and Steam responses as test fixtures in
 * test/fixtures/captured/. Raw responses stay in memory. This code never logs a body, cookie,
 * token or key; it prints only file names and counts.
 * GIZMO_CAPTURE=humble captures Humble only and never opens a Steam window.
 */

const STORE = 'https://store.steampowered.com'
const API = 'https://api.steampowered.com'

const OUT_DIR = join(process.cwd(), 'test', 'fixtures', 'captured')

async function ensureSignedIn(service: 'humble' | 'steam'): Promise<boolean> {
  if (await checkSignedIn(service)) return true
  await openSignInWindow(service)
  return checkSignedIn(service)
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

/** Sanitizes, refuses to write if anything key- or email-shaped survived, then writes pretty JSON. */
function save(name: string, raw: unknown, salt: string): void {
  const { value: clean, originals } = sanitizeWithOriginals(raw, salt)
  const text = JSON.stringify(clean, null, 2) + '\n'
  if (hasLeaks(text, originals)) {
    throw new Error(`refusing to write ${name}: the leak guard found something real`)
  }
  mkdirSync(OUT_DIR, { recursive: true })
  writeFileSync(join(OUT_DIR, name), text)
  console.log(`wrote ${name}`)
}

async function step(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn()
  } catch (e) {
    console.log(`${name} failed: ${e instanceof Error ? e.name : 'unknown'}`)
  }
}

/** Passes every call through and keeps the bodies of the library list and group pages in memory. */
function recording(http: HttpClient, kept: { lists: string[]; groups: string[] }): HttpClient {
  return {
    get: async (url, headers) => {
      const res = await http.get(url, headers)
      if (new URL(url).pathname.startsWith('/home/library/group/')) kept.groups.push(res.body)
      return res
    },
    post: async (url, body, headers) => {
      const res = await http.post(url, body, headers)
      if (new URL(url).pathname === '/home/library') kept.lists.push(res.body)
      return res
    },
    postForm: http.postForm.bind(http),
    getCookie: http.getCookie.bind(http)
  }
}

async function captureHumble(salt: string): Promise<void> {
  const kept = { lists: [] as string[], groups: [] as string[] }
  await new HumbleApi(recording(createHumbleHttpClient(), kept)).loadLibrary()

  // A retried page or a second load records the same row again: keep the last one per id.
  const rows = new Map<string, unknown>()
  for (const text of kept.lists) {
    const results = actionResult(text)?.results
    if (!Array.isArray(results)) continue
    for (const r of results) if (isRecord(r) && typeof r.id === 'string') rows.set(r.id, r)
  }
  const pages = new Map<string, unknown>()
  for (const text of kept.groups) {
    for (const c of componentProps(parseFlight(text))) {
      const page = c.props.userLibraryItem
      if (isRecord(page) && typeof page.id === 'string') pages.set(page.id, page)
    }
  }
  const items = [...rows.values()]
  const groups = [...pages.values()]
  console.log(`humble library: ${items.length} items, ${groups.length} group pages`)
  save('library.json', trimLibrary(items, groups, salt), salt)
}

async function captureSteam(salt: string): Promise<void> {
  const http = new SessionHttpClient('persist:steam')

  await step('owned-names', async () => {
    const cfg = await http.get(`${STORE}/pointssummary/ajaxgetasyncconfig`)
    const cfgJson = parseJson(cfg.body)
    const data = isRecord(cfgJson) && isRecord(cfgJson.data) ? cfgJson.data : {}
    const token = data.webapi_token
    const login = await http.getCookie(STORE, 'steamLoginSecure')
    const steamId = login ? steamIdFromLoginCookie(login) : null
    if (typeof token !== 'string' || token === '' || steamId === null) {
      throw new Error('no web token or steam id')
    }
    const query = new URLSearchParams({
      access_token: token,
      steamid: steamId,
      include_appinfo: '1',
      include_played_free_games: '1',
      skip_unvetted_apps: 'false'
    })
    const res = await http.get(`${API}/IPlayerService/GetOwnedGames/v1/?${query.toString()}`)
    const json = parseJson(res.body)
    if (res.status !== 200 || json === undefined) throw new Error('owned games response')
    save('owned-names.json', trimOwnedNames(json), salt)
  })
}

export async function runCapture(): Promise<void> {
  const salt = randomBytes(16).toString('hex')
  const humbleOnly = process.env.GIZMO_CAPTURE === 'humble'
  try {
    const humbleOk = await ensureSignedIn('humble')
    const steamOk = humbleOnly ? false : await ensureSignedIn('steam')
    if (humbleOk) await step('humble', () => captureHumble(salt))
    else console.log('humble: not signed in, skipped')
    if (humbleOnly) return
    if (steamOk) await step('steam', () => captureSteam(salt))
    else console.log('steam: not signed in, skipped')
  } finally {
    console.log(`Capture finished. Files are in ${OUT_DIR}`)
    app.quit()
  }
}
