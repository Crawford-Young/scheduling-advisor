/**
 * The `(app)` shell's bottom padding and the classes that cancel it, defined
 * once. Tailwind needs whole class names in source, so these are literal
 * strings; `shell-padding.test.ts` pins that they agree.
 */

/** The shell's bottom padding from md: the Cy fab's clearance. */
export const SHELL_BOTTOM_PADDING_CLASS = 'md:pb-24'

/** A full-bleed sticky bar cancels the shell's `p-4 sm:p-6 md:pb-24` below it. */
export const STICKY_BAR_BLEED_CLASS = '-mb-4 sm:-mb-6 md:-mb-24'

/** The fab clearance a page puts above its sticky bar, mirroring the shell padding. */
export const STICKY_BAR_FAB_CLEARANCE_CLASS = 'md:mt-24'
