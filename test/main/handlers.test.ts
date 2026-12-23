import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createHandlers,
  registerHandlers,
  type AppContext,
  type Platform
} from '../../src/main/ipc/handlers'
import type { Library } from '../../src/main/humble/humbleApi'
import { KeyStore } from '../../src/main/store/keyStore'
import { SettingsStore } from '../../src/main/store/settingsStore'
import { plaintextCodec } from '../../src/main/store/codec'
import { SessionExpiredError } from '../../src/shared/errors'
import type { GizmoApi } from '../../src/shared/ipc'
import type { HumbleKey, OwnedData } from '../../src/shared/types'
import type { Clock } from '../../src/core/runner'
import { RevealUnknownError } from '../../src/core/revealUnknown'
import { REVEAL_UNKNOWN } from '../../src/core/steamCodes'
import { createBackgroundCheck } from '../../src/main/backgroundCheck'

const GOOD_KEY = 'AAAAA-BBBBB-CCCCC'
const humbleKey = (
  id: string,
  name: string,
  machineName: string,
  revealedKey: string | null
): HumbleKey => ({
  id,
  libraryPath: `/home/library/${id}`,
  machineName,
  name,
  keyTypeName: 'Steam',
  isSteam: true,
  revealedKey,
  isGift: false,
  isExpired: false,
  redeemable: true
})
// Copies, as HumbleApi returns fresh keys: exports mutate revealedKey on them.
const library = (...keys: HumbleKey[]): Library => ({
  keys: keys.map((k) => ({ ...k })),
  unpickedMonths: 0,
  failedOrders: 0
})
const ALPHA = humbleKey('a1', 'Alpha', 'm1', GOOD_KEY)
const BETA = humbleKey('b2', 'Beta', 'm2', null)

const owned: OwnedData = { names: new Map() }

let dir: string
let keys: KeyStore
let settings: SettingsStore
let events: unknown[]
let platform: Platform & { written: { path: string; data: string }[] }
type Mocked<T> = { [K in keyof T]: T[K] & ReturnType<typeof vi.fn> }
let humble: Mocked<AppContext['humble']>
let steam: Mocked<AppContext['steam']>
let clock: Clock

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hg-handlers-'))
  keys = await KeyStore.open(dir, plaintextCodec)
  settings = await SettingsStore.open(dir)
  events = []
  const written: { path: string; data: string }[] = []
  platform = {
    written,
    send: (_c, p) => void events.push(p),
    openSignIn: vi.fn(async () => true),
    checkSignedIn: vi.fn(async () => true),
    signOut: vi.fn(async () => undefined),
    showSaveDialog: vi.fn(async () => '/tmp/out.csv'),
    writeFile: vi.fn(async (p: string, d: string) => void written.push({ path: p, data: d })),
    openExternal: vi.fn(async () => undefined),
    powerSave: { start: vi.fn(), stop: vi.fn() },
    checkForUpdates: vi.fn(async () => 'error' as const)
  }
  humble = {
    loadLibrary: vi.fn(async () => library(ALPHA, BETA)),
    revealKey: vi.fn(async () => 'DDDDD-EEEEE-FFFFF')
  } as never
  steam = {
    getOwned: vi.fn(async () => owned),
    registerKey: vi.fn(async () => 1)
  } as never
  clock = {
    now: () => new Date(2026, 10, 2, 13, 5, 9),
    sleepUntil: async () => undefined
  }
})
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true })
})

const make = (): ReturnType<typeof createHandlers> =>
  createHandlers({ humble, steam, keys, settings, storageEncrypted: true, platform, clock })

const EXPECTED_METHODS: Exclude<keyof GizmoApi, 'onRunEvent' | 'onLibraryProgress'>[] = [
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
]

describe('registerHandlers', () => {
  it('registers every GizmoApi method except the preload-only event subscriptions', () => {
    const channels: string[] = []
    registerHandlers({ handle: (c: string) => void channels.push(c) } as never, make())
    expect(channels.sort()).toEqual(EXPECTED_METHODS.map((m) => `gizmo:${m}`).sort())
  })

  it('forwards only name and service of a thrown error', async () => {
    humble.loadLibrary.mockRejectedValue(new SessionExpiredError('steam'))
    const handlers = new Map<string, (...a: unknown[]) => Promise<unknown>>()
    registerHandlers(
      { handle: (c: string, f: never) => void handlers.set(c, f) } as never,
      make(),
      () => true
    )
    const err = await handlers.get('gizmo:loadLibrary')!({}).catch((e: Error) => e)
    expect((err as Error).message).toContain(
      'GIZMO_ERR:{"name":"SessionExpiredError","service":"steam"}'
    )
    expect((err as Error).message).not.toContain('session expired')
  })

  it('createHandlers itself wraps errors', async () => {
    humble.loadLibrary.mockRejectedValue(new SessionExpiredError('humble'))
    const err = await make()
      .loadLibrary()
      .catch((e: Error) => e)
    expect((err as Error).message).toBe(
      'GIZMO_ERR:{"name":"SessionExpiredError","service":"humble"}'
    )
  })
})

