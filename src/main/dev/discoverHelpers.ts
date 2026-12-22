/**
 * Pure rules for the signed-in site discovery tool (discover.ts). A report may hold only URL paths,
 * statuses, field names, value types and counts, so every value goes through here first.
 */

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

// Fixed words taken from Humble's public JavaScript. Only these may be counted by their own text.
const KNOWN_WORDS = new Set([
  'anonymous',
  'authenticated',
  'content-entitlement',
  'entitlement-group',
  'product-entitlement',
  'bundle',
  'storefront',
  'subscriptioncontent',
  'gifted',
  'external_key',
  'url',
  'steam',
  'gog',
  'gog_keyless',
  'epic',
  'epic_keyless',
  'uplay',
  'origin',
  'origin_key',
  'origin_keyless',
  'blizzard',
  'blizzard_keyless',
  'nintendo',
  'nintendo_direct',
  'playstation',
  'download',
  'NONE_STOCK',
  'NONE_AVAILABLE'
])

// Old API names and likely new ones: reported even when the site's own scripts never read them.
const FIELDS_OF_INTEREST = new Set([
  'gamekey',
  'gamekeys',
  'machine_name',
  'human_name',
  'keyindex',
  'key_index',
  'keytype',
  'key_type',
  'key_type_human_name',
  'steam_app_id',
  'redeemed_key_val',
  'is_gift',
  'is_expired',
  'expiry_date',
  'choices_remaining',
  'choice_url',
  'tpkd_dict',
  'all_tpks',
  'product',
  'created',
  'category',
  'subproducts',
  'is_subs_v3_product'
])

/** The kind of a string, never its content. */
export function stringKind(s: string): string {
  if (s === '') return 'empty'
  if (KNOWN_WORDS.has(s)) return `word:${s}`
  if (s === '$undefined') return 'undefined'
  if (/^\$D\d{4}-/.test(s) || /^\d{4}-\d\d-\d\d(T|$)/.test(s)) return 'date'
  if (s.startsWith('$')) return 'reference'
  if (/^[A-Z0-9]{5}(-[A-Z0-9]{5}){2,4}$/i.test(s)) return 'steam-key-format'
  if (/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(s)) return 'uuid'
  if (/^[^\s@]+@[^\s@]+$/.test(s)) return 'email'
  if (/^https?:\/\//i.test(s)) return 'url'
  if (/^\d+$/.test(s)) return 'digits'
  if (/^[A-Za-z0-9]{16}$/.test(s)) return 'gamekey-format'
  if (/^[a-z0-9]+(_[a-z0-9]+)+$/.test(s)) return 'machine-name-format'
  return 'text'
}

/**
 * A field name safe to report, or null. Humble keys some objects by order key or game name, so a
 * name must be read by the site's scripts, be one we look for, or be made of camelCase words.
 */
export function safeFieldName(name: string, siteNames: ReadonlySet<string>): string | null {
  if (FIELDS_OF_INTEREST.has(name)) return name
  if (name.length > 40 || !/^[A-Za-z_]+$/.test(name)) return null
  if (siteNames.has(name)) return name
  return /^[a-z]{2,}([A-Z][a-z]+){1,4}$/.test(name) ? name : null
}

/** Property names the site's scripts read or write, e.g. `.title` and `title:`. */
export function propertyNames(js: string): string[] {
  return [...js.matchAll(/\.([A-Za-z_]{2,40})\b|\b([A-Za-z_]{2,40}):/g)].map((m) => m[1] ?? m[2])
}

export type Shape = {
  types: Record<string, number>
  fields?: Record<string, Shape>
  /** Every entry whose name may be private, merged. */
  unnamed?: Shape
  items?: Shape
}

// Translations and page copy: large, public, and of no use here.
const SKIPPED_FIELDS = new Set(['children', 'className', 'dictionary', 'headerLinks', 'template'])

/** Merges many values into one description of their types, field names and counts. */
export function describeValues(
  values: unknown[],
  siteNames: ReadonlySet<string>,
  depth = 0
): Shape {
  const shape: Shape = { types: {} }
  const count = (t: string): void => {
    shape.types[t] = (shape.types[t] ?? 0) + 1
  }
  const items: unknown[] = []
  const unnamed: unknown[] = []
  const fields = new Map<string, unknown[]>()
  for (const v of values) {
    if (v === null) count('null')
    else if (typeof v === 'string') count(`string:${stringKind(v)}`)
    else if (typeof v === 'boolean') count(`boolean:${v}`)
    else if (Array.isArray(v)) {
      count(v.length === 0 ? 'array:empty' : 'array')
      items.push(...v)
    } else if (isRecord(v)) {
      count('object')
      for (const [k, child] of Object.entries(v)) {
        if (SKIPPED_FIELDS.has(k)) continue
        const name = safeFieldName(k, siteNames)
        if (name === null) unnamed.push(child)
        else fields.set(name, [...(fields.get(name) ?? []), child])
      }
    } else count(typeof v)
  }
  if (depth >= 12) return shape
  const describe = (vs: unknown[]): Shape => describeValues(vs, siteNames, depth + 1)
  if (fields.size > 0) {
    shape.fields = Object.fromEntries([...fields].map(([k, vs]) => [k, describe(vs)]))
  }
  if (unnamed.length > 0) shape.unnamed = describe(unnamed)
  if (items.length > 0) shape.items = describe(items)
  return shape
}

/** A URL path with every segment that could be an id or a name replaced. */
export function safePath(url: string): string {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return '(unparseable)'
  }
  const path = parsed.pathname
    .split('/')
    .map((s) => (s === '' || /^([a-z]{1,16}(-[a-z]{1,16}){0,2}|v1|_next)$/.test(s) ? s : ':id'))
    .join('/')
  return `${parsed.hostname}${path}`
}

