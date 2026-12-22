import { ServiceChangedError } from '../../shared/errors'
import { fetchManual, isRedirectCancelled, type FetchingSession } from '../net/sessionHttpClient'

/** Electron 44 rejects with "Redirect was cancelled" on a redirect, which also means signed out. */
export async function checkSignedInWith(
  ses: { fetch(url: string, init: { redirect: 'manual' }): Promise<Response> },
  url: string
): Promise<boolean> {
  try {
    const res = await ses.fetch(url, { redirect: 'manual' })
    return !(res.status === 301 || res.status === 302 || res.type === 'opaqueredirect')
  } catch (e) {
    if (isRedirectCancelled(e)) return false
    throw e
  }
}

/**
 * Asks Humble's session-status endpoint, which says whether the cookies are signed in. A failed
 * check throws; only an explicit "anonymous" answer means signed out.
 */
export async function checkHumbleSession(ses: FetchingSession, url: string): Promise<boolean> {
  const res = await fetchManual(ses, url, { method: 'GET' })
  if (res.status !== 200) throw new Error(`humble session status returned HTTP ${res.status}`)
  let state: unknown
  try {
    state = (JSON.parse(res.body) as { status?: unknown }).status
  } catch {
    throw new ServiceChangedError('humble', 'session status')
  }
  if (state === 'authenticated') return true
  if (state === 'anonymous') return false
  throw new ServiceChangedError('humble', 'session status')
}
