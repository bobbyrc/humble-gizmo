import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { DEFAULT_SETTINGS, type RunEvent } from '../../src/shared/types'
import { PRIVACY_TITLE } from '../../src/shared/copy'
import { mockGizmo } from './mockGizmo'
import App from '../../src/renderer/App'
import { gizmo } from '../../src/renderer/gizmo'
import { beginRunSession, resetRunSession } from '../../src/renderer/runState'

afterEach(cleanup)

async function renderApp(): Promise<void> {
  render(<App />)
}

describe('App', () => {
  it('shows Welcome when consent has not been shown', async () => {
    mockGizmo({ getSettings: vi.fn(async () => ({ ...DEFAULT_SETTINGS, consentShown: false })) })
    await renderApp()
    expect(await screen.findByRole('heading', { name: PRIVACY_TITLE })).toBeTruthy()
  })

  it('shows sign in when a service is signed out', async () => {
    mockGizmo({ status: vi.fn(async () => ({ humble: false, steam: true })) })
    await renderApp()
    expect(await screen.findByRole('heading', { name: 'Sign in to get started' })).toBeTruthy()
  })

  it('shows Redeem with a three-item sidebar when signed in', async () => {
    mockGizmo()
    await renderApp()
    expect(await screen.findByRole('heading', { name: 'Redeem' })).toBeTruthy()
    const nav = screen.getByRole('navigation')
    const labels = Array.from(nav.querySelectorAll('button')).map((b) => b.textContent)
    expect(labels).toEqual(['Redeem', 'History', 'Settings'])
  })

  it('navigates to History', async () => {
    mockGizmo()
    await renderApp()
    await screen.findByRole('heading', { name: 'Redeem' })
    fireEvent.click(screen.getByRole('button', { name: 'History' }))
    expect(await screen.findByRole('heading', { name: 'History' })).toBeTruthy()
  })

  it('signs in from a signed-out sidebar row and refreshes status', async () => {
    let humble = true
    const api = mockGizmo({
      status: vi.fn(async () => ({ humble, steam: true })),
      signIn: vi.fn(async () => {
        humble = true
        return true
      })
    })
    await renderApp()
    await screen.findByRole('heading', { name: 'Redeem' })
    humble = false
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
    const row = await screen.findByRole('button', { name: /Humble.*Signed out/ })
    fireEvent.click(row)
    expect(api.signIn).toHaveBeenCalledWith('humble')
    // The service name sits in its own styled span, so match on the row's full text.
    expect(
      await screen.findByText(
        (_, el) =>
          !!el?.classList.contains('account-row') && /Humble.*Signed in/.test(el.textContent ?? '')
      )
    ).toBeTruthy()
  })

  it('keeps a sign-out from Settings when an earlier status poll resolves afterwards', async () => {
    let deferNext = false
    let resolvePoll: (s: { humble: boolean; steam: boolean }) => void = () => undefined
    const api = mockGizmo({
      status: vi.fn(() => {
        if (!deferNext) return Promise.resolve({ humble: true, steam: true })
        deferNext = false
        return new Promise<{ humble: boolean; steam: boolean }>((r) => (resolvePoll = r))
      })
    })
    await renderApp()
    await screen.findByRole('heading', { name: 'Redeem' })
    deferNext = true
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
    await screen.findByRole('heading', { name: 'Settings' })
    const steam = within(screen.getByRole('group', { name: 'Steam' }))
    fireEvent.click(steam.getByRole('button', { name: 'Sign out' }))
    await waitFor(() => expect(api.signOut).toHaveBeenCalledWith('steam'))
    expect(await steam.findByText('Signed out')).toBeTruthy()
    await act(async () => resolvePoll({ humble: true, steam: true }))
    expect(screen.getByRole('button', { name: /Steam.*Signed out/ })).toBeTruthy()
  })

  it('keeps the signed-out row when a sidebar sign-in is rejected', async () => {
    let humble = true
    const api = mockGizmo({
      status: vi.fn(async () => ({ humble, steam: true })),
      signIn: vi.fn(async () => Promise.reject(new Error('boom')))
    })
    await renderApp()
    await screen.findByRole('heading', { name: 'Redeem' })
    humble = false
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
    fireEvent.click(await screen.findByRole('button', { name: /Humble.*Signed out/ }))
    await waitFor(() => expect(api.signIn).toHaveBeenCalledWith('humble'))
    await act(async () => undefined)
    expect(screen.getByRole('button', { name: /Humble.*Signed out/ })).toBeTruthy()
  })

  it('shows a steam account as signed out when a run stops for it', async () => {
    let emit: (e: RunEvent) => void = () => undefined
    const api = mockGizmo({
      onRunEvent: vi.fn((cb: (e: RunEvent) => void) => {
        emit = cb
        return () => undefined
      })
    })
    await renderApp()
    await screen.findByRole('heading', { name: 'Redeem' })
    // The shell subscribes to run events just after it appears; its own status poll shows it has.
    await waitFor(() => expect(api.status).toHaveBeenCalledTimes(2))
    beginRunSession(1)
    act(() => emit({ type: 'stopped', reason: 'steam-signed-out' }))
    expect(await screen.findByRole('button', { name: /Steam.*Signed out/ })).toBeTruthy()
    expect(
      screen.getByText(
        (_, el) =>
          !!el?.classList.contains('account-row') && /Humble.*Signed in/.test(el.textContent ?? '')
      )
    ).toBeTruthy()
    resetRunSession()
  })

  it('shows a retryable error when startup loading fails', async () => {
    const getSettings = vi
      .fn()
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValue({ ...DEFAULT_SETTINGS, consentShown: true })
    mockGizmo({ getSettings })
    await renderApp()
    expect(await screen.findByText("Couldn't start. Try again.")).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByRole('heading', { name: 'Redeem' })).toBeTruthy()
  })
})

describe('startup status failure', () => {
  it('opens sign in with its own error when the status check rejects', async () => {
    // The first call is App's startup check, the second is the sign-in screen's own check.
    const status = vi
      .fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue({ humble: true, steam: true })
    mockGizmo({
      status,
      getSettings: vi.fn(async () => ({ ...DEFAULT_SETTINGS, consentShown: true }))
    })
    await renderApp()
    expect(await screen.findByRole('button', { name: 'Retry' })).toBeTruthy()
    expect(screen.queryByText("Couldn't start. Try again.")).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull())
  })

  it('still shows the startup error when settings fail to load', async () => {
    mockGizmo({ getSettings: vi.fn(async () => Promise.reject(new Error('boom'))) })
    await renderApp()
    expect(await screen.findByText("Couldn't start. Try again.")).toBeTruthy()
  })
})

describe('gizmo binding', () => {
  it('sees a mock installed after the module was imported', async () => {
    mockGizmo()
    const second = mockGizmo({ storageEncrypted: vi.fn(async () => false) })
    expect(await gizmo.storageEncrypted()).toBe(false)
    expect(second.storageEncrypted).toHaveBeenCalled()
  })
})
