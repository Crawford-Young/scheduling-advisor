import { describe, expect, it } from 'vitest'
import { TURN_IN_FLIGHT_ERROR, turnInFlightBody, turnInFlightPlace } from './turn-in-flight'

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
  })

  describe('the place the client reads from it', () => {
    it('reads a body the route sent', () => {
      expect(turnInFlightPlace(JSON.stringify(turnInFlightBody(HERE, HERE)))).toBe('here')
      expect(turnInFlightPlace(JSON.stringify(turnInFlightBody(ELSEWHERE, HERE)))).toBe('elsewhere')
      expect(turnInFlightPlace(JSON.stringify(turnInFlightBody(null, HERE)))).toBe('unknown')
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
    ])('is unknown for %s', (_label, body) => {
      expect(turnInFlightPlace(body)).toBe('unknown')
    })
  })
})
