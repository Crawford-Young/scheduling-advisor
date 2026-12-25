import { HIT_AREA_44_CLASS } from '@/lib/hit-area'

// The ✓ / ✗ pair and the outcome badges shared by Cy's proposal cards. Token
// tones only: the -text shades clear 3:1 (icons) and 4.5:1 (badge text) on
// their /10 tints in both themes, where the raw green/red palette did not.

/** 32px circles with a 44px hit area; the pair sits `gap-3` apart. */
const DECISION_CIRCLE = `h-8 w-8 rounded-full ${HIT_AREA_44_CLASS}`

export const CONFIRM_BUTTON_CLASS = `${DECISION_CIRCLE} bg-success/10 text-success-text hover:bg-success/20 hover:text-success-text`

export const DENY_BUTTON_CLASS = `${DECISION_CIRCLE} bg-destructive/10 text-destructive-text hover:bg-destructive/20 hover:text-destructive-text`

export const ACCEPTED_BADGE_CLASS =
  'shrink-0 rounded-full border-transparent bg-accent-subtle text-accent-subtle-foreground'

export const DECLINED_BADGE_CLASS =
  'shrink-0 rounded-full border-destructive/30 bg-destructive/10 text-destructive-text'
