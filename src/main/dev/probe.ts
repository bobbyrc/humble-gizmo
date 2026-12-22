import { app } from 'electron'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ServiceChangedError } from '../../shared/errors'
import { createHumbleHttpClient } from '../net/transportConfig'
import { SessionHttpClient } from '../net/sessionHttpClient'
import { HumbleApi } from '../humble/humbleApi'
import { createOwnedNamesSource } from '../steam/ownedNames'
import { SteamApi } from '../steam/steamApi'
import { checkSignedIn, openSignInWindow, refreshSession } from '../windows/signIn'

/**
 * Health check (npm run probe): did Humble or Steam change something the app relies on?
 * It runs the app's own library and owned-names code and never reveals or redeems a key.
 * GIZMO_PROBE=humble checks Humble only and never opens a Steam window.
 * The report holds counts and error names only: no keys, ids, game names or error messages.
 */
type Report = Record<string, unknown>

async function ensureSignedIn(service: 'humble' | 'steam'): Promise<boolean> {
  if (await checkSignedIn(service)) return true
  await openSignInWindow(service)
  return checkSignedIn(service)
}

function failure(e: unknown): Report {
  if (e instanceof ServiceChangedError) {
    return { error: e.name, service: e.service, detail: e.detail }
  }
  return { error: e instanceof Error ? e.name : 'unknown' }
}

async function probeHumble(report: Report): Promise<void> {
  const started = Date.now()
  try {
    const library = await new HumbleApi(createHumbleHttpClient()).loadLibrary()
    const { keys } = library
    const revealed = keys.filter((k) => k.revealedKey !== null).length
    report.humble = {
      keys: keys.length,
      steamKeys: keys.filter((k) => k.isSteam).length,
      revealed,
      unrevealed: keys.length - revealed,
      machineNames: keys.filter((k) => k.machineName !== null).length,
      unpickedMonths: library.unpickedMonths,
      failedOrders: library.failedOrders,
      seconds: Math.round((Date.now() - started) / 1000)
    }
  } catch (e) {
    report.humble = failure(e)
  }
}

async function probeSteam(report: Report): Promise<void> {
  const started = Date.now()
  try {
    const http = new SessionHttpClient('persist:steam')
    const steam = new SteamApi(http, createOwnedNamesSource(http), () => refreshSession('steam'))
    const owned = await steam.getOwned()
    report.steam = {
      names: owned.names.size,
      seconds: Math.round((Date.now() - started) / 1000)
    }
  } catch (e) {
    report.steam = failure(e)
  }
}

export async function runProbe(): Promise<void> {
  const humbleOnly = process.env.GIZMO_PROBE === 'humble'
  const report: Report = {}
  try {
    const humbleOk = await ensureSignedIn('humble')
    const steamOk = humbleOnly ? null : await ensureSignedIn('steam')
    report.signedIn = { humble: humbleOk, steam: steamOk }
    if (humbleOk) await probeHumble(report)
    if (steamOk) await probeSteam(report)
  } catch (e) {
    report.fatal = failure(e)
  } finally {
    const path = join(process.cwd(), 'probe-report.json')
    writeFileSync(path, JSON.stringify(report, null, 2) + '\n')
    console.log(`Probe report written to ${path}`)
    app.quit()
  }
}
