import { describe, expect, it } from 'vitest'
import {
  actionResult,
  componentProps,
  parseFlight,
  resolveFlight,
  scriptPaths,
  serverActions
} from '../../src/main/humble/flight'

const flight = (...rows: string[]): string => rows.join('\n')
const text = (id: string, value: string): string =>
  `${id}:T${Buffer.byteLength(value).toString(16)},${value}`

describe('parseFlight', () => {
  it('reads JSON rows, module rows and length-prefixed text rows with multi-byte text', () => {
    const rows = parseFlight(
      flight('0:["$","$L2",null,{}]', '2:I["123",[],"ProductKeysDownloads"]', text('1', 'café 😀'))
    )
    expect(rows.get('0')).toEqual(['$', '$L2', null, {}])
    expect(rows.get('2')).toEqual(['123', [], 'ProductKeysDownloads'])
    expect(rows.get('1')).toBe('café 😀')
  })

  it('ignores rows that are not JSON', () => {
    expect(parseFlight(flight('E:oops', '3:"ok"')).has('E')).toBe(false)
    expect(parseFlight(flight('E:oops', '3:"ok"')).get('3')).toBe('ok')
  })
})

describe('resolveFlight', () => {
  const rows = parseFlight(
    flight(
      '0:["$","$L2",null,{"x":"y"}]',
      '1:{"results":[{"subTitle":"Bundle A","title":"$1:results:0:subTitle"}]}',
      '2:"$1:results:0:subTitle"',
      '3:{"n":"$$abc","d":"$D2026-01-02T00:00:00Z","u":"$undefined","c":"$L2"}'
    )
  )

  it('decodes escapes, dates, undefined and leaves lazy components alone', () => {
    expect(resolveFlight(rows.get('3'), rows)).toEqual({
      n: '$abc',
      d: '2026-01-02T00:00:00Z',
      c: '$L2'
    })
  })

  it('follows a reference through segments, including a title that is itself a reference', () => {
    expect(resolveFlight('$1:results:0:subTitle', rows)).toBe('Bundle A')
    expect(resolveFlight('$2', rows)).toBe('Bundle A')
  })

  it('walks element arrays by type, key and props names', () => {
    expect(resolveFlight('$0:props:x', rows)).toBe('y')
    expect(resolveFlight('$0:type', rows)).toBe('$L2')
  })

  it('returns undefined for a missing row, a missing segment or a prototype segment', () => {
    expect(resolveFlight('$9', rows)).toBeUndefined()
    expect(resolveFlight('$1:results:5', rows)).toBeUndefined()
    expect(resolveFlight('$1:__proto__', rows)).toBeUndefined()
    expect(resolveFlight('$1:constructor', rows)).toBeUndefined()
  })

  it('returns undefined for a reference loop and resolves chains shorter than 50 hops', () => {
    const loop = parseFlight(flight('1:"$1"'))
    expect(resolveFlight('$1', loop)).toBeUndefined()

    const hex = (n: number): string => n.toString(16)
    const chain = parseFlight(
      flight(
        ...Array.from({ length: 10 }, (_, i) => `${hex(i + 1)}:"$${hex(i + 2)}"`),
        `${hex(11)}:"done"`
      )
    )
    expect(resolveFlight('$1', chain)).toBe('done')
  })
})

describe('componentProps', () => {
  it('returns each component with its props resolved', () => {
    const rows = parseFlight(
      flight(
        '0:["$","$L2",null,{"item":"$1:name","other":"$$x"}]',
        '1:{"name":"Game"}',
        '2:I["123",[],"ProductKeysDownloads"]'
      )
    )
    expect(componentProps(rows)).toEqual([
      { component: 'ProductKeysDownloads', props: { item: 'Game', other: '$x' } }
    ])
  })
})

describe('actionResult', () => {
  it('returns the row the action names, resolved', () => {
    const result = flight(
      '0:{"a":"$@1","q":[],"i":"$undefined","b":"x"}',
      '1:{"ok":true,"title":"$2:name"}',
      '2:{"name":"Game"}'
    )
    expect(actionResult(result)).toEqual({ ok: true, title: 'Game' })
  })

  it('returns null when a part is missing or not a plain object', () => {
    expect(actionResult(flight('1:{"ok":true}'))).toBeNull()
    expect(actionResult(flight('0:{"a":"$@9"}'))).toBeNull()
    expect(actionResult(flight('0:{"a":"nope"}', '1:{"ok":true}'))).toBeNull()
    expect(actionResult(flight('0:{"a":"$@1"}', '1:[1,2]'))).toBeNull()
  })
})

describe('serverActions and scriptPaths', () => {
  it('maps action ids to names', () => {
    const id = 'a'.repeat(40)
    const js = `createServerReference)("${id}",x,y,"filterUserLibrary")`
    expect(serverActions(js)).toEqual(new Map([[id, 'filterUserLibrary']]))
  })

  it('lists distinct chunk paths in order of first appearance', () => {
    const page =
      `<script src="/_next/static/chunks/a.js"></script><script src='/_next/static/chunks/b.js'>` +
      `</script>"/_next/static/chunks/a.js"`
    expect(scriptPaths(page)).toEqual(['/_next/static/chunks/a.js', '/_next/static/chunks/b.js'])
  })
})
