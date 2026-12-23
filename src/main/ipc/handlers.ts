import type { IpcMain } from 'electron'
import { steamKeys } from '../../core/keys'
import { buildReviewList, EXPORT_RUN_ID } from '../../core/review'
import { classifyOwnership } from '../../core/ownership'
import { selectExportKeys, toExportCsv } from '../../core/export'
import { applyHistoryMoves, planHistoryMoves } from '../../core/migrateHistory'
import { RevealUnknownError } from '../../core/revealUnknown'
import { REVEAL_UNKNOWN } from '../../core/steamCodes'
import { RedeemRunner, systemClock, type Clock } from '../../core/runner'
import { ServiceChangedError, SessionExpiredError } from '../../shared/errors'
import type { GizmoApi } from '../../shared/ipc'
import {
  DEFAULT_SETTINGS,
  type HumbleKey,
  type KeyRecord,
  type OwnedData,
  type Ownership,
  type ReviewItem,
  type RunEvent,
  type Service,
  type Settings
} from '../../shared/types'
import type { HumbleApi, Library } from '../humble/humbleApi'
import type { SteamApi } from '../steam/steamApi'
import type { KeyStore } from '../store/keyStore'
import type { SettingsStore } from '../store/settingsStore'

export type Platform = {
  send(channel: string, payload: unknown): void
  openSignIn(service: Service): Promise<boolean>
  checkSignedIn(service: Service): Promise<boolean>
  signOut(service: Service): Promise<void>
  showSaveDialog(defaultName: string): Promise<string | null>
  writeFile(path: string, data: string): Promise<void>
  openExternal(url: string): Promise<void>
  powerSave: { start(): void; stop(): void }
  checkForUpdates(): Promise<'none' | 'available' | 'error'>
}

export type AppContext = {
  humble: Pick<HumbleApi, 'loadLibrary' | 'revealKey'>
  steam: Pick<SteamApi, 'getOwned' | 'registerKey'>
  keys: KeyStore
  settings: SettingsStore
  storageEncrypted: boolean
  platform: Platform
  clock?: Clock
  /** Called after setSettings succeeds, with the saved settings. */
  onSettingsChanged?: (s: Settings) => void
  /** Called after Delete all data and after a Humble sign-out: anything derived from the account is stale. */
  onDataReset?: () => void
}

/**
 * GizmoApi plus a test hook that resolves when the current background run has settled, and
 * isRunActive (main-process only, not an IPC method).
 */
export type Handlers = GizmoApi & {
  __waitForRun(): Promise<void>
  isRunActive(): boolean
  /** Ids of ticked will_redeem keys right now. Reads only and leaves every cache alone. */
  peekWillRedeemIds(): Promise<string[]>
}

const ERR_MARKER = 'GIZMO_ERR:'

/** Every GizmoApi method that crosses IPC (onRunEvent and onLibraryProgress are preload-only). */
const IPC_METHODS = [
  'getSettings',
  'setSettings',
  'signIn',
  'signOut',
  'status',
  'loadLibrary',
  'buildReview',
  'startRun',
  'stopRun',
  'openExternal',
  'history',
  'exportCsv',
  'deleteAllData',
  'checkForUpdatesNow',
  'storageEncrypted'
] as const satisfies readonly (keyof GizmoApi)[]

type AnyAsync = (...args: unknown[]) => Promise<unknown>

/**
 * Electron keeps only `message` across IPC, and the original message could contain data, so
 * only the error name and service are forwarded. Idempotent.
 */
function toIpcError(e: unknown): Error {
  if (e instanceof Error && e.message.startsWith(ERR_MARKER)) return e
  const err = e as { name?: unknown; service?: unknown } | null
  // The shared error classes don't set `name`, so name them explicitly.
  const name =
    e instanceof SessionExpiredError
      ? 'SessionExpiredError'
      : e instanceof ServiceChangedError
        ? 'ServiceChangedError'
        : typeof err?.name === 'string'
          ? err.name
          : 'Error'
  const service = typeof err?.service === 'string' ? err.service : null
  return new Error(ERR_MARKER + JSON.stringify({ name, service }))
}

