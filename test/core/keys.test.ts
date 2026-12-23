import { describe, expect, it } from 'vitest'
import { isValidSteamKeyFormat, steamKeys } from '../../src/core/keys'
import type { HumbleKey } from '../../src/shared/types'

function key(id: string, isSteam: boolean): HumbleKey {
  return {
    id,
    libraryPath: '/home/library/x',
    machineName: 'm',
    name: 'Game',
    keyTypeName: isSteam ? 'Steam' : 'Ebook',
    isSteam,
    revealedKey: null,
    isGift: false,
    isExpired: false,
    redeemable: true
  }
}

describe('steamKeys', () => {
  it('returns only keys flagged isSteam', () => {
    const result = steamKeys([key('k-1', true), key('k-2', false), key('k-3', true)])
    expect(result.map((k) => k.id)).toEqual(['k-1', 'k-3'])
  })
})

describe('isValidSteamKeyFormat', () => {
  it('accepts the 5-5-5 format and rejects others', () => {
    expect(isValidSteamKeyFormat('AAAAA-BBBBB-CCCCC')).toBe(true)
    expect(isValidSteamKeyFormat('AAAA-BBBBB-CCCCC')).toBe(false)
    expect(isValidSteamKeyFormat(null)).toBe(false)
  })
})
