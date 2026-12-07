import { createHash } from 'node:crypto'

// Server-only (node:crypto). A name-based UUID (RFC 4122 version 5, SHA-1):
// the same namespace and name always give the same id, which lets a write
// that may be retried or raced carry an id fixed by what it is, so the
// table's primary key turns a second insert into a no-op.

const VERSION_5 = 0x50
const VERSION_MASK = 0x0f
const VARIANT_RFC4122 = 0x80
const VARIANT_MASK = 0x3f
const UUID_BYTES = 16
const VERSION_BYTE = 6
const VARIANT_BYTE = 8
// 32 hex digits as the canonical 8-4-4-4-12 groups.
const UUID_GROUPS = /^(.{8})(.{4})(.{4})(.{4})(.{12})$/

/** The version 5 UUID of `name` (UTF-8) in `namespace` (a UUID string). */
export function uuidV5(namespace: string, name: string): string {
  const bytes = createHash('sha1')
    .update(Buffer.from(namespace.replaceAll('-', ''), 'hex'))
    .update(name, 'utf8')
    .digest()
    .subarray(0, UUID_BYTES)
  bytes[VERSION_BYTE] = (bytes[VERSION_BYTE]! & VERSION_MASK) | VERSION_5
  bytes[VARIANT_BYTE] = (bytes[VARIANT_BYTE]! & VARIANT_MASK) | VARIANT_RFC4122
  return bytes.toString('hex').replace(UUID_GROUPS, '$1-$2-$3-$4-$5')
}
