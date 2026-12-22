import { describe, expect, it } from 'vitest'
import { applyHistoryMoves, planHistoryMoves } from '../../src/core/migrateHistory'
import type { HumbleKey, KeyRecord } from '../../src/shared/types'

const rec = (id: string, revealedKey: string | null): [string, KeyRecord] => [
  id,
  {
    id,
    name: 'Game',
    steamAppId: null,
    revealedKey,
    outcome: 'redeemed',
    resultCode: 1,
    runId: 'run-1',
    updatedAt: '2026-11-02T00:00:00.000Z'
  }
]
const recs = (...entries: [string, KeyRecord][]): Map<string, KeyRecord> => new Map(entries)

const key = (id: string, machineName: string | null, revealedKey: string | null): HumbleKey => ({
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

describe('planHistoryMoves', () => {
  it('matches by unique revealed key text', () => {
    const r = recs(rec('gk:0:game_a', 'AAAAA-BBBBB-CCCCC'))
    const moves = planHistoryMoves(r, [key('new-1', 'other', 'AAAAA-BBBBB-CCCCC')])
    expect(moves).toEqual(new Map([['gk:0:game_a', 'new-1']]))
  })

  it('does not match a key text shared by two old records', () => {
    const r = recs(rec('gk:0:game_a', 'AAAAA-BBBBB-CCCCC'), rec('gk:1:game_b', 'AAAAA-BBBBB-CCCCC'))
    const moves = planHistoryMoves(r, [key('new-1', 'other', 'AAAAA-BBBBB-CCCCC')])
    expect(moves.size).toBe(0)
  })

  it('does not match a key text that two library keys share', () => {
    const r = recs(rec('gk:0:game_a', 'AAAAA-BBBBB-CCCCC'))
    const keys = [key('n1', 'x', 'AAAAA-BBBBB-CCCCC'), key('n2', 'y', 'AAAAA-BBBBB-CCCCC')]
    expect(planHistoryMoves(r, keys).size).toBe(0)
  })

  it('matches by unique machine name when the old record has no key text', () => {
    const r = recs(rec('gk:0:game_a', null))
    const moves = planHistoryMoves(r, [key('new-1', 'game_a', 'AAAAA-BBBBB-CCCCC')])
    expect(moves).toEqual(new Map([['gk:0:game_a', 'new-1']]))
  })

  it('does not match by machine name when the key texts differ', () => {
    const r = recs(rec('gk:0:game_a', 'AAAAA-BBBBB-CCCCC'))
    const moves = planHistoryMoves(r, [key('new-1', 'game_a', 'ZZZZZ-YYYYY-XXXXX')])
    expect(moves.size).toBe(0)
  })

  it('does not move a record with key text to an unrevealed copy of the game', () => {
    const r = recs(rec('gk:0:game_a', 'AAAAA-BBBBB-CCCCC'))
    expect(planHistoryMoves(r, [key('new-1', 'game_a', null)]).size).toBe(0)
  })

  it('does not match by machine name when two old records share it', () => {
    const r = recs(rec('gk:0:game_a', null), rec('gk2:0:game_a', null))
    expect(planHistoryMoves(r, [key('new-1', 'game_a', null)]).size).toBe(0)
  })

  it('does not match by machine name when two library keys share it', () => {
    const r = recs(rec('gk:0:game_a', null))
    const keys = [key('n1', 'game_a', null), key('n2', 'game_a', null)]
    expect(planHistoryMoves(r, keys).size).toBe(0)
  })

  it('does not reuse a library key that the key-text step already took', () => {
    const r = recs(rec('gk:0:game_a', 'AAAAA-BBBBB-CCCCC'), rec('gk:1:game_a', null))
    const keys = [key('new-1', 'game_a', 'AAAAA-BBBBB-CCCCC')]
    expect(planHistoryMoves(r, keys)).toEqual(new Map([['gk:0:game_a', 'new-1']]))
  })

  it('drops a move whose new id already has a record', () => {
    const r = recs(rec('gk:0:game_a', 'AAAAA-BBBBB-CCCCC'), rec('new-1', null))
    expect(planHistoryMoves(r, [key('new-1', 'x', 'AAAAA-BBBBB-CCCCC')]).size).toBe(0)
  })

  it('ignores records that already have new ids', () => {
    const r = recs(rec('5f1c2a3e-0000-4000-8000-000000000000', 'AAAAA-BBBBB-CCCCC'))
    expect(planHistoryMoves(r, [key('new-1', 'x', 'AAAAA-BBBBB-CCCCC')]).size).toBe(0)
  })
})

describe('applyHistoryMoves', () => {
  it('moves a record under its new id and keeps every other record', () => {
    const r = recs(rec('gk:0:game_a', 'AAAAA-BBBBB-CCCCC'), rec('gk:1:game_b', null))
    const out = applyHistoryMoves(r, new Map([['gk:0:game_a', 'new-1']]))
    expect([...out.keys()].sort()).toEqual(['gk:1:game_b', 'new-1'])
    expect(out.get('new-1')?.id).toBe('new-1')
    expect(out.get('new-1')?.revealedKey).toBe('AAAAA-BBBBB-CCCCC')
  })

  it('never overwrites an existing record with the new id', () => {
    const r = recs(rec('gk:0:game_a', 'AAAAA-BBBBB-CCCCC'), rec('new-1', 'ZZZZZ-YYYYY-XXXXX'))
    const out = applyHistoryMoves(r, new Map([['gk:0:game_a', 'new-1']]))
    expect(out.size).toBe(2)
    expect(out.get('gk:0:game_a')?.revealedKey).toBe('AAAAA-BBBBB-CCCCC')
    expect(out.get('new-1')?.revealedKey).toBe('ZZZZZ-YYYYY-XXXXX')
  })

  it('skips a move whose old record is missing', () => {
    const r = recs(rec('gk:1:game_b', null))
    const out = applyHistoryMoves(r, new Map([['gk:0:game_a', 'new-1']]))
    expect([...out.keys()]).toEqual(['gk:1:game_b'])
  })

  it('loses no record and no key text', () => {
    const r = recs(rec('gk:0:game_a', 'AAAAA-BBBBB-CCCCC'), rec('gk:1:game_b', 'DDDDD-EEEEE-FFFFF'))
    const keys = [
      key('n1', 'game_a', 'AAAAA-BBBBB-CCCCC'),
      key('n2', 'game_b', 'DDDDD-EEEEE-FFFFF')
    ]
    const out = applyHistoryMoves(r, planHistoryMoves(r, keys))
    expect(out.size).toBe(r.size)
    expect([...out.values()].map((x) => x.revealedKey).sort()).toEqual([
      'AAAAA-BBBBB-CCCCC',
      'DDDDD-EEEEE-FFFFF'
    ])
  })
})
