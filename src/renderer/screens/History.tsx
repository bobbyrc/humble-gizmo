import { useCallback, useEffect, useRef, useState } from 'react'
import { errorName, gizmo } from '../gizmo'
import ErrorBanner from '../components/ErrorBanner'
import { Banner, Button, Checkbox, ConfirmDialog, Spinner, Stamp } from '../components/ui'
import { CODE_LABELS } from '../../core/steamCodes'
import type { KeyRecord } from '../../shared/types'
import { notRevealedNote } from '../../shared/copy'
import '../components/history/history.css'

function ResultStamp({ record }: { record: KeyRecord }): React.JSX.Element {
  switch (record.outcome) {
    case 'redeemed':
      return <Stamp tone="redeemed">Added</Stamp>
    case 'owned':
      return <Stamp tone="owned">Already owned</Stamp>
    case 'error':
      return (
        <Stamp tone="void">
          {(record.resultCode !== null && CODE_LABELS[record.resultCode]) || 'Error'}
        </Stamp>
      )
    default:
      return <span className="data">In progress</span>
  }
}

function formatDate(iso: string): string {
  return new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })
}

export default function History(): React.JSX.Element {
  const [records, setRecords] = useState<KeyRecord[] | null>(null)
  const [error, setError] = useState<unknown>(null)
  const [exportError, setExportError] = useState<unknown>(null)
  const [steamOnly, setSteamOnly] = useState(true)
  const [includeRevealed, setIncludeRevealed] = useState(true)
  const [includeUnrevealed, setIncludeUnrevealed] = useState(false)
  const [withOwnership, setWithOwnership] = useState(false)
  const [revealAll, setRevealAll] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [savedPath, setSavedPath] = useState<string | null>(null)
  const [notRevealed, setNotRevealed] = useState(0)
  const [exporting, setExporting] = useState(false)
  const [exportOpen, setExportOpen] = useState(false)
  const headerRef = useRef<HTMLDivElement>(null)
  const panelRef = useRef<HTMLElement>(null)
  const prevOpen = useRef(exportOpen)

  const fetchHistory = useCallback(() => {
    gizmo.history().then(setRecords, setError)
  }, [])

  const retry = useCallback(() => {
    setError(null)
    setRecords(null)
    fetchHistory()
  }, [fetchHistory])

  useEffect(fetchHistory, [fetchHistory])

  const nothingToExport = !includeRevealed && !includeUnrevealed
  // A failed load with no records shows only the error banner, not an empty table sheet.
  const showSheet = error === null || (records !== null && records.length > 0)
  const hasRows = records !== null && records.length > 0
  // ErrorBanner handles these two; any other export error gets the inline message instead.
  const exportBannerError =
    exportError !== null &&
    ['ServiceChangedError', 'SessionExpiredError'].includes(errorName(exportError))

  // Move focus into the panel on open and back to the header button on close.
  useEffect(() => {
    if (prevOpen.current === exportOpen) return
    prevOpen.current = exportOpen
    if (exportOpen) panelRef.current?.querySelector('input')?.focus()
    else headerRef.current?.querySelector('button')?.focus()
  }, [exportOpen])

  async function runExport(): Promise<void> {
    setConfirming(false)
    setSavedPath(null)
    setNotRevealed(0)
    setExportError(null)
    setExporting(true)
    try {
      const res = await gizmo.exportCsv({
        steamOnly,
        includeRevealed,
        includeUnrevealed,
        withOwnership,
        revealAll
      })
      if (res.saved) {
        setSavedPath(res.path ?? '')
        setNotRevealed(res.notRevealed ?? 0)
      }
    } catch (e) {
      setExportError(e)
    } finally {
      setExporting(false)
    }
  }

  function onExportClick(): void {
    if (nothingToExport || exporting) return
    if (revealAll) setConfirming(true)
    else void runExport()
  }

  function closeExport(): void {
    setExportError(null)
    setSavedPath(null)
    setNotRevealed(0)
    setExportOpen(false)
  }

  let statusText: React.ReactNode = null
  if (exporting) statusText = 'Saving…'
  else if (exportError !== null && !exportBannerError)
    statusText = <span className="export-failed">{"The file wasn't saved. Try again."}</span>
  else if (savedPath !== null) statusText = `Saved to ${savedPath}`
  else if (nothingToExport) statusText = 'Nothing to export'

  return (
    <div className="history">
      <div className="screen-header" ref={headerRef}>
        <h1>History</h1>
        {!exportOpen && (
          <div className="screen-header-actions">
            <Button variant="secondary" onClick={() => setExportOpen(true)}>
              Export to CSV
            </Button>
          </div>
        )}
      </div>
      {error !== null && <ErrorBanner error={error} onRetry={retry} />}
      {exportOpen && (
        <section className="export-card" aria-label="Export to CSV" ref={panelRef}>
          <div className="export-opts">
            <div className="export-col">
              <Checkbox label="Steam keys only" checked={steamOnly} onChange={setSteamOnly} />
              <Checkbox
                label="Add “already owned on Steam” column"
                checked={withOwnership}
                onChange={setWithOwnership}
              />
            </div>
            <div className="export-col">
              <Checkbox
                label="Keys already revealed"
                checked={includeRevealed}
                onChange={setIncludeRevealed}
              />
              <Checkbox
                label="Keys not revealed yet"
                checked={includeUnrevealed}
                onChange={(on) => {
                  setIncludeUnrevealed(on)
                  if (!on) setRevealAll(false)
                }}
              />
              <div className="export-sub">
                <Checkbox
                  label="Reveal those first (uses up gift links)"
                  checked={revealAll}
                  onChange={setRevealAll}
                  disabled={!includeUnrevealed}
                />
              </div>
            </div>
          </div>
          {/* Retry goes through onExportClick so revealing keys is always confirmed again. */}
          {exportBannerError && <ErrorBanner error={exportError} onRetry={onExportClick} />}
          <div className="export-foot">
            <div className="export-status" role="status">
              {statusText}
            </div>
            <Button variant="secondary" disabled={exporting} onClick={closeExport}>
              {savedPath !== null ? 'Close' : 'Cancel'}
            </Button>
            <Button disabled={nothingToExport} busy={exporting} onClick={onExportClick}>
              Save CSV file…
            </Button>
          </div>
          {savedPath !== null && notRevealed > 0 && (
            <Banner tone="warn">{notRevealedNote(notRevealed)}</Banner>
          )}
        </section>
      )}
      {showSheet && (
        <div className={`history-table-wrap sheet${hasRows ? ' history-fill' : ''}`}>
          {records === null ? (
            error === null && (
              <div className="history-empty">
                <Spinner label="Loading…" />
              </div>
            )
          ) : records.length === 0 ? (
            <div className="history-empty">Nothing redeemed yet.</div>
          ) : (
            <table className="history-table">
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Result</th>
                  <th>Date</th>
                </tr>
              </thead>
              <tbody>
                {records.map((r) => (
                  <tr key={r.id}>
                    <td>{r.name}</td>
                    <td>
                      <ResultStamp record={r} />
                    </td>
                    <td className="history-date data">{formatDate(r.updatedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}
      <ConfirmDialog
        open={confirming}
        title="Reveal all unrevealed keys?"
        body="This reveals every unrevealed key on Humble. It can't be undone and uses up their gift links."
        confirmLabel="Reveal and export"
        tone="danger"
        requireTyped="REVEAL"
        onConfirm={() => void runExport()}
        onCancel={() => setConfirming(false)}
      />
    </div>
  )
}
