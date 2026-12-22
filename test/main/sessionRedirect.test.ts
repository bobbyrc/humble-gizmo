import { describe, expect, it } from 'vitest'
import { fetchManual } from '../../src/main/net/sessionHttpClient'
import { checkHumbleSession, checkSignedInWith } from '../../src/main/windows/checkSignedInWith'
import type { FetchingSession } from '../../src/main/net/sessionHttpClient'
import { STATUS_URLS } from '../../src/main/windows/signInUrls'
import { ServiceChangedError } from '../../src/shared/errors'

const rejecting = (msg: string): { fetch: () => Promise<Response> } => ({
  fetch: async (): Promise<Response> => {
    throw new Error(msg)
  }
})

describe('fetchManual', () => {
  it('maps the "Redirect was cancelled" rejection to a 302 with no body', async () => {
    const res = await fetchManual(
      rejecting('net::ERR_FAILED: Redirect was cancelled'),
      'https://x',
      {
        method: 'GET'
      }
    )
    expect(res).toEqual({ status: 302, body: '' })
  })

  it('rethrows other errors', async () => {
    await expect(fetchManual(rejecting('offline'), 'https://x', { method: 'GET' })).rejects.toThrow(
      'offline'
    )
  })

  it('returns status and body for a normal response', async () => {
    const ses = { fetch: async (): Promise<Response> => new Response('hi', { status: 200 }) }
    expect(await fetchManual(ses, 'https://x', { method: 'GET' })).toEqual({
      status: 200,
      body: 'hi'
    })
  })
})

describe('checkSignedInWith', () => {
  it('treats the redirect-cancelled rejection as signed out', async () => {
    expect(await checkSignedInWith(rejecting('Redirect was cancelled'), 'https://x')).toBe(false)
  })

  it('still throws other errors', async () => {
    await expect(checkSignedInWith(rejecting('offline'), 'https://x')).rejects.toThrow('offline')
  })

  it('is signed in on a 200', async () => {
    const ses = { fetch: async (): Promise<Response> => new Response('', { status: 200 }) }
    expect(await checkSignedInWith(ses, 'https://x')).toBe(true)
  })
})

describe('checkHumbleSession', () => {
  const HUMBLE_STATUS = STATUS_URLS.humble
  const answering = (status: number, body: string): FetchingSession => ({
    fetch: async (): Promise<Response> => new Response(body, { status })
  })
  const json = (body: unknown): string => JSON.stringify(body)

  it('is true only for an authenticated answer', async () => {
    expect(
      await checkHumbleSession(answering(200, json({ status: 'authenticated' })), HUMBLE_STATUS)
    ).toBe(true)
    expect(
      await checkHumbleSession(answering(200, json({ status: 'anonymous' })), HUMBLE_STATUS)
    ).toBe(false)
  })

  it('does not trust a 200 library page: anonymous status is signed out', async () => {
    const ses = {
      fetch: async (url: string): Promise<Response> =>
        new Response(url.endsWith('/home/library') ? 'library' : json({ status: 'anonymous' }), {
          status: 200
        })
    }
    expect(await checkHumbleSession(ses, HUMBLE_STATUS)).toBe(false)
  })

  it('rejects with ServiceChangedError on 200 with any other answer', async () => {
    for (const body of ['<html>', json({}), json({ status: 'maybe' }), 'null']) {
      await expect(checkHumbleSession(answering(200, body), HUMBLE_STATUS)).rejects.toBeInstanceOf(
        ServiceChangedError
      )
    }
  })

  it('rejects a 500, offline, or a redirect instead of reading signed out', async () => {
    await expect(checkHumbleSession(answering(500, ''), HUMBLE_STATUS)).rejects.toThrow(
      'humble session status returned HTTP 500'
    )
    await expect(checkHumbleSession(answering(302, ''), HUMBLE_STATUS)).rejects.toThrow(
      'humble session status returned HTTP 302'
    )
    await expect(checkHumbleSession(rejecting('offline'), HUMBLE_STATUS)).rejects.toThrow('offline')
  })
})
