import type { ApiFailure } from '@/data/source'
import type { ItemResult } from '@/pure/types'

import { createCheckInQueue, type CheckInQueue, type TappedCheckIn } from './check-in-queue'
import {
  createClock,
  createDisk,
  createFakeServer,
  createGate,
  settled,
  type Clock,
  type Disk,
  type FakeServer,
} from './testing'

const DID: TappedCheckIn = { kind: 'day', answer: 'did' }
const DIDNT: TappedCheckIn = { kind: 'day', answer: 'didnt', note: 'Too late' }
const RESULTS: readonly ItemResult[] = [
  { itemId: 'squat', status: 'done', actual: { kind: 'sets', reps: [5, 5], weight: '20 kg' } },
]
const SESSION: TappedCheckIn = { kind: 'session', routeId: 'gym', results: RESULTS }

const OFFLINE: ApiFailure = { kind: 'offline' }
const SERVER_ERROR: ApiFailure = { kind: 'server', status: 500, code: 'server_error' }
const LIMITED: ApiFailure = { kind: 'rate_limited', status: 429, code: 'too_many_requests' }

let clock: Clock
let disk: Disk
let server: FakeServer

/** The app opened, on what is on the phone. */
function open(account = 'person-1'): CheckInQueue {
  return createCheckInQueue({ store: disk.store, account, send: server.send, now: clock.now })
}

const waitingEvents = (queue: CheckInQueue): string[] =>
  queue.list().waiting.map(({ eventId }) => eventId)
const sentEvents = (): string[] => server.calls.map(({ eventId }) => eventId)
const inSeconds = (seconds: number): number => clock.now().getTime() + seconds * 1000

beforeEach(() => {
  clock = createClock()
  disk = createDisk()
  server = createFakeServer(clock.now)
})

describe('enqueue', () => {
  it('keeps the check-in on the phone with the moment of the tap', async () => {
    await open().enqueue('run', DID)
    clock.advance(3600)
    const reopened = open()
    expect(reopened.list()).toMatchObject({ loaded: false, waiting: [] })
    await settled()
    expect(reopened.list()).toEqual({
      loaded: true,
      waiting: [{ eventId: 'run', checkIn: { ...DID, checkedInAt: '2027-01-05T18:00:00.000Z' } }],
      refused: [],
      unreadable: [],
    })
  })

  it('takes the moment of the tap, not of the write', async () => {
    const gate = createGate()
    disk.writeAfter = gate.opened
    const queue = open()
    const first = queue.enqueue('run', DID)
    const second = queue.enqueue('swim', DID)
    clock.advance(60)
    gate.open()
    await Promise.all([first, second])
    expect(queue.list().waiting.map(({ checkIn }) => checkIn.checkedInAt)).toEqual([
      '2027-01-05T18:00:00.000Z',
      '2027-01-05T18:00:00.000Z',
    ])
  })

  it('resolves only once it is written', async () => {
    const gate = createGate()
    disk.writeAfter = gate.opened
    const saved = jest.fn()
    const done = open().enqueue('run', DID).then(saved)
    await settled()
    expect(saved).not.toHaveBeenCalled()
    gate.open()
    await done
    expect([...disk.entries.values()].join()).toContain('"run"')
  })

  it('rejects when the write fails, and keeps what was there', async () => {
    const queue = open()
    await queue.enqueue('run', DID)
    disk.full = true
    await expect(queue.enqueue('run', DIDNT)).rejects.toThrow('disk full')
    await expect(queue.enqueue('swim', DID)).rejects.toThrow('disk full')
    expect(queue.list().waiting).toMatchObject([{ eventId: 'run', checkIn: DID }])
    disk.full = false
    await queue.enqueue('swim', DID)
    expect(waitingEvents(queue)).toEqual(['run', 'swim'])
  })

  it('rejects, and overwrites nothing, while the stored list cannot be read', async () => {
    await open().enqueue('run', DID)
    disk.locked = true
    const queue = open()
    await expect(queue.enqueue('swim', DID)).rejects.toThrow('locked')
    expect(await queue.flush()).toEqual({
      sent: [],
      refused: [],
      stopped: 'storage',
      retryAt: null,
    })
    expect(queue.list().loaded).toBe(false)
    disk.locked = false
    await queue.enqueue('swim', DID)
    expect(waitingEvents(queue)).toEqual(['run', 'swim'])
  })

  it('refuses a check-in that could not be read back', async () => {
    const queue = open()
    const results: ItemResult[] = [
      { itemId: 'row', status: 'done', actual: { kind: 'duration', minutes: NaN } },
    ]
    await expect(
      queue.enqueue('row', { kind: 'session', routeId: 'gym', results }),
    ).rejects.toThrow()
    expect(queue.list().waiting).toEqual([])
    expect(disk.entries.size).toBe(0)
  })
})

