/** The same words on Me, on Today and in the question at a sign-out. */
export const waitingText = (count: number): string =>
  count === 1 ? '1 check-in waits to be sent' : `${count} check-ins wait to be sent`

/** Never with a number: one piece can hold any number of them. Today goes on from here. */
export const UNREADABLE_TEXT = "Some check-ins on this phone can't be read"
