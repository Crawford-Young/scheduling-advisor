import { crc32 } from 'node:zlib'

// A zip archive of a few small files, written here because the browser stores
// ask for one and nothing in the lockfile makes it. The files are stored, not
// compressed, in name order and all dated 1980-01-01: the same files always
// give the same archive, on any machine and any version of Node.

const LOCAL_HEADER = 0x04034b50
const CENTRAL_HEADER = 0x02014b50
const END_RECORD = 0x06054b50
const VERSION = 20
const UTF8_NAMES = 0x0800
const STORED = 0
const MIDNIGHT = 0
/** 1980-01-01, the earliest date the format can write. */
const FIRST_DAY = 0x0021

/** @param {readonly (readonly [size: 2 | 4, value: number])[]} fields */
function record(fields) {
  const bytes = Buffer.alloc(fields.reduce((length, [size]) => length + size, 0))
  let at = 0
  for (const [size, value] of fields) at = bytes.writeUIntLE(value, at, size)
  return bytes
}

/**
 * @param {ReadonlyMap<string, Uint8Array>} files
 * @returns {Buffer}
 */
export function zip(files) {
  const contents = []
  const directory = []
  let offset = 0
  for (const [name, bytes] of [...files].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const encoded = Buffer.from(name)
    /** @type {[2 | 4, number][]} What the two headers of a file share. */
    const shared = [
      [2, VERSION],
      [2, UTF8_NAMES],
      [2, STORED],
      [2, MIDNIGHT],
      [2, FIRST_DAY],
      [4, crc32(bytes)],
      [4, bytes.length],
      [4, bytes.length],
      [2, encoded.length],
      [2, 0], // extra field
    ]
    const file = Buffer.concat([record([[4, LOCAL_HEADER], ...shared]), encoded, bytes])
    contents.push(file)
    directory.push(
      record([
        [4, CENTRAL_HEADER],
        [2, VERSION],
        ...shared,
        [2, 0], // comment
        [2, 0], // disk
        [2, 0], // internal attributes
        [4, 0], // external attributes
        [4, offset],
      ]),
      encoded,
    )
    offset += file.length
  }
  const listing = Buffer.concat(directory)
  return Buffer.concat([
    ...contents,
    listing,
    record([
      [4, END_RECORD],
      [2, 0], // this disk
      [2, 0], // the directory's disk
      [2, files.size],
      [2, files.size],
      [4, listing.length],
      [4, offset],
      [2, 0], // comment
    ]),
  ])
}