describe('flush', () => {
  it('sends one at a time, oldest first, and tells what the server holds', async () => {
    const queue = open()
    await queue.enqueue('run', DID)
    clock.advance(1)
    await queue.enqueue('gym', SESSION)
    const gate = createGate()
    server.answerAfter = gate.opened
    const flushed = queue.flush()
    await settled()
    expect(sentEvents()).toEqual(['run'])
    gate.open()
    expect(await flushed).toEqual({
      sent: [
        { eventId: 'run', outcome: 'saved', checkIn: server.stored.get('run') },
        { eventId: 'gym', outcome: 'saved', checkIn: server.stored.get('gym') },
      ],
      refused: [],
      stopped: null,
      retryAt: null,
    })
    expect(sentEvents()).toEqual(['run', 'gym'])
    expect(server.calls[1]!.checkIn).toEqual({
      ...SESSION,
      checkedInAt: '2027-01-05T18:00:01.000Z',
    })
    expect(queue.list().waiting).toEqual([])
    await settled()
    const reopened = open()
    await reopened.flush()
    expect(server.calls).toHaveLength(2)
  })

  it('makes one round of two calls at once', async () => {
    const queue = open()
    await queue.enqueue('run', DID)
    const [first, second] = await Promise.all([queue.flush(), queue.flush()])
    expect(second).toBe(first)
    expect(server.calls).toHaveLength(1)
  })

  it('sends in the same round what is enqueued during it', async () => {
    const queue = open()
    await queue.enqueue('run', DID)
    const gate = createGate()
    server.answerAfter = gate.opened
    const flushed = queue.flush()
    await settled()
    await queue.enqueue('swim', DID)
    gate.open()
    expect((await flushed).sent.map(({ eventId }) => eventId)).toEqual(['run', 'swim'])
    expect(queue.list().waiting).toEqual([])
  })

  it('misses nothing enqueued at any moment of a round that is ending', async () => {
    for (let ticks = 0; ticks < 40; ticks += 1) {
      disk = createDisk()
      server = createFakeServer(clock.now)
      const queue = open()
      await queue.enqueue('run', DID)
      const flushed = queue.flush()
      for (let tick = 0; tick < ticks; tick += 1) await Promise.resolve()
      await queue.enqueue('swim', DID)
      await Promise.all([flushed, queue.flush()])
      expect(sentEvents()).toEqual(['run', 'swim'])
    }
  })

  it('sends the same moment on every retry', async () => {
    const queue = open()
    await queue.enqueue('run', DID)
    server.fail = () => OFFLINE
    await queue.flush()
    clock.advance(7200)
    await queue.flush()
    server.fail = () => undefined
    clock.advance(7200)
    await open().flush()
    expect(server.calls).toHaveLength(3)
    expect(new Set(server.calls.map(({ checkIn }) => checkIn.checkedInAt)).size).toBe(1)
  })

  it('goes on when what was sent cannot be taken off the disk', async () => {
    const queue = open()
    await queue.enqueue('run', DID)
    await queue.enqueue('swim', DID)
    disk.full = true
    expect((await queue.flush()).sent).toHaveLength(2)
    expect(queue.list().waiting).toEqual([])
    disk.full = false
    expect((await open().flush()).sent.map(({ outcome }) => outcome)).toEqual([
      'unchanged',
      'unchanged',
    ])
    expect(server.writes).toBe(2)
  })
})