describe('library, status, settings', () => {
  it('loadLibrary summarises keys', async () => {
    expect(await make().loadLibrary()).toEqual({
      keys: 2,
      steamKeys: 2,
      failedOrders: 0,
      unpickedMonths: 0
    })
  })

  it('loadLibrary forwards order-fetch progress to the renderer', async () => {
    const send = vi.fn()
    platform.send = send
    humble.loadLibrary.mockImplementation(async (onProgress?: (d: number, t: number) => void) => {
      onProgress?.(0, 2)
      onProgress?.(2, 2)
      return library(ALPHA)
    })
    await make().loadLibrary()
    expect(send).toHaveBeenCalledWith('gizmo:library-progress', { done: 0, total: 2 })
    expect(send).toHaveBeenLastCalledWith('gizmo:library-progress', { done: 2, total: 2 })
  })

  it('status rejects when a check fails instead of reporting signed out', async () => {
    ;(platform.checkSignedIn as ReturnType<typeof vi.fn>).mockImplementation(async (s: string) => {
      if (s === 'steam') throw new Error('boom')
      return true
    })
    await expect(make().status()).rejects.toThrow('GIZMO_ERR:')
  })

  it('storageEncrypted and settings delegate', async () => {
    const h = make()
    expect(await h.storageEncrypted()).toBe(true)
    expect((await h.setSettings({ consentShown: true })).consentShown).toBe(true)
    expect((await h.getSettings()).consentShown).toBe(true)
  })
})

describe('runs', () => {
  it('runs only tickable ids, in the background, with power save', async () => {
    await keys.upsert({
      id: 'b2',
      name: 'Beta',
      steamAppId: 102,
      revealedKey: null,
      outcome: 'redeemed',
      resultCode: 1,
      runId: 'old',
      updatedAt: '2026-01-01T00:00:00.000Z'
    })
    const h = make()
    const review = await h.buildReview()
    const alpha = review.find((r) => r.key.name === 'Alpha')!
    const beta = review.find((r) => r.key.name === 'Beta')!
    expect(alpha.tickable).toBe(true)
    expect(beta.tickable).toBe(false)
    await h.startRun([alpha.key.id, beta.key.id])
    expect(platform.powerSave.start).toHaveBeenCalled()
    await h.__waitForRun()
    expect(steam.registerKey).toHaveBeenCalledTimes(1)
    expect(steam.registerKey).toHaveBeenCalledWith(GOOD_KEY)
    expect(humble.revealKey).not.toHaveBeenCalled()
    expect(platform.powerSave.stop).toHaveBeenCalled()
    expect(events.at(-1)).toMatchObject({ type: 'finished' })
  })

  it('rejects startRun while a run is active', async () => {
    let release: (n: number) => void = () => undefined
    steam.registerKey.mockImplementation(() => new Promise<number>((r) => (release = r)))
    const h = make()
    const [item] = await h.buildReview()
    await h.startRun([item.key.id])
    await expect(h.startRun([item.key.id])).rejects.toThrow('GIZMO_ERR:')
    await vi.waitFor(() => expect(steam.registerKey).toHaveBeenCalled())
    release(1)
    await h.__waitForRun()
    await h.startRun([]) // free again
    await h.__waitForRun()
  })

  it('sends stopped/error and stops power save when the run rejects', async () => {
    steam.registerKey.mockRejectedValue(new Error('boom'))
    const h = make()
    const [item] = await h.buildReview()
    await h.startRun([item.key.id])
    await h.__waitForRun()
    expect(events.at(-1)).toEqual({ type: 'stopped', reason: 'error' })
    expect(platform.powerSave.stop).toHaveBeenCalled()
  })
})

