import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { readJson } from '../../src/main/store/atomicJson'
import { KeyStore } from '../../src/main/store/keyStore'
import { SettingsStore } from '../../src/main/store/settingsStore'
import { plaintextCodec, type SecretCodec } from '../../src/main/store/codec'
import { planHistoryMoves } from '../../src/core/migrateHistory'
import { DEFAULT_SETTINGS, type HumbleKey, type KeyRecord } from '../../src/shared/types'

const reverseCodec: SecretCodec = {
  encrypted: true,
  encode: (s) => [...s].reverse().join(''),
  decode: (s) => [...s].reverse().join('')
}

const rec = (id: string, revealedKey: string | null = 'AAAAA-BBBBB-CCCCC'): KeyRecord => ({
  id,
  name: `Game ${id}`,
  steamAppId: 42,
  revealedKey,
  outcome: 'redeemed',
  resultCode: 1,
  runId: 'run-1',
  updatedAt: '2026-11-02T00:00:00.000Z'
})

let dir: string
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hg-stores-'))
})
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true })
})

describe('KeyStore', () => {
  it('returns an equal record after reopening', async () => {
    const s = await KeyStore.open(dir, plaintextCodec)
    await s.upsert(rec('a'))
    const again = await KeyStore.open(dir, plaintextCodec)
    expect(again.get('a')).toEqual(rec('a'))
    expect(again.all().size).toBe(1)
  })

  it('does not store the plaintext key when the codec encrypts', async () => {
    const s = await KeyStore.open(dir, reverseCodec)
    await s.upsert(rec('a'))
    const raw = await fs.readFile(path.join(dir, 'keys.json'), 'utf8')
    expect(raw).not.toContain('AAAAA-BBBBB-CCCCC')
    expect(JSON.parse(raw).encrypted).toBe(true)
    const again = await KeyStore.open(dir, reverseCodec)
    expect(again.get('a')?.revealedKey).toBe('AAAAA-BBBBB-CCCCC')
  })

  it('keeps null revealedKey as null', async () => {
    const s = await KeyStore.open(dir, reverseCodec)
    await s.upsert(rec('n', null))
    const again = await KeyStore.open(dir, reverseCodec)
    expect(again.get('n')?.revealedKey).toBeNull()
  })

  it('persists 50 concurrent upserts', async () => {
    const s = await KeyStore.open(dir, plaintextCodec)
    await Promise.all(Array.from({ length: 50 }, (_, i) => s.upsert(rec(`k${i}`))))
    const again = await KeyStore.open(dir, plaintextCodec)
    expect(again.all().size).toBe(50)
  })

  it('ignores a leftover .tmp file from a crash', async () => {
    const s = await KeyStore.open(dir, plaintextCodec)
    await s.upsert(rec('a'))
    await fs.writeFile(path.join(dir, 'keys.json.tmp'), '{"version":1,"enc')
    const again = await KeyStore.open(dir, plaintextCodec)
    expect(again.get('a')).toEqual(rec('a'))
    await again.upsert(rec('b'))
    expect((await KeyStore.open(dir, plaintextCodec)).all().size).toBe(2)
  })

  it('deleteAll removes the file and empties the store', async () => {
    const s = await KeyStore.open(dir, plaintextCodec)
    await s.upsert(rec('a'))
    await s.deleteAll()
    await expect(fs.stat(path.join(dir, 'keys.json'))).rejects.toThrow()
    expect(s.all().size).toBe(0)
    expect((await KeyStore.open(dir, plaintextCodec)).all().size).toBe(0)
  })

  it('reads a plaintext file even when the codec encrypts', async () => {
    await (await KeyStore.open(dir, plaintextCodec)).upsert(rec('a'))
    const again = await KeyStore.open(dir, reverseCodec)
    expect(again.get('a')).toEqual(rec('a'))
  })

  it('refuses an encrypted file with a plaintext codec', async () => {
    await (await KeyStore.open(dir, reverseCodec)).upsert(rec('a'))
    await expect(KeyStore.open(dir, plaintextCodec)).rejects.toThrow(/encrypted/)
  })
})

