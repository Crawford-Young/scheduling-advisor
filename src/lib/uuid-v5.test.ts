import { describe, expect, it } from 'vitest'
import { uuidV5 } from '@/lib/uuid-v5'

// RFC 4122 namespaces; the expected values are Python's uuid.uuid5 output.
const NAMESPACE_DNS = '6ba7b810-9dad-11d1-80b4-00c04fd430c8'
const NAMESPACE_URL = '6ba7b811-9dad-11d1-80b4-00c04fd430c8'

describe('uuidV5', () => {
  it.each([
    [NAMESPACE_DNS, 'www.example.com', '2ed6657d-e927-568b-95e1-2665a8aea6a2'],
    [NAMESPACE_URL, 'https://example.com/a', '6639460f-3425-5329-8097-a58f06127860'],
  ])('matches the RFC 4122 name-based (SHA-1) UUID for %s / %s', (namespace, name, expected) => {
    expect(uuidV5(namespace, name)).toBe(expected)
  })

  it('is stable for the same input and differs for another name', () => {
    expect(uuidV5(NAMESPACE_DNS, 'a')).toBe(uuidV5(NAMESPACE_DNS, 'a'))
    expect(uuidV5(NAMESPACE_DNS, 'a')).not.toBe(uuidV5(NAMESPACE_DNS, 'b'))
  })

  it('accepts an upper-case namespace', () => {
    expect(uuidV5(NAMESPACE_DNS.toUpperCase(), 'www.example.com')).toBe(
      '2ed6657d-e927-568b-95e1-2665a8aea6a2',
    )
  })
})
