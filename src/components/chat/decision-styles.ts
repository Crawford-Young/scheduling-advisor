import { HIT_AREA_CLASS } from '@/lib/hit-area'

// The ✓ / ✗ pair and the outcome badges shared by Cy's proposal cards. Token
// tones only: the -text shades clear 3:1 (icons) and 4.5:1 (badge text) on
// their /10 tints in both themes, where the raw green/red palette did not.

/** 44px circles below md and on touch; 32px with a 40px hit area elsewhere. The pair sits `gap-2` apart. */
const DECISION_CIRCLE = `h-8 w-8 max-md:size-11 pointer-coarse:size-11 rounded-full ${HIT_AREA_CLASS}`

export const CONFIRM_BUTTON_CLASS = `${DECISION_CIRCLE} bg-success/10 text-success-text hover:bg-success/20 hover:text-success-text`

export const DENY_BUTTON_CLASS = `${DECISION_CIRCLE} bg-destructive/10 text-destructive-text hover:bg-destructive/20 hover:text-destructive-text`

export const ACCEPTED_BADGE_CLASS =
  'shrink-0 rounded-full border-transparent bg-accent-subtle text-accent-subtle-foreground'

export const DECLINED_BADGE_CLASS =
  'shrink-0 rounded-full border-destructive/30 bg-destructive/10 text-destructive-text'