describe('a second check-in for the same event', () => {
  it('replaces one that waits, and takes its place in the order', async () => {
    const queue = open()
    await queue.enqueue('run', DID)
    await queue.enqueue('swim', DID)
    clock.advance(5)
    await queue.enqueue('run', DIDNT)
    expect(waitingEvents(queue)).toEqual(['swim', 'run'])
    await queue.flush()
    expect(sentEvents()).toEqual(['swim', 'run'])
    expect(server.stored.get('run')).toMatchObject(DIDNT)
  })

  it('goes after one that is on its way, and wins', async () => {
    const queue = open()
    await queue.enqueue('run', DID)
    const gate = createGate()
    server.answerAfter = gate.opened
    const flushed = queue.flush()
    await settled()
    clock.advance(5)
    await queue.enqueue('run', DIDNT)
    expect(queue.list().waiting).toHaveLength(2)
    clock.advance(5)
    await queue.enqueue('run', { ...DIDNT, note: 'Rain' })
    expect(queue.list().waiting).toHaveLength(2)
    gate.open()
    expect((await flushed).sent).toHaveLength(2)
    expect(server.stored.get('run')).toMatchObject({ answer: 'didnt', note: 'Rain' })
    expect(queue.list().waiting).toEqual([])
  })

  it.each<[string, ApiFailure]>([
    ['no network', OFFLINE],
    ['a server error', SERVER_ERROR],
  ])('is the only one left when the one on its way ends in %s', async (_, failure) => {
    const queue = open()
    await queue.enqueue('run', DID)
    const gate = createGate()
    server.answerAfter = gate.opened
    server.fail = ({ checkIn }) =>
      checkIn.kind === 'day' && checkIn.answer === 'did' ? failure : undefined
    const flushed = queue.flush()
    await settled()
    clock.advance(5)
    await queue.enqueue('run', DIDNT)
    gate.open()
    await flushed
    await queue.flush({ retryNow: true })
    expect(server.calls).toHaveLength(2)
    expect(server.stored.get('run')).toMatchObject(DIDNT)
    expect(queue.list().waiting).toEqual([])
  })

  it.each<[string, number, string]>([
    ['in the same millisecond', 0, '2027-01-05T18:00:00.001Z'],
    ['after the clock was set back a little', -240, '2027-01-05T18:00:00.001Z'],
    ['after a clock far ahead was put right', -3600, '2027-01-05T17:00:00.000Z'],
  ])('counts as the later one %s', async (_, seconds, moment) => {
    const queue = open()
    await queue.enqueue('run', DID)
    await queue.enqueue('swim', DID)
    clock.advance(seconds)
    await queue.enqueue('run', DIDNT)
    expect(queue.list().waiting.at(-1)).toMatchObject({
      eventId: 'run',
      checkIn: { ...DIDNT, checkedInAt: moment },
    })
    await queue.flush()
    expect(server.stored.get('run')).toMatchObject(DIDNT)
  })
})