function wrap(fn: AnyAsync): AnyAsync {
  return async (...args) => {
    try {
      return await fn(...args)
    } catch (e) {
      throw toIpcError(e)
    }
  }
}

const SUFFIX_HOSTS = ['humblebundle.com', 'steampowered.com', 'steamcommunity.com']

function isExternalAllowed(url: string): boolean {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return false
  }
  if (u.protocol !== 'https:') return false
  const host = u.hostname.toLowerCase()
  if (SUFFIX_HOSTS.some((d) => host === d || host.endsWith(`.${d}`))) return true
  return host === 'github.com' && u.pathname.startsWith('/bobbyrc/humble-gizmo/releases')
}

const pad = (n: number): string => String(n).padStart(2, '0')

function exportName(d: Date): string {
  const date = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`
  const time = `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
  return `humble-keys-${date}-${time}.csv`
}

export function createHandlers(ctx: AppContext): Handlers {
  const { humble, steam, keys, settings, platform } = ctx
  const clock = ctx.clock ?? systemClock

  let library: Library | null = null
  let review: ReviewItem[] | null = null
  let owned: OwnedData | null = null
  let activeRunner: RedeemRunner | null = null
  let runDone: Promise<void> = Promise.resolve()
  // Set while a reveal-all export is revealing; a run and a second such export must wait.
  let exportDone: Promise<void> | null = null
  let stopExport = false

  const assertIdle = (): void => {
    if (activeRunner !== null || exportDone !== null) {
      throw new Error('A run or export is already active')
    }
  }

  const clearCaches = (): void => {
    library = null
    review = null
    owned = null
  }

  const loadLibrary = async (): Promise<Library> => {
    const lib = await humble.loadLibrary((done, total) =>
      platform.send('gizmo:library-progress', { done, total })
    )
    // Saved records follow their keys to new ids before any review reads them.
    await keys.rekey(planHistoryMoves(keys.all(), lib.keys))
    library = lib
    review = null
    owned = null
    return lib
  }

  const requireLibrary = async (): Promise<Library> => library ?? loadLibrary()
  const requireOwned = async (): Promise<OwnedData> => owned ?? (owned = await steam.getOwned())

  /** The stored record for a key, or the new record an export creates for it. */
  const recordFor = (k: HumbleKey): KeyRecord =>
    keys.get(k.id) ?? {
      id: k.id,
      name: k.name,
      steamAppId: null,
      revealedKey: null,
      outcome: 'pending',
      resultCode: null,
      runId: EXPORT_RUN_ID,
      updatedAt: clock.now().toISOString()
    }

  // The runner records a lost reveal itself; only the library cache is dropped here.
  const revealKey = async (k: HumbleKey): Promise<string | null> => {
    try {
      return await humble.revealKey(k)
    } catch (e) {
      if (e instanceof RevealUnknownError) library = null
      throw e
    }
  }

  /** A run saves key texts to the store, not to the cached library: copy them before an export reads it. */
  const fillSavedText = (list: HumbleKey[]): void => {
    for (const k of list) k.revealedKey ??= keys.get(k.id)?.revealedKey ?? null
  }

  /** Reveals one key for the CSV. Call fillSavedText first, so a key with saved text is never asked for. */
  const revealForExport = async (k: HumbleKey): Promise<void> => {
    if (k.revealedKey !== null) return
    // Humble does not reveal gifted, expired or non-redeemable keys; they go into the CSV without key text.
    if (k.isGift || k.isExpired || !k.redeemable) return
    let v: string | null
    try {
      v = await humble.revealKey(k)
    } catch (e) {
      if (e instanceof RevealUnknownError) {
        // Humble may already have used the key: record it and read the library again next time.
        library = null
        await keys.upsert({
          ...recordFor(k),
          outcome: 'error',
          resultCode: REVEAL_UNKNOWN,
          revealedKey: null,
          updatedAt: clock.now().toISOString()
        })
      }
      throw e
    }
    if (!v) return
    try {
      await keys.upsert({ ...recordFor(k), revealedKey: v })
    } finally {
      // Set even when the save failed: the key is already used and must reach the file.
      k.revealedKey = v
    }
  }

  const api: Handlers = {
    getSettings: async () => settings.get(),
    setSettings: async (patch) => {
      const saved = await settings.update(patch)
      try {
        ctx.onSettingsChanged?.(saved)
      } catch {
        // the settings are saved; a failing side effect must not fail the call
      }
      return saved
    },
    signIn: (s) => platform.openSignIn(s),
    signOut: async (s) => {
      await platform.signOut(s)
      if (s === 'humble') {
        clearCaches()
        ctx.onDataReset?.()
      }
    },
    status: async () => {
      const [humbleIn, steamIn] = await Promise.all([
        platform.checkSignedIn('humble'),
        platform.checkSignedIn('steam')
      ])
      return { humble: humbleIn, steam: steamIn }
    },

    loadLibrary: async (opts) => {
      // A cached library needs no network call unless the caller asks for a refresh.
      const lib = opts?.refresh !== true && library ? library : await loadLibrary()
      return {
        keys: lib.keys.length,
        steamKeys: steamKeys(lib.keys).length,
        failedOrders: lib.failedOrders,
        unpickedMonths: lib.unpickedMonths
      }
    },

    buildReview: async () => {
      const lib = await requireLibrary()
      const built = buildReviewList(lib.keys, await requireOwned(), keys.all())
      review = built
      // Revealed values stay in the main process; the renderer gets copies without them.
      return built.map((it) => ({ ...it, key: { ...it.key, revealedKey: null } }))
    },

    startRun: async (ids) => {
      assertIdle()
      // Redeeming changes what Steam owns; the next review must not reuse the cached list.
      owned = null
      const wanted = new Set(ids)
      const toRun = (review ?? [])
        .filter((it) => it.tickable && wanted.has(it.key.id))
        .map((it) => it.key)
      const send = (e: RunEvent): void => platform.send('gizmo:run-event', e)
      const runner = new RedeemRunner({
        reveal: revealKey,
        register: (key) => steam.registerKey(key),
        store: keys,
        clock,
        onEvent: send
      })
      const runId = globalThis.crypto.randomUUID()
      platform.powerSave.start()
      activeRunner = runner
      review = null // a run changes record state; the renderer must rebuild before the next one
      runDone = (async () => {
        try {
          await runner.run(toRun, runId)
        } catch {
          send({ type: 'stopped', reason: 'error' })
        } finally {
          activeRunner = null
          try {
            platform.powerSave.stop()
          } catch {
            // the run is over either way
          }
        }
      })()
    },

    stopRun: async () => {
      activeRunner?.stop()
    },

    onRunEvent: () => {
      throw new Error('onRunEvent is implemented in the preload')
    },
    onLibraryProgress: () => {
      throw new Error('onLibraryProgress is implemented in the preload')
    },

    openExternal: async (url) => {
      if (isExternalAllowed(url)) await platform.openExternal(url)
    },

    history: async () =>
      [...keys.all().values()]
        .filter((r) => !(r.outcome === 'pending' && r.runId === EXPORT_RUN_ID))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .map((r) => ({ ...r, revealedKey: null })),

    exportCsv: async (opts) => {
      if (opts.revealAll) assertIdle()
      const lib = await requireLibrary()
      fillSavedText(lib.keys)
      const selected = selectExportKeys(lib.keys, opts)
      // Everything that can fail runs before the first reveal, so a failure costs no gift link.
      let ownership: Map<string, Ownership> | null = null
      if (opts.withOwnership) {
        const owned = await steam.getOwned()
        ownership = new Map(
          selected
            .filter((k) => k.isSteam)
            .map((k) => [k.id, classifyOwnership(k, owned).ownership])
        )
      }
      const path = await platform.showSaveDialog(exportName(clock.now()))
      if (path === null) return { saved: false }
      if (!opts.revealAll) {
        await platform.writeFile(path, toExportCsv(selected, ownership))
        return { saved: true, path }
      }
      // A run may have started while the dialog was open; nothing awaits between this check and the claim.
      assertIdle()
      fillSavedText(selected)
      stopExport = false
      let release: () => void = () => undefined
      exportDone = new Promise<void>((resolve) => (release = resolve))
      try {
        for (const k of selected) {
          if (stopExport) break
          await revealForExport(k)
        }
      } catch {
        // Keys left without text are counted in notRevealed; the file still holds the rest.
      }
      try {
        await platform.writeFile(path, toExportCsv(selected, ownership))
      } finally {
        exportDone = null
        release()
      }
      const notRevealed = selected.filter(
        (k) => k.revealedKey === null && !k.isGift && !k.isExpired
      ).length
      return { saved: true, path, ...(notRevealed > 0 ? { notRevealed } : {}) }
    },

    deleteAllData: async () => {
      activeRunner?.stop()
      stopExport = true
      // The runner or an export may still be mid-attempt; wait so its last upsert cannot land after the wipe.
      await runDone
      if (exportDone) await exportDone
      clearCaches()
      await keys.deleteAll()
      ctx.onDataReset?.()
      const reset = await settings.update(DEFAULT_SETTINGS)
      try {
        ctx.onSettingsChanged?.(reset)
      } catch {
        // the data is gone; a failing side effect must not fail the call
      }
      await platform.signOut('humble').catch(() => undefined)
      await platform.signOut('steam').catch(() => undefined)
    },

    checkForUpdatesNow: () => platform.checkForUpdates(),
    storageEncrypted: async () => ctx.storageEncrypted,
    __waitForRun: () => runDone,
    isRunActive: () => activeRunner !== null,
    peekWillRedeemIds: async () => {
      // Writes nothing and touches no cache. Only a complete library is safe to compare.
      const lib = await humble.loadLibrary()
      if (lib.failedOrders > 0) throw new Error('library incomplete')
      const records = applyHistoryMoves(keys.all(), planHistoryMoves(keys.all(), lib.keys))
      const owned = await steam.getOwned()
      return buildReviewList(lib.keys, owned, records)
        .filter((it) => it.group === 'will_redeem' && it.ticked)
        .map((it) => it.key.id)
    }
  }

  const wrapped = { ...api } as Record<string, unknown>
  for (const name of IPC_METHODS) wrapped[name] = wrap(api[name] as AnyAsync)
  return wrapped as Handlers
}

/** Only our own page may call the bridge: a file: URL in production, the dev server in dev. */
export function defaultIsTrustedSender(event: unknown): boolean {
  const url = (event as { senderFrame?: { url?: string } } | null)?.senderFrame?.url
  if (typeof url !== 'string') return false
  if (url.startsWith('file://')) return true
  const dev = process.env['ELECTRON_RENDERER_URL']
  return dev !== undefined && dev !== '' && new URL(url).origin === new URL(dev).origin
}

export function registerHandlers(
  ipc: Pick<IpcMain, 'handle'>,
  api: GizmoApi,
  isTrustedSender: (event: unknown) => boolean = defaultIsTrustedSender
): void {
  for (const name of IPC_METHODS) {
    const fn = api[name] as AnyAsync
    ipc.handle(
      `gizmo:${name}`,
      wrap(async (e, ...args) => {
        if (!isTrustedSender(e)) throw new Error('untrusted sender')
        return fn(...args)
      })
    )
  }
}
