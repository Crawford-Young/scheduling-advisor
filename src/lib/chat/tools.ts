import { tool, jsonSchema, type Tool } from 'ai'
import { z } from 'zod'
import { and, asc, eq, gte, lt } from 'drizzle-orm'
import { db } from '@/db'
import { events } from '@/db/schema'
import { localWeekBounds } from '@/lib/weekly-fit'
import { listHabits, type Habit } from '@/lib/habits'
import { formatSeriesLabel } from '@/lib/pattern-label'
import { getSeriesForUser, type SeriesRowDb } from '@/server/queries/series'
import { getUserEvents, type EventRowDb } from '@/server/queries/events'
import { createEvent, updateEvent, deleteEvent } from '@/server/actions/events'
import { createEvents } from '@/server/actions/chat-mutations'

export const CHAT_TOOL_NAMES = [
  'getWeekSchedule',
  'getHabits',
  'createEvent',
  'createEvents',
  'updateEvent',
  'deleteEvent',
  'proposeAction',
  'proposeEvent',
  'showWeekCalendar',
  'showScheduleSuggestion',
  'showLifeBalance',
] as const

export type ChatToolName = (typeof CHAT_TOOL_NAMES)[number]
export type ChatToolSet = Record<ChatToolName, Tool>

// The model reads habit patterns in compact 24-hour form.
const HABIT_LABEL_USE_24H = true

/** One habit as the getHabits tool reports it — plain JSON for the model. */
export interface HabitToolSummary {
  readonly kind: 'series' | 'event'
  readonly id: string
  readonly title: string
  readonly pattern: string
  readonly weeklyTarget: number | null
  readonly completedThisWeek: number
  readonly nextEventAt: string | null
}

function toHabitToolSummary(habit: Habit<SeriesRowDb, EventRowDb>): HabitToolSummary {
  const pattern =
    habit.kind === 'series'
      ? formatSeriesLabel(habit.series, HABIT_LABEL_USE_24H)
      : habit.event.startAt === null
        ? 'one-off, unscheduled'
        : `one-off ${habit.event.startAt.toISOString()}`
  return {
    kind: habit.kind,
    id: habit.id,
    title: habit.title,
    pattern,
    weeklyTarget: habit.fit.target,
    completedThisWeek: habit.fit.completed,
    nextEventAt: habit.nextStartAt?.toISOString() ?? null,
  }
}

const eventInputSchema = z.object({
  title: z.string(),
  startAt: z.string().optional().describe('ISO 8601 start instant'),
  endAt: z.string().optional().describe('ISO 8601 end instant'),
  allDay: z.boolean().optional(),
  color: z.string().optional(),
  location: z.string().optional(),
  description: z.string().optional(),
})

/**
 * Chat tool factory. `userId` is the route's already-authenticated session id
 * (never client-supplied) and is used ONLY to scope the getWeekSchedule and
 * getHabits reads;
 * every mutation tool delegates to a 'use server' action that re-derives
 * identity from auth() itself.
 */
