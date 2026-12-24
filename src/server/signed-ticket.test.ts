// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  constantTimeEqual,
  openTicket,
  sealTicket,
  ticketKey,
  type TicketKind,
} from './signed-ticket'

interface Fixture {
  readonly who: string
  readonly expiresAt: number
}
const KIND: TicketKind<Fixture> = {
  macContext: 'fixture.v1.',
  schema: z.strictObject({ who: z.string(), expiresAt: z.number() }),
}
const KEY = ticketKey('a'.repeat(32), 'fixture label')
const TICKET: Fixture = { who: 'ada', expiresAt: 100 }

describe('signed tickets', () => {
  it('opens what it sealed, until it expires', () => {
    const sealed = sealTicket(TICKET, KEY, KIND)
    expect(openTicket(sealed, KEY, 99, KIND)).toEqual(TICKET)
    expect(openTicket(sealed, KEY, 100, KIND)).toBeNull()
  })

  it('refuses a ticket of another kind, another label or another secret', () => {
    const sealed = sealTicket(TICKET, KEY, KIND)
    expect(openTicket(sealed, KEY, 0, { ...KIND, macContext: 'other.v1.' })).toBeNull()
    expect(openTicket(sealed, ticketKey('a'.repeat(32), 'other label'), 0, KIND)).toBeNull()
    expect(openTicket(sealed, ticketKey('b'.repeat(32), 'fixture label'), 0, KIND)).toBeNull()
  })

  it('refuses anything absent, misshapen, altered or signed over the wrong shape', () => {
    const [, mac] = sealTicket(TICKET, KEY, KIND).split('.')
    const forged = Buffer.from(JSON.stringify({ ...TICKET, who: 'eve' })).toString('base64url')
    const wrongShape = sealTicket({ expiresAt: 100 } as Fixture, KEY, KIND)
    for (const value of [undefined, '', 'one', 'a.b.c', `${forged}.${mac}`, wrongShape]) {
      expect(openTicket(value, KEY, 0, KIND)).toBeNull()
    }
  })

  it('refuses a signed body that is not JSON', () => {
    const kind: TicketKind<Fixture> = { ...KIND, macContext: '' }
    // sealTicket always writes JSON, so sign a truncated body through the context.
    const sealed = sealTicket(TICKET, KEY, kind)
    const [body, mac] = sealed.split('.') as [string, string]
    const shifted = { ...KIND, macContext: body.slice(0, 4) }
    expect(openTicket(`${body.slice(4)}.${mac}`, KEY, 0, shifted)).toBeNull()
  })

  it('compares buffers of any length', () => {
    expect(constantTimeEqual(Buffer.from('a'), Buffer.from('a'))).toBe(true)
    expect(constantTimeEqual(Buffer.from('a'), Buffer.from('b'))).toBe(false)
    expect(constantTimeEqual(Buffer.from('a'), Buffer.from('ab'))).toBe(false)
  })
})
