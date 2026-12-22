import { z } from 'zod'
import { ServiceChangedError } from '../../shared/errors'
import type { HumbleKey } from '../../shared/types'
import { componentProps, parseFlight } from './flight'

export type LibraryRow = { id: string; keys: HumbleKey[]; groupPath: string | null }
export type ListPage = {
  rows: LibraryRow[]
  page: number
  totalPages: number
  totalDocs: number
  requestId: string
}
export type PageKey = {
  integration: string | null
  keyText: string | null
  redeemable: boolean
  gifted: boolean
  pick: boolean
}

const keySchema = z
  .object({
    id: z.uuid(),
    title: z.string().nullish(),
    type: z.string().nullish(),
    keyIntegrationId: z.string().nullish(),
    giftStatus: z.string().nullish(),
    expired: z.boolean().nullish(),
    redeemable: z.boolean().nullish(),
    redeemedAt: z.unknown().optional(),
    redemptionData: z.object({ keyFormatted: z.string().nullish() }).passthrough().nullish()
  })
  .passthrough()
type ApiKey = z.infer<typeof keySchema>

const itemSchema = z
  .object({
    id: z.uuid(),
    title: z.string().min(1),
    subTitle: z.string().nullish(),
    itemType: z.enum(['content-entitlement', 'entitlement-group']),
    contentId: z.string().nullish(),
    productEntitlementId: z.uuid().nullish(),
    entitlements: z.object({ keys: z.array(keySchema) }).passthrough()
  })
  .passthrough()

const listSchema = z
  .object({
    success: z.literal(true),
    requestId: z.string(),
    pagination: z
      .object({
        page: z.number().int().nonnegative(),
        totalPages: z.number().int().nonnegative(),
        totalDocs: z.number().int().nonnegative()
      })
      .passthrough(),
    results: z.array(itemSchema)
  })
  .passthrough()

const groupSchema = z
  .object({
    maxRedemptions: z.number().nullish(),
    options: z.array(
      z
        .object({
          entitlementId: z.string(),
          eligible: z.boolean().nullish(),
          outOfStock: z.boolean().nullish()
        })
        .passthrough()
    )
  })
  .passthrough()

const pageSchema = z
  .object({
    title: z.string(),
    subTitle: z.string().nullish(),
    entitlements: z
      .object({
        keys: z.array(keySchema),
        redemptionGroups: z.array(groupSchema).nullish()
      })
      .passthrough()
  })
  .passthrough()
type Page = z.infer<typeof pageSchema>

const KEY_TYPE_NAMES = new Map([
  ['steam', 'Steam'],
  ['gog', 'GOG'],
  ['epic', 'Epic Games'],
  ['uplay', 'Ubisoft Connect'],
  ['origin', 'EA App'],
  ['origin_key', 'EA App'],
  ['nintendo', 'Nintendo'],
  ['nintendo_direct', 'Nintendo'],
  ['blizzard', 'Battle.net']
])

const isRevealed = (k: ApiKey): boolean =>
  Boolean(k.redemptionData?.keyFormatted) || Boolean(k.redeemedAt)

function toKey(
  k: ApiKey,
  where: { libraryPath: string; machineName: string | null; title: string; bundle: string }
): HumbleKey {
  const integration = (k.keyIntegrationId ?? k.type ?? '').replace(/_keyless$/, '')
  const bundle = where.bundle.trim()
  return {
    id: k.id,
    libraryPath: where.libraryPath,
    machineName: where.machineName,
    name: (k.title ?? where.title).trim(),
    keyTypeName: KEY_TYPE_NAMES.get(integration) ?? 'Other',
    isSteam: k.keyIntegrationId === 'steam' || k.type === 'steam',
    revealedKey: k.redemptionData?.keyFormatted || null,
    isGift: k.giftStatus === 'gifted',
    isExpired: k.expired === true,
    redeemable: k.redeemable === true,
    ...(bundle ? { bundle } : {})
  }
}