describe('history and export', () => {
  it('history hides revealed keys and sorts newest first', async () => {
    const base = {
      name: 'n',
      steamAppId: 1,
      revealedKey: GOOD_KEY,
      outcome: 'redeemed' as const,
      resultCode: 1,
      runId: 'r'
    }
    await keys.upsert({ ...base, id: 'a', updatedAt: '2026-01-01T00:00:00.000Z' })
    await keys.upsert({ ...base, id: 'b', updatedAt: '2026-02-01T00:00:00.000Z' })
    const hist = await make().history()
    expect(hist.map((r) => r.id)).toEqual(['b', 'a'])
    expect(hist.every((r) => r.revealedKey === null)).toBe(true)
  })

  it('history omits records that only the CSV export created', async () => {
    const base = { name: 'n', steamAppId: 1, revealedKey: GOOD_KEY, resultCode: null }
    await keys.upsert({
      ...base,
      id: 'e',
      outcome: 'pending',
      runId: 'export',
      updatedAt: '2026-03-01T00:00:00.000Z'
    })
    await keys.upsert({
      ...base,
      id: 'p',
      outcome: 'pending',
      runId: 'real-run',
      updatedAt: '2026-02-01T00:00:00.000Z'
    })
    expect((await make().history()).map((r) => r.id)).toEqual(['p'])
  })

  const opts = {
    steamOnly: true,
    includeRevealed: true,
    includeUnrevealed: true,
    revealAll: true,
    withOwnership: false
  }

  it('revealAll reveals, upserts pending, and writes the CSV', async () => {
    const res = await make().exportCsv(opts)
    expect(res).toEqual({ saved: true, path: '/tmp/out.csv' })
    expect(humble.revealKey).toHaveBeenCalledTimes(1)
    expect(keys.get('b2')).toMatchObject({
      outcome: 'pending',
      runId: 'export',
      revealedKey: 'DDDDD-EEEEE-FFFFF'
    })
    expect(platform.written[0].data).toContain('DDDDD-EEEEE-FFFFF')
    expect(platform.showSaveDialog).toHaveBeenCalledWith('humble-keys-20261102-130509.csv')
  })

  it('writes nothing when the save dialog is cancelled', async () => {
    ;(platform.showSaveDialog as ReturnType<typeof vi.fn>).mockResolvedValue(null)
    expect(await make().exportCsv({ ...opts, revealAll: false })).toEqual({ saved: false })
    expect(platform.written).toEqual([])
  })

  it('cancelling the save dialog reveals nothing and saves nothing', async () => {
    ;(platform.showSaveDialog as ReturnType<typeof vi.fn>).mockResolvedValue(null)
    expect(await make().exportCsv(opts)).toEqual({ saved: false })
    expect(humble.revealKey).not.toHaveBeenCalled()
    expect(keys.all().size).toBe(0)
  })

  it('an ownership failure reveals nothing and opens no dialog', async () => {
    steam.getOwned.mockRejectedValueOnce(new Error('names missing'))
    await expect(make().exportCsv({ ...opts, withOwnership: true })).rejects.toThrow('GIZMO_ERR:')
    expect(humble.revealKey).not.toHaveBeenCalled()
    expect(platform.showSaveDialog).not.toHaveBeenCalled()
  })

  it('saves each key before the next reveal starts', async () => {
    humble.loadLibrary.mockResolvedValue(
      library(humbleKey('a1', 'Alpha', 'm1', null), humbleKey('b2', 'Beta', 'm2', null))
    )
    const onDisk: string[] = []
    humble.revealKey.mockImplementation(async () => {
      onDisk.push(await fs.readFile(path.join(dir, 'keys.json'), 'utf8').catch(() => ''))
      return onDisk.length === 1 ? GOOD_KEY : 'DDDDD-EEEEE-FFFFF'
    })
    await make().exportCsv(opts)
    expect(onDisk[0]).not.toContain(GOOD_KEY)
    expect(onDisk[1]).toContain(GOOD_KEY)
  })

  it('never asks Humble for gifted or expired keys, and writes every row', async () => {
    humble.loadLibrary.mockResolvedValue(
      library(
        { ...humbleKey('c3', 'Gifted', 'm3', null), isGift: true },
        { ...humbleKey('d4', 'Expired', 'm4', null), isExpired: true },
        humbleKey('b2', 'Beta', 'm2', null)
      )
    )
    await make().exportCsv(opts)
    expect(humble.revealKey).toHaveBeenCalledTimes(1)
    expect(humble.revealKey).toHaveBeenCalledWith(expect.objectContaining({ id: 'b2' }))
    expect(platform.written[0].data.split('\r\n').filter(Boolean)).toHaveLength(4)
  })

  it('uses a saved key text for a gifted key without asking Humble', async () => {
    await keys.upsert({
      id: 'c3',
      name: 'Gifted',
      steamAppId: null,
      revealedKey: GOOD_KEY,
      outcome: 'pending',
      resultCode: null,
      runId: 'export',
      updatedAt: '2026-01-01T00:00:00.000Z'
    })
    humble.loadLibrary.mockResolvedValue(
      library({ ...humbleKey('c3', 'Gifted', 'm3', null), isGift: true })
    )
    await make().exportCsv(opts)
    expect(humble.revealKey).not.toHaveBeenCalled()
    expect(platform.written[0].data).toContain(GOOD_KEY)
  })

  it('a failure on the second of three keys writes the first key and counts the rest', async () => {
    humble.loadLibrary.mockResolvedValue(
      library(
        humbleKey('a1', 'Alpha', 'm1', null),
        humbleKey('b2', 'Beta', 'm2', null),
        humbleKey('c3', 'Gamma', 'm3', null)
      )
    )
    humble.revealKey
      .mockResolvedValueOnce(GOOD_KEY)
      .mockRejectedValueOnce(new Error('network'))
      .mockResolvedValue('DDDDD-EEEEE-FFFFF')
    expect(await make().exportCsv(opts)).toMatchObject({ saved: true, notRevealed: 2 })
    expect(humble.revealKey).toHaveBeenCalledTimes(2)
    expect(platform.written).toHaveLength(1)
    expect(platform.written[0].data).toContain(GOOD_KEY)
    expect(keys.get('a1')).toMatchObject({ revealedKey: GOOD_KEY })
  })

  it('gifted and expired keys are not counted as not revealed', async () => {
    humble.loadLibrary.mockResolvedValue(
      library(
        { ...humbleKey('c3', 'Gifted', 'm3', null), isGift: true },
        { ...humbleKey('d4', 'Expired', 'm4', null), isExpired: true },
        humbleKey('b2', 'Beta', 'm2', null)
      )
    )
    humble.revealKey.mockRejectedValueOnce(new Error('network'))
    expect(await make().exportCsv(opts)).toMatchObject({ saved: true, notRevealed: 1 })
    expect(platform.written[0].data.split('\r\n').filter(Boolean)).toHaveLength(4)
  })

  it('never sends a non-redeemable key and counts it as not revealed', async () => {
    humble.loadLibrary.mockResolvedValue(
      library(
        { ...humbleKey('c3', 'NoRedeem', 'm3', null), redeemable: false },
        humbleKey('b2', 'Beta', 'm2', null)
      )
    )
    expect(await make().exportCsv(opts)).toMatchObject({ saved: true, notRevealed: 1 })
    expect(humble.revealKey).toHaveBeenCalledTimes(1)
    expect(humble.revealKey).not.toHaveBeenCalledWith(expect.objectContaining({ id: 'c3' }))
  })

  it('exports a non-redeemable key that has text, without counting it', async () => {
    humble.loadLibrary.mockResolvedValue(
      library({ ...humbleKey('c3', 'NoRedeem', 'm3', GOOD_KEY), redeemable: false })
    )
    const res = await make().exportCsv(opts)
    expect(res).toStrictEqual({ saved: true, path: '/tmp/out.csv' })
    expect(platform.written[0].data).toContain(GOOD_KEY)
    expect(humble.revealKey).not.toHaveBeenCalled()
  })

  it('keeps the text a run saved when an earlier reveal of the export fails', async () => {
    humble.loadLibrary.mockResolvedValue(library(humbleKey('a0', 'Aaa', 'm0', null), BETA))
    const h = make()
    await h.buildReview()
    await h.startRun(['b2'])
    await h.__waitForRun()
    expect(keys.get('b2')?.revealedKey).toBe('DDDDD-EEEEE-FFFFF')
    humble.revealKey.mockClear().mockRejectedValue(new Error('offline'))
    expect(await h.exportCsv(opts)).toMatchObject({ saved: true, notRevealed: 1 })
    expect(humble.revealKey).toHaveBeenCalledTimes(1)
    expect(platform.written[0].data).toContain('Beta,DDDDD-EEEEE-FFFFF')
  })

  it('a plain export after a run lists its keys as revealed', async () => {
    const h = make()
    await h.buildReview()
    await h.startRun(['b2'])
    await h.__waitForRun()
    await h.exportCsv({ ...opts, includeUnrevealed: false, revealAll: false })
    expect(platform.written[0].data).toContain('Beta,DDDDD-EEEEE-FFFFF')
  })

  it('a fully revealed export has no notRevealed field', async () => {
    expect(await make().exportCsv(opts)).toStrictEqual({ saved: true, path: '/tmp/out.csv' })
    expect(await make().exportCsv({ ...opts, revealAll: false })).not.toHaveProperty('notRevealed')
  })

  it('a failed write rejects the export', async () => {
    ;(platform.writeFile as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('disk full'))
    await expect(make().exportCsv(opts)).rejects.toThrow('GIZMO_ERR:')
  })

  it('an unknown reveal in an export records it, then the next review reloads the library', async () => {
    humble.revealKey.mockRejectedValue(new RevealUnknownError())
    expect(await make().exportCsv(opts)).toMatchObject({ saved: true, notRevealed: 1 })
    expect(humble.revealKey).toHaveBeenCalledTimes(1)
    expect(keys.get('b2')).toMatchObject({
      outcome: 'error',
      resultCode: REVEAL_UNKNOWN,
      revealedKey: null
    })
    await make().buildReview()
    expect(humble.loadLibrary).toHaveBeenCalledTimes(2)
  })

  it('includes ownership when asked', async () => {
    await make().exportCsv({ ...opts, revealAll: false, withOwnership: true })
    expect(steam.getOwned).toHaveBeenCalled()
    expect(platform.written[0].data).toContain(',no')
  })
})

