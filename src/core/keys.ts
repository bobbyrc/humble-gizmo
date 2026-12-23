import type { HumbleKey } from '../shared/types'

const STEAM_KEY_FORMAT = /^[A-Z0-9]{5}-[A-Z0-9]{5}-[A-Z0-9]{5}$/i

export function steamKeys(keys: HumbleKey[]): HumbleKey[] {
  return keys.filter((k) => k.isSteam)
}

export function isValidSteamKeyFormat(s: string | null): boolean {
  return s !== null && STEAM_KEY_FORMAT.test(s)
}
