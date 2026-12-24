/**
 * A hit area for a smaller control without a bigger box: an invisible,
 * absolutely positioned `::after`, centred on the control, takes the pointer
 * for it, so the layout is unchanged. Centred rather than inset because an
 * inset is measured from the padding box, which a border shrinks. Neighbours
 * need (area - their size) between them, or their areas overlap.
 */

/** 40px: neighbouring 32px controls need 8px between them. */
export const HIT_AREA_CLASS =
  "relative after:absolute after:top-1/2 after:left-1/2 after:size-10 after:-translate-x-1/2 after:-translate-y-1/2 after:content-['']"

/**
 * 44px: neighbours need 12px between 32px controls, 8px between 36px ones, half
 * that beside one already 44px.
 */
export const HIT_AREA_44_CLASS =
  "relative after:absolute after:top-1/2 after:left-1/2 after:size-11 after:-translate-x-1/2 after:-translate-y-1/2 after:content-['']"