describe('openExternal', () => {
  it('forwards allowed URLs only', async () => {
    const h = make()
    await h.openExternal('https://evil.com')
    await h.openExternal('http://www.humblebundle.com/x')
    await h.openExternal('https://humblebundle.com.evil.com/')
    await h.openExternal('https://github.com/other/repo/releases')
    expect(platform.openExternal).not.toHaveBeenCalled()
    await h.openExternal('https://www.humblebundle.com/home')
    await h.openExternal('https://github.com/bobbyrc/humble-gizmo/releases/latest')
    expect(platform.openExternal).toHaveBeenCalledTimes(2)
  })
})

describe('library and ownership caches', () => {
  it('loadLibrary without refresh reuses the cached library and fetches orders once', async () => {
    const h = make()
    expect(await h.loadLibrary()).toMatchObject({ keys: 2, steamKeys: 2, failedOrders: 0 })
    expect(await h.loadLibrary()).toMatchObject({ keys: 2, steamKeys: 2, failedOrders: 0 })
    expect(humble.loadLibrary).toHaveBeenCalledTimes(1)
  })

  it('loadLibrary with refresh refetches orders', async () => {
    const h = make()
    await h.loadLibrary()
    await h.loadLibrary({ refresh: true })
    expect(humble.loadLibrary).toHaveBeenCalledTimes(2)
  })

  it('buildReview reuses the owned list until the library is reloaded', async () => {
    const h = make()
    await h.buildReview()
    await h.buildReview()
    expect(steam.getOwned).toHaveBeenCalledTimes(1)
    await h.loadLibrary({ refresh: true })
    await h.buildReview()
    expect(steam.getOwned).toHaveBeenCalledTimes(2)
  })

  it('exportCsv still asks Steam for ownership every time', async () => {
    const h = make()
    await h.buildReview()
    await h.exportCsv({
      steamOnly: false,
      includeRevealed: true,
      includeUnrevealed: true,
      revealAll: false,
      withOwnership: true
    })
    await h.exportCsv({
      steamOnly: false,
      includeRevealed: true,
      includeUnrevealed: true,
      revealAll: false,
      withOwnership: true
    })
    expect(steam.getOwned).toHaveBeenCalledTimes(3)
  })
})

