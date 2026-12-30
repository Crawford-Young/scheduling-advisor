import type { SaveCheckInRequest } from '@/api/contract'
import type { ApiFailure } from '@/data/source'
import type { CheckIn, ItemResult } from '@/pure/types'

import {
  createCheckInQueue,
  type CheckInQueue,
  type FlushResult,
  type TappedCheckIn,
} from './check-in-queue'
import { storedListText, type StoredList } from './stored-list'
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
/** Whether person-1 is the one signed in. */
let current: boolean

/** The app opened, on what is on the phone. */
function open(account = 'person-1'): CheckInQueue {
  return createCheckInQueue({
    store: disk.store,
    account,
    send: server.send,
    isCurrent: () => current,
    now: clock.now,
  })
}

/** What an earlier run of the app left on the phone. */
function leave(list: Partial<StoredList>): void {
  const text = storedListText({ waiting: [], refused: [], unreadable: [], ...list })
  disk.entries.set('cybond.check-ins.person-1', text)
}
const at = (tapped: TappedCheckIn, checkedInAt: string): SaveCheckInRequest => ({
  ...tapped,
  checkedInAt,
})

const waitingEvents = (queue: CheckInQueue): string[] =>
  queue.list().waiting.map(({ eventId }) => eventId)
const sentEvents = (): string[] => server.calls.map(({ eventId }) => eventId)
const inSeconds = (seconds: number): number => clock.now().getTime() + seconds * 1000

