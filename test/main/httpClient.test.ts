import { beforeEach, describe, expect, it, vi } from 'vitest'
import { requireAllowed } from '../../src/main/net/httpClient'
import { SessionHttpClient } from '../../src/main/net/sessionHttpClient'

const { fetchMock } = vi.hoisted(() => ({
  fetchMock: vi.fn<(url: string, init: Record<string, unknown>) => Promise<Response>>(() =>
    Promise.resolve(new Response('ok', { status: 200 }))
  )
}))
vi.mock('electron', () => ({ session: { fromPartition: () => ({ fetch: fetchMock }) } }))

describe('requireAllowed', () => {
  it('passes for Humble and Steam hosts', () => {
    expect(() => requireAllowed('https://www.humblebundle.com/api/v1/user/order')).not.toThrow()
    expect(() =>
      requireAllowed('https://store.steampowered.com/dynamicstore/userdata/')
    ).not.toThrow()
  })

  it('throws naming the blocked host', () => {
    expect(() => requireAllowed('https://evil.example.com/x?token=1')).toThrow(
      'blocked host: evil.example.com'
    )
  })

  it('blocks update hosts unless updates are allowed', () => {
    expect(() => requireAllowed('https://api.github.com/x')).toThrow('blocked host: api.github.com')
    expect(() => requireAllowed('https://api.github.com/x', { updatesAllowed: true })).not.toThrow()
  })

  it('blocks plain http', () => {
    expect(() => requireAllowed('http://www.humblebundle.com/')).toThrow('blocked host')
  })
})

describe('SessionHttpClient', () => {
  const client = new SessionHttpClient('persist:test')
  beforeEach(() => fetchMock.mockClear())

  it('post passes the body, headers and a timeout signal to fetch', async () => {
    const form = new FormData()
    form.append('_1_page', '1')
    const res = await client.post('https://www.humblebundle.com/home/library', form, {
      'Next-Action': 'abc'
    })
    expect(res).toEqual({ status: 200, body: 'ok' })
    const init = fetchMock.mock.calls[0][1]
    expect(init.method).toBe('POST')
    expect(init.body).toBe(form)
    expect(init.headers).toEqual({ 'Next-Action': 'abc' })
    expect(init.signal).toBeInstanceOf(AbortSignal)
  })

  it('get passes its headers to fetch', async () => {
    await client.get('https://www.humblebundle.com/home/library?_rsc', { RSC: '1' })
    const init = fetchMock.mock.calls[0][1]
    expect(init.method).toBe('GET')
    expect(init.headers).toEqual({ RSC: '1' })
  })

  it('post rejects a blocked host before fetching', async () => {
    await expect(client.post('https://evil.example.com/x', 'body', {})).rejects.toThrow(
      'blocked host: evil.example.com'
    )
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