describe('deleteAllData', () => {
  it('wipes keys, settings, sessions and caches', async () => {
    await keys.upsert({
      id: 'a',
      name: 'n',
      steamAppId: 1,
      revealedKey: null,
      outcome: 'pending',
      resultCode: null,
      runId: 'r',
      updatedAt: '2026-01-01T00:00:00.000Z'
    })
    const h = make()
    await h.setSettings({ consentShown: true })
    await h.deleteAllData()
    expect(keys.all().size).toBe(0)
    expect(settings.get().consentShown).toBe(false)
    expect(platform.signOut).toHaveBeenCalledWith('humble')
    expect(platform.signOut).toHaveBeenCalledWith('steam')
    await h.loadLibrary()
    expect(humble.loadLibrary).toHaveBeenCalledTimes(1)
  })
})

describe('fix round 1', () => {
  const failFn = (): never => {
    throw new Error('x')
  }

  it('buildReview never returns revealed keys but startRun still uses them', async () => {
    const h = make()
    const review = await h.buildReview()
    expect(review.length).toBeGreaterThan(0)
    expect(review.every((it) => it.key.revealedKey === null)).toBe(true)
    const alpha = review.find((r) => r.key.name === 'Alpha')!
    await h.startRun([alpha.key.id])
    await h.__waitForRun()
    expect(steam.registerKey).toHaveBeenCalledWith(GOOD_KEY)
  })

  it('powerSave.start throwing leaves no active runner', async () => {
    const h = make()
    const [item] = await h.buildReview()
    ;(platform.powerSave.start as ReturnType<typeof vi.fn>).mockImplementationOnce(failFn)
    await expect(h.startRun([item.key.id])).rejects.toThrow('GIZMO_ERR:')
    await h.startRun([item.key.id])
    await h.__waitForRun()
  })

  it('a second startRun without rebuilding the review runs nothing', async () => {
    const h = make()
    const review = await h.buildReview()
    const ids = review.map((r) => r.key.id)
    await h.startRun(ids)
    await h.__waitForRun()
    const calls = steam.registerKey.mock.calls.length
    humble.revealKey.mockClear()
    await h.startRun(ids)
    await h.__waitForRun()
    expect(steam.registerKey.mock.calls.length).toBe(calls)
    expect(humble.revealKey).not.toHaveBeenCalled()
  })

  it('run state is cleared even when powerSave.stop throws', async () => {
    ;(platform.powerSave.stop as ReturnType<typeof vi.fn>).mockImplementationOnce(failFn)
    const h = make()
    const [item] = await h.buildReview()
    await h.startRun([item.key.id])
    await h.__waitForRun().catch(() => undefined)
    await h.startRun([]) // would reject if still active
    await h.__waitForRun()
  })

  it('exportCsv revealAll keeps an existing record outcome and adds the key', async () => {
    await keys.upsert({
      id: 'b2',
      name: 'Beta',
      steamAppId: 102,
      revealedKey: null,
      outcome: 'error',
      resultCode: 15,
      runId: 'old',
      updatedAt: '2026-01-01T00:00:00.000Z'
    })
    await make().exportCsv({
      steamOnly: true,
      includeRevealed: true,
      includeUnrevealed: true,
      revealAll: true,
      withOwnership: false
    })
    expect(keys.get('b2')).toMatchObject({
      outcome: 'error',
      revealedKey: 'DDDDD-EEEEE-FFFFF'
    })
  })

  it('deleteAllData stops an active run and tolerates sign-out errors', async () => {
    let release: (n: number) => void = () => undefined
    steam.registerKey.mockImplementation(() => new Promise<number>((r) => (release = r)))
    ;(platform.signOut as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('x'))
    const h = make()
    const review = await h.buildReview()
    await h.startRun(review.map((r) => r.key.id))
    await vi.waitFor(() => expect(steam.registerKey).toHaveBeenCalled())
    const deleting = h.deleteAllData()
    release(1)
    await deleting
    await h.__waitForRun()
    expect(events.at(-1)).toMatchObject({ type: 'stopped', reason: 'user' })
  })

  it('deleteAllData waits for the run to settle, so no upsert lands after the wipe', async () => {
    let release: (n: number) => void = () => undefined
    steam.registerKey.mockImplementation(() => new Promise<number>((r) => (release = r)))
    const h = make()
    const review = await h.buildReview()
    await h.startRun(review.map((r) => r.key.id))
    await vi.waitFor(() => expect(steam.registerKey).toHaveBeenCalled())
    let done = false
    const deleting = h.deleteAllData().then(() => (done = true))
    await new Promise((r) => setTimeout(r, 20))
    expect(done).toBe(false) // still waiting for the in-flight attempt
    release(1) // the attempt completes and the runner records it
    await deleting
    expect(keys.all().size).toBe(0)
    await h.__waitForRun()
    expect(keys.all().size).toBe(0)
  })

  it('calls onDataReset after deleteAllData and after a Humble sign-out only', async () => {
    const onDataReset = vi.fn()
    const h = createHandlers({
      humble,
      steam,
      keys,
      settings,
      storageEncrypted: true,
      platform,
      clock,
      onDataReset
    })
    await h.signOut('steam')
    expect(onDataReset).not.toHaveBeenCalled()
    await h.signOut('humble')
    expect(onDataReset).toHaveBeenCalledTimes(1)
    await h.deleteAllData()
    expect(onDataReset).toHaveBeenCalledTimes(2)
  })

  it('registerHandlers rejects untrusted senders', async () => {
    const handlers = new Map<string, (...a: unknown[]) => Promise<unknown>>()
    registerHandlers(
      { handle: (c: string, f: never) => void handlers.set(c, f) } as never,
      make(),
      (e) => (e as { senderFrame?: { url: string } }).senderFrame?.url === 'file:///app/index.html'
    )
    const h = handlers.get('gizmo:storageEncrypted')!
    await expect(h({ senderFrame: { url: 'https://evil.com/' } })).rejects.toThrow('GIZMO_ERR:')
    expect(await h({ senderFrame: { url: 'file:///app/index.html' } })).toBe(true)
  })
})