beforeEach(() => {
  clock = createClock()
  disk = createDisk()
  server = createFakeServer(clock.now)
  current = true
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
    ['after the clock was set back by just under 5 minutes', -299.999, '2027-01-05T18:00:00.001Z'],
    ['after the clock was set back by 5 minutes', -300, '2027-01-05T17:55:00.000Z'],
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

describe('a session check-in', () => {
  const TAKEN = { ok: true }
  const NOT_TAKEN = { ok: false, code: 'session_check_in_exists' }

  it('that waits is not replaced by a yes or no, and the caller learns why', async () => {
    const queue = open()
    expect(await queue.enqueue('gym', SESSION)).toEqual(TAKEN)
    server.fail = () => OFFLINE
    await queue.flush()
    clock.advance(5)
    const before = queue.list()
    expect(await queue.enqueue('gym', DID)).toEqual(NOT_TAKEN)
    expect(queue.list()).toBe(before)
    expect(await queue.enqueue('run', DID)).toEqual(TAKEN)
    server.fail = () => undefined
    expect((await queue.flush({ retryNow: true })).refused).toEqual([])
    expect(server.stored.get('gym')).toMatchObject(SESSION)
  })

  it('on its way is not replaced by a yes or no either, however its request ends', async () => {
    const queue = open()
    await queue.enqueue('gym', SESSION)
    server.fail = () => OFFLINE
    const gate = createGate()
    server.answerAfter = gate.opened
    const flushed = queue.flush()
    await settled()
    clock.advance(5)
    expect(await queue.enqueue('gym', DID)).toEqual(NOT_TAKEN)
    gate.open()
    await flushed
    expect(queue.list()).toMatchObject({ waiting: [{ checkIn: SESSION }], refused: [] })
  })

  it('replaces a yes or no and an older session check-in', async () => {
    const queue = open()
    await queue.enqueue('gym', DID)
    await queue.enqueue('gym', SESSION)
    expect(queue.list().waiting).toMatchObject([{ checkIn: SESSION }])
    const newer: TappedCheckIn = { kind: 'session', routeId: 'gym', results: [] }
    expect(await queue.enqueue('gym', newer)).toEqual(TAKEN)
    expect(queue.list().waiting).toMatchObject([{ checkIn: newer }])
  })

  it('wins over a yes or no when the list is read, and the newest of each kind stays', async () => {
    const older = at({ ...SESSION, routeId: 'old' }, '2027-01-05T16:00:00.000Z')
    const newer = at(SESSION, '2027-01-05T16:30:00.000Z')
    const day = at(DID, '2027-01-05T17:00:00.000Z')
    const lastDay = at(DIDNT, '2027-01-05T17:30:00.000Z')
    leave({
      waiting: [
        { eventId: 'gym', checkIn: older },
        { eventId: 'gym', checkIn: newer },
        { eventId: 'gym', checkIn: day },
        { eventId: 'run', checkIn: day },
        { eventId: 'run', checkIn: lastDay },
      ],
    })
    const queue = open()
    await settled()
    expect(queue.list().waiting).toEqual([
      { eventId: 'gym', checkIn: newer },
      { eventId: 'run', checkIn: lastDay },
    ])
  })
})

describe('a session check-in the server kept a newer one than', () => {
  const LATER = '2027-01-05T19:00:00.000Z'
  const NEWER_DAY: CheckIn = { kind: 'day', answer: 'didnt', note: null, checkedInAt: LATER }
  const TAPPED = '2027-01-05T18:00:00.000Z'

  /** Sends `tapped`, which the server answers with `kept_newer` and what it holds. */
  async function answered(tapped: TappedCheckIn, held: CheckIn): Promise<CheckInQueue> {
    const queue = createCheckInQueue({
      store: disk.store,
      account: 'person-1',
      send: () => Promise.resolve({ ok: true, data: { outcome: 'kept_newer', checkIn: held } }),
      isCurrent: () => true,
      now: clock.now,
    })
    await queue.enqueue('gym', tapped)
    const { sent, refused } = await queue.flush()
    expect(sent).toEqual([{ eventId: 'gym', outcome: 'kept_newer', checkIn: held }])
    expect(refused).toEqual([])
    expect(queue.list().waiting).toEqual([])
    return queue
  }

  it('is told with its results until dismissed, over a restart too', async () => {
    await answered(SESSION, NEWER_DAY)
    const refusal = { eventId: 'gym', checkIn: at(SESSION, TAPPED), code: 'kept_newer' }
    const reopened = open()
    await settled()
    expect(reopened.list()).toMatchObject({ refused: [refusal], unreadable: [] })
    await reopened.dismiss(reopened.list().refused[0]!)
    const again = open()
    await settled()
    expect(again.list().refused).toEqual([])
  })

  it.each<[string, Partial<Extract<CheckIn, { kind: 'session' }>>]>([
    ['moment', { checkedInAt: LATER }],
    ['results', { results: [{ itemId: 'squat', status: 'skipped' }] }],
  ])('is told when the one kept has another %s', async (_, other) => {
    const held: CheckIn = {
      kind: 'session',
      answer: 'did',
      routeId: 'gym',
      results: RESULTS,
      checkedInAt: TAPPED,
      ...other,
    }
    expect((await answered(SESSION, held)).list().refused).toHaveLength(1)
  })

  it('is not told when the one kept is the same, however it is written', async () => {
    const held: CheckIn = {
      checkedInAt: '2027-01-05T18:00:00Z',
      results: [
        {
          actual: { weight: '20 kg', reps: [5, 5], kind: 'sets' },
          status: 'done',
          itemId: 'squat',
        },
      ],
      routeId: 'gym',
      answer: 'did',
      kind: 'session',
    }
    expect((await answered(SESSION, held)).list().refused).toEqual([])
  })

  it('is not told for a yes or no', async () => {
    expect((await answered(DID, NEWER_DAY)).list().refused).toEqual([])
  })

  it('stays forgotten when the list was cleared before the answer', async () => {
    const queue = open()
    await queue.enqueue('gym', SESSION)
    server.stored.set('gym', NEWER_DAY)
    const gate = createGate()
    server.answerAfter = gate.opened
    const flushed = queue.flush()
    await settled()
    await queue.clear()
    gate.open()
    expect((await flushed).sent).toMatchObject([{ outcome: 'kept_newer' }])
    expect(queue.list().refused).toEqual([])
    expect(disk.entries.size).toBe(0)
  })
})

describe('a refusal', () => {
  const PLAN_MISMATCH: ApiFailure = { kind: 'refused', status: 409, code: 'plan_mismatch' }

  it.each<[string, TappedCheckIn, TappedCheckIn]>([
    ['a yes or no', DID, DIDNT],
    ['a yes or no, by a session check-in', DID, SESSION],
    ['a session check-in', SESSION, SESSION],
  ])('is dropped once the event is saved: %s', async (_, first, second) => {
    const queue = open()
    server.fail = () => PLAN_MISMATCH
    await queue.enqueue('gym', first)
    await queue.enqueue('run', first)
    await queue.flush()
    server.fail = () => undefined
    await queue.enqueue('gym', second)
    await queue.flush()
    expect(queue.list()).toMatchObject({ waiting: [], refused: [{ eventId: 'run' }] })
  })

  it('of a session check-in outlives a saved yes or no: it holds the results', async () => {
    const queue = open()
    server.fail = () => PLAN_MISMATCH
    await queue.enqueue('gym', SESSION)
    await queue.flush()
    server.fail = () => undefined
    await queue.enqueue('gym', DID)
    expect((await queue.flush()).sent).toMatchObject([{ outcome: 'saved' }])
    expect(queue.list().refused).toMatchObject([{ checkIn: SESSION }])
  })

  it('stays when the server kept a newer check-in than the one sent', async () => {
    const queue = open()
    server.fail = () => PLAN_MISMATCH
    await queue.enqueue('run', DID)
    await queue.flush()
    server.fail = () => undefined
    const checkedInAt = '2027-01-05T19:00:00.000Z'
    server.stored.set('run', { kind: 'day', answer: 'did', note: null, checkedInAt })
    await queue.enqueue('run', DIDNT)
    clock.advance(7200)
    expect((await queue.flush()).sent).toMatchObject([{ outcome: 'kept_newer' }])
    expect(queue.list().refused).toHaveLength(1)
  })

  it('dismissed before the list was read writes nothing', async () => {
    await open().enqueue('run', DID)
    disk.locked = true
    const queue = open()
    await settled()
    disk.locked = false
    await queue.dismiss({ eventId: 'swim', checkIn: at(DID, '2027-01-05T17:00:00.000Z') })
    await queue.dismissUnreadable()
    expect(queue.list().loaded).toBe(false)
    const reopened = open()
    await settled()
    expect(waitingEvents(reopened)).toEqual(['run'])
  })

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
        : OFFLINE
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
    expect(queue.list()).toMatchObject({
      waiting: [
        { eventId: 'swim', checkIn: DIDNT },
        { eventId: 'run', checkIn: DIDNT },
      ],
      refused: [{ eventId: 'run', checkIn: DID }],
    })
  })

  it('says the clock is ahead, and a new tap after it was set right goes through', async () => {
    let ahead = 3_600_000
    const phone = (): Date => new Date(clock.now().getTime() + ahead)
    const queue = createCheckInQueue({
      store: disk.store,
      account: 'person-1',
      send: server.send,
      isCurrent: () => true,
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
      isCurrent: () => true,
      now: clock.now,
    })
    await queue.enqueue('run', DID)
    expect(await queue.flush()).toMatchObject({ stopped: 'offline', retryAt: inSeconds(5) })
    expect(waitingEvents(queue)).toEqual(['run'])
  })
})