/** Parses the library listing. Anything that does not fit throws ServiceChangedError. */
export function parseListPage(result: unknown): ListPage {
  const parsed = listSchema.safeParse(result)
  if (!parsed.success) throw new ServiceChangedError('humble', 'library list')
  const { requestId, pagination, results } = parsed.data
  const rows: LibraryRow[] = results.map((item) => {
    if (item.itemType === 'entitlement-group') {
      return { id: item.id, keys: [], groupPath: `/home/library/group/${item.id}` }
    }
    const apiKeys = item.entitlements.keys
    if (apiKeys.length === 0) return { id: item.id, keys: [], groupPath: null }
    if (!item.productEntitlementId) throw new ServiceChangedError('humble', 'library list')
    const where = {
      libraryPath: `/home/library/${item.productEntitlementId}`,
      machineName: item.contentId ?? null,
      title: item.title,
      bundle: item.subTitle ?? ''
    }
    return { id: item.id, keys: apiKeys.map((k) => toKey(k, where)), groupPath: null }
  })
  return {
    rows,
    page: pagination.page,
    totalPages: pagination.totalPages,
    totalDocs: pagination.totalDocs,
    requestId
  }
}

// The page's own item, if the page carries one: the `userLibraryItem` prop of some component.
function userLibraryItem(text: string): { value: unknown } | null {
  const found = componentProps(parseFlight(text)).find((c) => 'userLibraryItem' in c.props)
  return found ? { value: found.props.userLibraryItem } : null
}

/**
 * Keys on a group page, revealed ones only: an unrevealed one is a pick the user has not made, and
 * revealing it would spend it. `unpicked` says whether the page still offers a pick.
 */
export function parseGroupPage(
  text: string,
  path: string
): { keys: HumbleKey[]; unpicked: boolean } | null {
  const item = userLibraryItem(text)
  if (!item) return null
  const parsed = pageSchema.safeParse(item.value)
  if (!parsed.success) throw new ServiceChangedError('humble', 'group page')
  const page: Page = parsed.data
  const { keys } = page.entitlements
  const redemptionGroups = page.entitlements.redemptionGroups ?? []
  const where = { libraryPath: path, machineName: null, title: page.title, bundle: page.title }
  const optionIds = new Set(redemptionGroups.flatMap((g) => g.options.map((o) => o.entitlementId)))
  const byId = new Map(keys.map((k) => [k.id, k]))

  const groupPicks = redemptionGroups.some((g) => {
    const used = g.options.filter((o) => {
      const k = byId.get(o.entitlementId)
      return k !== undefined && isRevealed(k)
    }).length
    const open = g.options.some((o) => {
      const k = byId.get(o.entitlementId)
      return (k === undefined || !isRevealed(k)) && o.eligible === true && o.outOfStock !== true
    })
    return (g.maxRedemptions ?? 1) - used > 0 && open
  })
  const loose = keys.some(
    (k) => !isRevealed(k) && k.giftStatus !== 'gifted' && k.expired !== true && !optionIds.has(k.id)
  )
  return {
    keys: keys.map((k) => toKey(k, where)).filter((k) => k.revealedKey !== null),
    unpicked: groupPicks || loose
  }
}

/** What the item page says about one key, or null when the page does not show it. */
export function findPageKey(text: string, id: string): PageKey | null {
  const item = userLibraryItem(text)
  if (!item) return null
  const parsed = pageSchema.safeParse(item.value)
  if (!parsed.success) return null
  const { keys } = parsed.data.entitlements
  const redemptionGroups = parsed.data.entitlements.redemptionGroups ?? []
  const key = keys.find((k) => k.id === id)
  if (!key) return null
  return {
    integration: key.keyIntegrationId || null,
    keyText: key.redemptionData?.keyFormatted || null,
    redeemable: key.redeemable === true,
    gifted: key.giftStatus === 'gifted',
    pick: redemptionGroups.some(
      (g) =>
        g.options.some((o) => o.entitlementId === id) && g.options.length > (g.maxRedemptions ?? 1)
    )
  }
}
