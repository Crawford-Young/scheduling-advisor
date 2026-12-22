// Outlook's meeting UID (cybond-specs#62). Graph's `iCalUId` is a hex-encoded
// Global Object ID (MS-OXOCAL 2.2.1.27, MS-OXCICAL 2.1.3.1.1.20.26): a header,
// the date of one occurrence, and data. A meeting that came from elsewhere keeps
// its own UID inside that data. The import matches a meeting held in two
// calendars by its UID, so both spellings must come out the same. Pure.

const GLOBAL_ID_HEADER = '040000008200E00074C5B7101A82E008'
/** `YH YL M D`: which occurrence of a series this is; zero on the series itself. */
const NO_DATE = '00000000'
/** Creation time and reserved bytes, zero when the UID came from elsewhere. */
const ZERO_BYTES_AFTER_DATE = 16
const SIZE_BYTES = 4
const HEX_PER_BYTE = 2
const DATE_START = GLOBAL_ID_HEADER.length
const DATE_END = DATE_START + NO_DATE.length
const DATA_START = DATE_END + (ZERO_BYTES_AFTER_DATE + SIZE_BYTES) * HEX_PER_BYTE
/** "vCal-Uid" then a little-endian 1: the data is an outside UID, NUL-terminated. */
const OUTSIDE_UID_MARKER = '7643616C2D55696401000000'
const HEX = /^(?:[0-9A-F]{2})+$/

function hexOf(text: string): string {
  return Buffer.from(text, 'utf8').toString('hex').toUpperCase()
}

/**
 * The UID a meeting has in every calendar: an outside UID unwrapped, Outlook's
 * own with the occurrence date cleared, and anything else as it is. `alone`: an
 * event outside any series. One that still names a date is an invitation to
 * that single date, so it keeps its whole id: under the series' UID, two dates
 * would read as one meeting, and as a copy of the series.
 */
export function meetingUidOf(iCalUId: string | null | undefined, alone: boolean): string | null {
  if (!iCalUId) return null
  const hex = iCalUId.toUpperCase()
  if (!HEX.test(hex) || !hex.startsWith(GLOBAL_ID_HEADER) || hex.length < DATA_START) return iCalUId
  if (alone && hex.slice(DATE_START, DATE_END) !== NO_DATE) return hex
  const data = hex.slice(DATA_START)
  if (data.startsWith(OUTSIDE_UID_MARKER)) {
    const uid = Buffer.from(data.slice(OUTSIDE_UID_MARKER.length), 'hex')
      .toString('utf8')
      .replace(/\0+$/, '')
    if (uid !== '') return uid
  }
  return `${GLOBAL_ID_HEADER}${NO_DATE}${hex.slice(DATE_END)}`
}

/** The spellings Graph may hold `uid` under: as it is, and wrapped as an outside UID. */
export function outlookUidForms(uid: string): readonly string[] {
  if (uid.toUpperCase().startsWith(GLOBAL_ID_HEADER)) return [uid]
  const data = `${OUTSIDE_UID_MARKER}${hexOf(uid)}00`
  const size = Buffer.alloc(SIZE_BYTES)
  size.writeUInt32LE(data.length / HEX_PER_BYTE)
  const zeros = '0'.repeat(ZERO_BYTES_AFTER_DATE * HEX_PER_BYTE)
  return [uid, `${GLOBAL_ID_HEADER}${NO_DATE}${zeros}${size.toString('hex').toUpperCase()}${data}`]
}