describe('a refusal', () => {
  it.each<[number, ApiFailure['code']]>([
    [400, 'invalid_request'],
    [400, 'clock_ahead'],
    [404, 'not_found'],
    [409, 'no_start_time'],
    [409, 'plan_mismatch'],
    [409, 'session_check_in_exists'],
    [405, 'method_not_allowed'],
    [413, 'payload_too_large'],
    [415, 'unsupported_media_type'],
    [404, undefined],
  ])('%i %s is final: dropped, told, and the round goes on', async (status, code) => {
    const queue = open()
    await queue.enqueue('run', DIDNT)
    await queue.enqueue('swim', DID)
    server.fail = ({ eventId }) =>
      eventId === 'run'
        ? { kind: 'refused', status, ...(code !== undefined && { code }) }
        : undefined
    const result = await queue.flush()
    const refusal = {
      eventId: 'run',
      checkIn: { ...DIDNT, checkedInAt: '2027-01-05T18:00:00.000Z' },
      ...(code !== undefined && { code }),
    }
    expect(result).toMatchObject({ stopped: null, retryAt: null, refused: [refusal] })
    expect(result.sent.map(({ eventId }) => eventId)).toEqual(['swim'])
    expect(queue.list()).toMatchObject({ waiting: [], refused: [refusal] })
    await queue.flush({ retryNow: true })
    expect(server.calls).toHaveLength(2)
  })

  it('is told until it is dismissed, over a restart too', async () => {
    const queue = open()
    await queue.enqueue('run', DID)
    await queue.enqueue('swim', DID)
    server.fail = () => ({ kind: 'refused', status: 404, code: 'not_found' })
    await queue.flush()
    const reopened = open()
    await settled()
    expect(reopened.list().refused.map(({ eventId }) => eventId)).toEqual(['run', 'swim'])
    await reopened.dismiss(reopened.list().refused[0]!)
    expect(reopened.list().refused.map(({ eventId }) => eventId)).toEqual(['swim'])
    const again = open()
    await settled()
    expect(again.list().refused.map(({ eventId }) => eventId)).toEqual(['swim'])
  })

  it('is told again after a restart when it could not be written', async () => {
    const queue = open()
    await queue.enqueue('run', DID)
    server.fail = () => ({ kind: 'refused', status: 404, code: 'not_found' })
    disk.full = true
    await queue.flush()
    expect(queue.list().refused).toHaveLength(1)
    disk.full = false
    const reopened = open()
    await reopened.flush()
    expect(reopened.list()).toMatchObject({ waiting: [], refused: [{ eventId: 'run' }] })
  })

  it('is told even when a newer check-in for the event is being written', async () => {
    const queue = open()
    await queue.enqueue('run', DID)
    server.fail = ({ checkIn }) =>
      checkIn.kind === 'day' && checkIn.answer === 'did'
        ? { kind: 'refused', status: 409, code: 'no_start_time' }
        : undefined
    const answer = createGate()
    server.answerAfter = answer.opened
    const flushed = queue.flush()
    await settled()
    const writing = createGate()
    disk.writeAfter = writing.opened
    const other = queue.enqueue('swim', DIDNT)
    const second = queue.enqueue('run', DIDNT)
    answer.open()
    await settled()
    writing.open()
    await Promise.all([other, second, flushed])
    expect(queue.list()).toMatchObject({ waiting: [], refused: [{ eventId: 'run', checkIn: DID }] })
    expect(server.stored.get('run')).toMatchObject(DIDNT)
  })

  it('says the clock is ahead, and a new tap after it was set right goes through', async () => {
    let ahead = 3_600_000
    const phone = (): Date => new Date(clock.now().getTime() + ahead)
    const queue = createCheckInQueue({
      store: disk.store,
      account: 'person-1',
      send: server.send,
      now: phone,
    })
    await queue.enqueue('run', DID)
    expect((await queue.flush()).refused).toMatchObject([{ code: 'clock_ahead' }])
    ahead = 0
    await queue.enqueue('run', DID)
    expect((await queue.flush()).sent).toMatchObject([{ outcome: 'saved' }])
  })

  it('a yes or no after a session check-in the server holds is refused', async () => {
    const queue = open()
    const results: ItemResult[] = [{ itemId: 'squat', status: 'skipped' }]
    await queue.enqueue('gym', { kind: 'session', routeId: 'gym', results })
    await queue.flush()
    clock.advance(5)
    await queue.enqueue('gym', DID)
    expect((await queue.flush()).refused).toMatchObject([{ code: 'session_check_in_exists' }])
    expect(server.stored.get('gym')).toMatchObject({ kind: 'session', answer: 'didnt' })
  })

  it('any other refusal keeps the check-in, and the others go on', async () => {
    const queue = open()
    await queue.enqueue('run', DID)
    await queue.enqueue('swim', DID)
    server.fail = ({ eventId }) =>
      eventId === 'run' ? { kind: 'refused', status: 403 } : undefined
    await queue.flush()
    expect(queue.list()).toMatchObject({ waiting: [{ eventId: 'run' }], refused: [] })
    expect(sentEvents()).toEqual(['run', 'swim'])
  })
})

describe('what stops the round', () => {
  it.each<[ApiFailure['kind'], ApiFailure, number | null]>([
    ['unauthorized', { kind: 'unauthorized', status: 401, code: 'unauthorized' }, null],
    ['rate_limited', { ...LIMITED, retryAfterSec: 60 }, 60],
    ['offline', OFFLINE, 5],
  ])('%s keeps everything', async (stopped, failure, seconds) => {
    const queue = open()
    await queue.enqueue('run', DID)
    await queue.enqueue('swim', DID)
    server.fail = () => failure
    expect(await queue.flush()).toEqual({
      sent: [],
      refused: [],
      stopped,
      retryAt: seconds === null ? null : inSeconds(seconds),
    })
    expect(sentEvents()).toEqual(['run'])
    expect(waitingEvents(queue)).toEqual(['run', 'swim'])
    const reopened = open()
    server.fail = () => undefined
    expect((await reopened.flush()).sent).toHaveLength(2)
  })

  it('a send that throws counts as no network', async () => {
    const queue = createCheckInQueue({
      store: disk.store,
      account: 'person-1',
      send: () => Promise.reject(new Error('broken')),
      now: clock.now,
    })
    await queue.enqueue('run', DID)
    expect(await queue.flush()).toMatchObject({ stopped: 'offline', retryAt: inSeconds(5) })
    expect(waitingEvents(queue)).toEqual(['run'])
  })
})

