/**
 * The Cy fab's and the top bar's sizes, in rem, defined once. `globals.css`
 * declares the same rem values as custom properties (`--topbar-height`,
 * `--fab-size`, `--fab-inset`, `--fab-gap`) and builds `--fab-clearance` from
 * them; `fab-layout.test.ts` pins that they agree, and that the classes which
 * mirror them (the (app) header's `h-12`, the shell's `md:pb-24`) do too.
 * The fab hook works in pixels, so it converts these with `remToPx`.
 */
export const TOPBAR_HEIGHT_REM = 3
export const FAB_SIZE_REM = 3.5
/** The fab's inset from the viewport's open edges. */
export const FAB_INSET_REM = 1.5
/** The gap kept between the fab and the content it would otherwise cover. */
export const FAB_GAP_REM = 1

/** What the fab, its inset and a gap reserve above the bottom edge, plus the home-indicator inset. */
export const FAB_CLEARANCE_VAR = '--fab-clearance'
/**
 * Set on `<html>` by the fab hook while the fab rests top right: the viewport
 * distance from the top down to just below the fab. Unset otherwise.
 */
export const FAB_TOP_CLEARANCE_VAR = '--fab-top-clearance'

const ROOT_FONT_SIZE_PX = 16

export function remToPx(rem: number): number {
  return rem * ROOT_FONT_SIZE_PX
}
