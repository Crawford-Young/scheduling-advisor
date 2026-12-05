/**
 * A 40px hit area for a smaller control without a bigger box: an invisible,
 * absolutely positioned 40px `::after`, centred on the control, takes the
 * pointer for it, so the layout is unchanged. Centred rather than inset because
 * an inset is measured from the padding box, which a border shrinks. Neighbours
 * need (40px - their size) between them, or their areas overlap: 8px for 32px.
 */
export const HIT_AREA_CLASS =
  "relative after:absolute after:top-1/2 after:left-1/2 after:size-10 after:-translate-x-1/2 after:-translate-y-1/2 after:content-['']"
