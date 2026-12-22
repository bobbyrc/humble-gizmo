import { useEffect, useRef, useState } from 'react'
import { gizmo } from '../gizmo'
import { useNav } from '../nav'
import { rateLimitMessage } from '../../shared/copy'
import { CODE_LABELS } from '../../core/steamCodes'
import type { Outcome, RunEvent, RunSummary, Service } from '../../shared/types'
import { Button, Stamp } from '../components/ui'
import { getRunEvents, getRunTotal, nameFor, subscribeRun } from '../runState'
import '../components/run/run.css'

type Finished = { id: string; outcome: Exclude<Outcome, 'pending'>; code: number | null }
type Status =
  | { kind: 'running' }
  | { kind: 'rate-limited'; time: string; attempt: number }
  | { kind: 'stopped'; reason: Extract<RunEvent, { type: 'stopped' }>['reason'] }
  | { kind: 'finished'; summary: RunSummary }
type RunState = {
  rows: Finished[]
  status: Status
  current: { id: string; revealing: boolean } | null
}

function OutcomePill({ f }: { f: Finished }): React.JSX.Element {
  if (f.outcome === 'redeemed') return <Stamp tone="redeemed">added</Stamp>
  if (f.outcome === 'owned') return <Stamp tone="owned">already owned</Stamp>
  const label = (f.code !== null && CODE_LABELS[f.code]) || 'error'
  return <Stamp tone="void">{label}</Stamp>
}

function reduce(state: RunState, e: RunEvent): RunState {
  const resume = (s: Status): Status => (s.kind === 'rate-limited' ? { kind: 'running' } : s)
  switch (e.type) {
    case 'key-done':
      return {
        rows: [{ id: e.id, outcome: e.outcome, code: e.code }, ...state.rows],
        status: resume(state.status),
        current: null
      }
    case 'key-start':
      return { ...state, status: resume(state.status), current: { id: e.id, revealing: false } }
    case 'revealing':
      return { ...state, status: resume(state.status), current: { id: e.id, revealing: true } }
    case 'rate-limited':
      return {
        ...state,
        status: {
          kind: 'rate-limited',
          attempt: e.attempt,
          time: new Date(e.resumeAt).toLocaleTimeString([], {
            hour: 'numeric',
            minute: '2-digit'
          })
        }
      }
    case 'stopped':
      return { ...state, status: { kind: 'stopped', reason: e.reason }, current: null }
    case 'finished':
      return { ...state, status: { kind: 'finished', summary: e.summary }, current: null }
  }
}

const EMPTY: RunState = { rows: [], status: { kind: 'running' }, current: null }

function doneMessage(s: RunSummary): string {
  const parts: string[] = []
  if (s.redeemed > 0)
    parts.push(`${s.redeemed} ${s.redeemed === 1 ? 'game' : 'games'} added to Steam.`)
  if (s.owned > 0) parts.push(`You already owned ${s.owned}.`)
  if (s.errors > 0)
    parts.push(
      s.errors === 1
        ? `1 failed; it's in your list under Failed.`
        : `${s.errors} failed; they're in your list under Failed.`
    )
  return parts.length > 0 ? parts.join(' ') : 'Nothing was redeemed.'
}

const signedOutService = (reason: string): Service | null =>
  reason === 'steam-signed-out' ? 'steam' : reason === 'humble-signed-out' ? 'humble' : null