export function buildChatTools(userId: string): ChatToolSet {
  return {
    // ── Data tools ──────────────────────────────────────────────────────────
    getWeekSchedule: tool({
      description:
        "Get this user's events for the week containing the given date. Prefer the context block for the current week; call this only for other weeks.",
      inputSchema: z.object({
        weekStart: z.string().describe('ISO date of any day inside the desired week'),
      }),
      execute: async ({ weekStart }) => {
        const { start, end } = localWeekBounds(new Date(weekStart))
        const weekEvents = await db
          .select()
          .from(events)
          .where(
            and(eq(events.userId, userId), gte(events.startAt, start), lt(events.startAt, end)),
          )
          .orderBy(asc(events.startAt))
        return { weekStart: start.toISOString(), events: weekEvents }
      },
    }),
    getHabits: tool({
      description:
        "Get this user's habits: every tracked repeating series and tracked one-off event, with its pattern, weekly target, sessions completed this week and next session. There is no tool to create a habit; propose the sessions with proposeEvent.",
      inputSchema: z.object({}),
      execute: async () => {
        const [series, allEvents] = await Promise.all([getSeriesForUser(userId), getUserEvents()])
        return listHabits(series, allEvents, new Date()).map(toHabitToolSummary)
      },
    }),
    // ── Display tools ───────────────────────────────────────────────────────
    showWeekCalendar: tool({
      description: 'Display a week calendar view',
      inputSchema: jsonSchema({
        type: 'object',
        properties: {
          weekStart: { type: 'string' },
          events: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                title: { type: 'string' },
                start: { type: 'string' },
                end: { type: 'string' },
                type: { type: 'string', enum: ['calendar', 'event', 'habit'] },
              },
              required: ['id', 'title', 'start', 'end', 'type'],
            },
          },
        },
        required: ['weekStart', 'events'],
      }),
      execute: async (props) => props,
    }),
    showScheduleSuggestion: tool({
      description: 'Display scheduling time slot suggestions',
      inputSchema: jsonSchema({
        type: 'object',
        properties: {
          taskId: { type: 'string' },
          taskTitle: { type: 'string' },
          slots: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                start: { type: 'string' },
                end: { type: 'string' },
                label: { type: 'string' },
              },
              required: ['start', 'end', 'label'],
            },
          },
        },
        required: ['taskId', 'taskTitle', 'slots'],
      }),
      execute: async (props) => props,
    }),
    showLifeBalance: tool({
      description:
        'Display a life balance pie chart. Populate categories from the minutes spent across this week’s events and habits.',
      inputSchema: jsonSchema({
        type: 'object',
        properties: {
          categories: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                label: { type: 'string' },
                minutes: { type: 'number' },
                color: { type: 'string' },
              },
              required: ['label', 'minutes', 'color'],
            },
          },
        },
        required: ['categories'],
      }),
      execute: async (props) => props,
    }),
    // ── Propose tool ────────────────────────────────────────────────────────
    proposeAction: tool({
      description:
        'Propose an action for user confirmation before executing. ALWAYS call this before any mutation. Renders an ActionConfirmCard in the UI.',
      inputSchema: z.object({
        action: z.string(),
        entityType: z.enum(['event']),
        entityId: z.string().optional(),
        date: z.string().optional(),
        time: z.string().optional(),
        detail: z.string().optional(),
      }),
      execute: async (props) => props,
    }),
    proposeEvent: tool({
      description:
        'Propose a calendar event for user approval. ALWAYS use this for calendar events instead of proposeAction/createEvent. Renders an approval card with a day preview. The event is created only after the user approves. For a repeated/recurring request ("every weekday", "daily for a month"), make ONE call with the recurrence fields — NEVER multiple proposeEvent calls for individual occurrences. Set `recurrence` to daily/weekly/monthly. recurrenceCount: for weekly = number of WEEKS the pattern repeats; for daily = number of days; for monthly = number of months. Use recurrenceDays only for weekly. `date` is the first occurrence.',
      inputSchema: z
        .object({
          title: z.string().min(1),
          date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
          start: z.string().regex(/^\d{2}:\d{2}$/),
          end: z.string().regex(/^\d{2}:\d{2}$/),
          description: z.string().optional(),
          recurrence: z.enum(['daily', 'weekly', 'monthly']).optional(),
          recurrenceDays: z
            .array(z.enum(['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']))
            .optional(),
          recurrenceCount: z.number().int().min(2).max(52).optional(),
        })
        .refine((v) => v.end > v.start, { message: 'end must be after start' }),
      execute: async (props) => props,
    }),
    // ── Mutation tools (only after [CONFIRM]) ───────────────────────────────
    createEvent: tool({
      description: 'Create a single standalone event on the calendar.',
      inputSchema: eventInputSchema,
      execute: async (props) => createEvent(props),
    }),
    createEvents: tool({
      description:
        'Create several independent events in one call (e.g. a workout on Mon/Wed/Fri). Each event is its own standalone row — there is no recurrence linkage between them.',
      inputSchema: z.object({ events: z.array(eventInputSchema).min(1) }),
      execute: async (props) => createEvents(props),
    }),
    updateEvent: tool({
      description:
        'Edit a single event. Only the provided fields change; siblings are never touched.',
      inputSchema: eventInputSchema.partial().extend({
        id: z.string(),
        status: z.enum(['pending', 'completed']).optional(),
        locked: z.boolean().optional(),
      }),
      execute: async (props) => updateEvent(props),
    }),
    deleteEvent: tool({
      description: 'Delete a single event.',
      inputSchema: z.object({ id: z.string() }),
      execute: async (props) => deleteEvent(props),
    }),
  }
}

export function pickTools(all: ChatToolSet, names: readonly ChatToolName[]): Record<string, Tool> {
  return Object.fromEntries(names.map((n) => [n, all[n]]))
}
