/** The zone this browser is in: a card's day and times are read and saved in it. */
export function browserZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone
}
