/**
 * A 44px hit area for a smaller control without a bigger box: an invisible,
 * absolutely positioned 44px `::after`, centred on the control, takes the
 * pointer for it, so the layout is unchanged. Centred rather than inset because
 * an inset is measured from the padding box, which a border shrinks. Neighbours
 * need (44px - their size) between them, or their areas overlap: 12px for 32px
 * controls, 8px for 36px, half that beside one already 44px.
 */
export const HIT_AREA_CLASS =
  "relative after:absolute after:top-1/2 after:left-1/2 after:size-11 after:-translate-x-1/2 after:-translate-y-1/2 after:content-['']"
