// RFC 4648 base32 without padding: what authenticator apps read a secret in,
// and what recovery codes are written in.

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
const BITS_PER_CHARACTER = 5
const BITS_PER_BYTE = 8
const LAST_CHARACTER = 31
const LAST_BYTE = 255

/** `bytes` as base32. Written for lengths that fill whole characters (5, 10, 20 bytes). */
export function toBase32(bytes: Uint8Array): string {
  let text = ''
  let held = 0
  let bits = 0
  for (const byte of bytes) {
    held = (held << BITS_PER_BYTE) | byte
    bits += BITS_PER_BYTE
    while (bits >= BITS_PER_CHARACTER) {
      bits -= BITS_PER_CHARACTER
      text += ALPHABET.charAt((held >>> bits) & LAST_CHARACTER)
    }
  }
  return text
}

/** The bytes of a base32 text this module wrote. */
export function fromBase32(text: string): Uint8Array {
  const bytes: number[] = []
  let held = 0
  let bits = 0
  for (const character of text) {
    held = (held << BITS_PER_CHARACTER) | ALPHABET.indexOf(character)
    bits += BITS_PER_CHARACTER
    if (bits >= BITS_PER_BYTE) {
      bits -= BITS_PER_BYTE
      bytes.push((held >>> bits) & LAST_BYTE)
    }
  }
  return Uint8Array.from(bytes)
}
