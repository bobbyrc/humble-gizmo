import { useCallback, useEffect, useRef, useState } from 'react'
import type { ChoiceMonth } from '../../shared/types'
import { gizmo } from '../gizmo'
import ErrorBanner from '../components/ErrorBanner'
import { Banner, Button, Spinner } from '../components/ui'
import { MonthCard } from '../components/choice/MonthCard'
import '../components/choice/choice.css'

type Result =
  { kind: 'ok' } | { kind: 'failed'; titles: string[] } | { kind: 'error'; error: unknown }

export default function Choice(): React.JSX.Element {
  const [months, setMonths] = useState<ChoiceMonth[] | null>(null)
  const [locked, setLocked] = useState(0)
  const [loadError, setLoadError] = useState<unknown>(null)
  const [result, setResult] = useState<Result | null>(null)
  const [busy, setBusy] = useState(false)
  const inFlight = useRef(false)

  const [reload, setReload] = useState({ n: 0, refresh: false })
  const load = useCallback(() => setReload((r) => ({ n: r.n + 1, refresh: false })), [])
  const refreshAll = useCallback(() => setReload((r) => ({ n: r.n + 1, refresh: true })), [])

  useEffect(() => {
    let cancelled = false
    const library = reload.refresh ? gizmo.loadLibrary({ refresh: true }) : gizmo.loadLibrary()
    library
      .then(() => gizmo.listChoiceMonths())
      .then(
        (listing) => {
          if (cancelled) return
          setMonths(listing.months)
          setLocked(listing.locked)
          setLoadError(null)
        },
        (e: unknown) => {
          if (cancelled) return
          setLoadError(e)
          setMonths((prev) => prev ?? [])
        }
      )
    return () => {
      cancelled = true
    }
  }, [reload])

  async function claim(month: ChoiceMonth, identifiers: string[]): Promise<void> {
    if (inFlight.current) return
    inFlight.current = true
    setBusy(true)
    setResult(null)
    try {
      const { failed } = await gizmo.claimChoices(month.gamekey, identifiers)
      if (failed.length === 0) {
        setResult({ kind: 'ok' })
      } else {
        const title = (id: string): string =>
          month.games.find((g) => g.identifier === id)?.title ?? id
        setResult({ kind: 'failed', titles: failed.map(title) })
      }
      load()
    } catch (e) {
      setResult({ kind: 'error', error: e })
      load() // some games may have been claimed before the failure
    } finally {
      inFlight.current = false
      setBusy(false)
    }
  }

  return (
    <div className="choice-screen">
      <div className="screen-header">
        <h1>Humble Choice</h1>
        <div className="screen-header-actions">
          <Button variant="secondary" onClick={refreshAll}>
            Refresh
          </Button>
        </div>
      </div>
      {result?.kind === 'ok' && (
        <Banner tone="ok">Claimed. New keys will appear in your review list.</Banner>
      )}
      {result?.kind === 'failed' && (
        <Banner tone="warn">
          Some games couldn&apos;t be claimed:
          <ul className="choice-failed">
            {result.titles.map((t, i) => (
              <li key={i}>{t}</li>
            ))}
          </ul>
        </Banner>
      )}
      {result?.kind === 'error' && (
        <ErrorBanner error={result.error} onRetry={load} retryLabel="Reload" />
      )}
      {loadError !== null && <ErrorBanner error={loadError} onRetry={load} />}
      {months === null ? (
        <Spinner label="Loading your Humble Choice months…" />
      ) : months.length === 0 ? (
        loadError === null &&
        (locked > 0 ? (
          <div className="sheet choice-empty">
            <p>
              Humble wouldn&apos;t open your Humble Choice months, so Humble Gizmo can&apos;t tell
              whether any picks are left.
            </p>
            <p className="muted small">
              {locked} {locked === 1 ? 'month' : 'months'} couldn&apos;t be checked. You can still
              check them on the Humble website.
            </p>
          </div>
        ) : (
          <div className="sheet choice-empty">
            <p>No Humble Choice picks left to make.</p>
          </div>
        ))
      ) : (
        <>
          {locked > 0 && (
            <Banner tone="warn">
              {`Humble wouldn't open ${locked} other ${locked === 1 ? 'month' : 'months'}, so ${locked === 1 ? 'it' : 'they'} may have picks left too.`}
            </Banner>
          )}
          <div className="choice-months">
            {months.map((m) => (
              <MonthCard key={m.gamekey} month={m} busy={busy} onClaim={claim} />
            ))}
          </div>
        </>
      )}
    </div>
  )
}