describe("another person's token", () => {
  it('is never used: nothing is sent once the account is not the current one', async () => {
    const queue = open()
    await queue.enqueue('run', DID)
    current = false
    expect(await queue.flush()).toEqual({
      sent: [],
      refused: [],
      stopped: 'unauthorized',
      retryAt: null,
    })
    expect(server.calls).toEqual([])
    expect(waitingEvents(queue)).toEqual(['run'])
    current = true
    expect((await queue.flush()).sent).toHaveLength(1)
  })

  it.each<[string, ApiFailure | undefined]>([
    ['a refusal', { kind: 'refused', status: 404, code: 'not_found' }],
    ['a yes', undefined],
  ])('may have got the answer, so %s drops nothing', async (_, failure) => {
    const queue = open()
    await queue.enqueue('run', DID)
    await queue.enqueue('swim', DID)
    server.fail = () => failure
    const gate = createGate()
    server.answerAfter = gate.opened
    const flushed = queue.flush()
    await settled()
    current = false
    gate.open()
    expect(await flushed).toEqual({
      sent: [],
      refused: [],
      stopped: 'unauthorized',
      retryAt: null,
    })
    expect(sentEvents()).toEqual(['run'])
    expect(waitingEvents(queue)).toEqual(['run', 'swim'])
  })
})

describe('onAnswer', () => {
  it('is told of each final answer, and has done its part before the list lets go', async () => {
    const queue = open()
    const told: unknown[] = []
    const gate = createGate()
    const stop = queue.onAnswer(async ({ eventId, request, held }) => {
      told.push([eventId, request.kind, held?.outcome])
      await gate.opened
    })
    await queue.enqueue('run', DID)
    const round = queue.flush()
    await settled()
    expect(told).toEqual([['run', 'day', 'saved']])
    expect(queue.list().waiting).toHaveLength(1)
    gate.open()
    await round
    expect(queue.list().waiting).toEqual([])

    server.fail = () => ({ kind: 'refused', status: 404, code: 'not_found' })
    await queue.enqueue('swim', DID)
    await queue.flush()
    expect(told.at(-1)).toEqual(['swim', 'day', undefined])

    // A refused one stays in the list as long.
    let isListed: boolean | undefined
    const stopLooking = queue.onAnswer(async () => {
      await settled()
      isListed = queue.list().waiting.length === 1
    })
    await queue.enqueue('swim', DID)
    await queue.flush()
    stopLooking()
    expect(isListed).toBe(true)
    told.pop()

    // None that waits on, and none once it is stopped.
    server.fail = () => OFFLINE
    await queue.enqueue('gym', DID)
    await queue.flush()
    server.fail = () => undefined
    stop()
    await queue.flush({ retryNow: true })
    expect(told).toHaveLength(2)
  })

  it('goes on when a listener fails', async () => {
    const queue = open()
    queue.onAnswer(() => Promise.reject(new Error('listener')))
    await queue.enqueue('run', DID)
    expect((await queue.flush()).sent).toHaveLength(1)
    expect(queue.list().waiting).toEqual([])
  })
})

