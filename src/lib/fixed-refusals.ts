// The refusals of a write that would change a fixed series or event (#888). A
// plain module with no imports: server core answers these sentences and
// re-exports them, and the client toasts them as they are, so both share one
// string and a client never value-imports server core to compare against it.

/** A fixed series' rule or weekday time changed without the person's confirmation. */
export const SERIES_FIXED = 'This series is fixed'
/** A fixed event changed without the person's confirmation. */
export const FIXED_EVENT_ERROR = 'This event is fixed'
