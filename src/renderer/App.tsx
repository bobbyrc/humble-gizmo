import { useCallback, useEffect, useRef, useState } from 'react'
import type { Service, Settings } from '../shared/types'
import { gizmo } from './gizmo'
import { NavProvider, useNav, type Screen } from './nav'
import { signedOutService, subscribeRun } from './runState'
import { Banner, Spinner } from './components/ui'
import Welcome from './screens/Welcome'
import SignIn from './screens/SignIn'
import Review from './screens/Review'
import Run from './screens/Run'
import History from './screens/History'
import Settings_ from './screens/Settings'
import './app.css'

type Status = Record<Service, boolean>

const NAV_ITEMS: { label: string; screen: Screen }[] = [
  { label: 'Redeem', screen: 'review' },
  { label: 'History', screen: 'history' },
  { label: 'Settings', screen: 'settings' }
]

const SERVICES: { service: Service; name: string }[] = [
  { service: 'humble', name: 'Humble' },
  { service: 'steam', name: 'Steam' }
]

function Wordmark({ variant }: { variant: 'rail' | 'card' }): React.JSX.Element {
  const mark = (
    <svg className="wordmark-mark" viewBox="0 0 28 12" aria-hidden="true">
      <path d="M5 0h8l-5 12H0z" />
      <path d="M17 0h11l-5 12H12z" />
    </svg>
  )
  return variant === 'rail' ? (
    <div className="wordmark wordmark-rail">
      {mark}
      <span className="wordmark-text">
        <span className="wordmark-small">HUMBLE</span>
        <span className="wordmark-big">GIZMO</span>
      </span>
    </div>
  ) : (
    <div className="wordmark wordmark-card">
      {mark}
      <span>HUMBLE GIZMO</span>
    </div>
  )
}

function ScreenView({
  screen,
  status,
  onAccountChange
}: {
  screen: Screen
  status: Status
  onAccountChange: (service: Service, signedIn: boolean) => void
}): React.JSX.Element {
  switch (screen) {
    case 'welcome':
      return <Welcome />
    case 'signin':
      return <SignIn />
    case 'review':
      return <Review />
    case 'run':
      return <Run />
    case 'history':
      return <History />
    case 'settings':
      return <Settings_ status={status} onAccountChange={onAccountChange} />
  }
}

function Shell({ initialStatus }: { initialStatus: Status }): React.JSX.Element {
  const { screen, go } = useNav()
  const [status, setStatus] = useState<Status>(initialStatus)
  // A poll that started before an account change must not overwrite the newer answer.
  const statusVersion = useRef(0)

  const setAccount = useCallback((service: Service, signedIn: boolean) => {
    statusVersion.current += 1
    setStatus((s) => ({ ...s, [service]: signedIn }))
  }, [])

  // A run that stops because an account is signed out must show that account as signed out.
  useEffect(
    () =>
      subscribeRun((e) => {
        if (e.type !== 'stopped') return
        const s = signedOutService(e.reason)
        if (s) setAccount(s, false)
      }),
    [setAccount]
  )

  const refresh = useCallback(async () => {
    const version = statusVersion.current
    try {
      const s = await gizmo.status()
      if (version === statusVersion.current) setStatus(s)
    } catch {
      // Keep the last known status; the next screen change polls again.
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    const version = statusVersion.current
    gizmo
      .status()
      .then((s) => {
        if (!cancelled && version === statusVersion.current) setStatus(s)
      })
      .catch(() => undefined) // keep the last known status
    return () => {
      cancelled = true
    }
  }, [screen])

  if (screen === 'welcome' || screen === 'signin') {
    return (
      <div className="shell-card">
        <main className="shell-card-inner">
          <Wordmark variant="card" />
          <div className="shell-card-body">
            <ScreenView screen={screen} status={status} onAccountChange={setAccount} />
          </div>
        </main>
      </div>
    )
  }

  const active: Screen = screen === 'run' ? 'review' : screen
  return (
    <div className="shell-main">
      <aside className="sidebar">
        <Wordmark variant="rail" />
        <nav className="sidebar-nav" aria-label="Main">
          {NAV_ITEMS.map((item) => (
            <button
              key={item.screen}
              type="button"
              className="nav-item"
              aria-current={item.screen === active ? 'page' : undefined}
              onClick={() => go(item.screen)}
            >
              {item.label}
            </button>
          ))}
        </nav>
        <div className="sidebar-footer">
          {SERVICES.map(({ service, name }) => {
            const signedIn = status[service]
            const content = (
              <>
                <span className="account-name">{name}</span>{' '}
                <span className={signedIn ? 'dot' : 'dot dot-off'} aria-hidden="true" />{' '}
                {signedIn ? 'Signed in' : 'Signed out'}
              </>
            )
            return signedIn ? (
              <div key={service} className="account-row">
                {content}
              </div>
            ) : (
              <button
                key={service}
                type="button"
                className="account-row"
                onClick={async () => {
                  try {
                    if (await gizmo.signIn(service)) setAccount(service, true)
                  } catch {
                    // The refresh below shows the real state.
                  } finally {
                    await refresh()
                  }
                }}
              >
                {content}
              </button>
            )
          })}
        </div>
      </aside>
      <main className="content">
        <ScreenView screen={screen} status={status} onAccountChange={setAccount} />
      </main>
    </div>
  )
}

function App(): React.JSX.Element {
  const [loaded, setLoaded] = useState<{ settings: Settings; status: Status } | null>(null)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let cancelled = false
    // A failed check opens the sign-in screen, which repeats it and shows its own Retry.
    const status = gizmo.status().catch((): Status => ({ humble: false, steam: false }))
    Promise.all([gizmo.getSettings(), status]).then(
      ([settings, status]) => {
        if (!cancelled) setLoaded({ settings, status })
      },
      () => {
        if (!cancelled) setFailed(true)
      }
    )
    return () => {
      cancelled = true
    }
  }, [attempt])

  if (failed) {
    return (
      <div className="loading">
        <Banner
          tone="danger"
          action={{
            label: 'Retry',
            onClick: () => {
              setFailed(false)
              setAttempt((n) => n + 1)
            }
          }}
        >
          Couldn&apos;t start. Try again.
        </Banner>
      </div>
    )
  }

  if (!loaded) {
    return (
      <div className="loading">
        <Spinner label="Loading…" />
      </div>
    )
  }

  const { settings, status } = loaded
  const initial: Screen = !settings.consentShown
    ? 'welcome'
    : !status.humble || !status.steam
      ? 'signin'
      : 'review'
  return (
    <NavProvider initial={initial}>
      <Shell initialStatus={status} />
    </NavProvider>
  )
}

export default App
