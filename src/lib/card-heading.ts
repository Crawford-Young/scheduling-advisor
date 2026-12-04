/**
 * The library's `CardTitle` look, for a card title that is not an h3.
 * `CardTitle` always renders an h3 and takes no tag prop, so a card that heads
 * a page section under the page's h1 renders its own h2 with these classes —
 * same appearance, no skipped heading level (axe `heading-order`, #104).
 */
export const CARD_TITLE_CLASS = 'leading-none font-semibold tracking-tight'
