import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { LibraryProgress } from '../../src/shared/ipc'
import type { ReviewItem, ReviewGroup, RunEvent } from '../../src/shared/types'
import { UNAVAILABLE_LABEL, UNREVEALED_LABEL } from '../../src/shared/copy'
import { bridgeError, mockGizmo } from './mockGizmo'
import { NavProvider, useNav } from '../../src/renderer/nav'
import Review from '../../src/renderer/screens/Review'
import {
  beginRunSession,
  getRunEvents,
  isRunActive,
  nameFor,
  resetRunSession,
  getRunTotal,
  setFreshLibrary
} from '../../src/renderer/runState'

afterEach(() => {
  cleanup()
  resetRunSession()
})

function item(
  n: number,
  over: Partial<ReviewItem> = {},
  group: ReviewGroup = 'will_redeem'
): ReviewItem {
  return {
    key: {
      id: `k-${n}`,
      libraryPath: `/home/library/k-${n}`,
      machineName: `m${n}`,
      name: `Game ${n}`,
      keyTypeName: 'steam',
      isSteam: true,
      revealedKey: null,
      isGift: false,
      isExpired: false,
      redeemable: true
    },
    group,
    ticked: group === 'will_redeem',
    tickable: true,
    reasons: [],
    ...over
  }
}

const HINT_MAYBE =
  'You may already have these on Steam under a slightly different name. Tick only the ones you still want to redeem.'

function Where(): React.JSX.Element {
  return <div data-testid="where">{useNav().screen}</div>
}

function renderReview(): void {
  render(
    <NavProvider initial="review">
      <Review />
      <Where />
    </NavProvider>
  )
}