describe('onSettingsChanged and isRunActive', () => {
  it('calls onSettingsChanged with the saved settings after setSettings', async () => {
    const onSettingsChanged = vi.fn()
    const h = createHandlers({
      humble,
      steam,
      keys,
      settings,
      storageEncrypted: true,
      platform,
      clock,
      onSettingsChanged
    })
    const saved = await h.setSettings({ scheduleHours: 6, keepInBackground: true })
    expect(onSettingsChanged).toHaveBeenCalledTimes(1)
    expect(onSettingsChanged).toHaveBeenCalledWith(saved)
    expect(saved.scheduleHours).toBe(6)
  })

  it('works without onSettingsChanged and reports no active run initially', async () => {
    const h = make()
    await expect(h.setSettings({ scheduleHours: 1 })).resolves.toMatchObject({ scheduleHours: 1 })
    expect(h.isRunActive()).toBe(false)
  })
})

describe('peekWillRedeemIds and reset notification', () => {
  it('returns ticked will_redeem ids without touching the user review cache', async () => {
    const h = make()
    const review = await h.buildReview()
    const ids = review.filter((r) => r.tickable).map((r) => r.key.id)
    const peeked = await h.peekWillRedeemIds()
    expect(peeked.sort()).toEqual(
      review
        .filter((r) => r.group === 'will_redeem' && r.ticked)
        .map((r) => r.key.id)
        .sort()
    )
    expect(peeked.length).toBeGreaterThan(0)
    await h.startRun(ids)
    await h.__waitForRun()
    expect(steam.registerKey).toHaveBeenCalled()
  })

  it('peekWillRedeemIds rejects while the library is incomplete', async () => {
    humble.loadLibrary.mockResolvedValueOnce({ ...library(ALPHA, BETA), failedOrders: 1 })
    await expect(make().peekWillRedeemIds()).rejects.toThrow('library incomplete')
  })

  it('peekWillRedeemIds writes nothing and leaves the library cache empty', async () => {
    await keys.upsert({
      id: 'b2',
      name: 'Beta',
      steamAppId: 102,
      revealedKey: null,
      outcome: 'redeemed',
      resultCode: 1,
      runId: 'old',
      updatedAt: '2026-01-01T00:00:00.000Z'
    })
    const before = JSON.stringify([...keys.all()])
    const h = make()
    await h.peekWillRedeemIds()
    expect(JSON.stringify([...keys.all()])).toBe(before)
    await h.buildReview()
    expect(humble.loadLibrary).toHaveBeenCalledTimes(2)
  })

  it('deleteAllData reports the default settings to onSettingsChanged', async () => {
    const onSettingsChanged = vi.fn()
    const h = createHandlers({
      humble,
      steam,
      keys,
      settings,
      storageEncrypted: true,
      platform,
      clock,
      onSettingsChanged
    })
    await h.setSettings({ scheduleHours: 6, keepInBackground: true, launchAtLogin: true })
    onSettingsChanged.mockClear()
    await h.deleteAllData()
    expect(onSettingsChanged).toHaveBeenCalledTimes(1)
    expect(onSettingsChanged.mock.calls[0][0]).toMatchObject({
      scheduleHours: null,
      keepInBackground: false,
      launchAtLogin: false
    })
  })
})

