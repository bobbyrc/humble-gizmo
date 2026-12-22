import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { RunEvent, ReviewItem } from '../../src/shared/types'
import { mockGizmo } from './mockGizmo'
import { NavProvider, useNav } from '../../src/renderer/nav'
import Run from '../../src/renderer/screens/Run'
import { beginRunSession, resetRunSession, setLastReview } from '../../src/renderer/runState'
import { CODE_LABELS } from '../../src/core/steamCodes'

afterEach(cleanup)

function Where(): React.JSX.Element {
  return <div data-testid="where">{useNav().screen}</div>
}

function setup(
  mountNow = true,
  count = 3
): {
  emit: (e: RunEvent) => void
  api: ReturnType<typeof mockGizmo>
  unsub: ReturnType<typeof vi.fn>
  mount: () => void
  raw: (e: RunEvent) => void
} {
  let cb: (e: RunEvent) => void = () => undefined
  const unsub = vi.fn()
  const api = mockGizmo({
    onRunEvent: vi.fn((c: (e: RunEvent) => void) => {
      cb = c
      return unsub
    })
  })
  resetRunSession()
  beginRunSession(count)
  const mount = (): void => {
    render(
      <NavProvider initial="run">
        <Run />
        <Where />
      </NavProvider>
    )
  }
  if (mountNow) mount()
  return { emit: (e) => act(() => cb(e)), api, unsub, mount, raw: (e) => cb(e) }
}

