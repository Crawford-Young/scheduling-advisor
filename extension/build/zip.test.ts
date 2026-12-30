import { crc32 } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { zip } from './zip.mjs'

const files = new Map([
  ['manifest.json', Buffer.from('{}')],
  ['icons/16.png', Buffer.from([1, 2, 3])],
])

interface Entry {
  readonly name: string
  readonly crc: number
  readonly bytes: Buffer
}

/** Reads an archive the way an unzipper does: from its end record to each file. */
function unzip(archive: Buffer): Entry[] {
  const end = archive.length - 22
  expect(archive.readUInt32LE(end)).toBe(0x06054b50)
  let at = archive.readUInt32LE(end + 16)
  return Array.from({ length: archive.readUInt16LE(end + 10) }, () => {
    expect(archive.readUInt32LE(at)).toBe(0x02014b50)
    const nameLength = archive.readUInt16LE(at + 28)
    const size = archive.readUInt32LE(at + 24)
    const local = archive.readUInt32LE(at + 42)
    expect(archive.readUInt32LE(local)).toBe(0x04034b50)
    const start = local + 30 + archive.readUInt16LE(local + 26)
    const entry = {
      name: archive.toString('utf8', at + 46, at + 46 + nameLength),
      crc: archive.readUInt32LE(at + 16),
      bytes: archive.subarray(start, start + size),
    }
    at += 46 + nameLength
    return entry
  })
}

describe('zip', () => {
  it('holds every file, by name, with its bytes and checksum', () => {
    expect(unzip(zip(files))).toEqual(
      ['icons/16.png', 'manifest.json'].map((name) => ({
        name,
        crc: crc32(files.get(name)!),
        bytes: files.get(name),
      })),
    )
  })

  it('gives the same bytes for the same files, whatever their order and the time', () => {
    expect(zip(new Map([...files].reverse()))).toEqual(zip(files))
  })
})