describe('Review', () => {
  it('virtualizes: 2,000 items render fewer than 100 rows', async () => {
    const items = Array.from({ length: 2000 }, (_, i) => item(i))
    mockGizmo({ buildReview: vi.fn(async () => items) })
    renderReview()
    expect(await screen.findByRole('heading', { name: 'Ready to redeem 2000' })).toBeTruthy()
    const rows = screen.getAllByRole('listitem')
    expect(rows.length).toBeGreaterThan(0)
    expect(rows.length).toBeLessThan(100)
  })

  it('shows a spinner while loading', async () => {
    mockGizmo({ buildReview: vi.fn(() => new Promise<ReviewItem[]>(() => undefined)) })
    renderReview()
    expect(screen.getByText('Loading your library…')).toBeTruthy()
  })

  it('shows library progress while loading', async () => {
    let emit: (p: LibraryProgress) => void = () => undefined
    mockGizmo({
      buildReview: vi.fn(() => new Promise<ReviewItem[]>(() => undefined)),
      onLibraryProgress: vi.fn((cb: (p: LibraryProgress) => void) => {
        emit = cb
        return () => undefined
      })
    })
    renderReview()
    await act(async () => emit({ done: 120, total: 480 }))
    expect(screen.getByText('Loading your library… 120 of 480 purchases')).toBeTruthy()
  })

  it('unticking changes the button to Redeem N-1', async () => {
    mockGizmo({ buildReview: vi.fn(async () => [item(1), item(2), item(3)]) })
    renderReview()
    await screen.findByRole('button', { name: 'Redeem 3' })
    fireEvent.click(screen.getByLabelText('Game 2'))
    expect(screen.getByRole('button', { name: 'Redeem 2' })).toBeTruthy()
  })

  it('disables the checkbox of an untickable row', async () => {
    mockGizmo({ buildReview: vi.fn(async () => [item(1), item(2, { tickable: false })]) })
    renderReview()
    await screen.findByText('Game 2')
    expect((screen.getByLabelText('Game 2') as HTMLInputElement).disabled).toBe(true)
    expect((screen.getByLabelText('Game 1') as HTMLInputElement).disabled).toBe(false)
  })

  it('shows pills for unrevealed and duplicate', async () => {
    mockGizmo({
      buildReview: vi.fn(async () => [item(1, { reasons: ['unrevealed', 'duplicate'] })])
    })
    renderReview()
    expect(await screen.findByText(UNREVEALED_LABEL)).toBeTruthy()
    expect(screen.getByText('duplicate')).toBeTruthy()
  })

  it('shows an unavailable key with its pill, unticked and not tickable', async () => {
    const a = item(1, { tickable: false, ticked: false, reasons: ['unavailable'] })
    a.key.redeemable = false
    mockGizmo({ buildReview: vi.fn(async () => [a, item(2)]) })
    renderReview()
    expect(await screen.findByText(UNAVAILABLE_LABEL)).toBeTruthy()
    const box = screen.getByLabelText('Game 1') as HTMLInputElement
    expect(box.disabled).toBe(true)
    expect(box.checked).toBe(false)
    expect(screen.queryByText(UNREVEALED_LABEL)).toBeNull()
  })

  it('shows only the selected group, its hint and matches pill', async () => {
    mockGizmo({
      buildReview: vi.fn(async () => [
        item(1),
        item(2, { matchedName: 'Game Two' }, 'maybe_owned'),
        item(3, { tickable: false, reasons: ['terminal_error'] }, 'failed_before')
      ])
    })
    renderReview()
    await screen.findByText('Game 1')
    expect(screen.queryByText('Game 2')).toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: /^Maybe owned/ }))
    expect(screen.getByText(HINT_MAYBE)).toBeTruthy()
    expect(screen.getByText('Looks like')).toBeTruthy()
    expect(screen.getByText('Game Two').getAttribute('title')).toBe('Game Two')
    fireEvent.click(screen.getByRole('tab', { name: /^Failed/ }))
    expect(screen.getByText("won't work")).toBeTruthy()
    fireEvent.click(screen.getByRole('tab', { name: /^Will redeem/ }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Untick all Will redeem' }))
    expect(screen.getByRole('button', { name: 'Redeem 0' }).hasAttribute('disabled')).toBe(true)
  })

  it('will_redeem has no hint strip but shows the header checkbox', async () => {
    mockGizmo({ buildReview: vi.fn(async () => [item(1), item(2)]) })
    renderReview()
    await screen.findByText('Game 1')
    expect(document.querySelector('.review-hint')).toBeNull()
    expect(screen.getByRole('checkbox', { name: 'Untick all Will redeem' })).toBeTruthy()
  })

  it('maybe_owned shows its hint text in the hint strip', async () => {
    mockGizmo({
      buildReview: vi.fn(async () => [item(1), item(2, {}, 'maybe_owned')])
    })
    renderReview()
    await screen.findByText('Game 1')
    fireEvent.click(screen.getByRole('tab', { name: /^Maybe owned/ }))
    expect(document.querySelector('.review-hint')?.textContent).toBe(HINT_MAYBE)
  })

  it('Redeem starts the run with ticked ids, remembers names and goes to run', async () => {
    const api = mockGizmo({ buildReview: vi.fn(async () => [item(1), item(2)]) })
    renderReview()
    await screen.findByRole('button', { name: 'Redeem 2' })
    fireEvent.click(screen.getByLabelText('Game 1'))
    fireEvent.click(screen.getByRole('button', { name: 'Redeem 1' }))
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('run'))
    expect(api.startRun).toHaveBeenCalledWith(['k-2'])
    expect(nameFor('k-1')).toBe('Game 1')
    expect(nameFor('unknown')).toBe('unknown')
  })

  it('shows the empty state', async () => {
    mockGizmo()
    renderReview()
    expect(await screen.findByText("Nothing new to redeem. You're all caught up.")).toBeTruthy()
    expect(screen.getByText('All caught up')).toBeTruthy()
  })

  it('shows a Retry banner on a generic error', async () => {
    const buildReview = vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValue([])
    mockGizmo({ buildReview })
    renderReview()
    expect(await screen.findByText('Something went wrong. Try again.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText("Nothing new to redeem. You're all caught up.")).toBeTruthy()
  })

  it('shows the sign-in banner on SessionExpiredError', async () => {
    const err = bridgeError('SessionExpiredError', 'steam')
    const api = mockGizmo({ buildReview: vi.fn().mockRejectedValue(err) })
    renderReview()
    expect(await screen.findByText('Sign in to Steam again')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))
    expect(api.signIn).toHaveBeenCalledWith('steam')
  })

  it('shows the update banner on ServiceChangedError', async () => {
    const err = bridgeError('ServiceChangedError', 'humble')
    const api = mockGizmo({ buildReview: vi.fn().mockRejectedValue(err) })
    renderReview()
    await screen.findByText('Humble changed something — check for an update.')
    fireEvent.click(screen.getByRole('button', { name: 'Get the latest version' }))
    expect(api.openExternal).toHaveBeenCalledWith(
      'https://github.com/bobbyrc/humble-gizmo/releases'
    )
  })

  it('does not send or count ticked items that are not tickable', async () => {
    const api = mockGizmo({
      buildReview: vi.fn(async () => [item(1), item(2, { ticked: true, tickable: false })])
    })
    renderReview()
    await screen.findByRole('button', { name: 'Redeem 1' })
    fireEvent.click(screen.getByRole('button', { name: 'Redeem 1' }))
    await waitFor(() => expect(api.startRun).toHaveBeenCalledWith(['k-1']))
  })

  it('calls startRun once on double click and subscribes first', async () => {
    const order: string[] = []
    const api = mockGizmo({
      buildReview: vi.fn(async () => [item(1)]),
      onRunEvent: vi.fn(() => {
        order.push('subscribe')
        return () => undefined
      }),
      startRun: vi.fn(async () => {
        order.push('start')
      })
    })
    renderReview()
    const btn = await screen.findByRole('button', { name: 'Redeem 1' })
    fireEvent.click(btn)
    fireEvent.click(btn)
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('run'))
    expect(api.startRun).toHaveBeenCalledTimes(1)
    expect(order.slice(0, 2)).toEqual(['subscribe', 'start'])
  })

  it('shows the generic error banner when startRun rejects', async () => {
    mockGizmo({
      buildReview: vi.fn(async () => [item(1)]),
      startRun: vi.fn().mockRejectedValue(new Error('nope'))
    })
    renderReview()
    fireEvent.click(await screen.findByRole('button', { name: 'Redeem 1' }))
    expect(await screen.findByText('Something went wrong. Try again.')).toBeTruthy()
  })

  it('lets Redeem start a run again after startRun failed once', async () => {
    const api = mockGizmo({
      buildReview: vi.fn(async () => [item(1)]),
      startRun: vi.fn().mockRejectedValueOnce(new Error('nope')).mockResolvedValue(undefined)
    })
    renderReview()
    fireEvent.click(await screen.findByRole('button', { name: 'Redeem 1' }))
    expect(await screen.findByText('Something went wrong. Try again.')).toBeTruthy()
    expect(isRunActive()).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'Redeem 1' }))
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('run'))
    expect(api.startRun).toHaveBeenCalledTimes(2)
  })

  it('header checkbox ticks the tickable items of its group only', async () => {
    mockGizmo({
      buildReview: vi.fn(async () => [
        item(1, { ticked: false }),
        item(2, { ticked: false, tickable: false }),
        item(3, { ticked: true }, 'owned')
      ])
    })
    renderReview()
    // Redeem counts every ticked item, so the ticked owned item makes the start 1.
    await screen.findByRole('button', { name: 'Redeem 1' })
    fireEvent.click(screen.getByRole('checkbox', { name: 'Tick all Will redeem' }))
    expect(screen.getByRole('button', { name: 'Redeem 2' })).toBeTruthy()
    expect((screen.getByLabelText('Game 2') as HTMLInputElement).checked).toBe(false)
    fireEvent.click(screen.getByRole('tab', { name: /^Owned/ }))
    expect((screen.getByLabelText('Game 3') as HTMLInputElement).checked).toBe(true)
  })

  it('header checkbox unticks the whole group when all its tickable items are ticked', async () => {
    mockGizmo({ buildReview: vi.fn(async () => [item(1), item(2)]) })
    renderReview()
    await screen.findByRole('button', { name: 'Redeem 2' })
    fireEvent.click(screen.getByRole('checkbox', { name: 'Untick all Will redeem' }))
    expect(screen.getByRole('button', { name: 'Redeem 0' })).toBeTruthy()
    const head = screen.getByRole('checkbox', { name: 'Tick all Will redeem' }) as HTMLInputElement
    expect(head.checked).toBe(false)
    expect(head.indeterminate).toBe(false)
  })

  it('header checkbox is indeterminate when some items are ticked', async () => {
    mockGizmo({ buildReview: vi.fn(async () => [item(1), item(2, { ticked: false })]) })
    renderReview()
    await screen.findByRole('button', { name: 'Redeem 1' })
    const head = screen.getByRole('checkbox', { name: 'Tick all Will redeem' }) as HTMLInputElement
    await waitFor(() => expect(head.indeterminate).toBe(true))
    expect(head.checked).toBe(false)
  })

  it('header checkbox is disabled for a group with no tickable items', async () => {
    mockGizmo({
      buildReview: vi.fn(async () => [
        item(1),
        item(2, { ticked: false, tickable: false }, 'done_before')
      ])
    })
    renderReview()
    await screen.findByRole('button', { name: 'Redeem 1' })
    fireEvent.click(screen.getByRole('tab', { name: /^Done/ }))
    const head = screen.getByRole('checkbox', {
      name: 'Tick all Done'
    }) as HTMLInputElement
    expect(head.disabled).toBe(true)
  })

  it('lists each non-empty group as a tab with its count', async () => {
    mockGizmo({
      buildReview: vi.fn(async () => [
        item(1),
        item(2),
        item(3, {}, 'maybe_owned'),
        item(4, {}, 'done_before')
      ])
    })
    renderReview()
    await screen.findByText('Game 1')
    const tabs = screen.getAllByRole('tab')
    expect(tabs.map((t) => t.textContent)).toEqual(['Will redeem 2', 'Maybe owned 1', 'Done 1'])
    expect(screen.getByRole('tablist', { name: 'Key groups' })).toBeTruthy()
    expect(tabs[0].getAttribute('aria-selected')).toBe('true')
  })

  it('keeps an untick when switching tabs and back', async () => {
    mockGizmo({ buildReview: vi.fn(async () => [item(1), item(2), item(3, {}, 'owned')]) })
    renderReview()
    await screen.findByRole('button', { name: 'Redeem 2' })
    fireEvent.click(screen.getByLabelText('Game 1'))
    fireEvent.click(screen.getByRole('tab', { name: /^Owned/ }))
    expect(screen.queryByLabelText('Game 1')).toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: /^Will redeem/ }))
    expect((screen.getByLabelText('Game 1') as HTMLInputElement).checked).toBe(false)
    expect(screen.getByRole('button', { name: 'Redeem 1' })).toBeTruthy()
  })

  it('shows the bundle in the From cell, or a dash', async () => {
    const a = item(1)
    a.key.bundle = 'Humble Indie Bundle 19'
    mockGizmo({ buildReview: vi.fn(async () => [a, item(2)]) })
    renderReview()
    expect(await screen.findByText('Humble Indie Bundle 19')).toBeTruthy()
    expect(screen.getByText('—')).toBeTruthy()
  })

  it('marks rows with set size and position', async () => {
    mockGizmo({ buildReview: vi.fn(async () => [item(1), item(2)]) })
    renderReview()
    await screen.findByText('Game 2')
    const rows = screen.getAllByRole('listitem')
    expect(rows[1].getAttribute('aria-setsize')).toBe('2')
    expect(rows[1].getAttribute('aria-posinset')).toBe('2')
  })
})

