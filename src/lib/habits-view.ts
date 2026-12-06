// URL state of the Habits page's one view switch (pure, client-safe): the page
// lists habits only unless `?all=1` asks for every event too. In the URL, not
// a preference, so the default stays habits-only on every visit and the server
// reads the other events only when they are shown.

export const SHOW_ALL_EVENTS_PARAM = 'all'
const ON_VALUE = '1'

/** True only for `?all=1`; a repeated param, or any other value, is the default. */
export function isShowAllEvents(value: string | readonly string[] | undefined): boolean {
  return value === ON_VALUE
}

/** Where the switch navigates: `<pathname>?all=1` when on, the bare path when off. */
export function showAllEventsHref(pathname: string, on: boolean): string {
  return on ? `${pathname}?${SHOW_ALL_EVENTS_PARAM}=${ON_VALUE}` : pathname
}