/** Parses Next.js page data: lines of `<hex id>:<json>`, plus length-prefixed text rows. */
export function parseFlight(text: string): Map<string, unknown> {
  const buf = Buffer.from(text, 'utf8')
  const rows = new Map<string, unknown>()
  let at = 0
  while (at < buf.length) {
    const colon = buf.indexOf(':', at)
    if (colon === -1) break
    const id = buf.toString('utf8', at, colon)
    const long = /^T([0-9a-f]+),/.exec(buf.toString('latin1', colon + 1, colon + 20))
    if (long) {
      const start = colon + 1 + long[0].length
      at = start + parseInt(long[1], 16)
      rows.set(id, buf.toString('utf8', start, at))
      if (buf[at] === 0x0a) at++
      continue
    }
    const newline = buf.indexOf('\n', colon)
    const end = newline === -1 ? buf.length : newline
    const raw = buf.toString('utf8', colon + 1, end)
    at = end + 1
    try {
      rows.set(id, JSON.parse(raw.startsWith('I[') ? raw.slice(1) : raw))
    } catch {
      // Hints, errors and stream markers are not data.
    }
  }
  return rows
}

export type ComponentProps = { component: string; props: Record<string, unknown> }

/** Every React component in page data with the props the server passed it. */
export function componentProps(rows: Map<string, unknown>): ComponentProps[] {
  const found: ComponentProps[] = []
  const nameOf = (type: string): string => {
    const row = rows.get(type.replace(/^\$L?/, ''))
    if (!Array.isArray(row)) return '(unknown)'
    let name: unknown = row[2]
    if (typeof name === 'string' && name.startsWith('$')) name = rows.get(name.slice(1))
    return typeof name === 'string' && /^[A-Za-z]{1,60}$/.test(name) ? name : '(unknown)'
  }
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) {
      const [tag, type, , props] = v
      if (tag === '$' && typeof type === 'string' && type.startsWith('$L') && isRecord(props)) {
        found.push({ component: nameOf(type), props })
      }
      v.forEach(walk)
    } else if (isRecord(v)) Object.values(v).forEach(walk)
  }
  rows.forEach(walk)
  return found
}

/** Server action ids by name, from `createServerReference)("<id>", ..., "<name>")`. */
export function serverActions(js: string): Map<string, string> {
  const re = /createServerReference\)\("([0-9a-f]{40,})",[^()"]*"([A-Za-z]+)"\)/g
  return new Map([...js.matchAll(re)].map((m) => [m[1], m[2]]))
}

/** The only server action the tool may run: it lists the library and changes nothing. */
export const READ_ACTION = 'filterUserLibrary'

// GET pages that sign out, start a gift, an account link or a payment.
const FORBIDDEN_PATH = /logout|\/gift|\/link|checkout|^\/order|unsubscribe|dismiss|cancel/i

/** True only for requests that read: GETs on Humble's site, and the library listing. */
export function isReadOnlyRequest(
  req: { method: string; url: string; headers: Record<string, string> },
  readActionId: string | null
): boolean {
  let url: URL
  try {
    url = new URL(req.url)
  } catch {
    return false
  }
  if (url.protocol !== 'https:' || url.hostname !== 'www.humblebundle.com') return false
  if (FORBIDDEN_PATH.test(url.pathname) && !url.pathname.startsWith('/_next/static/')) return false
  if (req.method === 'GET') return true
  if (req.method !== 'POST' || readActionId === null) return false
  const action = Object.entries(req.headers).find(([k]) => k.toLowerCase() === 'next-action')
  return url.pathname === '/home/library' && action?.[1] === readActionId
}

/** Length and character classes of an id, e.g. `16 lower+upper+digit`. Never the id itself. */
export function idFormat(v: unknown): string {
  if (typeof v !== 'string') return v === null ? 'null' : typeof v
  const classes = [
    [/[a-z]/, 'lower'],
    [/[A-Z]/, 'upper'],
    [/\d/, 'digit'],
    [/_/, 'underscore'],
    [/-/, 'hyphen'],
    [/[^A-Za-z0-9_-]/, 'other']
  ] as const
  return `${v.length} ${classes.flatMap(([re, name]) => (re.test(v) ? [name] : [])).join('+')}`
}

export function tally(values: unknown[]): Record<string, number> {
  const out: Record<string, number> = {}
  for (const v of values) out[String(v)] = (out[String(v)] ?? 0) + 1
  return out
}

/** Form field names in a multipart body. These are fixed words in the site's own code. */
export function multipartNames(body: string): string[] {
  return [...body.matchAll(/name="([A-Za-z0-9_[\]$]{1,30})"/g)].map((m) => m[1])
}
