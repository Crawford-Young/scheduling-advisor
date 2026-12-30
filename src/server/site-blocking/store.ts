import { and, asc, eq, gt, isNull, lt, sql } from 'drizzle-orm'
import { db } from '@/db'
import { eventSeries, events, siteBlockRules, users } from '@/db/schema'
import { isUniqueViolation } from '@/lib/db-errors'
import { logger } from '@/lib/logger'
import {
  MAX_SITE_RULES,
  mergeRuleTitles,
  storedSiteRule,
  titleKey,
  type SiteRule,
  type SiteRuleChanges,
} from '@/lib/site-blocking'
import { detailsStill } from '@/server/details-still'
import type { TimedEvent } from './windows'

// The only reader and writer of `site_block_rules` (#841,
// docs/agents/site-blocking.md). A plain server-only module: every function
// takes the caller's id, resolved from `auth()` by the settings page and the
// actions, or from the verified token by the endpoint, and binds it in SQL.
// tests/unit/site-blocking-privacy.test.ts holds who may load it.

const RULE_COLUMNS = {
  id: siteBlockRules.id,
  domain: siteBlockRules.domain,
  titles: siteBlockRules.unblockTitles,
}
/** How often one edit is merged again when another save changes the titles first. */
const MAX_SAVE_TRIES = 3
/** Most series titles offered in the settings dialog. */
const MAX_TITLE_CHOICES = 200

/** Says why nothing was written; neither the line nor the answer carries a site or a title. */
function nothingWritten(error: unknown): 'unsaved' {
  logger.error({ error }, 'site rule not written')
  return 'unsaved'
}

/** The caller's rules, by domain. A row that is no rule (`storedSiteRule`) is left out. */
export async function listSiteRules(userId: string): Promise<readonly SiteRule[]> {
  const rows = await db
    .select(RULE_COLUMNS)
    .from(siteBlockRules)
    .where(eq(siteBlockRules.userId, userId))
    .orderBy(asc(siteBlockRules.domain))
  return rows.flatMap((row) => storedSiteRule(row) ?? [])
}

/**
 * Adds a rule, or says why not. One statement carries the cap and the
 * duplicate rule (neon-http has no transactions): INSERT ... SELECT from the
 * caller's own users row while their count is under the cap. Adds in flight
 * together can overshoot the cap by their number; own data only.
 */
export async function insertSiteRule(
  userId: string,
  domain: string,
  titles: readonly string[],
): Promise<SiteRule | 'duplicate' | 'cap' | 'unsaved'> {
  const result = await db.execute(sql`
    insert into ${siteBlockRules} (user_id, domain, unblock_titles)
    select ${users.id}, ${domain}::text, ${JSON.stringify(titles)}::jsonb
    from ${users}
    where ${users.id} = ${userId}
      and (select count(*) from ${siteBlockRules} where ${siteBlockRules.userId} = ${userId})
        < ${MAX_SITE_RULES}
    on conflict (user_id, domain) do nothing
    returning id`)
  const [row] = result.rows as unknown as readonly Pick<SiteRule, 'id'>[]
  if (row) return { id: row.id, domain, titles }
  try {
    const rules = await db
      .select({ domain: siteBlockRules.domain })
      .from(siteBlockRules)
      .where(eq(siteBlockRules.userId, userId))
    if (rules.some((rule) => rule.domain === domain)) return 'duplicate'
    // Neither stands now: the rule in the way was removed after the insert.
    return rules.length < MAX_SITE_RULES ? 'unsaved' : 'cap'
  } catch (error) {
    return nothingWritten(error)
  }
}

/**
 * Makes these changes to one of the caller's rules, or says why not. Titles are
 * merged over those stored and written only while those still stand, else worked
 * out again (neon-http has no transactions), so two saves both count.
 */
export async function changeSiteRule(
  userId: string,
  id: string,
  { site, titles }: SiteRuleChanges,
): Promise<SiteRule | 'duplicate' | 'full' | 'not_found' | 'unsaved'> {
  const owned = and(eq(siteBlockRules.id, id), eq(siteBlockRules.userId, userId))
  for (let tries = 0; tries < MAX_SAVE_TRIES; tries++) {
    let row
    try {
      // Every earlier try's write matched nothing, so a failed read has stored nothing.
      ;[row] = await db.select(RULE_COLUMNS).from(siteBlockRules).where(owned)
    } catch (error) {
      return nothingWritten(error)
    }
    const rule = row && storedSiteRule(row)
    if (!row || !rule) return 'not_found'
    if (site === undefined && titles === undefined) return rule
    const merged = titles && mergeRuleTitles(titles, rule.titles)
    if (merged === null) return 'full'
    try {
      const [saved] = await db
        .update(siteBlockRules)
        .set({ domain: site, unblockTitles: merged, updatedAt: new Date() })
        .where(and(owned, merged && detailsStill(siteBlockRules.unblockTitles, row.titles)))
        .returning(RULE_COLUMNS)
      if (saved) return saved
    } catch (error) {
      if (isUniqueViolation(error)) return 'duplicate'
      throw error
    }
  }
  return nothingWritten(new Error('The titles of a rule kept changing'))
}

/** Removes one of the caller's rules; an id that matches nothing removes nothing. */
export async function deleteSiteRule(userId: string, id: string): Promise<void> {
  await db
    .delete(siteBlockRules)
    .where(and(eq(siteBlockRules.id, id), eq(siteBlockRules.userId, userId)))
}

/**
 * The caller's events that meet [from, to), all-day ones left out: title,
 * start and end, and no other column. Matching the titles is `unblockWindows`'.
 */
export async function listTimedEvents(
  userId: string,
  from: Date,
  to: Date,
): Promise<readonly TimedEvent[]> {
  return db
    .select({ title: events.title, startAt: events.startAt, endAt: events.endAt })
    .from(events)
    .where(
      and(
        eq(events.userId, userId),
        eq(events.allDay, false),
        gt(events.endAt, from),
        lt(events.startAt, to),
      ),
    )
}

/** Titles the settings dialog offers: the caller's own series, each title once. */
export async function listSeriesTitles(userId: string): Promise<readonly string[]> {
  const rows = await db
    .select({ title: eventSeries.title })
    .from(eventSeries)
    .where(and(eq(eventSeries.userId, userId), isNull(eventSeries.mergedIntoId)))
    .orderBy(sql`lower(${eventSeries.title})`, asc(eventSeries.id))
    .limit(MAX_TITLE_CHOICES)
  const byKey = new Map<string, string>()
  for (const { title } of rows) {
    if (!byKey.has(titleKey(title))) byKey.set(titleKey(title), title)
  }
  return [...byKey.values()]
}
