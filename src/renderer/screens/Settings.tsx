import { useCallback, useEffect, useState } from 'react'
import {
  CHECK_UPDATES_NOW,
  NOT_AFFILIATED,
  NO_KEYRING_NOTICE,
  UPDATE_TOGGLE,
  UPDATE_TOGGLE_NOTE
} from '../../shared/copy'
import type { Service, Settings as SettingsData } from '../../shared/types'
import { gizmo } from '../gizmo'
import { useNav } from '../nav'
import { Banner, Button, ConfirmDialog, Spinner } from '../components/ui'
import ErrorBanner from '../components/ErrorBanner'
import '../components/settings/settings.css'

// vite/client types aren't loaded in tsconfig.web, so declare the env object we read.
declare global {
  interface ImportMeta {
    readonly env: Record<string, string | undefined>
  }
}

const RELEASES_URL = 'https://github.com/bobbyrc/humble-gizmo/releases'

type CheckState = 'idle' | 'checking' | 'none' | 'available' | 'error'

const SCHEDULE: { value: string; label: string; hours: number | null }[] = [
  { value: 'off', label: 'Off', hours: null },
  { value: '6', label: 'Every 6 hours', hours: 6 },
  { value: '12', label: 'Every 12 hours', hours: 12 },
  { value: '24', label: 'Every 24 hours', hours: 24 }
]

const ACCOUNTS: { service: Service; name: string }[] = [
  { service: 'humble', name: 'Humble Bundle' },
  { service: 'steam', name: 'Steam' }
]

/** One settings entry. A control row labels its control; a button row is a named group. */
function Row({
  id,
  title,
  hint,
  control,
  children
}: {
  id: string
  title: React.ReactNode
  hint?: React.ReactNode
  control?: boolean
  children: React.ReactNode
}): React.JSX.Element {
  return (
    <div
      className="settings-row"
      role={control ? undefined : 'group'}
      aria-labelledby={control ? undefined : id}
    >
      <div className="settings-text">
        {control ? (
          <label htmlFor={id} className="settings-title">
            {title}
          </label>
        ) : (
          <div id={id} className="settings-title">
            {title}
          </div>
        )}
        {hint !== undefined && (
          <div className="settings-hint" id={`${id}-hint`}>
            {hint}
          </div>
        )}
      </div>
      {children}
    </div>
  )
}