describe('Review refresh and reattach', () => {
  it('loads the library before building the review', async () => {
    const order: string[] = []
    mockGizmo({
      loadLibrary: vi.fn(async () => {
        order.push('load')
        return { keys: 1, steamKeys: 1, failedOrders: 0, unpickedMonths: 0 }
      }),
      buildReview: vi.fn(async () => {
        order.push('build')
        return [item(1)]
      })
    })
    renderReview()
    await screen.findByRole('button', { name: 'Redeem 1' })
    expect(order).toEqual(['load', 'build'])
  })

  it('warns when some orders failed to load', async () => {
    mockGizmo({
      loadLibrary: vi.fn(async () => ({
        keys: 1,
        steamKeys: 1,
        failedOrders: 3,
        unpickedMonths: 0
      }))
    })
    renderReview()
    expect(await screen.findByText("Couldn't load 3 orders — try again later")).toBeTruthy()
  })

  it('uses the singular for one failed order', async () => {
    mockGizmo({
      loadLibrary: vi.fn(async () => ({
        keys: 1,
        steamKeys: 1,
        failedOrders: 1,
        unpickedMonths: 0
      }))
    })
    renderReview()
    expect(await screen.findByText("Couldn't load 1 order — try again later")).toBeTruthy()
  })

  it('shows the Choice note with the exact text for one month', async () => {
    mockGizmo({
      loadLibrary: vi.fn(async () => ({
        keys: 1,
        steamKeys: 1,
        failedOrders: 0,
        unpickedMonths: 1
      }))
    })
    renderReview()
    expect(
      await screen.findByText(
        '1 Humble Choice month has games left to pick. Choose them on the Humble website, then press Refresh.'
      )
    ).toBeTruthy()
  })

  it('shows the Choice note with the exact text for several months', async () => {
    mockGizmo({
      loadLibrary: vi.fn(async () => ({
        keys: 1,
        steamKeys: 1,
        failedOrders: 0,
        unpickedMonths: 2
      }))
    })
    renderReview()
    expect(
      await screen.findByText(
        '2 Humble Choice months have games left to pick. Choose them on the Humble website, then press Refresh.'
      )
    ).toBeTruthy()
  })

  it('shows no Choice note when no month is unpicked', async () => {
    mockGizmo({ buildReview: vi.fn(async () => [item(1)]) })
    renderReview()
    await screen.findByRole('button', { name: 'Redeem 1' })
    expect(screen.queryByText(/Humble Choice month/)).toBeNull()
  })

  it('shows the Choice note with an empty list', async () => {
    mockGizmo({
      loadLibrary: vi.fn(async () => ({
        keys: 0,
        steamKeys: 0,
        failedOrders: 0,
        unpickedMonths: 1
      }))
    })
    renderReview()
    expect(await screen.findByText(/1 Humble Choice month has games left/)).toBeTruthy()
    expect(screen.getByText('All caught up')).toBeTruthy()
  })

  it('shows no order warning when none failed', async () => {
    mockGizmo()
    renderReview()
    await screen.findByText("Nothing new to redeem. You're all caught up.")
    expect(screen.queryByText(/Couldn't load/)).toBeNull()
  })

  it('mount loads the library without forcing a refresh', async () => {
    const api = mockGizmo({ buildReview: vi.fn(async () => [item(1)]) })
    renderReview()
    await screen.findByRole('button', { name: 'Redeem 1' })
    expect(api.loadLibrary).toHaveBeenCalledTimes(1)
    expect(api.loadLibrary).toHaveBeenCalledWith()
  })

  it('Refresh re-runs loadLibrary with refresh and buildReview', async () => {
    const api = mockGizmo({ buildReview: vi.fn(async () => [item(1)]) })
    renderReview()
    await screen.findByRole('button', { name: 'Redeem 1' })
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() => expect(api.loadLibrary).toHaveBeenCalledTimes(2))
    expect(api.loadLibrary).toHaveBeenLastCalledWith({ refresh: true })
    await screen.findByRole('button', { name: 'Redeem 1' })
    expect(api.buildReview).toHaveBeenCalledTimes(2)
  })

  it('shows the error banner when loadLibrary rejects with a bridge error', async () => {
    const api = mockGizmo({
      loadLibrary: vi.fn().mockRejectedValue(bridgeError('SessionExpiredError', 'humble'))
    })
    renderReview()
    expect(await screen.findByText('Sign in to Humble again')).toBeTruthy()
    expect(api.buildReview).not.toHaveBeenCalled()
  })

  it('redirects to Run while a run is active and keeps the buffered events', async () => {
    let cb: (e: RunEvent) => void = () => undefined
    const api = mockGizmo({
      onRunEvent: vi.fn((c: (e: RunEvent) => void) => {
        cb = c
        return () => undefined
      })
    })
    beginRunSession(1)
    cb({ type: 'key-start', id: 'a' })
    renderReview()
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('run'))
    expect(getRunEvents()).toEqual([{ type: 'key-start', id: 'a' }])
    expect(isRunActive()).toBe(true)
    expect(api.loadLibrary).not.toHaveBeenCalled()
    expect(api.buildReview).not.toHaveBeenCalled()
  })

  it('redeem goes to Run instead of starting a second session when a run became active', async () => {
    const api = mockGizmo({ buildReview: vi.fn(async () => [item(1)]) })
    renderReview()
    const btn = await screen.findByRole('button', { name: 'Redeem 1' })
    beginRunSession(1)
    fireEvent.click(btn)
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('run'))
    expect(api.startRun).not.toHaveBeenCalled()
  })

  it('does not leak an unhandled rejection from banner actions', async () => {
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    const api = mockGizmo({
      buildReview: vi.fn().mockRejectedValue(bridgeError('SessionExpiredError', 'steam')),
      signIn: vi.fn().mockRejectedValue(new Error('nope'))
    })
    renderReview()
    fireEvent.click(await screen.findByRole('button', { name: 'Sign in' }))
    await new Promise((r) => setTimeout(r, 20))
    process.off('unhandledRejection', unhandled)
    expect(api.signIn).toHaveBeenCalledWith('steam')
    expect(unhandled).not.toHaveBeenCalled()
  })

  it('uses the library handed over by sign in once, then loads again', async () => {
    const g = mockGizmo({ buildReview: vi.fn(async () => [item(1)]) })
    setFreshLibrary({ keys: 1, steamKeys: 1, failedOrders: 0, unpickedMonths: 0 })
    renderReview()
    expect(await screen.findByRole('heading', { name: 'Ready to redeem 1' })).toBeTruthy()
    expect(g.loadLibrary).not.toHaveBeenCalled()
    cleanup()
    renderReview()
    expect(await screen.findByRole('heading', { name: 'Ready to redeem 1' })).toBeTruthy()
    expect(g.loadLibrary).toHaveBeenCalledTimes(1)
  })
})

