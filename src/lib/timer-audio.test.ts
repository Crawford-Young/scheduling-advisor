import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TimerSegment } from './session-timer'

type AudioModule = typeof import('./timer-audio')

const WORK: TimerSegment = { label: 'Hold 1 of 2', seconds: 30, kind: 'work' }
const WORK_2: TimerSegment = { label: 'Hold 2 of 2', seconds: 30, kind: 'work' }
const REST: TimerSegment = { label: 'Rest', seconds: 10, kind: 'rest' }
const SWITCH: TimerSegment = { label: 'Switch sides', seconds: 5, kind: 'switch' }

interface Tone {
  readonly frequency: number
  readonly at: number
}

class FakeAudioContext {
  static instances: FakeAudioContext[] = []
  state: 'running' | 'suspended' = 'suspended'
  readonly currentTime = 10
  readonly destination = {}
  readonly tones: Tone[] = []
  readonly resume = vi.fn(() => {
    this.state = 'running'
    return Promise.resolve()
  })

  constructor() {
    FakeAudioContext.instances.push(this)
  }

  createOscillator() {
    const osc = {
      type: '',
      frequency: { value: 0 },
      connect: vi.fn(),
      start: (at: number) => this.tones.push({ frequency: osc.frequency.value, at }),
      stop: vi.fn(),
    }
    return osc
  }

  createGain() {
    return {
      gain: { setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() },
      connect: vi.fn(),
    }
  }
}

async function load(): Promise<AudioModule> {
  vi.resetModules()
  return import('./timer-audio')
}

function frequencies(): number[] {
  return FakeAudioContext.instances[0]!.tones.map((t) => t.frequency)
}

beforeEach(() => {
  FakeAudioContext.instances = []
  vi.stubGlobal('AudioContext', FakeAudioContext)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('timer audio — context', () => {
  it('creates no audio context until unlocked, and plays nothing before then', async () => {
    const audio = await load()
    audio.playSegmentCue(WORK, REST)
    audio.playDoneCue()
    expect(FakeAudioContext.instances).toHaveLength(0)
  })

  it('creates one context on unlock and resumes it when suspended', async () => {
    const audio = await load()
    audio.unlockTimerAudio()
    audio.unlockTimerAudio()
    expect(FakeAudioContext.instances).toHaveLength(1)
    expect(FakeAudioContext.instances[0]!.resume).toHaveBeenCalledTimes(1)
  })

  it('falls back to the prefixed constructor', async () => {
    vi.stubGlobal('AudioContext', undefined)
    vi.stubGlobal('webkitAudioContext', FakeAudioContext)
    const audio = await load()
    audio.unlockTimerAudio()
    expect(FakeAudioContext.instances).toHaveLength(1)
  })

  it('does nothing when the browser has no Web Audio', async () => {
    vi.stubGlobal('AudioContext', undefined)
    const audio = await load()
    expect(() => {
      audio.unlockTimerAudio()
      audio.playDoneCue()
    }).not.toThrow()
  })

  it('stays silent when the context cannot be created', async () => {
    vi.stubGlobal(
      'AudioContext',
      class {
        constructor() {
          throw new Error('blocked')
        }
      },
    )
    const audio = await load()
    expect(() => {
      audio.unlockTimerAudio()
      audio.playSegmentCue(WORK, REST)
    }).not.toThrow()
  })

  it('swallows a refused resume, so it never reaches the rejection reporter', async () => {
    const audio = await load()
    audio.unlockTimerAudio()
    const ctx = FakeAudioContext.instances[0]!
    ctx.state = 'suspended'
    // A plain function: a vi.fn would attach its own handlers to the promise.
    let calls = 0
    Object.assign(ctx, {
      resume: () => {
        calls++
        return Promise.reject(new Error('not allowed'))
      },
    })
    const onUnhandled = vi.fn()
    process.on('unhandledRejection', onUnhandled)

    audio.unlockTimerAudio()
    await new Promise((resolve) => setTimeout(resolve, 20))

    process.off('unhandledRejection', onUnhandled)
    expect(calls).toBe(1)
    expect(onUnhandled).not.toHaveBeenCalled()
  })

  it('swallows a failure while scheduling a tone', async () => {
    const audio = await load()
    audio.unlockTimerAudio()
    FakeAudioContext.instances[0]!.createOscillator = () => {
      throw new Error('closed')
    }
    expect(() => audio.playDoneCue()).not.toThrow()
  })
})

describe('timer audio — cues', () => {
  it('double-beeps on a switch', async () => {
    const audio = await load()
    audio.unlockTimerAudio()
    audio.playSegmentCue(WORK, SWITCH)
    const tones = FakeAudioContext.instances[0]!.tones
    expect(tones).toHaveLength(2)
    expect(tones[0]!.frequency).toBe(tones[1]!.frequency)
    expect(tones[1]!.at).toBeGreaterThan(tones[0]!.at)
  })

  it('double-beeps when work follows work', async () => {
    const audio = await load()
    audio.unlockTimerAudio()
    audio.playSegmentCue(WORK, WORK_2)
    expect(frequencies()).toHaveLength(2)
  })

  it('plays one low tone for rest and one high tone for work after a rest', async () => {
    const audio = await load()
    audio.unlockTimerAudio()
    audio.playSegmentCue(WORK, REST)
    audio.playSegmentCue(REST, WORK)
    const [low, high] = frequencies()
    expect(frequencies()).toHaveLength(2)
    expect(high!).toBeGreaterThan(low!)
  })

  it('plays one short tone when a run starts', async () => {
    const audio = await load()
    audio.unlockTimerAudio()
    audio.playStartCue()
    expect(frequencies()).toHaveLength(1)
  })

  it('plays a rising triple when done', async () => {
    const audio = await load()
    audio.unlockTimerAudio()
    audio.playDoneCue()
    const [a, b, c] = frequencies()
    expect(frequencies()).toHaveLength(3)
    expect(b!).toBeGreaterThan(a!)
    expect(c!).toBeGreaterThan(b!)
  })
})