describe('onRound', () => {
  it('tells of each round once when it begins, whoever joins it, until it is stopped', async () => {
    const queue = open()
    const rounds: Promise<FlushResult>[] = []
    const stop = queue.onRound((round) => void rounds.push(round))
    await queue.enqueue('run', DID)
    expect(rounds).toEqual([])

    const first = queue.flush()
    const joined = queue.flush({ retryNow: true })
    expect(rounds).toHaveLength(1)
    await Promise.all([first, joined])
    expect((await rounds[0])?.sent).toMatchObject([{ eventId: 'run' }])

    await queue.flush()
    expect(rounds).toHaveLength(2)
    stop()
    await queue.flush()
    expect(rounds).toHaveLength(2)
  })
})

describe('an error thrown in a round', () => {
  it('by a send that throws at once counts as no network, and jams nothing', async () => {
    let broken = true
    const queue = createCheckInQueue({
      store: disk.store,
      account: 'person-1',
      send: (eventId, checkIn) => {
        if (broken) throw new Error('broken')
        return server.send(eventId, checkIn)
      },
      isCurrent: () => true,
      now: clock.now,
    })
    await queue.enqueue('run', DID)
    expect(await queue.flush()).toMatchObject({ stopped: 'offline', retryAt: inSeconds(5) })
    broken = false
    expect((await queue.flush({ retryNow: true })).sent).toHaveLength(1)
  })

  it('by a listener reaches neither the other listeners, the caller nor the round', async () => {
    const queue = open()
    await settled()
    const changed = jest.fn()
    queue.subscribe(() => {
      throw new Error('listener')
    })
    queue.subscribe(changed)
    const told = jest.fn()
    queue.onRound(() => {
      throw new Error('listener')
    })
    queue.onRound(told)
    expect(await queue.enqueue('run', DID)).toEqual({ ok: true })
    expect((await queue.flush()).sent).toHaveLength(1)
    expect(told).toHaveBeenCalledTimes(1)
    expect(changed).toHaveBeenCalledTimes(2)
    expect(queue.list().waiting).toEqual([])
  })

  it('by the clock ends that round only, and what was on its way can be replaced', async () => {
    let broken = false
    const queue = createCheckInQueue({
      store: disk.store,
      account: 'person-1',
      send: server.send,
      isCurrent: () => true,
      now: () => {
        if (broken) throw new Error('clock')
        return clock.now()
      },
    })
    await queue.enqueue('run', DID)
    const gate = createGate()
    server.answerAfter = gate.opened
    server.fail = () => ({ kind: 'unreadable', status: 200 })
    const flushed = queue.flush()
    await settled()
    broken = true
    gate.open()
    await expect(flushed).rejects.toThrow('clock')
    broken = false
    server.fail = () => undefined
    await queue.enqueue('run', DIDNT)
    expect(queue.list().waiting).toHaveLength(1)
    expect((await queue.flush()).sent).toHaveLength(1)
  })
})

