import type { users } from '@/db/schema'

/** A user's plan as stored: null when they never paid or their plan lapsed. */
export type UserPlan = (typeof users.$inferSelect)['plan']

/**
 * The paid-plan gate seam (cybond-specs#37): whether a plan lets the hosted
 * MCP connector work. Any plan counts, `comped` included. The consent page,
 * the token endpoint (both through `mayConnect`, since the phone app needs no
 * plan) and the `/api/mcp` verifier all ask this, each with the plan read in
 * the same query as its token or grant; a lapsed plan never revokes a grant,
 * it only pauses it. Gating by tier changes only this.
 */
export function isActivePlan(plan: UserPlan): boolean {
  return plan !== null
}
