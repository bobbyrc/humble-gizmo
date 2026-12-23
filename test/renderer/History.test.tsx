import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import History from '../../src/renderer/screens/History'
import { NavProvider } from '../../src/renderer/nav'
import { bridgeError, mockGizmo } from './mockGizmo'
import type { KeyRecord } from '../../src/shared/types'

afterEach(cleanup)

const rec = (over: Partial<KeyRecord>): KeyRecord => ({
  id: 'a',
  name: 'Game A',
  steamAppId: 1,
  revealedKey: null,
  outcome: 'redeemed',
  resultCode: null,
  runId: 'r',
  updatedAt: '2026-11-01T10:00:00Z',
  ...over
})

function renderScreen(): void {
  render(
    <NavProvider initial="history">
      <History />
    </NavProvider>
  )
}

const openExport = (): void => {
  fireEvent.click(screen.getByRole('button', { name: 'Export to CSV' }))
}
const saveBtn = (): HTMLButtonElement =>
  screen.getByRole('button', { name: 'Save CSV file…' }) as HTMLButtonElement

describe('History', () => {
  it('lists records with outcome pills', async () => {
    mockGizmo({
      history: async () => [
        rec({ id: '1', name: 'Alpha' }),
        rec({ id: '2', name: 'Beta', outcome: 'owned' }),
        rec({ id: '3', name: 'Gamma', outcome: 'error', resultCode: 9 }),
        rec({ id: '4', name: 'Delta', outcome: 'pending' })
      ]
    })
    renderScreen()
    expect(await screen.findByText('Alpha')).toBeTruthy()
    expect(screen.getByText('Added')).toBeTruthy()
    expect(screen.getByText('Already owned')).toBeTruthy()
    expect(screen.getByText('In progress')).toBeTruthy()
    expect(screen.getAllByRole('row')).toHaveLength(5)
  })

  it('renders a redeemed record as an Added stamp', async () => {
    mockGizmo({ history: async () => [rec({ id: '1', name: 'Alpha' })] })
    renderScreen()
    await screen.findByText('Alpha')
    const stamp = document.querySelector('.stamp-redeemed')
    expect(stamp?.textContent).toBe('Added')
  })

  it('shows the empty state', async () => {
    mockGizmo()
    renderScreen()
    expect(await screen.findByText('Nothing redeemed yet.')).toBeTruthy()
  })

  it('disables export with "Nothing to export" when neither revealed nor unrevealed', async () => {
    mockGizmo()
    renderScreen()
    await screen.findByText('Nothing redeemed yet.')
    openExport()
    expect(saveBtn().disabled).toBe(false)
    fireEvent.click(screen.getByLabelText('Keys already revealed'))
    expect(saveBtn().disabled).toBe(true)
    expect(screen.getByText('Nothing to export')).toBeTruthy()
  })

  it('exports with the default options and shows the saved path', async () => {
    const api = mockGizmo({
      exportCsv: vi.fn(async () => ({ saved: true, path: '/tmp/k.csv' }))
    })
    renderScreen()
    await screen.findByText('Nothing redeemed yet.')
    openExport()
    fireEvent.click(saveBtn())
    expect(await screen.findByText('Saved to /tmp/k.csv')).toBeTruthy()
    expect(api.exportCsv).toHaveBeenCalledWith({
      steamOnly: true,
      includeRevealed: true,
      includeUnrevealed: false,
      withOwnership: false,
      revealAll: false
    })
  })

  it('warns that keys were not revealed, with the count, after a save', async () => {
    mockGizmo({
      exportCsv: vi.fn(async () => ({ saved: true, path: '/tmp/k.csv', notRevealed: 1 }))
    })
    renderScreen()
    await screen.findByText('Nothing redeemed yet.')
    openExport()
    fireEvent.click(saveBtn())
    expect(await screen.findByText('Saved to /tmp/k.csv')).toBeTruthy()
    expect(
      screen.getByText("1 key couldn't be revealed. Its key column is empty in the file.")
    ).toBeTruthy()
  })

  it('uses the plural warning for several keys', async () => {
    mockGizmo({
      exportCsv: vi.fn(async () => ({ saved: true, path: '/tmp/k.csv', notRevealed: 3 }))
    })
    renderScreen()
    await screen.findByText('Nothing redeemed yet.')
    openExport()
    fireEvent.click(saveBtn())
    expect(
      await screen.findByText("3 keys couldn't be revealed. Their key column is empty in the file.")
    ).toBeTruthy()
  })

  it('shows no warning when notRevealed is missing', async () => {
    mockGizmo({ exportCsv: vi.fn(async () => ({ saved: true, path: '/tmp/k.csv' })) })
    renderScreen()
    await screen.findByText('Nothing redeemed yet.')
    openExport()
    fireEvent.click(saveBtn())
    expect(await screen.findByText('Saved to /tmp/k.csv')).toBeTruthy()
    expect(screen.queryByText(/couldn't be revealed/)).toBeNull()
  })

  it('clears the warning when a new export starts', async () => {
    const exportCsv = vi
      .fn()
      .mockResolvedValueOnce({ saved: true, path: '/tmp/k.csv', notRevealed: 2 })
      .mockReturnValueOnce(new Promise(() => undefined))
    mockGizmo({ exportCsv })
    renderScreen()
    await screen.findByText('Nothing redeemed yet.')
    openExport()
    fireEvent.click(saveBtn())
    expect(await screen.findByText(/2 keys couldn't be revealed/)).toBeTruthy()
    fireEvent.click(saveBtn())
    await waitFor(() => expect(screen.queryByText(/couldn't be revealed/)).toBeNull())
  })

  it('shows nothing when the save dialog is cancelled', async () => {
    const api = mockGizmo()
    renderScreen()
    await screen.findByText('Nothing redeemed yet.')
    openExport()
    fireEvent.click(saveBtn())
    await waitFor(() => expect(api.exportCsv).toHaveBeenCalled())
    expect(screen.queryByText(/Saved to/)).toBeNull()
  })

  it('gates reveal-all on includeUnrevealed and clears it when unticked', async () => {
    mockGizmo()
    renderScreen()
    await screen.findByText('Nothing redeemed yet.')
    openExport()
    const reveal = screen.getByLabelText(
      'Reveal those first (uses up gift links)'
    ) as HTMLInputElement
    expect(reveal.disabled).toBe(true)
    fireEvent.click(screen.getByLabelText('Keys not revealed yet'))
    expect(reveal.disabled).toBe(false)
    fireEvent.click(reveal)
    expect(reveal.checked).toBe(true)
    fireEvent.click(screen.getByLabelText('Keys not revealed yet'))
    expect(reveal.checked).toBe(false)
    expect(reveal.disabled).toBe(true)
  })

  it('requires typing REVEAL before a reveal-all export', async () => {
    const api = mockGizmo()
    renderScreen()
    await screen.findByText('Nothing redeemed yet.')
    openExport()
    fireEvent.click(screen.getByLabelText('Keys not revealed yet'))
    fireEvent.click(screen.getByLabelText('Reveal those first (uses up gift links)'))
    fireEvent.click(screen.getByLabelText('Add “already owned on Steam” column'))
    fireEvent.click(saveBtn())
    expect(api.exportCsv).not.toHaveBeenCalled()
    expect(screen.getByText(/can't be undone/)).toBeTruthy()
    const confirm = screen.getByRole('button', { name: 'Reveal and export' }) as HTMLButtonElement
    expect(confirm.disabled).toBe(true)
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'REVEAL' } })
    fireEvent.click(confirm)
    await waitFor(() =>
      expect(api.exportCsv).toHaveBeenCalledWith({
        steamOnly: true,
        includeRevealed: true,
        includeUnrevealed: true,
        withOwnership: true,
        revealAll: true
      })
    )
  })

  it('cancelling the reveal dialog does not export', async () => {
    const api = mockGizmo()
    renderScreen()
    await screen.findByText('Nothing redeemed yet.')
    openExport()
    fireEvent.click(screen.getByLabelText('Keys not revealed yet'))
    fireEvent.click(screen.getByLabelText('Reveal those first (uses up gift links)'))
    fireEvent.click(saveBtn())
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(api.exportCsv).not.toHaveBeenCalled()
  })

  it('shows a failed-save message after a generic export error, and saving again retries only the export', async () => {
    const api = mockGizmo({
      history: vi.fn(async () => []),
      exportCsv: vi
        .fn()
        .mockRejectedValueOnce(new Error('boom'))
        .mockResolvedValueOnce({ saved: true, path: '/tmp/k.csv' })
    })
    renderScreen()
    await screen.findByText('Nothing redeemed yet.')
    openExport()
    fireEvent.click(saveBtn())
    expect(await screen.findByText("The file wasn't saved. Try again.")).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
    fireEvent.click(saveBtn())
    expect(await screen.findByText('Saved to /tmp/k.csv')).toBeTruthy()
    expect(api.exportCsv).toHaveBeenCalledTimes(2)
    expect(api.history).toHaveBeenCalledTimes(1)
  })

  it('asks for REVEAL again when saving again after a failed reveal-all export', async () => {
    const api = mockGizmo({ exportCsv: vi.fn().mockRejectedValue(new Error('boom')) })
    renderScreen()
    await screen.findByText('Nothing redeemed yet.')
    openExport()
    fireEvent.click(screen.getByLabelText('Keys not revealed yet'))
    fireEvent.click(screen.getByLabelText('Reveal those first (uses up gift links)'))
    fireEvent.click(saveBtn())
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'REVEAL' } })
    fireEvent.click(screen.getByRole('button', { name: 'Reveal and export' }))
    expect(await screen.findByText("The file wasn't saved. Try again.")).toBeTruthy()
    fireEvent.click(saveBtn())
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(api.exportCsv).toHaveBeenCalledTimes(1)
  })

  it('shows the sign-in banner when an export fails with an expired session', async () => {
    mockGizmo({
      exportCsv: vi.fn().mockRejectedValue(bridgeError('SessionExpiredError', 'humble'))
    })
    renderScreen()
    await screen.findByText('Nothing redeemed yet.')
    openExport()
    fireEvent.click(saveBtn())
    expect(await screen.findByText('Sign in to Humble again')).toBeTruthy()
    expect(screen.queryByText("The file wasn't saved. Try again.")).toBeNull()
  })

  it('disables Cancel while saving', async () => {
    mockGizmo({ exportCsv: vi.fn(() => new Promise<never>(() => undefined)) })
    renderScreen()
    await screen.findByText('Nothing redeemed yet.')
    openExport()
    fireEvent.click(saveBtn())
    expect(screen.getByText('Saving…')).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Cancel' }) as HTMLButtonElement).disabled).toBe(
      true
    )
  })

  it('shows the options only after Export to CSV is clicked, and returns focus to that button on Cancel', async () => {
    mockGizmo()
    renderScreen()
    await screen.findByText('Nothing redeemed yet.')
    expect(screen.queryByLabelText('Steam keys only')).toBeNull()
    openExport()
    expect(document.activeElement).toBe(screen.getByLabelText('Steam keys only'))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByLabelText('Steam keys only')).toBeNull()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Export to CSV' }))
  })

  it('shows a retry banner when history fails to load', async () => {
    mockGizmo({
      history: async () => {
        throw new Error('boom')
      }
    })
    renderScreen()
    expect(await screen.findByText('Something went wrong. Try again.')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()
  })

  it('renders no table sheet when history fails to load', async () => {
    mockGizmo({
      history: async () => {
        throw new Error('boom')
      }
    })
    renderScreen()
    await screen.findByText('Something went wrong. Try again.')
    expect(document.querySelector('.history-table-wrap')).toBeNull()
  })

  it('shows the service-changed banner for a bridge ServiceChangedError', async () => {
    const api = mockGizmo({
      history: vi.fn().mockRejectedValue(bridgeError('ServiceChangedError', 'steam'))
    })
    renderScreen()
    expect(await screen.findByText('Steam changed something — check for an update.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Get the latest version' }))
    expect(api.openExternal).toHaveBeenCalledWith(
      'https://github.com/bobbyrc/humble-gizmo/releases'
    )
  })

  it('keeps focus on Save while its export is pending and ignores a second click', async () => {
    const api = mockGizmo({ exportCsv: vi.fn(() => new Promise<never>(() => undefined)) })
    renderScreen()
    await screen.findByText('Nothing redeemed yet.')
    openExport()
    saveBtn().focus()
    fireEvent.click(saveBtn())
    await waitFor(() => expect(saveBtn().getAttribute('aria-disabled')).toBe('true'))
    expect(document.activeElement).toBe(saveBtn())
    fireEvent.click(saveBtn())
    expect(api.exportCsv).toHaveBeenCalledTimes(1)
  })
})
