// The colour names an event may store, as the web app's picker offers them. A
// pure module: `@/lib/ui`, where the picker's own list lives, is a client
// module, so the server cannot read it there. event-colors.test.ts holds the
// two together. The picker's 'default' is stored as null.
export const STORED_EVENT_COLORS = [
  'blue',
  'violet',
  'indigo',
  'teal',
  'cyan',
  'sky',
  'green',
  'lime',
  'amber',
  'orange',
  'red',
  'rose',
  'pink',
  'fuchsia',
] as const
