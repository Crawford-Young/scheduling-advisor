// Plain module — deliberately NO 'use server' directive: it takes a
// caller-supplied `userId`, so it must never be a client-callable endpoint.
// Its callers, the `createSeries` action and the confirms behind Cy's cards
// (chat-action-writes.ts, api-v1/chat-confirm.ts), get the id from `auth()` or
// from the app's token.
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import { createSeriesSchema } from '@/lib/schemas/series'
import { getSharingDefaults, resolveSharing } from '@/server/sharing-defaults'

/**
 * Whether a create's blocks follow the account's setting: it says so with
 * `detailsFollowSetting`, or it is a habit that says nothing about it and names
 * no level. Every form names one.
 */
function followsSetting(input: unknown): boolean {
  if (typeof input !== 'object' || input === null) return false
  const { detailsFollowSetting, tracked, visibility } = input as Readonly<Record<string, unknown>>
  if (detailsFollowSetting !== undefined) return detailsFollowSetting === true
  return tracked === true && visibility === undefined
}

/** The blocks with `shared` kept only while the setting is on; it never turns one on. */
function blocksUnder(shareDetails: boolean, blocks: readonly DetailBlock[]): DetailBlock[] {
  return blocks.map((block) => ({ ...block, shared: block.shared && shareDetails }))
}

/**
 * The blocks a card adds to an event, with the account's sharing setting filled
 * in as it is now. Reads the setting only when a block was sent shared.
 */
export async function blocksWithSettingNow(
  userId: string,
  blocks: readonly DetailBlock[],
): Promise<readonly DetailBlock[]> {
  if (!blocks.some(({ shared }) => shared)) return blocks
  return blocksUnder((await getSharingDefaults(userId)).shareDetails, blocks)
}

/**
 * A `createSeries` input with the account's sharing setting filled in as it is
 * now. When it follows the setting (`followsSetting`) a block is stored shared
 * only while the stored setting is on; it never turns one on. Every part comes
 * from one read. Otherwise the blocks are explicit choices, and the input goes
 * on as it came, as does one the core will refuse.
 */
export async function withSettingNow(userId: string, input: unknown): Promise<unknown> {
  if (!followsSetting(input)) return input
  const parsed = createSeriesSchema.safeParse(input)
  if (!parsed.success) return input

  const { data } = parsed
  const defaults = await getSharingDefaults(userId)
  return {
    // A Duplicate's source is no part of the schema; the cap after this reads it.
    ...(input as object),
    ...data,
    ...resolveSharing(data, defaults),
    ...(data.details && { details: blocksUnder(defaults.shareDetails, data.details) }),
    ...(data.dayVariants && {
      dayVariants: data.dayVariants.map((variant) =>
        variant.details
          ? { ...variant, details: blocksUnder(defaults.shareDetails, variant.details) }
          : variant,
      ),
    }),
  }
}
