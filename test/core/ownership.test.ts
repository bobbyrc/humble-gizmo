import { describe, expect, it } from 'vitest'
import { normalizationDroppedLetters, normalizeTitle } from '../../src/core/titles'
import {
  buildTitleIndex,
  classifyOwnership,
  classifyOwnershipIndexed
} from '../../src/core/ownership'
import type { HumbleKey, OwnedData } from '../../src/shared/types'

function makeKey(name: string): HumbleKey {
  return {
    id: 'k-1',
    libraryPath: '/home/library/x',
    machineName: 'm',
    name,
    keyTypeName: 'steam',
    isSteam: true,
    revealedKey: null,
    isGift: false,
    isExpired: false,
    redeemable: true
  }
}
function ownedOf(...entries: [number, string][]): OwnedData {
  return { names: new Map(entries) }
}

describe('token-less names', () => {
  it('an identical name with no tokens is maybe, never owned', () => {
    expect(classifyOwnership(makeKey('原神'), ownedOf([1, '原神']))).toEqual({
      ownership: 'maybe',
      matchedName: '原神'
    })
  })
  it('compares trimmed, lowercased names', () => {
    expect(classifyOwnership(makeKey(' 原神 '), ownedOf([1, '原神']))).toMatchObject({
      ownership: 'maybe'
    })
  })
  it('a different token-less name is not owned', () => {
    expect(classifyOwnership(makeKey('原神'), ownedOf([1, 'ゲーム']))).toEqual({
      ownership: 'not_owned'
    })
  })
})

describe('normalizeTitle', () => {
  it('strips edition suffixes and stopwords', () => {
    expect(normalizeTitle('Into the Breach: Advanced Edition')).toEqual([
      'into',
      'breach',
      'advanced'
    ])
  })
})

describe('classifyOwnership', () => {
  it('an exact name match is owned', () => {
    expect(classifyOwnership(makeKey('Portal'), ownedOf([400, 'Portal'])).ownership).toBe('owned')
  })
  it('an exact name match on a lossy title is maybe', () => {
    expect(classifyOwnership(makeKey('Straße'), ownedOf([1, 'Straße']))).toEqual({
      ownership: 'maybe',
      matchedName: 'Straße'
    })
  })
  it('treats GOTY edition as exact title match', () => {
    const r = classifyOwnership(
      makeKey('The Witcher 3: Wild Hunt - Game of the Year Edition'),
      ownedOf([1, 'The Witcher 3: Wild Hunt'])
    )
    expect(r.ownership).toBe('owned')
  })
  it('handles trademark signs', () => {
    expect(
      classifyOwnership(makeKey('Hollow Knight™'), ownedOf([1, 'Hollow Knight'])).ownership
    ).toBe('owned')
  })
  it('never marks a subset match owned', () => {
    const r = classifyOwnership(makeKey('Spirit'), ownedOf([1, 'The Spirit Lift']))
    expect(r).toEqual({ ownership: 'maybe', matchedName: 'The Spirit Lift' })
  })
  it('different games are not owned', () => {
    expect(
      classifyOwnership(makeKey('Book of Demons'), ownedOf([1, 'Book of Hours'])).ownership
    ).toBe('not_owned')
  })
  it('sequel numbers are excluded', () => {
    expect(classifyOwnership(makeKey('Portal'), ownedOf([1, 'Portal 2'])).ownership).toBe(
      'not_owned'
    )
    expect(
      classifyOwnership(makeKey('Civilization'), ownedOf([1, 'Civilization VI'])).ownership
    ).toBe('not_owned')
  })
  it('folds diacritics and punctuation', () => {
    expect(
      classifyOwnership(makeKey('Pokémon-like: Café'), ownedOf([1, 'Pokemon like Cafe'])).ownership
    ).toBe('owned')
  })
  it('picks highest jaccard then shorter name among maybes', () => {
    const owned = ownedOf(
      [1, 'Spirit Lift Extra Words'],
      [2, 'Spirit Lift Extra'],
      [3, 'Spirit Lift Plus']
    )
    const r = classifyOwnership(makeKey('Spirit Lift'), owned)
    expect(r).toEqual({ ownership: 'maybe', matchedName: 'Spirit Lift Plus' })
  })
  it('indexed path agrees', () => {
    const owned = ownedOf([1, 'The Spirit Lift'])
    const idx = buildTitleIndex(owned)
    expect(classifyOwnershipIndexed(makeKey('Spirit'), idx)).toEqual(
      classifyOwnership(makeKey('Spirit'), owned)
    )
  })
})

describe('fix round 1', () => {
  it('mixed-script titles never confidently owned', () => {
    expect(classifyOwnership(makeKey('Persona 5 ロイヤル'), ownedOf([1, 'Persona 5']))).toEqual({
      ownership: 'maybe',
      matchedName: 'Persona 5'
    })
    expect(classifyOwnership(makeKey('Børderlands'), ownedOf([1, 'Børderlands'])).ownership).toBe(
      'maybe'
    )
    expect(
      classifyOwnership(makeKey('Pokémon-like: Café'), ownedOf([1, 'Pokemon like Cafe'])).ownership
    ).toBe('owned')
  })
  it('normalizationDroppedLetters', () => {
    expect(normalizationDroppedLetters('Café')).toBe(false)
    expect(normalizationDroppedLetters('ロイヤル')).toBe(true)
    expect(normalizationDroppedLetters('Straße æ ø')).toBe(true)
  })
  it('edition strip is safe', () => {
    expect(normalizeTitle('Special Edition')).toEqual(['special', 'edition'])
    expect(normalizeTitle('Edition')).toEqual(['edition'])
    expect(normalizeTitle('The Witcher 3: Wild Hunt - Game of the Year Edition')).toEqual([
      'witcher',
      '3',
      'wild',
      'hunt'
    ])
  })
})
