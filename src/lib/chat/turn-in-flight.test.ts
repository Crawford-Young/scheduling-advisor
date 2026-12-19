import { describe, expect, it } from 'vitest'
import {
  HTTP_CONFLICT,
  MESSAGE_STORED_BODY,
  REPLY_ANSWERED_BODY,
  TURN_IN_FLIGHT_ERROR,
  turnInFlightBody,
  turnInFlightPlace,
} from './turn-in-flight'

const HERE = '6f1c2a9e-3b7d-4e21-9c5a-1d2e3f4a5b6c'
const ELSEWHERE = '0a9b8c7d-6e5f-4a3b-9c2d-1e0f9a8b7c6d'

describe('the 409 a second turn gets (cybond-specs#48)', () => {
  describe('the body the route sends', () => {
    it('says the turn is in this conversation', () => {
      expect(turnInFlightBody(HERE, HERE)).toEqual({ error: TURN_IN_FLIGHT_ERROR, here: true })
    })

    it('says the turn is in another conversation', () => {
      expect(turnInFlightBody(ELSEWHERE, HERE)).toEqual({
        error: TURN_IN_FLIGHT_ERROR,
        here: false,
      })
    })

    it('names no conversation when the holder could not be read', () => {
      expect(turnInFlightBody(null, HERE)).toEqual({ error: TURN_IN_FLIGHT_ERROR })
    })

    // A Retry whose reply already landed: a reload of this page shows it. The
    // flag rides beside `here`, so a tab on an older bundle still offers the reload.
    it('flags a reply that landed here as answered, with HTTP 409', () => {
      expect(REPLY_ANSWERED_BODY).toEqual({
        ...turnInFlightBody(HERE, HERE),
        answered: true,
      })
      expect(turnInFlightPlace(JSON.stringify(REPLY_ANSWERED_BODY))).toBe('answered')
      expect(HTTP_CONFLICT).toBe(409)
    })

    // #878: a message already stored here (a resend, a stale tab, a second
    // POST at once), answered or not: a reload shows where it stands.
    it('flags a message already stored here as stored, not answered', () => {
      expect(MESSAGE_STORED_BODY).toEqual({ ...turnInFlightBody(HERE, HERE), stored: true })
      expect(turnInFlightPlace(JSON.stringify(MESSAGE_STORED_BODY))).toBe('stored')
    })
  })

  describe('the place the client reads from it', () => {
    it('reads a body the route sent', () => {
      expect(turnInFlightPlace(JSON.stringify(turnInFlightBody(HERE, HERE)))).toBe('here')
      expect(turnInFlightPlace(JSON.stringify(turnInFlightBody(ELSEWHERE, HERE)))).toBe('elsewhere')
      expect(turnInFlightPlace(JSON.stringify(turnInFlightBody(null, HERE)))).toBe('unknown')
    })

    it('reads an answered flag that is false as no flag', () => {
      const body = { ...turnInFlightBody(HERE, HERE), answered: false }
      expect(turnInFlightPlace(JSON.stringify(body))).toBe('here')
    })

    it('reads a stored flag that is false as no flag', () => {
      const body = { ...turnInFlightBody(HERE, HERE), stored: false }
      expect(turnInFlightPlace(JSON.stringify(body))).toBe('here')
    })

    it.each([
      ['no body', undefined],
      ['an empty body', ''],
      ['a body that is not JSON', '<html>busy</html>'],
      ['JSON that is not an object', 'true'],
      ['another error', JSON.stringify({ error: 'Rate limited', here: true })],
      [
        'a here that is not a boolean',
        JSON.stringify({ error: TURN_IN_FLIGHT_ERROR, here: 'yes' }),
      ],
      [
        'an answered flag that is not a boolean',
        JSON.stringify({ error: TURN_IN_FLIGHT_ERROR, here: true, answered: 'yes' }),
      ],
      [
        'a stored flag that is not a boolean',
        JSON.stringify({ error: TURN_IN_FLIGHT_ERROR, here: true, stored: 'yes' }),
      ],
    ])('is unknown for %s', (_label, body) => {
      expect(turnInFlightPlace(body)).toBe('unknown')
    })
  })
})