describe('when it tries again', () => {
  it('tries once more when asked to during a request that then finds no network', async () => {
    const queue = open()
    await queue.enqueue('run', DID)
    let answers = 0
    server.fail = () => (++answers === 1 ? OFFLINE : undefined)
    const gate = createGate()
    server.answerAfter = gate.opened
    const flushed = queue.flush()
    await settled()
    void queue.flush({ retryNow: true })
    gate.open()
    expect(await flushed).toMatchObject({ stopped: null, sent: [{ eventId: 'run' }] })
    expect(server.calls).toHaveLength(2)
  })

  it('tries only once more in a round, however often it is asked', async () => {
    const queue = open()
    await queue.enqueue('run', DID)
    server.fail = () => {
      void queue.flush({ retryNow: true })
      return OFFLINE
    }
    expect(await queue.flush()).toMatchObject({ stopped: 'offline', retryAt: inSeconds(5) })
    expect(server.calls).toHaveLength(2)
  })

  it('does not try again for a request to try at once that began the round', async () => {
    const queue = open()
    await queue.enqueue('run', DID)
    server.fail = () => OFFLINE
    await queue.flush({ retryNow: true })
    expect(server.calls).toHaveLength(1)
  })

  it('forgets a request to try at once when its round is over', async () => {
    const queue = open()
    await queue.enqueue('run', DID)
    server.fail = () => OFFLINE
    await queue.flush({ retryNow: true })
    expect(await queue.flush()).toMatchObject({ stopped: null, retryAt: inSeconds(5) })
    expect(server.calls).toHaveLength(1)
  })

  it.each([
    [0, 5],
    [4, 5],
    [6, 6],
    [899, 899],
    [901, 900],
    [31_536_000, 900],
  ])('takes a Retry-After of %i s as %i s', async (retryAfterSec, seconds) => {
    const queue = open()
    await queue.enqueue('run', DID)
    server.fail = () => ({ ...LIMITED, retryAfterSec })
    expect((await queue.flush()).retryAt).toBe(inSeconds(seconds))
  })

  it.each<[string, ApiFailure]>([
    ['a refusal', { kind: 'refused', status: 404, code: 'not_found' }],
    ['a server error', SERVER_ERROR],
  ])('starts from the shortest wait for the network again after %s', async (_, answer) => {
    const queue = open()
    await queue.enqueue('run', DID)
    server.fail = () => OFFLINE
    await queue.flush()
    await queue.enqueue('swim', DID)
    server.fail = ({ eventId }) => (eventId === 'run' ? answer : OFFLINE)
    expect(await queue.flush({ retryNow: true })).toMatchObject({
      stopped: 'offline',
      retryAt: inSeconds(5),
    })
  })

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

  it('still tries again when a plain flush follows the request to, before the answer', async () => {
    const queue = open()
    await queue.enqueue('run', DID)
    server.fail = () => (server.calls.length === 1 ? OFFLINE : undefined)
    const gate = createGate()
    server.answerAfter = gate.opened
    const flushed = queue.flush()
    await settled()
    void queue.flush({ retryNow: true })
    void queue.flush()
    gate.open()
    expect((await flushed).sent).toHaveLength(1)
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

describe('a check-in whose answer can never be read', () => {
  const UNREADABLE: ApiFailure = { kind: 'unreadable', status: 200 }
  const DAY = 86_400

  /** Each try in a new run of the app, evenly spread. */
  async function tryTimes(times: number, seconds: number): Promise<CheckInQueue> {
    let queue = open()
    for (let count = 0; count < times; count += 1) {
      if (count > 0) clock.advance(seconds / (times - 1))
      queue = open()
      await queue.flush()
    }
    return queue
  }

  it('is stuck after 10 tries over a day, and still tried until it is through', async () => {
    await open().enqueue('run', DID)
    server.fail = () => UNREADABLE
    const queue = await tryTimes(10, DAY)
    expect(queue.list().waiting).toMatchObject([{ eventId: 'run', stuck: true }])
    const reopened = open()
    await reopened.flush()
    expect(reopened.list().waiting).toMatchObject([{ eventId: 'run', stuck: true }])
    expect(server.calls).toHaveLength(11)
    server.fail = () => undefined
    expect((await reopened.flush({ retryNow: true })).sent).toHaveLength(1)
    expect(reopened.list().waiting).toEqual([])
  })

  it.each([
    ['9 tries', 9, DAY],
    ['less than a day', 10, DAY - 9],
  ])('is not stuck after %s', async (_, times, seconds) => {
    await open().enqueue('run', DID)
    server.fail = () => UNREADABLE
    const queue = await tryTimes(times, seconds)
    expect(server.calls).toHaveLength(times)
    expect(queue.list().waiting[0]!.stuck).toBeUndefined()
  })

  it('is tried once a round, and the others keep their place', async () => {
    const queue = open()
    await queue.enqueue('run', DID)
    await queue.enqueue('swim', DID)
    server.fail = () => (server.calls.length < 9 ? UNREADABLE : undefined)
    await queue.flush({ retryNow: true })
    expect(sentEvents()).toEqual(['run', 'swim'])
    expect(waitingEvents(queue)).toEqual(['run', 'swim'])
  })

  it('counts the day from the first answer after a clock far ahead was put right', async () => {
    await open().enqueue('run', DID)
    server.fail = () => UNREADABLE
    clock.advance(2 * DAY)
    await open().flush()
    clock.advance(-2 * DAY)
    const queue = await tryTimes(9, DAY)
    expect(queue.list().waiting).toMatchObject([{ stuck: true }])
  })

  it('is not stuck for any other failure', async () => {
    await open().enqueue('run', DID)
    server.fail = () => SERVER_ERROR
    const queue = await tryTimes(12, DAY)
    expect(queue.list().waiting[0]!.stuck).toBeUndefined()
  })
})

describe('what cannot be read', () => {
  it('is dismissed without touching what waits or was refused', async () => {
    const run = { eventId: 'run', checkIn: at(DID, '2027-01-05T17:00:00.000Z') }
    leave({ waiting: [run], refused: [run], unreadable: ['broken'] })
    const queue = open()
    await settled()
    await queue.dismissUnreadable()
    const left = { loaded: true, waiting: [run], refused: [run], unreadable: [] }
    expect(queue.list()).toEqual(left)
    const reopened = open()
    await settled()
    expect(reopened.list()).toEqual(left)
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
      isCurrent: () => true,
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

  it('forgets refusals and what cannot be read, in memory too', async () => {
    const run = { eventId: 'run', checkIn: at(DID, '2027-01-05T17:00:00.000Z') }
    leave({ refused: [run], unreadable: ['broken'] })
    const queue = open()
    await settled()
    expect(queue.list()).toMatchObject({ refused: [run], unreadable: ['broken'] })
    await queue.clear()
    expect(queue.list()).toEqual({ loaded: true, waiting: [], refused: [], unreadable: [] })
  })

  it.each<[string, ApiFailure | undefined]>([
    ['a yes', undefined],
    ['no network', OFFLINE],
    ['a server error', SERVER_ERROR],
    ['an answer it cannot read', { kind: 'unreadable', status: 200 }],
  ])('writes nothing back when a request on its way ends in %s', async (_, failure) => {
    const queue = open()
    await queue.enqueue('run', DID)
    server.fail = () => failure
    const gate = createGate()
    server.answerAfter = gate.opened
    const flushed = queue.flush()
    await settled()
    await queue.clear()
    gate.open()
    await flushed
    expect(queue.list().waiting).toEqual([])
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

describe('take', () => {
  const MORNING = '2027-01-05T08:00:00.000Z'
  const older: StoredList = {
    waiting: [
      { eventId: 'run', checkIn: at(DIDNT, MORNING) },
      { eventId: 'gym', checkIn: at(SESSION, MORNING) },
    ],
    refused: [{ eventId: 'swim', checkIn: at(DID, MORNING), code: 'not_found' }],
    unreadable: ['made up'],
  }

  it('puts an older list in front, each with its own moment, and the later answer wins', async () => {
    const queue = open()
    await queue.enqueue('run', DID)
    await queue.take(older)
    expect(waitingEvents(queue)).toEqual(['gym', 'run'])
    expect(queue.list()).toMatchObject({ refused: older.refused, unreadable: older.unreadable })
    const reopened = open()
    await reopened.flush()
    expect(server.calls).toEqual([
      { eventId: 'gym', checkIn: at(SESSION, MORNING) },
      { eventId: 'run', checkIn: at(DID, '2027-01-05T18:00:00.000Z') },
    ])
  })

  it('rejects when it could not be saved, and takes nothing', async () => {
    const queue = open()
    await settled()
    disk.full = true
    await expect(queue.take(older)).rejects.toThrow('disk full')
    expect(queue.list().waiting).toEqual([])
  })

  it('takes nothing once it is stopped', async () => {
    const queue = open()
    await queue.stop()
    await expect(queue.take(older)).rejects.toThrow('stopped')
    expect(disk.entries.size).toBe(0)
  })
})

describe('stop', () => {
  it('finishes the writes under way, then takes, sends and writes nothing', async () => {
    const queue = open()
    const saving = queue.enqueue('run', DID)
    await queue.stop()
    expect([...disk.entries.values()].join()).toContain('"run"')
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
  const queue = createCheckInQueue({
    store: disk.store,
    account: 'person-1',
    send: server.send,
    isCurrent: () => true,
  })
  await queue.enqueue('run', DID)
  const tapped = Date.parse(queue.list().waiting[0]!.checkIn.checkedInAt)
  expect(Math.abs(Date.now() - tapped)).toBeLessThan(5_000)
})
