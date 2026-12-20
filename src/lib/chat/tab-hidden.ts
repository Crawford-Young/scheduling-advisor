/**
 * Whether this tab is in the background. The reply-pending polls skip a tick
 * while it is (a hidden tab needs no fresh read) and carry on at the next
 * tick once it shows again. False on the server.
 */
export function isTabHidden(): boolean {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden'
}
