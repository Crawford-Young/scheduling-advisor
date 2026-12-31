'use server'
import { revalidatePath } from 'next/cache'
import type { z } from 'zod'
import { auth } from '@/auth'
import { logger } from '@/lib/logger'
import { checkRateLimit } from '@/lib/rate-limit-guard'
import { NOTHING_SAVED } from '@/lib/refusals'
import {
  SITE_CAP_ERROR,
  SITE_DUPLICATE_ERROR,
  SITE_RULE_FULL_ERROR,
  addSiteRuleSchema,
  removeSiteRuleSchema,
  siteRuleChangesSchema,
  type RemoveSiteRuleResult,
  type SaveSiteRuleResult,
  type SiteRuleFailure,
} from '@/lib/site-blocking'
import { changeSiteRule, deleteSiteRule, insertSiteRule } from '@/server/site-blocking/store'

// THREAT MODEL: every export here is a client-callable POST endpoint. Identity
// comes ONLY from auth() inside each function; the client supplies a site and
// titles, or a rule's id, each parsed by a strict schema, so an extra key such
// as a user id is refused. The store binds the session user in every
// statement: another person's rule id changes and removes nothing. No export
// takes a userId. The list is OWNER-ONLY (tests/unit/site-blocking-privacy.test.ts),
// and no log line carries a site or a title.

interface SignedIn {
  readonly userId: string
}

const UNAUTHORIZED: SiteRuleFailure = { error: 'Unauthorized', code: 'unauthorized' }
const RATE_LIMITED: SiteRuleFailure = { error: 'Too many requests', code: 'rate_limited' }
const DUPLICATE: SiteRuleFailure = { error: SITE_DUPLICATE_ERROR, code: 'duplicate' }
const CAP: SiteRuleFailure = { error: SITE_CAP_ERROR, code: 'cap' }
const FULL: SiteRuleFailure = { error: SITE_RULE_FULL_ERROR, code: 'invalid' }
const NOT_FOUND: SiteRuleFailure = {
  error: 'This site is no longer on your list',
  code: 'not_found',
}
const UNSAVED: SiteRuleFailure = { error: NOTHING_SAVED, code: 'unsaved' }
const SAVE_FAILED: SiteRuleFailure = { error: 'Failed to save the site', code: 'failed' }
const REMOVE_FAILED: SiteRuleFailure = { error: 'Failed to remove the site', code: 'failed' }
const SETTINGS_PATH = '/settings'

/** The session user's id when signed in and under the limit, else the refusal. */
async function signedInUser(): Promise<SignedIn | SiteRuleFailure> {
  try {
    const session = await auth()
    if (!session?.user?.id) return UNAUTHORIZED
    // Fails open: saving your own list costs no AI and no money.
    if ((await checkRateLimit(session.user.id)) === 'limited') return RATE_LIMITED
    return { userId: session.user.id }
  } catch (error) {
    logger.error({ error }, 'site blocking sign-in check failed')
    return UNSAVED
  }
}

function invalid(error: z.ZodError): SiteRuleFailure {
  return { error: error.issues.map((issue) => issue.message).join('; '), code: 'invalid' }
}

/** Blocks a site for the caller, open during events with one of the titles. */
export async function addSiteRule(input: unknown): Promise<SaveSiteRuleResult> {
  const caller = await signedInUser()
  if ('error' in caller) return caller
  const parsed = addSiteRuleSchema.safeParse(input)
  if (!parsed.success) return invalid(parsed.error)
  try {
    const saved = await insertSiteRule(caller.userId, parsed.data.site, parsed.data.titles)
    if (saved === 'duplicate') return DUPLICATE
    if (saved === 'cap') return CAP
    if (saved === 'unsaved') return UNSAVED
    revalidatePath(SETTINGS_PATH)
    return { data: saved }
  } catch (error) {
    logger.error({ error }, 'addSiteRule failed')
    return SAVE_FAILED
  }
}

/**
 * Saves what the caller changed in one of their rules: the site, titles added,
 * titles taken off. Answers the rule as stored. A new meaning of the input takes
 * a new exported name, so a page loaded before it is told to reload.
 */
export async function saveSiteRuleChanges(input: unknown): Promise<SaveSiteRuleResult> {
  const caller = await signedInUser()
  if ('error' in caller) return caller
  const parsed = siteRuleChangesSchema.safeParse(input)
  if (!parsed.success) return invalid(parsed.error)
  const { id, ...changes } = parsed.data
  try {
    const saved = await changeSiteRule(caller.userId, id, changes)
    if (saved === 'duplicate') return DUPLICATE
    if (saved === 'full') return FULL
    if (saved === 'not_found') return NOT_FOUND
    if (saved === 'unsaved') return UNSAVED
    revalidatePath(SETTINGS_PATH)
    return { data: saved }
  } catch (error) {
    logger.error({ error }, 'saveSiteRuleChanges failed')
    return SAVE_FAILED
  }
}

/** Removes one of the caller's rules. An id that matches nothing is a quiet success. */
export async function removeSiteRule(input: unknown): Promise<RemoveSiteRuleResult> {
  const caller = await signedInUser()
  if ('error' in caller) return caller
  const parsed = removeSiteRuleSchema.safeParse(input)
  if (!parsed.success) return invalid(parsed.error)
  const { id } = parsed.data
  try {
    await deleteSiteRule(caller.userId, id)
  } catch (error) {
    logger.error({ error }, 'removeSiteRule failed')
    return REMOVE_FAILED
  }
  revalidatePath(SETTINGS_PATH)
  return { data: { id } }
}
