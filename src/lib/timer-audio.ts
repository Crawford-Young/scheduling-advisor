// Short Web Audio tones for the session timer (habits slice 4). The context is
// created lazily by `unlockTimerAudio`, which must run inside the click that
// starts a timer (browser autoplay policy). With no Web Audio, or a context
// that fails, every call is a silent no-op — a cue is never worth an error.

import type { TimerSegment } from './session-timer'

type AudioContextConstructor = new () => AudioContext

const SWITCH_HZ = 700
const REST_HZ = 440
const WORK_HZ = 880
const DONE_HZ = [660, 880, 1100] as const

const BEEP_SEC = 0.18
const BEEP_GAP_SEC = 0.3
const REST_TONE_SEC = 0.35
const WORK_TONE_SEC = 0.3
const START_HZ = 520
const START_TONE_SEC = 0.1
const DONE_OFFSETS_SEC = [0, 0.25, 0.5] as const
const DONE_SHORT_SEC = 0.2
const DONE_LAST_SEC = 0.7

const SILENT_GAIN = 0.0001
const PEAK_GAIN = 0.6
const ATTACK_SEC = 0.02
const STOP_TAIL_SEC = 0.05

let context: AudioContext | null = null

function ignore(): void {}

function audioConstructor(): AudioContextConstructor | undefined {
  const scope = globalThis as typeof globalThis & {
    readonly webkitAudioContext?: AudioContextConstructor
  }
  return scope.AudioContext ?? scope.webkitAudioContext
}

/** Creates (once) and resumes the audio context. Call from a user gesture. */
export function unlockTimerAudio(): void {
  try {
    if (context === null) {
      const Context = audioConstructor()
      if (Context === undefined) return
      context = new Context()
    }
    // A refused resume only means no sound; never let it reach the rejection reporter.
    if (context.state === 'suspended') context.resume().catch(ignore)
  } catch {
    context = null
  }
}

function tone(frequency: number, offsetSec: number, durationSec: number): void {
  if (context === null) return
  try {
    const oscillator = context.createOscillator()
    const gain = context.createGain()
    const at = context.currentTime + offsetSec
    oscillator.type = 'sine'
    oscillator.frequency.value = frequency
    gain.gain.setValueAtTime(SILENT_GAIN, at)
    gain.gain.exponentialRampToValueAtTime(PEAK_GAIN, at + ATTACK_SEC)
    gain.gain.exponentialRampToValueAtTime(SILENT_GAIN, at + durationSec)
    oscillator.connect(gain)
    gain.connect(context.destination)
    oscillator.start(at)
    oscillator.stop(at + durationSec + STOP_TAIL_SEC)
  } catch {
    // A closed or broken context: skip the cue.
  }
}

/**
 * The cue for a new segment: a double beep on a switch or on work straight
 * after work, a low tone for rest, a high tone for work.
 */
export function playSegmentCue(prev: TimerSegment, next: TimerSegment): void {
  if (next.kind === 'switch' || (next.kind === 'work' && prev.kind === 'work')) {
    tone(SWITCH_HZ, 0, BEEP_SEC)
    tone(SWITCH_HZ, BEEP_GAP_SEC, BEEP_SEC)
  } else if (next.kind === 'rest') {
    tone(REST_HZ, 0, REST_TONE_SEC)
  } else {
    tone(WORK_HZ, 0, WORK_TONE_SEC)
  }
}

/** One short tone when a run starts, so it is clear the timer is live. */
export function playStartCue(): void {
  tone(START_HZ, 0, START_TONE_SEC)
}

/** A rising triple when the timer finishes. */
export function playDoneCue(): void {
  const [first, second, third] = DONE_HZ
  const [firstAt, secondAt, thirdAt] = DONE_OFFSETS_SEC
  tone(first, firstAt, DONE_SHORT_SEC)
  tone(second, secondAt, DONE_SHORT_SEC)
  tone(third, thirdAt, DONE_LAST_SEC)
}
