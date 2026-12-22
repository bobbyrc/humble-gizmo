/**
 * Reads Next.js page data ("flight"): rows of `<hex id>:<json>` where a string such as `$1:props`
 * points at another row. Pure functions, no network.
 */

const MAX_HOPS = 50

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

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

// A row reference: `$<hex>`, `$@<hex>` (action results), optionally followed by `:seg:seg`.
function parseRef(s: string): { id: string; segs: string[] } | null {
  const m = /^\$@?([0-9a-f]+)(?::(.*))?$/.exec(s)
  if (!m) return null
  return { id: m[1], segs: m[2] === undefined ? [] : m[2].split(':') }
}

const ELEMENT_SEGS = new Map([
  ['type', 1],
  ['key', 2],
  ['props', 3]
])

// Raw value (not decoded) at a reference, following its segments. Undefined when missing.
function rawRef(s: string, rows: Map<string, unknown>, depth: number): unknown {
  const ref = parseRef(s)
  if (!ref || depth > MAX_HOPS) return undefined
  let cur = rows.get(ref.id)
  for (const seg of ref.segs) {
    let d = depth
    while (typeof cur === 'string' && parseRef(cur)) cur = rawRef(cur, rows, ++d)
    if (typeof cur !== 'object' || cur === null) return undefined
    const key = Array.isArray(cur) && cur[0] === '$' ? (ELEMENT_SEGS.get(seg) ?? seg) : seg
    cur = Object.hasOwn(cur, key) ? (cur as Record<string | number, unknown>)[key] : undefined
  }
  return cur
}

function resolveValue(v: unknown, rows: Map<string, unknown>, depth: number): unknown {
  if (typeof v === 'string') {
    if (v === '$undefined') return undefined
    if (v.startsWith('$$')) return v.slice(1)
    if (v.startsWith('$D')) return v.slice(2)
    if (parseRef(v)) return resolveValue(rawRef(v, rows, depth + 1), rows, depth + 1)
    return v
  }
  if (Array.isArray(v)) return v.map((x) => resolveValue(x, rows, depth))
  if (isRecord(v)) {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, resolveValue(x, rows, depth)]))
  }
  return v
}

/** A deep copy of a flight value with its strings decoded and references followed. */
export function resolveFlight(value: unknown, rows: Map<string, unknown>): unknown {
  return resolveValue(value, rows, 0)
}

export type ComponentProps = { component: string; props: Record<string, unknown> }

/** Every React component in page data with the props the server passed it, decoded. */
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
        found.push({
          component: nameOf(type),
          props: resolveFlight(props, rows) as Record<string, unknown>
        })
      }
      v.forEach(walk)
    } else if (isRecord(v)) Object.values(v).forEach(walk)
  }
  rows.forEach(walk)
  return found
}

/** The result row of a server action: row 0 names it with `a: '$@<hex>'`, row <hex> holds the result. */
export function actionResult(text: string): Record<string, unknown> | null {
  const rows = parseFlight(text)
  const head = rows.get('0')
  if (!isRecord(head) || typeof head.a !== 'string') return null
  const ref = /^\$@([0-9a-f]+)$/.exec(head.a)
  if (!ref) return null
  const result = resolveFlight(rows.get(ref[1]), rows)
  return isRecord(result) ? result : null
}

/** Server action ids by name, from `createServerReference)("<id>", ..., "<name>")`. */
export function serverActions(js: string): Map<string, string> {
  const re = /createServerReference\)\("([0-9a-f]{40,})",[^()"]*"([A-Za-z]+)"\)/g
  return new Map([...js.matchAll(re)].map((m) => [m[1], m[2]]))
}

/** Every distinct Next.js chunk script path in the text, in order of first appearance. */
export function scriptPaths(text: string): string[] {
  return [...new Set(text.match(/\/_next\/static\/[^"'\\\s]+?\.js/g) ?? [])]
}
