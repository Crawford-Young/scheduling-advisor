import { describe, expectTypeOf, it } from 'vitest'
import type { z } from 'zod'
import type { EventFormValues } from '@/components/forms/event-form-dialog'
import type { UpdateSeriesOccurrences } from '@/lib/schemas/event-bulk'
import type { wallClockSlotSchema } from '@/lib/schemas/series'
import type { typedSlotMove } from '@/lib/wall-clock-shift'
import type { WallClockSlot } from '@/lib/wall-clock-slot'

// Checked by `tsc`: the slot the dialog emits, the schema reads and the move
// takes is one type (#631), so a field added to one cannot drift from the rest.
describe('WallClockSlot (#631)', () => {
  it('is the slot the schema reads and the dialog and "All in series" send', () => {
    expectTypeOf<z.infer<typeof wallClockSlotSchema>>().toEqualTypeOf<WallClockSlot>()
    expectTypeOf<z.input<typeof wallClockSlotSchema>>().toEqualTypeOf<WallClockSlot>()
    expectTypeOf<
      NonNullable<UpdateSeriesOccurrences['wallClockSlot']>
    >().toEqualTypeOf<WallClockSlot>()
    expectTypeOf<NonNullable<EventFormValues['wallClockSlot']>>().toEqualTypeOf<WallClockSlot>()
  })

  it('is the slot a typed move reads', () => {
    expectTypeOf<Parameters<typeof typedSlotMove>[4]>().toEqualTypeOf<WallClockSlot>()
  })
})