describe('history rekey and failed refresh', () => {
  it('rekey runs before the first review, so an old redeemed record shows as done under the new id', async () => {
    await keys.upsert({
      id: 'g1:2:m2',
      name: 'Beta',
      steamAppId: 102,
      revealedKey: null,
      outcome: 'redeemed',
      resultCode: 1,
      runId: 'old',
      updatedAt: '2026-01-01T00:00:00.000Z'
    })
    const review = await make().buildReview()
    expect(review.find((r) => r.key.name === 'Beta')).toMatchObject({
      group: 'done_before',
      key: { id: 'b2' }
    })
    expect(keys.get('g1:2:m2')).toBeUndefined()
    expect(keys.get('b2')).toMatchObject({ outcome: 'redeemed' })
  })

  it('a failed rekey keeps the old cache', async () => {
    const h = make()
    await h.loadLibrary()
    humble.loadLibrary.mockResolvedValueOnce(library(ALPHA))
    vi.spyOn(keys, 'rekey').mockRejectedValueOnce(new Error('disk full'))
    await expect(h.loadLibrary({ refresh: true })).rejects.toThrow('GIZMO_ERR:')
    expect(await h.loadLibrary()).toMatchObject({ keys: 2 })
    expect(humble.loadLibrary).toHaveBeenCalledTimes(2)
  })

  it('an unknown reveal in a run records it, stops the run, and the next review reloads', async () => {
    humble.revealKey.mockRejectedValue(new RevealUnknownError())
    const h = make()
    const review = await h.buildReview()
    const beta = review.find((r) => r.key.name === 'Beta')!
    await h.startRun([beta.key.id])
    await h.__waitForRun()
    expect(humble.revealKey).toHaveBeenCalledTimes(1)
    expect(events.at(-1)).toEqual({ type: 'stopped', reason: 'error' })
    expect(keys.get('b2')).toMatchObject({
      outcome: 'error',
      resultCode: REVEAL_UNKNOWN,
      revealedKey: null
    })
    expect(keys.get('b2')?.runId).toMatch(/^[0-9a-f-]{36}$/)
    await h.buildReview()
    expect(humble.loadLibrary).toHaveBeenCalledTimes(2)
  })

  it('getOwned rejecting makes buildReview reject, never an all-ticked list', async () => {
    steam.getOwned.mockRejectedValueOnce(new Error('names missing'))
    await expect(make().buildReview()).rejects.toThrow('GIZMO_ERR:')
  })
})

describe('scheduled check across a history rekey', () => {
  it('baselines, then announces nothing once the user load migrates the history', async () => {
    await keys.upsert({
      id: 'g1:2:m2',
      name: 'Beta',
      steamAppId: 102,
      revealedKey: null,
      outcome: 'redeemed',
      resultCode: 1,
      runId: 'old',
      updatedAt: '2026-01-01T00:00:00.000Z'
    })
    const h = make()
    const check = createBackgroundCheck({
      isRunActive: () => h.isRunActive(),
      peekWillRedeemIds: () => h.peekWillRedeemIds()
    }).check
    expect(await check()).toBe(0)
    await h.loadLibrary({ refresh: true })
    expect(keys.get('b2')).toMatchObject({ outcome: 'redeemed' })
    expect(await check()).toBe(0)
  })
})

