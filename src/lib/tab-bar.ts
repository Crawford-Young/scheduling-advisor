/**
 * The phone tab bar's height, one rem value defined once in `globals.css`
 * (`:root`), so it grows with the reader's font size. Everything on a phone
 * that clears the bar reads `--tab-bar-clearance` (the height plus the
 * home-indicator inset): the bar itself, the `(app)` shell's bottom inset,
 * toasts and the Cy panel. Tailwind classes name it literally, e.g.
 * `max-md:bottom-(--tab-bar-clearance)`; never repeat the height.
 */
/** The height in rem; `globals.css` declares the same value (pinned by `tab-bar.test.ts`). */
export const TAB_BAR_HEIGHT_REM = 4
export const TAB_BAR_HEIGHT_VAR = '--tab-bar-height'
export const TAB_BAR_CLEARANCE_VAR = '--tab-bar-clearance'

/** Phone toasts float above the bar and its inset, with a 0.5rem gap. */
export const TOAST_MOBILE_BOTTOM = `calc(var(${TAB_BAR_CLEARANCE_VAR}) + 0.5rem)`

/**
 * Set on `<html>` by the session reminder card while it shows: the distance from
 * the viewport's bottom up to the card's top. Unset otherwise.
 */
export const REMINDER_DOCK_TOP_VAR = '--reminder-dock-top'

/**
 * Toasts past Sonner's 600px phone switch: its own 24px inset, or a 0.5rem gap
 * above the reminder card while one shows. From 601px up to 48rem `globals.css`
 * applies the same lift to the phone offset.
 */
export const TOAST_DESKTOP_BOTTOM = `max(24px, calc(var(${REMINDER_DOCK_TOP_VAR}, 0px) + 0.5rem))`