describe('SettingsStore', () => {
  it('applies defaults to a partial file', async () => {
    await fs.writeFile(path.join(dir, 'settings.json'), JSON.stringify({ autoUpdate: true }))
    const s = await SettingsStore.open(dir)
    expect(s.get()).toEqual({ ...DEFAULT_SETTINGS, autoUpdate: true })
  })

  it('returns defaults when missing and persists updates', async () => {
    const s = await SettingsStore.open(dir)
    expect(s.get()).toEqual(DEFAULT_SETTINGS)
    const next = await s.update({ scheduleHours: 6 })
    expect(next.scheduleHours).toBe(6)
    expect((await SettingsStore.open(dir)).get().scheduleHours).toBe(6)
  })
})

describe('SettingsStore legacy keys', () => {
  it('drops a saved steamApiKey and unknown keys, and removes them from disk on open', async () => {
    const file = path.join(dir, 'settings.json')
    await fs.writeFile(
      file,
      JSON.stringify({ autoUpdate: true, steamApiKey: 'LEGACY-SECRET', unknownKey: 1 })
    )
    const s = await SettingsStore.open(dir)
    expect(s.get()).toEqual({ ...DEFAULT_SETTINGS, autoUpdate: true })
    expect(s.get()).not.toHaveProperty('steamApiKey')
    expect(s.get()).not.toHaveProperty('unknownKey')
    const raw = await fs.readFile(file, 'utf8')
    expect(raw).not.toContain('steamApiKey')
    expect(raw).not.toContain('LEGACY-SECRET')
    expect(raw).not.toContain('unknownKey')
  })
})

describe('SettingsStore recovery', () => {
  it('moves an unreadable settings.json aside and starts from defaults', async () => {
    await fs.writeFile(path.join(dir, 'settings.json'), '{not json SECRET-VALUE')
    const s = await SettingsStore.open(dir)
    expect(s.get()).toEqual(DEFAULT_SETTINGS)
    const files = await fs.readdir(dir)
    const aside = files.find((f) => /^settings\.unreadable-\d+\.json$/.test(f))
    expect(aside).toBeDefined()
    expect(files).not.toContain('settings.json')
    await s.update({ scheduleHours: 3 })
    expect((await SettingsStore.open(dir)).get().scheduleHours).toBe(3)
  })
})

describe('readJson', () => {
  it('rejects corrupt JSON without leaking file contents into the error', async () => {
    const file = path.join(dir, 'keys.json')
    await fs.writeFile(file, '{"x":"AAAAA-BBBBB-CCCCC')
    const err = await readJson(file).then(
      () => null,
      (e: unknown) => e as Error
    )
    expect(err).toBeInstanceOf(Error)
    expect(err?.message).toContain('corrupt JSON')
    expect(err?.message).not.toContain('AAAAA')
  })
})