describe('Review resizable columns', () => {
  const KEY = 'gizmo.review.columns'

  function sheet(): HTMLElement {
    return document.querySelector('.review-sheet') as HTMLElement
  }

  afterEach(() => {
    localStorage.clear()
    delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth
  })

  it('renders a From and a Note divider with their aria values', async () => {
    mockGizmo({ buildReview: vi.fn(async () => [item(1)]) })
    renderReview()
    await screen.findByRole('button', { name: 'Redeem 1' })
    const from = screen.getByRole('separator', { name: 'Resize From column' })
    const note = screen.getByRole('separator', { name: 'Resize Note column' })
    expect(from.getAttribute('aria-valuenow')).toBe('290')
    expect(from.getAttribute('aria-valuemin')).toBe('120')
    expect(from.getAttribute('aria-valuemax')).toBe('480')
    expect(note.getAttribute('aria-valuenow')).toBe('240')
    expect(note.getAttribute('aria-valuemin')).toBe('140')
    expect(note.getAttribute('aria-valuemax')).toBe('360')
    expect(from.getAttribute('tabindex')).toBe('0')
  })

  it('ArrowLeft widens From by 16px and stores the width', async () => {
    mockGizmo({ buildReview: vi.fn(async () => [item(1)]) })
    renderReview()
    await screen.findByRole('button', { name: 'Redeem 1' })
    const from = screen.getByRole('separator', { name: 'Resize From column' })
    fireEvent.keyDown(from, { key: 'ArrowLeft' })
    expect(from.getAttribute('aria-valuenow')).toBe('306')
    expect(sheet().style.getPropertyValue('--col-from')).toBe('306px')
    expect(JSON.parse(localStorage.getItem(KEY) ?? 'null')).toEqual({ from: 306, note: 240 })
  })

  it('Home resets both columns and removes the stored widths', async () => {
    localStorage.setItem(KEY, JSON.stringify({ from: 300, note: 200 }))
    mockGizmo({ buildReview: vi.fn(async () => [item(1)]) })
    renderReview()
    await screen.findByRole('button', { name: 'Redeem 1' })
    expect(sheet().style.getPropertyValue('--col-from')).toBe('300px')
    fireEvent.keyDown(screen.getByRole('separator', { name: 'Resize Note column' }), {
      key: 'Home'
    })
    expect(sheet().style.getPropertyValue('--col-from')).toBe('')
    expect(sheet().style.getPropertyValue('--col-note')).toBe('')
    expect(localStorage.getItem(KEY)).toBeNull()
    expect(
      screen.getByRole('separator', { name: 'Resize Note column' }).getAttribute('aria-valuenow')
    ).toBe('240')
  })

  it('restores stored widths on mount', async () => {
    localStorage.setItem(KEY, JSON.stringify({ from: 350, note: 180 }))
    mockGizmo({ buildReview: vi.fn(async () => [item(1)]) })
    renderReview()
    await screen.findByRole('button', { name: 'Redeem 1' })
    expect(
      screen.getByRole('separator', { name: 'Resize From column' }).getAttribute('aria-valuenow')
    ).toBe('350')
    expect(
      screen.getByRole('separator', { name: 'Resize Note column' }).getAttribute('aria-valuenow')
    ).toBe('180')
  })

  it('falls back to defaults on a malformed stored value', async () => {
    localStorage.setItem(KEY, '{not json')
    mockGizmo({ buildReview: vi.fn(async () => [item(1)]) })
    renderReview()
    await screen.findByRole('button', { name: 'Redeem 1' })
    expect(
      screen.getByRole('separator', { name: 'Resize From column' }).getAttribute('aria-valuenow')
    ).toBe('290')
    expect(sheet().style.getPropertyValue('--col-from')).toBe('')
  })

  it('ignores stored values that are not numbers', async () => {
    localStorage.setItem(KEY, JSON.stringify({ from: 'wide', note: null }))
    mockGizmo({ buildReview: vi.fn(async () => [item(1)]) })
    renderReview()
    await screen.findByRole('button', { name: 'Redeem 1' })
    expect(sheet().style.getPropertyValue('--col-from')).toBe('')
  })

  it('falls back to defaults when localStorage throws', async () => {
    const spy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked')
    })
    mockGizmo({ buildReview: vi.fn(async () => [item(1)]) })
    renderReview()
    expect(await screen.findByRole('button', { name: 'Redeem 1' })).toBeTruthy()
    expect(
      screen.getByRole('separator', { name: 'Resize From column' }).getAttribute('aria-valuenow')
    ).toBe('290')
    spy.mockRestore()
  })

  it('keeps Game at 200px or more when From grows', async () => {
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
      configurable: true,
      get: () => 700
    })
    mockGizmo({ buildReview: vi.fn(async () => [item(1)]) })
    renderReview()
    await screen.findByRole('button', { name: 'Redeem 1' })
    const from = screen.getByRole('separator', { name: 'Resize From column' })
    // 700 - 104 - 240 (Note) - 200 (Game) leaves at most 156px for From.
    fireEvent.keyDown(from, { key: 'ArrowLeft' })
    expect(from.getAttribute('aria-valuenow')).toBe('156')
  })
})