describe('when it tries again', () => {
  it('waits as long as a 429 says, whoever asks', async () => {
    const queue = open()
    await queue.enqueue('run', DID)
    server.fail = () => ({ ...LIMITED, retryAfterSec: 60 })
    await queue.flush()
    const until = inSeconds(60)
    clock.advance(59)
    expect(await queue.flush({ retryNow: true })).toMatchObject({ stopped: null, retryAt: until })
    expect(server.calls).toHaveLength(1)
    clock.advance(1)
    server.fail = () => undefined
    expect((await queue.flush()).sent).toHaveLength(1)
  })

  it.each<[string, ApiFailure]>([
    ['a 429 without Retry-After', LIMITED],
    ['no network', OFFLINE],
    ['a server error', SERVER_ERROR],
    ['an answer it cannot read', { kind: 'unreadable', status: 200 }],
  ])('waits longer each time after %s, up to 5 minutes', async (_, failure) => {
    const queue = open()
    await queue.enqueue('run', DID)
    server.fail = () => failure
    const waits: number[] = []
    for (let round = 0; round < 9; round += 1) {
      const { retryAt } = await queue.flush()
      const seconds = (retryAt! - clock.now().getTime()) / 1000
      waits.push(seconds)
      clock.advance(seconds - 1)
      await queue.flush()
      clock.advance(1)
    }
    expect(waits).toEqual([5, 10, 20, 40, 80, 160, 300, 300, 300])
    expect(server.calls).toHaveLength(9)
  })

  it('starts from the shortest wait again once the server has answered', async () => {
    const queue = open()
    await queue.enqueue('run', DID)
    server.fail = () => OFFLINE
    await queue.flush()
    await queue.flush({ retryNow: true })
    server.fail = () => undefined
    await queue.flush({ retryNow: true })
    await queue.enqueue('swim', DID)
    server.fail = () => OFFLINE
    expect((await queue.flush()).retryAt).toBe(inSeconds(5))
  })

  it('tries at once when asked to, after no network or a server error', async () => {
    const queue = open()
    await queue.enqueue('run', DID)
    server.fail = () => OFFLINE
    await queue.flush()
    server.fail = () => SERVER_ERROR
    await queue.flush({ retryNow: true })
    server.fail = () => undefined
    expect((await queue.flush({ retryNow: true })).sent).toHaveLength(1)
  })

  it('passes a request to try at once on to the round that runs', async () => {
    const queue = open()
    await queue.enqueue('run', DID)
    server.fail = () => SERVER_ERROR
    await queue.flush()
    server.fail = () => undefined
    await queue.enqueue('swim', DID)
    const gate = createGate()
    server.answerAfter = gate.opened
    const flushed = queue.flush()
    await settled()
    expect(sentEvents()).toEqual(['run', 'swim'])
    const joined = queue.flush({ retryNow: true })
    void queue.flush()
    gate.open()
    expect(await joined).toBe(await flushed)
    expect(sentEvents()).toEqual(['run', 'swim', 'run'])
    expect(queue.list().waiting).toEqual([])
  })

  it('lets one event wait without holding back the others', async () => {
    const queue = open()
    await queue.enqueue('run', DID)
    server.fail = ({ eventId }) => (eventId === 'run' ? SERVER_ERROR : undefined)
    await queue.enqueue('swim', DID)
    expect(await queue.flush()).toMatchObject({ stopped: null, retryAt: inSeconds(5) })
    await queue.enqueue('gym', SESSION)
    expect((await queue.flush()).sent.map(({ eventId }) => eventId)).toEqual(['gym'])
    expect(sentEvents()).toEqual(['run', 'swim', 'gym'])
    expect(waitingEvents(queue)).toEqual(['run'])
  })

  it.each<[string, ApiFailure]>([
    ['no network', OFFLINE],
    ['a server error', SERVER_ERROR],
  ])('does not wait out a clock that was set back, after %s', async (_, failure) => {
    const queue = open()
    await queue.enqueue('run', DID)
    server.fail = () => failure
    await queue.flush()
    clock.advance(-86_400)
    expect((await queue.flush()).retryAt).toBe(inSeconds(10))
    expect(server.calls).toHaveLength(2)
  })

  it('starts no timer', async () => {
    const started = jest.spyOn(globalThis, 'setTimeout')
    const queue = open()
    await queue.enqueue('run', DID)
    server.fail = () => OFFLINE
    await queue.flush()
    expect(started).not.toHaveBeenCalled()
    started.mockRestore()
  })
})