describe('KeyStore rekey', () => {
  const oldRec = (id: string, revealedKey: string | null): KeyRecord => rec(id, revealedKey)
  const libKey = (id: string, machineName: string, revealedKey: string): HumbleKey => ({
    id,
    libraryPath: `/home/library/${id}`,
    machineName,
    name: 'Game',
    keyTypeName: 'Steam',
    isSteam: true,
    revealedKey,
    isGift: false,
    isExpired: false,
    redeemable: true
  })
  const keys = [
    libKey('n-a', 'game_a', 'AAAAA-BBBBB-CCCCC'),
    libKey('n-b', 'game_b', 'DDDDD-EEEEE-FFFFF')
  ]

  it('moves records, keeps a backup of the original file, and reopens with new ids', async () => {
    const s = await KeyStore.open(dir, reverseCodec)
    await s.upsert(oldRec('gk1:0:game_a', 'AAAAA-BBBBB-CCCCC'))
    await s.upsert(oldRec('gk1:1:game_b', 'DDDDD-EEEEE-FFFFF'))
    const original = await fs.readFile(path.join(dir, 'keys.json'))
    await s.rekey(planHistoryMoves(s.all(), keys))
    expect(s.get('n-a')?.revealedKey).toBe('AAAAA-BBBBB-CCCCC')
    expect(s.get('gk1:0:game_a')).toBeUndefined()

    const backup = path.join(dir, 'keys.before-relaunch.json')
    expect(await fs.readFile(backup)).toEqual(original)
    expect(original.toString('utf8')).not.toContain('AAAAA-BBBBB-CCCCC')

    const again = await KeyStore.open(dir, reverseCodec)
    expect([...again.all().keys()].sort()).toEqual(['n-a', 'n-b'])
    expect(again.get('n-a')).toEqual({ ...rec('gk1:0:game_a', 'AAAAA-BBBBB-CCCCC'), id: 'n-a' })
  })

  it('does nothing the second time', async () => {
    const s = await KeyStore.open(dir, reverseCodec)
    await s.upsert(oldRec('gk1:0:game_a', 'AAAAA-BBBBB-CCCCC'))
    await s.rekey(planHistoryMoves(s.all(), keys))
    const backup = await fs.readFile(path.join(dir, 'keys.before-relaunch.json'))
    const file = await fs.readFile(path.join(dir, 'keys.json'))
    await s.rekey(planHistoryMoves(s.all(), keys))
    expect(await fs.readFile(path.join(dir, 'keys.before-relaunch.json'))).toEqual(backup)
    expect(await fs.readFile(path.join(dir, 'keys.json'))).toEqual(file)
    expect(s.all().size).toBe(1)
  })

  it('keeps an upsert queued at the same time as rekey', async () => {
    const s = await KeyStore.open(dir, plaintextCodec)
    await s.upsert(oldRec('gk1:0:game_a', 'AAAAA-BBBBB-CCCCC'))
    await Promise.all([
      s.upsert(rec('fresh', 'ZZZZZ-YYYYY-XXXXX')),
      s.rekey(planHistoryMoves(s.all(), keys))
    ])
    const again = await KeyStore.open(dir, plaintextCodec)
    expect([...again.all().keys()].sort()).toEqual(['fresh', 'n-a'])
  })

  it('leaves memory and keys.json untouched when the backup fails', async () => {
    const s = await KeyStore.open(dir, plaintextCodec)
    await s.upsert(oldRec('gk1:0:game_a', 'AAAAA-BBBBB-CCCCC'))
    const file = await fs.readFile(path.join(dir, 'keys.json'))
    await fs.mkdir(path.join(dir, 'keys.before-relaunch.json.tmp'))
    await expect(s.rekey(planHistoryMoves(s.all(), keys))).rejects.toThrow()
    expect(s.get('gk1:0:game_a')?.revealedKey).toBe('AAAAA-BBBBB-CCCCC')
    expect(s.all().size).toBe(1)
    expect(await fs.readFile(path.join(dir, 'keys.json'))).toEqual(file)
  })

  it('a later rekey with a move still leaves the backup as the original file', async () => {
    const s = await KeyStore.open(dir, reverseCodec)
    await s.upsert(oldRec('gk1:0:game_a', 'AAAAA-BBBBB-CCCCC'))
    const original = await fs.readFile(path.join(dir, 'keys.json'))
    await s.rekey(planHistoryMoves(s.all(), keys))
    await s.upsert(oldRec('gk1:1:game_b', 'DDDDD-EEEEE-FFFFF'))
    await s.rekey(planHistoryMoves(s.all(), keys))
    expect(s.get('n-b')?.revealedKey).toBe('DDDDD-EEEEE-FFFFF')
    expect(await fs.readFile(path.join(dir, 'keys.before-relaunch.json'))).toEqual(original)
  })

  it('deleteAll removes the backup too', async () => {
    const s = await KeyStore.open(dir, plaintextCodec)
    await s.upsert(oldRec('gk1:0:game_a', 'AAAAA-BBBBB-CCCCC'))
    await s.rekey(planHistoryMoves(s.all(), keys))
    await s.deleteAll()
    const files = await fs.readdir(dir)
    expect(files.filter((f) => f.startsWith('keys'))).toEqual([])
  })
})

describe('KeyStore upsert', () => {
  it('a null key text keeps the saved text, also after reopening', async () => {
    const s = await KeyStore.open(dir, plaintextCodec)
    await s.upsert(rec('a', 'AAAAA-BBBBB-CCCCC'))
    await s.upsert({ ...rec('a', null), outcome: 'error', resultCode: -3 })
    expect(s.get('a')).toMatchObject({ revealedKey: 'AAAAA-BBBBB-CCCCC', outcome: 'error' })
    const again = await KeyStore.open(dir, plaintextCodec)
    expect(again.get('a')?.revealedKey).toBe('AAAAA-BBBBB-CCCCC')
  })
})