describe('Review layout and copy', () => {
  afterEach(() => {
    delete (window as { matchMedia?: unknown }).matchMedia
  })

  function stubMatchMedia(matches: boolean): void {
    window.matchMedia = vi.fn((query: string) => ({
      matches,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn()
    })) as unknown as typeof window.matchMedia
  }

  it('names the count in the heading without the word games', async () => {
    mockGizmo({ buildReview: vi.fn(async () => [item(1), item(2)]) })
    renderReview()
    expect(await screen.findByRole('heading', { name: 'Ready to redeem 2' })).toBeTruthy()
  })

  it('shows a Redeem heading in the loading and error states', async () => {
    mockGizmo({ buildReview: vi.fn(() => new Promise<ReviewItem[]>(() => undefined)) })
    const { unmount } = render(
      <NavProvider initial="review">
        <Review />
      </NavProvider>
    )
    expect(screen.getByRole('heading', { name: 'Redeem' })).toBeTruthy()
    unmount()
    cleanup()
    mockGizmo({ buildReview: vi.fn().mockRejectedValue(new Error('boom')) })
    renderReview()
    await screen.findByText('Something went wrong. Try again.')
    expect(screen.getByRole('heading', { name: 'Redeem' })).toBeTruthy()
  })

  it('narrow windows give rows 56px height, stacked under the name', async () => {
    stubMatchMedia(true)
    mockGizmo({ buildReview: vi.fn(async () => [item(1), item(2)]) })
    renderReview()
    await screen.findByText('Game 2')
    const rows = screen.getAllByRole('listitem')
    expect(rows[0].style.height).toBe('56px')
    expect(rows[1].style.top).toBe('56px')
  })

  it('wide windows keep 44px rows and both column dividers', async () => {
    stubMatchMedia(false)
    mockGizmo({ buildReview: vi.fn(async () => [item(1), item(2)]) })
    renderReview()
    await screen.findByText('Game 2')
    expect(screen.getAllByRole('listitem')[1].style.top).toBe('44px')
    expect(screen.getByRole('separator', { name: 'Resize From column' })).toBeTruthy()
    expect(screen.getByRole('separator', { name: 'Resize Note column' })).toBeTruthy()
  })

  it('records the ticked count as the run total when a run starts', async () => {
    mockGizmo({ buildReview: vi.fn(async () => [item(1), item(2)]) })
    renderReview()
    fireEvent.click(await screen.findByRole('button', { name: 'Redeem 2' }))
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('run'))
    expect(getRunTotal()).toBe(2)
  })
})