describe('Run', () => {
  it('lists finished keys newest first with counts', () => {
    setLastReview([{ key: { id: 'a', name: 'Alpha' } } as ReviewItem])
    const { emit } = setup()
    emit({ type: 'key-done', id: 'a', outcome: 'redeemed', code: 0 })
    emit({ type: 'key-done', id: 'b', outcome: 'owned', code: 9 })
    emit({ type: 'key-done', id: 'c', outcome: 'error', code: 13 })
    const rows = screen.getAllByRole('listitem')
    expect(rows[0].textContent).toContain('c')
    expect(rows[0].textContent).toContain('region locked')
    expect(rows[2].textContent).toContain('Alpha')
    expect(rows[2].textContent).toContain('added')
    expect(document.querySelector('.tally-added')?.textContent).toBe('1 added')
    expect(document.querySelector('.tally-owned')?.textContent).toBe('1 already owned')
    expect(document.querySelector('.tally-errors')?.textContent).toBe('1 failed')
  })

  it('says "1 failed" with a pointer to Failed when a finished run has one error', () => {
    const { emit } = setup()
    emit({ type: 'finished', summary: { redeemed: 0, owned: 0, errors: 1, remaining: 0 } })
    expect(document.querySelector('.tally-errors')?.textContent).toBe('1 failed')
    expect(
      screen.getByText("1 failed; it's in your list under Failed.", { selector: '.run-msg' })
    ).toBeTruthy()
  })

  it('renders outcomes as stamps by tone', () => {
    setLastReview([{ key: { id: 'a', name: 'Alpha' } } as ReviewItem])
    const { emit } = setup()
    emit({ type: 'key-done', id: 'a', outcome: 'redeemed', code: 0 })
    emit({ type: 'key-done', id: 'b', outcome: 'error', code: 14 })
    expect(document.querySelector('.stamp-redeemed')?.textContent).toBe('added')
    const voided = document.querySelector('.stamp-void')
    expect(voided?.textContent).toBe(CODE_LABELS[14])
  })

  it('shows the rate limit message with the local resume time', () => {
    const { emit } = setup()
    emit({
      type: 'rate-limited',
      id: 'a',
      resumeAt: new Date(2026, 0, 1, 15, 42).toISOString(),
      attempt: 1
    })
    expect(screen.getByText(/Continuing at .*3:42/, { selector: '.run-msg' })).toBeTruthy()
  })

  it('shows the attempt number from the second rate-limit on', () => {
    const { emit } = setup()
    const resumeAt = new Date(2026, 0, 1, 15, 42).toISOString()
    emit({ type: 'rate-limited', id: 'a', resumeAt, attempt: 1 })
    expect(screen.queryByText(/Attempt/)).toBeNull()
    emit({ type: 'rate-limited', id: 'a', resumeAt, attempt: 3 })
    expect(screen.getByText(/Attempt 3/)).toBeTruthy()
  })

  it('prompts to sign in again to Steam', () => {
    const { emit, api } = setup()
    emit({ type: 'stopped', reason: 'steam-signed-out' })
    expect(
      screen.getByText('Sign in to Steam again to carry on. Your progress is saved.', {
        selector: '.run-msg'
      })
    ).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))
    expect(api.signIn).toHaveBeenCalledWith('steam')
  })

  it('prompts to sign in again to Humble', () => {
    const { emit } = setup()
    emit({ type: 'stopped', reason: 'humble-signed-out' })
    expect(
      screen.getByText('Sign in to Humble again to carry on. Your progress is saved.', {
        selector: '.run-msg'
      })
    ).toBeTruthy()
  })

  it('shows an error banner that goes back to review', () => {
    const { emit } = setup()
    emit({ type: 'stopped', reason: 'error' })
    expect(
      screen.getByText('Something went wrong. Your progress is saved.', { selector: '.run-msg' })
    ).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Back to review' }))
    expect(screen.getByTestId('where').textContent).toBe('review')
  })

  it('shows Done when finished', () => {
    const { emit } = setup()
    emit({ type: 'finished', summary: { redeemed: 3, owned: 2, errors: 1, remaining: 0 } })
    expect(
      screen.getByText(
        "3 games added to Steam. You already owned 2. 1 failed; it's in your list under Failed.",
        {
          selector: '.run-msg'
        }
      )
    ).toBeTruthy()
    expect(screen.getByRole('heading', { name: 'Done' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Back to review' }))
    expect(screen.getByTestId('where').textContent).toBe('review')
  })

  it('Stop calls stopRun', () => {
    const { api } = setup()
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
    expect(api.stopRun).toHaveBeenCalled()
  })

  it('shows events emitted before Run mounted, including a terminal one', () => {
    const { emit, mount } = setup(false)
    emit({ type: 'key-done', id: 'a', outcome: 'redeemed', code: 0 })
    emit({ type: 'finished', summary: { redeemed: 1, owned: 0, errors: 0, remaining: 0 } })
    mount()
    expect(screen.getByText('1 game added to Steam.', { selector: '.run-msg' })).toBeTruthy()
    expect(screen.getAllByRole('listitem')).toHaveLength(1)
  })

  it('keeps the list and counts when remounted mid-run', () => {
    const { emit } = setup()
    emit({ type: 'key-done', id: 'a', outcome: 'redeemed', code: 0 })
    cleanup()
    render(
      <NavProvider initial="run">
        <Run />
      </NavProvider>
    )
    expect(screen.getAllByRole('listitem')).toHaveLength(1)
    expect(document.querySelector('.tally-added')?.textContent).toBe('1 added')
    emit({ type: 'key-done', id: 'b', outcome: 'owned', code: 9 })
    expect(screen.getAllByRole('listitem')).toHaveLength(2)
  })

  it('subscribes to gizmo once per run and drops it after a terminal event', () => {
    const { api, emit, unsub } = setup(false)
    beginRunSession(3)
    expect(api.onRunEvent).toHaveBeenCalledTimes(1)
    emit({ type: 'stopped', reason: 'user' })
    expect(unsub).toHaveBeenCalledTimes(1)
    beginRunSession(3)
    expect(api.onRunEvent).toHaveBeenCalledTimes(2)
  })

  it('applies events buffered between render and subscribe', () => {
    const { raw } = setup(false)
    let fired = false
    function EmitDuringRender(): null {
      if (!fired) {
        fired = true
        raw({ type: 'finished', summary: { redeemed: 2, owned: 0, errors: 0, remaining: 0 } })
      }
      return null
    }
    render(
      <NavProvider initial="run">
        <Run />
        <EmitDuringRender />
      </NavProvider>
    )
    expect(screen.getByText('2 games added to Steam.', { selector: '.run-msg' })).toBeTruthy()
  })
  it('shows the position in the heading and the progress bar', () => {
    const { emit } = setup()
    emit({ type: 'key-done', id: 'a', outcome: 'redeemed', code: 0 })
    expect(screen.getByRole('heading', { name: 'Redeeming 2 of 3' })).toBeTruthy()
    const bar = screen.getByRole('progressbar')
    expect(bar.getAttribute('aria-valuenow')).toBe('1')
    expect(bar.getAttribute('aria-valuemax')).toBe('3')
  })

  it('shows the current game while it is redeeming or revealing, then clears it', () => {
    setLastReview([{ key: { id: 'a', name: 'Alpha' } } as ReviewItem])
    const { emit } = setup()
    emit({ type: 'key-start', id: 'a' })
    expect(document.querySelector('.run-now')?.textContent).toContain('Alpha')
    expect(document.querySelector('.run-now')?.textContent).toContain('Redeeming…')
    emit({ type: 'revealing', id: 'a' })
    expect(document.querySelector('.run-now')?.textContent).toContain('Revealing…')
    emit({ type: 'key-done', id: 'a', outcome: 'redeemed', code: 0 })
    expect(document.querySelector('.run-now')).toBeNull()
  })

  it('handles a run of one game', () => {
    setLastReview([{ key: { id: 'a', name: 'Alpha' } } as ReviewItem])
    const { emit } = setup(true, 1)
    expect(screen.getByRole('heading', { name: 'Redeeming 1 of 1' })).toBeTruthy()
    emit({ type: 'key-done', id: 'a', outcome: 'redeemed', code: 0 })
    emit({ type: 'finished', summary: { redeemed: 1, owned: 0, errors: 0, remaining: 0 } })
    expect(screen.getByRole('heading', { name: 'Done' })).toBeTruthy()
    expect(screen.getByText('1 game added to Steam.', { selector: '.run-msg' })).toBeTruthy()
  })

  it('rebuilds the heading, count and current game after a remount mid-run', () => {
    setLastReview([
      { key: { id: 'a', name: 'Alpha' } } as ReviewItem,
      { key: { id: 'b', name: 'Beta' } } as ReviewItem
    ])
    const { emit } = setup()
    emit({ type: 'key-done', id: 'a', outcome: 'redeemed', code: 0 })
    emit({ type: 'key-start', id: 'b' })
    cleanup()
    render(
      <NavProvider initial="run">
        <Run />
      </NavProvider>
    )
    expect(screen.getByRole('heading', { name: 'Redeeming 2 of 3' })).toBeTruthy()
    expect(document.querySelector('.run-now')?.textContent).toContain('Beta')
  })

  it('shows the user stop with progress and goes back to review', () => {
    const { emit } = setup()
    emit({ type: 'key-done', id: 'a', outcome: 'redeemed', code: 0 })
    emit({ type: 'stopped', reason: 'user' })
    expect(screen.getByRole('heading', { name: 'Stopped' })).toBeTruthy()
    expect(
      screen.getByText('1 of 3 done. Your progress is saved.', { selector: '.run-msg' })
    ).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Back to review' }))
    expect(screen.getByTestId('where').textContent).toBe('review')
  })

  it('shows the pause time and no current game while rate-limited', () => {
    setLastReview([{ key: { id: 'a', name: 'Alpha' } } as ReviewItem])
    const { emit } = setup()
    emit({ type: 'key-start', id: 'a' })
    emit({
      type: 'rate-limited',
      id: 'a',
      resumeAt: new Date(2026, 0, 1, 15, 42).toISOString(),
      attempt: 1
    })
    expect(screen.getByRole('heading', { name: /Paused until/ })).toBeTruthy()
    expect(document.querySelector('.run-now')).toBeNull()
  })

  it('does not announce each key: the status text stays put and the list is not live', () => {
    const { emit } = setup()
    const announce = (): string | null =>
      document.querySelector('.run-announce')?.textContent ?? null
    const first = announce()
    emit({ type: 'key-done', id: 'a', outcome: 'redeemed', code: 0 })
    emit({ type: 'key-done', id: 'b', outcome: 'owned', code: 9 })
    expect(announce()).toBe(first)
    expect(first).toBe('Redeeming 3 games')
    expect(document.querySelector('.run-list')?.closest('[aria-live]')).toBeNull()
    expect(document.querySelector('.run-list')?.hasAttribute('aria-live')).toBe(false)
  })

  it('lists owned games in the done message', () => {
    const { emit } = setup()
    emit({ type: 'finished', summary: { redeemed: 0, owned: 2, errors: 0, remaining: 0 } })
    expect(screen.getByText('You already owned 2.', { selector: '.run-msg' })).toBeTruthy()
  })

  it('says nothing was redeemed when a finished run has no outcomes', () => {
    const { emit } = setup()
    emit({ type: 'finished', summary: { redeemed: 0, owned: 0, errors: 0, remaining: 0 } })
    expect(screen.getByText('Nothing was redeemed.', { selector: '.run-msg' })).toBeTruthy()
  })

  it('goes to review after a successful sign-in and stays when it is cancelled', async () => {
    const { emit, api } = setup()
    emit({ type: 'stopped', reason: 'steam-signed-out' })
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))
    await act(async () => undefined)
    expect(api.signIn).toHaveBeenCalledWith('steam')
    expect(screen.getByTestId('where').textContent).toBe('review')
  })

  it('keeps the screen when sign-in is cancelled', async () => {
    const { emit, api } = setup()
    api.signIn.mockResolvedValueOnce(false)
    emit({ type: 'stopped', reason: 'steam-signed-out' })
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))
    await act(async () => undefined)
    expect(screen.getByTestId('where').textContent).toBe('run')
  })
})