describe("the server's rule for a repeat", () => {
  it('the same moment again writes nothing: a crash before the removal is harmless', async () => {
    const queue = open()
    await queue.enqueue('gym', SESSION)
    const never = createGate()
    server.answerAfter = never.opened
    void queue.flush()
    await settled()
    expect(server.writes).toBe(1)

    server.answerAfter = undefined
    clock.advance(600)
    const { sent } = await open().flush()
    expect(sent).toMatchObject([{ eventId: 'gym', outcome: 'unchanged' }])
    expect(server.calls).toHaveLength(2)
    expect(server.calls[1]).toEqual(server.calls[0])
    expect(server.writes).toBe(1)
  })

  it('an older moment than the stored one is done too, with the newer check-in', async () => {
    const queue = open()
    await queue.enqueue('run', DID)
    const checkedInAt = '2027-01-05T19:00:00.000Z'
    server.stored.set('run', { kind: 'day', answer: 'didnt', note: null, checkedInAt })
    clock.advance(7200)
    expect((await queue.flush()).sent).toMatchObject([
      { outcome: 'kept_newer', checkIn: { answer: 'didnt', checkedInAt } },
    ])
    expect(queue.list().waiting).toEqual([])
  })
})

/**
 * The app closes at every step in turn: before or after each write and each request takes effect.
 * Whatever the step, opening it again ends with the last word the person was told is saved, or a
 * later one, and with every request carrying its tap's own moment.
 */
describe('the app closed at any step', () => {
  interface Told {
    run?: string
    swim?: string
  }

  async function runUntil(lastStep: number): Promise<{ told: Told; steps: number }> {
    let steps = 0
    const dead = new Promise<never>(() => undefined)
    async function step<T>(effect: () => Promise<T>): Promise<T> {
      steps += 1
      if (steps > lastStep) return dead
      const result = await effect()
      steps += 1
      return steps > lastStep ? dead : result
    }
    const queue = createCheckInQueue({
      account: 'person-1',
      now: clock.now,
      store: {
        getItem: (key) => step(() => disk.store.getItem(key)),
        setItem: (key, value) => step(() => disk.store.setItem(key, value)),
        removeItem: (key) => step(() => disk.store.removeItem(key)),
      },
      send: (eventId, checkIn) => step(() => server.send(eventId, checkIn)),
    })
    const told: Told = {}
    const tap = (event: keyof Told, note: string): void => {
      clock.advance(1)
      void queue
        .enqueue(event, { kind: 'day', answer: 'did', note })
        .then(() => (told[event] = note))
    }
    tap('run', '1')
    tap('swim', '1')
    await settled()
    void queue.flush()
    tap('run', '2')
    await settled()
    tap('run', '3')
    void queue.flush()
    await settled()
    return { told, steps }
  }

  it('loses nothing it said was saved', async () => {
    const { steps } = await runUntil(Infinity)
    expect(steps).toBeGreaterThan(15)
    for (let lastStep = 0; lastStep <= steps; lastStep += 1) {
      clock = createClock()
      disk = createDisk()
      server = createFakeServer(clock.now)
      const { told } = await runUntil(lastStep)
      clock.advance(600)
      const reopened = open()
      await reopened.flush()
      expect(reopened.list().waiting).toEqual([])
      for (const event of ['run', 'swim'] as const) {
        const held = server.stored.get(event)
        const note = held?.kind === 'day' ? held.note : null
        expect(Number(note ?? 0)).toBeGreaterThanOrEqual(Number(told[event] ?? 0))
      }
      const moments = new Map<string, Set<string>>()
      for (const { eventId, checkIn } of server.calls) {
        const word = `${eventId} ${checkIn.kind === 'day' ? checkIn.note : ''}`
        moments.set(word, (moments.get(word) ?? new Set()).add(checkIn.checkedInAt))
      }
      for (const seen of moments.values()) expect(seen.size).toBe(1)
    }
  })
})