type Deferred<T> = { promise: Promise<T>; resolve(v: T): void; reject(e: unknown): void }
const deferred = <T = void>(): Deferred<T> => {
  let resolve: (v: T) => void = () => undefined
  let reject: (e: unknown) => void = () => undefined
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('a run and a reveal-all export exclude each other', () => {
  const revealOpts = {
    steamOnly: true,
    includeRevealed: true,
    includeUnrevealed: true,
    revealAll: true,
    withOwnership: false
  }

  it('a reveal-all export rejects during a run, reveals nothing and opens no dialog', async () => {
    const gate = deferred<number>()
    steam.registerKey.mockImplementation(() => gate.promise)
    const h = make()
    const review = await h.buildReview()
    await h.startRun([review.find((r) => r.key.name === 'Alpha')!.key.id])
    await vi.waitFor(() => expect(steam.registerKey).toHaveBeenCalled())
    await expect(h.exportCsv(revealOpts)).rejects.toThrow('GIZMO_ERR:')
    expect(humble.revealKey).not.toHaveBeenCalled()
    expect(platform.showSaveDialog).not.toHaveBeenCalled()
    gate.resolve(1)
    await h.__waitForRun()
  })

  it('a run rejects while a reveal-all export is revealing, and the runner reveals nothing', async () => {
    const gate = deferred<string>()
    const started = deferred()
    humble.revealKey.mockImplementation(() => {
      started.resolve()
      return gate.promise
    })
    const h = make()
    const review = await h.buildReview()
    const beta = review.find((r) => r.key.name === 'Beta')!
    const exporting = h.exportCsv(revealOpts)
    await started.promise
    await expect(h.startRun([beta.key.id])).rejects.toThrow('GIZMO_ERR:')
    gate.resolve('DDDDD-EEEEE-FFFFF')
    await exporting
    expect(humble.revealKey).toHaveBeenCalledTimes(1)
    expect(steam.registerKey).not.toHaveBeenCalled()
  })

  it('a second reveal-all export rejects while one is revealing', async () => {
    const gate = deferred<string>()
    const started = deferred()
    humble.revealKey.mockImplementation(() => {
      started.resolve()
      return gate.promise
    })
    const h = make()
    const first = h.exportCsv(revealOpts)
    await started.promise
    await expect(h.exportCsv(revealOpts)).rejects.toThrow('GIZMO_ERR:')
    expect(platform.showSaveDialog).toHaveBeenCalledTimes(1)
    expect(humble.revealKey).toHaveBeenCalledTimes(1)
    gate.resolve('DDDDD-EEEEE-FFFFF')
    await first
  })

  it('a run started while the save dialog is open makes the export reject without revealing', async () => {
    const dialog = deferred<string | null>()
    const dialogOpened = deferred()
    ;(platform.showSaveDialog as ReturnType<typeof vi.fn>).mockImplementationOnce(() => {
      dialogOpened.resolve()
      return dialog.promise
    })
    const gate = deferred<number>()
    steam.registerKey.mockImplementation(() => gate.promise)
    const h = make()
    const review = await h.buildReview()
    const exporting = h.exportCsv(revealOpts).catch((e: Error) => e)
    await dialogOpened.promise
    await h.startRun([review.find((r) => r.key.name === 'Alpha')!.key.id])
    await vi.waitFor(() => expect(steam.registerKey).toHaveBeenCalled())
    dialog.resolve('/tmp/out.csv')
    const err = await exporting
    expect((err as Error).message).toContain('GIZMO_ERR:')
    expect(humble.revealKey).not.toHaveBeenCalled()
    expect(platform.written).toEqual([])
    gate.resolve(1)
    await h.__waitForRun()
  })

  it('an export without reveal-all works during a run', async () => {
    const gate = deferred<number>()
    steam.registerKey.mockImplementation(() => gate.promise)
    const h = make()
    const review = await h.buildReview()
    await h.startRun([review.find((r) => r.key.name === 'Alpha')!.key.id])
    await vi.waitFor(() => expect(steam.registerKey).toHaveBeenCalled())
    expect(await h.exportCsv({ ...revealOpts, revealAll: false })).toEqual({
      saved: true,
      path: '/tmp/out.csv'
    })
    gate.resolve(1)
    await h.__waitForRun()
  })

  it('deleteAllData during a reveal-all export reveals no further key and leaves no record', async () => {
    const gate = deferred<string>()
    const started = deferred()
    humble.revealKey.mockImplementation(() => {
      started.resolve()
      return gate.promise
    })
    humble.loadLibrary.mockResolvedValue(
      library(humbleKey('a1', 'Alpha', 'm1', null), humbleKey('b2', 'Beta', 'm2', null))
    )
    const h = make()
    const exporting = h.exportCsv(revealOpts)
    await started.promise
    const deleting = h.deleteAllData()
    gate.resolve(GOOD_KEY)
    expect(await exporting).toMatchObject({ saved: true, notRevealed: 1 })
    await deleting
    expect(humble.revealKey).toHaveBeenCalledTimes(1)
    expect(keys.all().size).toBe(0)
  })

  it('a run can start after a reveal-all export ends, normally or by failure', async () => {
    const h = make()
    await h.exportCsv(revealOpts)
    await expect(h.startRun([])).resolves.toBeUndefined()
    await h.__waitForRun()
    // a key not saved yet, so the second export has to reveal it
    humble.loadLibrary.mockResolvedValue(library(humbleKey('c3', 'Gamma', 'm3', null)))
    await h.loadLibrary({ refresh: true })
    humble.revealKey.mockRejectedValueOnce(new Error('network'))
    expect(await h.exportCsv(revealOpts)).toMatchObject({ saved: true, notRevealed: 1 })
    await expect(h.startRun([])).resolves.toBeUndefined()
    await h.__waitForRun()
  })
})