export default function Run(): React.JSX.Element {
  const { go } = useNav()
  const headingRef = useRef<HTMLHeadingElement>(null)
  const [signingIn, setSigningIn] = useState(false)
  const [initial] = useState(() => {
    const seen = getRunEvents().slice()
    return { seen: seen.length, state: seen.reduce(reduce, EMPTY) }
  })
  const [{ rows, status, current }, setState] = useState<RunState>(initial.state)

  useEffect(() => {
    headingRef.current?.focus()
  }, [])

  useEffect(() => {
    const unsub = subscribeRun((e) => setState((s) => reduce(s, e)))
    // Events buffered between the first render and this subscription.
    const missed = getRunEvents().slice(initial.seen)
    if (missed.length > 0) setState((s) => missed.reduce(reduce, s)) // eslint-disable-line react-hooks/set-state-in-effect
    return unsub
  }, [initial.seen])

  const total = getRunTotal()
  const done = rows.length
  const finished = status.kind === 'finished'
  const counts = finished
    ? status.summary
    : {
        redeemed: rows.filter((r) => r.outcome === 'redeemed').length,
        owned: rows.filter((r) => r.outcome === 'owned').length,
        errors: rows.filter((r) => r.outcome === 'error').length
      }
  const shown = finished ? total : Math.min(done, total)
  const pct = finished ? 100 : total > 0 ? (shown / total) * 100 : 0
  const showCurrent = status.kind === 'running' && current !== null
  const service = status.kind === 'stopped' ? signedOutService(status.reason) : null

  const heading =
    status.kind === 'running' ? (
      total === 0 ? (
        'Redeeming…'
      ) : (
        <>
          Redeeming <span className="num">{Math.min(done + 1, total)}</span> of{' '}
          <span className="num">{total}</span>
        </>
      )
    ) : status.kind === 'rate-limited' ? (
      `Paused until ${status.time}`
    ) : status.kind === 'finished' ? (
      'Done'
    ) : (
      'Stopped'
    )

  let msg: string
  let tone: 'wait' | 'danger' | 'plain' = 'plain'
  switch (status.kind) {
    case 'running':
      msg = `${done} done, ${Math.max(total - done, 0)} to go. You can leave this running.`
      break
    case 'rate-limited':
      msg = rateLimitMessage(status.time)
      tone = 'wait'
      break
    case 'finished':
      msg = doneMessage(status.summary)
      break
    case 'stopped':
      if (service) {
        msg = `Sign in to ${service === 'steam' ? 'Steam' : 'Humble'} again to carry on. Your progress is saved.`
        tone = 'danger'
      } else if (status.reason === 'error') {
        msg = 'Something went wrong. Your progress is saved.'
        tone = 'danger'
      } else {
        msg = `${done} of ${total} done. Your progress is saved.`
      }
      break
  }
  const announcement =
    status.kind === 'running' ? `Redeeming ${total} ${total === 1 ? 'game' : 'games'}` : msg

  return (
    <div className="run-screen">
      <div className="screen-header">
        <h1 ref={headingRef} tabIndex={-1}>
          {heading}
        </h1>
        <div className="screen-header-actions">
          {status.kind === 'running' || status.kind === 'rate-limited' ? (
            <Button variant="secondary" onClick={() => void gizmo.stopRun()}>
              Stop
            </Button>
          ) : service ? (
            <Button
              disabled={signingIn}
              onClick={() => {
                setSigningIn(true)
                gizmo
                  .signIn(service)
                  .then((ok) => {
                    if (ok) go('review')
                  })
                  .catch(() => undefined)
                  .finally(() => setSigningIn(false))
              }}
            >
              Sign in
            </Button>
          ) : (
            <Button onClick={() => go('review')}>Back to review</Button>
          )}
        </div>
      </div>
      <div className={`sheet run-strip run-strip-${tone}`}>
        <div className="run-strip-main">
          <p className="run-msg">
            {msg}
            {status.kind === 'rate-limited' && status.attempt > 1 && (
              <span className="run-attempt"> Attempt {status.attempt}</span>
            )}
          </p>
          <div
            className="run-bar"
            role="progressbar"
            aria-label="Redeem progress"
            aria-valuemin={0}
            aria-valuemax={total}
            aria-valuenow={shown}
          >
            <span style={{ width: `${pct}%` }} />
          </div>
        </div>
        <div className="run-tallies">
          <span className="tally tally-added">
            <span className="num">{counts.redeemed}</span> added
          </span>
          <span className="tally tally-owned">
            <span className="num">{counts.owned}</span> already owned
          </span>
          <span className="tally tally-errors">
            <span className="num">{counts.errors}</span> failed
          </span>
        </div>
      </div>
      <p className="run-announce" role="status">
        {announcement}
      </p>
      {(rows.length > 0 || showCurrent) && (
        <div className="sheet run-sheet">
          <ul className="run-list">
            {showCurrent && current && (
              <li className="run-row sheet-row run-now">
                <span className="run-name">{nameFor(current.id)}</span>
                <span className="run-now-state data">
                  <span className="spinner-ring" aria-hidden="true" />
                  {current.revealing ? 'Revealing…' : 'Redeeming…'}
                </span>
              </li>
            )}
            {rows.map((f, i) => (
              <li key={`${f.id}-${rows.length - i}`} className="run-row sheet-row">
                <span className="run-name">{nameFor(f.id)}</span>
                <OutcomePill f={f} />
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}