describe('accounts', () => {
  it('never sends what another person tapped, and keeps it for them', async () => {
    await open('person-1').enqueue('run', DID)
    const other = open('person-2')
    await other.enqueue('swim', DID)
    await other.flush()
    expect(sentEvents()).toEqual(['swim'])
    await other.clear()
    const again = open('person-1')
    await again.flush()
    expect(sentEvents()).toEqual(['swim', 'run'])
  })
})

describe('clear', () => {
  it('forgets everything, on the phone too', async () => {
    const queue = open()
    await queue.enqueue('run', DID)
    await queue.clear()
    expect(queue.list()).toEqual({ loaded: true, waiting: [], refused: [], unreadable: [] })
    expect(disk.entries.size).toBe(0)
  })

  it('rejects when it could not, and still holds them', async () => {
    const queue = open()
    await queue.enqueue('run', DID)
    disk.full = true
    await expect(queue.clear()).rejects.toThrow('disk full')
    expect(waitingEvents(queue)).toEqual(['run'])
  })

  it('stays cleared when an answer comes in later', async () => {
    const queue = open()
    await queue.enqueue('run', DID)
    server.fail = () => ({ kind: 'refused', status: 404, code: 'not_found' })
    const gate = createGate()
    server.answerAfter = gate.opened
    const flushed = queue.flush()
    await settled()
    await queue.clear()
    gate.open()
    await flushed
    expect(queue.list()).toMatchObject({ waiting: [], refused: [] })
    expect(disk.entries.size).toBe(0)
  })
})

describe('stop', () => {
  it('finishes the writes under way, then takes, sends and writes nothing', async () => {
    const queue = open()
    const saving = queue.enqueue('run', DID)
    await queue.stop()
    await saving
    const before = [...disk.entries]
    await expect(queue.enqueue('swim', DID)).rejects.toThrow('stopped')
    await expect(queue.clear()).rejects.toThrow('stopped')
    expect(await queue.flush()).toMatchObject({ stopped: 'closed', retryAt: null })
    expect(server.calls).toEqual([])
    expect([...disk.entries]).toEqual(before)
  })

  it("believes no refusal that comes in later: it may answer the next person's token", async () => {
    const queue = open()
    await queue.enqueue('run', DID)
    await queue.enqueue('swim', DID)
    server.fail = () => ({ kind: 'refused', status: 404, code: 'not_found' })
    const gate = createGate()
    server.answerAfter = gate.opened
    const flushed = queue.flush()
    await settled()
    await queue.stop()
    gate.open()
    expect(await flushed).toEqual({ sent: [], refused: [], stopped: 'closed', retryAt: null })
    expect(sentEvents()).toEqual(['run'])
    server.fail = () => undefined
    expect((await open().flush()).sent).toHaveLength(2)
  })

  it('leaves the list alone when a refusal is dismissed later', async () => {
    const queue = open()
    await queue.enqueue('run', DID)
    server.fail = () => ({ kind: 'refused', status: 404, code: 'not_found' })
    await queue.flush()
    await queue.stop()
    await queue.dismiss(queue.list().refused[0]!)
    const reopened = open()
    await settled()
    expect(reopened.list().refused).toHaveLength(1)
  })
})

describe('subscribe', () => {
  it('tells of each change, and gives the same list until the next', async () => {
    const queue = open()
    await settled()
    const changed = jest.fn()
    const unsubscribe = queue.subscribe(changed)
    expect(queue.list()).toBe(queue.list())
    const before = queue.list()
    await queue.enqueue('run', DID)
    expect(changed).toHaveBeenCalledTimes(1)
    expect(queue.list()).not.toBe(before)
    await queue.flush()
    expect(changed).toHaveBeenCalledTimes(2)
    await queue.flush()
    expect(changed).toHaveBeenCalledTimes(2)
    unsubscribe()
    await queue.enqueue('run', DID)
    expect(changed).toHaveBeenCalledTimes(2)
  })
})

it('uses the clock of the phone by default', async () => {
  const queue = createCheckInQueue({ store: disk.store, account: 'person-1', send: server.send })
  await queue.enqueue('run', DID)
  const tapped = Date.parse(queue.list().waiting[0]!.checkIn.checkedInAt)
  expect(Math.abs(Date.now() - tapped)).toBeLessThan(5_000)
})
