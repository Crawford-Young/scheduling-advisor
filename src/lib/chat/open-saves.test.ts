import { describe, expect, it, vi } from 'vitest'
import { openSaveCount, openSavesSettled, subscribeToOpenSaves, trackOpenSave } from './open-saves'
import { reportError } from '@/lib/report-error'

vi.mock('@/lib/report-error', () => ({ reportError: vi.fn() }))

function openSave(): { readonly save: Promise<void>; readonly answer: () => void } {
  let answer!: () => void
  const save = new Promise<void>((resolve) => {
    answer = resolve
  })
  return { save, answer }
}

describe('open saves', () => {
  it('counts the open saves of one conversation, and forgets each as it answers', async () => {
    const first = openSave()
    const second = openSave()
    trackOpenSave('conv-1', first.save)
    trackOpenSave('conv-2', second.save)
    expect(openSaveCount('conv-1')).toBe(1)
    expect(openSaveCount('conv-3')).toBe(0)
    first.answer()
    await openSavesSettled('conv-1')
    expect(openSaveCount('conv-1')).toBe(0)
    expect(openSaveCount('conv-2')).toBe(1)
    second.answer()
    await openSavesSettled('conv-2')
    expect(openSaveCount('conv-2')).toBe(0)
  })

  it('settles only once a save started meanwhile has answered too', async () => {
    const first = openSave()
    const second = openSave()
    const settled = vi.fn()
    trackOpenSave('conv-1', first.save)
    const waiting = openSavesSettled('conv-1').then(settled)
    trackOpenSave('conv-1', second.save)
    first.answer()
    await first.save
    await new Promise((resolve) => setTimeout(resolve))
    expect(settled).not.toHaveBeenCalled()
    second.answer()
    await waiting
    expect(openSaveCount('conv-1')).toBe(0)
  })

  it('tells its listeners of each start and answer, until they leave', async () => {
    const listener = vi.fn()
    const leave = subscribeToOpenSaves(listener)
    const { save, answer } = openSave()
    trackOpenSave('conv-1', save)
    expect(listener).toHaveBeenCalledTimes(1)
    answer()
    await openSavesSettled('conv-1')
    expect(listener).toHaveBeenCalledTimes(2)
    leave()
    trackOpenSave('conv-1', Promise.resolve())
    await openSavesSettled('conv-1')
    expect(listener).toHaveBeenCalledTimes(2)
  })

  // The page's error reporter hears of a rejection nothing handled.
  it('forgets a save that rejects, reported once and never unhandled', async () => {
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    const failure = new Error('no')
    trackOpenSave('conv-1', Promise.reject(failure))
    expect(openSaveCount('conv-1')).toBe(1)
    await openSavesSettled('conv-1')
    await new Promise((resolve) => setTimeout(resolve))
    process.off('unhandledRejection', unhandled)
    expect(openSaveCount('conv-1')).toBe(0)
    expect(unhandled).not.toHaveBeenCalled()
    expect(reportError).toHaveBeenCalledExactlyOnceWith(failure)
  })
})