export default function Settings({
  status,
  onAccountChange
}: {
  status: Record<Service, boolean>
  onAccountChange: (service: Service, signedIn: boolean) => void
}): React.JSX.Element {
  const { go } = useNav()
  const [settings, setSettings] = useState<SettingsData | null>(null)
  const [encrypted, setEncrypted] = useState(true)
  const [check, setCheck] = useState<CheckState>('idle')
  const [accountBusy, setAccountBusy] = useState<Service | null>(null)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [fail, setFail] = useState<{ e: unknown; retry: () => void } | null>(null)

  const load = useCallback((): void => {
    setFail(null)
    gizmo.getSettings().then(
      (s) => {
        setSettings(s)
      },
      (e: unknown) => setFail({ e, retry: load })
    )
  }, [])

  useEffect(() => {
    load()
    gizmo.storageEncrypted().then(setEncrypted, () => undefined)
  }, [load])

  async function save(patch: Partial<SettingsData>): Promise<void> {
    if (!settings) return
    const previous: Partial<SettingsData> = {}
    for (const k of Object.keys(patch) as (keyof SettingsData)[]) {
      Object.assign(previous, { [k]: settings[k] })
    }
    setFail(null)
    setSettings({ ...settings, ...patch })
    try {
      setSettings(await gizmo.setSettings(patch))
    } catch (e) {
      setSettings((s) => (s ? { ...s, ...previous } : s))
      setFail({ e, retry: () => void save(patch) })
    }
  }

  async function checkNow(): Promise<void> {
    setCheck('checking')
    try {
      setCheck(await gizmo.checkForUpdatesNow())
    } catch {
      setCheck('error')
    }
  }

  async function changeAccount(service: Service, signIn: boolean): Promise<void> {
    setFail(null)
    setAccountBusy(service)
    try {
      if (signIn) {
        if (await gizmo.signIn(service)) onAccountChange(service, true)
      } else {
        await gizmo.signOut(service)
        onAccountChange(service, false)
      }
    } catch (e) {
      setFail({ e, retry: () => void changeAccount(service, signIn) })
    } finally {
      setAccountBusy(null)
    }
  }

  async function deleteAll(): Promise<void> {
    setConfirmDelete(false)
    setFail(null)
    try {
      await gizmo.deleteAllData()
      go('welcome')
    } catch (e) {
      setFail({ e, retry: () => void deleteAll() })
    }
  }

  if (!settings) {
    return (
      <div className="settings">
        <h1>Settings</h1>
        {fail ? <ErrorBanner error={fail.e} onRetry={fail.retry} /> : <Spinner label="Loading…" />}
      </div>
    )
  }

  const scheduleValue = SCHEDULE.find((o) => o.hours === settings.scheduleHours)?.value ?? 'off'
  const version = import.meta.env.VITE_APP_VERSION

  return (
    <div className="settings">
      <h1>Settings</h1>
      {fail && <ErrorBanner error={fail.e} onRetry={fail.retry} />}

      <div className="settings-group sheet">
        <h2>Accounts</h2>
        {ACCOUNTS.map(({ service, name }) => {
          const signedIn = status[service]
          return (
            <Row
              key={service}
              id={`account-${service}`}
              title={name}
              hint={
                <>
                  <span
                    className={signedIn ? 'settings-dot' : 'settings-dot settings-dot-off'}
                    aria-hidden="true"
                  />
                  <span role="status">{signedIn ? 'Signed in' : 'Signed out'}</span>
                </>
              }
            >
              <Button
                variant={signedIn ? 'secondary' : 'primary'}
                disabled={accountBusy === service}
                onClick={() => void changeAccount(service, !signedIn)}
              >
                {signedIn ? 'Sign out' : 'Sign in'}
              </Button>
            </Row>
          )
        })}
      </div>

      <div className="settings-group sheet">
        <h2>Automatic checks</h2>
        <Row
          id="look-for-keys"
          control
          title="Look for new keys"
          hint="Tells you when there are new games to redeem. It never redeems anything by itself."
        >
          <span className="select-wrap">
            <select
              id="look-for-keys"
              className="settings-select"
              aria-describedby="look-for-keys-hint"
              value={scheduleValue}
              onChange={(e) => {
                const opt = SCHEDULE.find((o) => o.value === e.target.value)
                void save({ scheduleHours: opt ? opt.hours : null })
              }}
            >
              {SCHEDULE.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          </span>
        </Row>
        <Row
          id="keep-in-background"
          control
          title="Keep running in background"
          hint="Closing the window hides Humble Gizmo instead of quitting it."
        >
          <input
            id="keep-in-background"
            type="checkbox"
            className="settings-check"
            aria-describedby="keep-in-background-hint"
            checked={settings.keepInBackground}
            onChange={(e) => void save({ keepInBackground: e.target.checked })}
          />
        </Row>
        <Row id="launch-at-login" control title="Launch at login">
          <input
            id="launch-at-login"
            type="checkbox"
            className="settings-check"
            checked={settings.launchAtLogin}
            onChange={(e) => void save({ launchAtLogin: e.target.checked })}
          />
        </Row>
      </div>

      <div className="settings-group sheet">
        <h2>Updates</h2>
        <Row
          id="auto-update"
          control
          title={
            <>
              {UPDATE_TOGGLE} <span className="muted">{UPDATE_TOGGLE_NOTE}</span>
            </>
          }
        >
          <input
            id="auto-update"
            type="checkbox"
            className="settings-check"
            checked={settings.autoUpdate}
            onChange={(e) => void save({ autoUpdate: e.target.checked })}
          />
        </Row>
        <Row
          id="app-version"
          title={`Version ${version ?? ''}`.trim()}
          hint={
            <span role="status">
              {check === 'checking' && 'Checking…'}
              {check === 'none' && "You're up to date"}
              {check === 'error' && "Couldn't check"}
              {check === 'available' && 'A new version is available'}
            </span>
          }
        >
          <span className="settings-actions">
            <Button
              variant="secondary"
              disabled={check === 'checking'}
              onClick={() => void checkNow()}
            >
              {CHECK_UPDATES_NOW}
            </Button>
            {check === 'available' && (
              <Button variant="link" onClick={() => void gizmo.openExternal(RELEASES_URL)}>
                Open the releases page
              </Button>
            )}
          </span>
        </Row>
      </div>

      <div className="settings-group sheet">
        <h2>Your data</h2>
        {!encrypted && <Banner tone="warn">{NO_KEYRING_NOTICE}</Banner>}
        <Row
          id="delete-data"
          title="Delete all local data"
          hint="Signs you out and removes your history and settings from this computer."
        >
          <Button variant="danger" onClick={() => setConfirmDelete(true)}>
            Delete…
          </Button>
        </Row>
      </div>

      <p className="muted small settings-foot">{NOT_AFFILIATED}</p>

      <ConfirmDialog
        open={confirmDelete}
        title="Delete all local data?"
        body="This signs you out and removes your history and settings from this computer."
        confirmLabel="Delete everything"
        tone="danger"
        onConfirm={() => void deleteAll()}
        onCancel={() => setConfirmDelete(false)}
      />
    </div>
  )
}
