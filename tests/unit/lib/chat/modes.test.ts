import { describe, it, expect, vi } from 'vitest'

vi.mock('@/lib/chat/model-tiers', () => ({
  MODEL_TIERS: {
    sonnet: {
      tier: 'sonnet',
      model: { modelId: 'claude-sonnet-5-6' },
      multiplier: 1,
      label: 'Sonnet',
    },
    opus: { tier: 'opus', model: { modelId: 'claude-opus-5-6' }, multiplier: 2, label: 'Opus' },
  },
}))
vi.mock('@/lib/chat/context-builder', () => ({
  buildContextBlock: vi.fn().mockResolvedValue('CTX'),
}))
// tools.ts pulls in server-side modules (transitively '@/auth'/'@/db') purely to
// build CHAT_TOOL_NAMES/buildChatTools; mock those out so this unit test stays
// isolated from the real module graph.
vi.mock('@/db', () => ({ db: { select: vi.fn() } }))
// The Retry guard is tools-retry.test.ts's concern; its reads need the whole schema.
vi.mock('@/server/chat-retry-guard', () => ({}))
vi.mock('@/server/chat-series-changes', () => ({ listWeekSeries: async () => [] }))
vi.mock('@/db/schema', () => ({ eventSeries: {}, events: {} }))
vi.mock('drizzle-orm', () => ({
  getTableColumns: (table: object) => table,
  and: vi.fn(),
  eq: vi.fn(),
  gte: vi.fn(),
  lt: vi.fn(),
  asc: vi.fn(),
}))
vi.mock('@/server/queries/series', () => ({ getSeriesForUser: vi.fn() }))
vi.mock('@/server/queries/events', () => ({ getUserEventsFor: vi.fn() }))
vi.mock('@/server/queries/cy-goals', () => ({ getCyGoals: vi.fn(), getCyMeasure: vi.fn() }))
vi.mock('@/server/queries/cy-templates', () => ({
  getCyTemplates: vi.fn(),
  applyCyTemplate: vi.fn(),
}))
vi.mock('@/server/core/events', () => ({ createEventFor: vi.fn() }))
vi.mock('@/server/chat-event-writes', () => ({
  CHAT_FIXED_REFUSAL: 'That event is fixed; you can change it yourself.',
  CHAT_GOAL_DONE_REFUSAL: 'That event marks one of your goals as done.',
  updateChatEvent: vi.fn(),
  deleteChatEvent: vi.fn(),
}))
vi.mock('@/lib/rate-limit-guard', () => ({ checkRateLimit: vi.fn(async () => 'ok') }))
vi.mock('@/server/core/create-events', () => ({ createEventsFor: vi.fn() }))

import { getMode } from '@/lib/chat/modes'
import { toolNamesFor } from '@/lib/chat/modes/advisor-core'
import { buildContextBlock } from '@/lib/chat/context-builder'
import { createTurnRefs } from '@/lib/chat/turn-refs'
import { CHAT_TOOL_NAMES } from '@/lib/chat/tools'

describe('mode registry (habits model)', () => {
  it('advisor: sonnet, all tools except the direct event-create pair and getGear (offered per person), persisted, a 30-row history window, maxSteps 5', () => {
    const m = getMode('advisor')
    expect((m.model as { modelId: string }).modelId).toBe('claude-sonnet-5-6')
    // Advisor drops createEvent/createEvents — calendar events go through
    // proposeEvent for user approval (the card creates them).
    const expectedTools = CHAT_TOOL_NAMES.filter(
      (t) => t !== 'createEvent' && t !== 'createEvents' && t !== 'getGear',
    )
    expect([...m.toolNames].sort()).toEqual([...expectedTools].sort())
    expect(m.toolNames).toContain('proposeEvent')
    expect(m.toolNames).toContain('proposeHabit')
    expect(m.toolNames).toContain('getGoals')
    expect(m.toolNames).toContain('getTemplates')
    expect(m.toolNames).toContain('proposeMeasureEntry')
    expect(m.toolNames).not.toContain('createEvent')
    expect(m.toolNames).not.toContain('createEvents')
    expect(m).toMatchObject({
      persisted: true,
      historyWindow: { rows: 30, block: 15 },
      maxSteps: 5,
    })
  })

  it('adds getGear, last, only for a person with gear', () => {
    const { toolNames } = getMode('advisor')
    expect(toolNamesFor(toolNames, null)).toBe(toolNames)
    expect(toolNamesFor(toolNames, '"Leg day": "Mat"')).toEqual([...toolNames, 'getGear'])
  })

  it('every mode system prompt is stable (no dates) and mentions only allowlisted tools (explicit "never <tool>" call-outs of a disallowed tool are exempt)', () => {
    for (const name of ['advisor'] as const) {
      const m = getMode(name)
      const sys = m.buildSystem()
      expect(sys).not.toMatch(/\d{4}-\d{2}-\d{2}/)
      const mentioned = CHAT_TOOL_NAMES.filter((t) => sys.includes(t))
      for (const t of mentioned) {
        // A prompt may name a disallowed tool only to forbid it (e.g. "never
        // call createEvent directly — use proposeEvent"). Exempt those.
        const negated = new RegExp(`never[^.]*\`?${t}\`?`, 'i').test(sys)
        if (!negated) expect(m.toolNames).toContain(t)
      }
    }
  })

  it('advisor stable prefix carries the fixed-event rule and still no dates (cybond-specs#9)', () => {
    const sys = getMode('advisor').buildSystem()
    expect(sys).toMatch(/plan around fixed events/i)
    expect(sys).not.toMatch(/\d{4}-\d{2}-\d{2}/)
    expect(getMode('advisor').buildSystem()).toBe(sys)
  })

  it('advisor system prompt mentions no killed tool name', () => {
    const sys = getMode('advisor').buildSystem()
    for (const killed of [
      'getUserTasks',
      'getUserCheckIns',
      'markItemComplete',
      'createHabit',
      'createGoal',
      'createTask',
      'createActivity',
      'getActivities',
      'updateItem',
      'createCalendarEvent',
      'showTaskCard',
    ]) {
      expect(sys).not.toContain(killed)
    }
  })

  it("advisor context delegates to buildContextBlock with the request's ref table", async () => {
    const refs = createTurnRefs()
    await expect(getMode('advisor').buildContext('u1', 'UTC', refs)).resolves.toBe('CTX')
    expect(buildContextBlock).toHaveBeenCalledWith('u1', 'UTC', refs)
  })
})
