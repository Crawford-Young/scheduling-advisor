// The browser's Back closes an open panel instead of leaving the page (#799).
//
// While any panel is open the page holds two extra history entries for the same
// URL, the guards, shared by every open panel. Back then lands on the first guard
// or on the page's own entry below, and the panel opened last is asked. Once no
// panel is open the guards are taken away again, so no dead entry is left to
// press Back through.
//
// Two, since Chrome's own Back skips a page's entries when it added one with no
// tap or key press since the last step (its history manipulation intervention).
// A guard put back right after a Back is such an entry, so with one guard a
// second Back in a row left the page. With two it lands on the page's own entry.
// The next tap fills them up. A third Back in a row, or the first on a panel that
// a link opened, still leaves the page: nobody has touched it since.
//
// The steps on and off the guards are nobody else's business: not the router's,
// whose restore can drop a pending refresh, nor the Events page's own listeners'.
// The event is stopped here, which only works on listeners that run LATER. In
// Chromium (the one browser this was checked in) `popstate` listeners on window
// run in the order they were added, capture or not, so
// `src/instrumentation-client.ts` starts this before the router loads. None of
// the others captures, so the DOM standard's order, capture first, suits too.
//
// Use it through `use-back-closes.ts`.

/** In `history.state`: this entry is a guard, the first or the second. It survives a reload. */
const GUARD_MARKER = 'backGuard'
const GUARD_COUNT = 2

interface Layer {
  readonly onBack: () => void
}

interface EntryContent {
  readonly state: object
  readonly href: string
}

interface Guard {
  /** The URL of the page's own entry, right below the first guard. */
  readonly below: string
  /** Which guard the page is on: so many steps above its own entry. */
  readonly depth: number
  /** What the router wrote on a guard since; it belongs to the entries below. */
  readonly written: EntryContent | null
  /** The guards are being taken away: `history.go()` has not landed yet. */
  readonly leaving: boolean
}

interface EntryChangeEvent extends Event {
  readonly navigationType?: string | null
}

const layers: Layer[] = []
let guard: Guard | null = null
let pending: ReturnType<typeof setTimeout> | undefined
let listening = false

function currentState(): Readonly<Record<string, unknown>> {
  return (window.history.state as Readonly<Record<string, unknown>> | null) ?? {}
}

/** The guard this entry is marked as; 0 for none. */
function markedDepth(): number {
  return Number(currentState()[GUARD_MARKER] ?? 0)
}

function withoutMarker(state: object): object {
  return Object.fromEntries(Object.entries(state).filter(([key]) => key !== GUARD_MARKER))
}

/** Adds the guards missing above `depth`. */
function fillGuards(depth: number): void {
  const { below, written } = guard ?? { below: window.location.href, written: null }
  // The router's state goes along, so it reads a guard as its own entry.
  for (let next = depth + 1; next <= GUARD_COUNT; next += 1) {
    window.history.pushState({ ...currentState(), [GUARD_MARKER]: next }, '')
  }
  // Last: these pushes are reported as any other (`onEntryChange`).
  guard = { below, depth: GUARD_COUNT, written, leaving: false }
}

/** Puts the history in line with what is open. */
function reconcile(): void {
  pending = undefined
  // Its landing reconciles again.
  if (guard?.leaving) return
  // Still on the guard when a refresh dropped its marker unreported.
  const depth = window.location.href === guard?.below ? guard.depth : markedDepth()
  if (layers.length > 0) {
    // Guards left by a reload are used again.
    if (guard === null) fillGuards(depth)
    return
  }
  // Off the guards with nothing open: a navigation left them, which stands.
  guard =
    depth > 0
      ? { below: window.location.href, written: null, ...guard, depth, leaving: true }
      : null
  if (depth > 0) window.history.go(-depth)
}

/** After a tick: one panel closing as the next opens (or StrictMode) is no change. */
function scheduleReconcile(): void {
  pending ??= setTimeout(reconcile)
}

function onPopState(event: PopStateEvent): void {
  const left = guard
  const depth = markedDepth()
  if (depth > 0 && (left === null || depth >= left.depth)) {
    // Reached again: by Forward, or by Back from a page opened over it. An open
    // panel takes it over; else on to the page's own entry, which the router
    // hears, since it may still show that other page.
    event.stopImmediatePropagation()
    guard = null
    if (layers.length > 0) scheduleReconcile()
    else window.history.go(-depth)
    return
  }
  guard = null
  // Somewhere else than right below (several steps at once) is a real leave.
  if (left === null || (depth === 0 && window.location.href !== left.below)) return
  event.stopImmediatePropagation()
  if (left.written !== null) {
    const { state, href } = left.written
    window.history.replaceState(depth > 0 ? { ...state, [GUARD_MARKER]: depth } : state, '', href)
  }
  // On the first guard one step is left, for a second Back in a row.
  if (depth > 0) guard = { ...left, depth }
  if (!left.leaving) layers.at(-1)?.onBack()
  scheduleReconcile()
}

/** A tap counts for the entries added now: the time to put a used guard back. */
function onPointerUp(): void {
  if (guard === null || guard.leaving || layers.length === 0) return
  if (guard.depth < GUARD_COUNT) fillGuards(guard.depth)
}

/**
 * The router rewrites the current entry when a refresh or a `router.replace`
 * lands, and its state drops the marker. Only the Navigation API reports that;
 * a browser without it keeps dead entries when the URL changed too.
 */
function onEntryChange({ navigationType }: EntryChangeEvent): void {
  // A new page opened over the guards: that navigation stands.
  if (navigationType === 'push') guard = null
  if (guard === null || navigationType !== 'replace') return
  const state = currentState()
  guard = { ...guard, written: { state: withoutMarker(state), href: window.location.href } }
  if (markedDepth() === 0) {
    window.history.replaceState({ ...state, [GUARD_MARKER]: guard.depth }, '')
  }
}

/** Once per page load, and for good: a guard can still be reached after its panel is gone. */
export function startBackGuard(): void {
  if (listening) return
  listening = true
  window.addEventListener('popstate', onPopState)
  window.addEventListener('pointerup', onPointerUp, { capture: true })
  const { navigation } = window as { readonly navigation?: EventTarget }
  navigation?.addEventListener('currententrychange', onEntryChange)
}

/** Takes away guards that a reload left behind, unless a panel opens now. */
export function sweepBackGuard(): void {
  startBackGuard()
  scheduleReconcile()
}

/** A panel opened: Back calls `onBack` until the returned function is called. */
export function openBackLayer(onBack: () => void): () => void {
  const layer: Layer = { onBack }
  layers.push(layer)
  sweepBackGuard()
  return () => {
    layers.splice(layers.indexOf(layer), 1)
    scheduleReconcile()
  }
}
