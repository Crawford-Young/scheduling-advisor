/**
 * A slot on the wall clock as typed (#616): its start in minutes after local
 * midnight and its length in minutes. The one definition (#631) the event
 * dialog emits, `wallClockSlotSchema` reads and `typedSlotMove` takes; a type
 * only, so any module, client or server, may import it.
 */
export interface WallClockSlot {
  readonly startMinutes: number
  readonly durationMin: number
}
