import type {
  Alarm,
  AlarmTiming,
  ChromeApi,
  ChromeEvent,
  MessageListener,
  MessageSender,
  Rule,
  RuleUpdate,
  StorageArea,
  Tab,
  TabChange,
} from '../chrome-api'

// The extension platform as the tests see it: what the browser would keep
// (storage, rules, alarms, granted sites) in plain fields, and every event
// fired by hand. What outlives the service worker outlives a new Blocker too.

const MINUTE_MS = 60_000
export const EXTENSION_ID = 'mpddbpppkbajogekgolakhdlnmbkkmjo'

export interface FakeStorage extends StorageArea {
  readonly items: Record<string, unknown>
  accessLevel: string | null
  onSet: ((items: Readonly<Record<string, unknown>>) => void) | null
}

export function fakeStorage(): FakeStorage {
  const items: Record<string, unknown> = {}
  const area: FakeStorage = {
    items,
    accessLevel: null,
    onSet: null,
    get: async (keys) =>
      structuredClone(
        Object.fromEntries(keys.filter((key) => key in items).map((key) => [key, items[key]])),
      ),
    set: async (values) => {
      Object.assign(items, structuredClone(values))
      area.onSet?.(values)
    },
    remove: async (keys) => {
      for (const key of keys) delete items[key]
    },
    setAccessLevel: async ({ accessLevel }) => {
      area.accessLevel = accessLevel
    },
  }
  return area
}

export class FakeEvent<Args extends readonly unknown[]> implements ChromeEvent<
  (...args: Args) => unknown
> {
  private readonly listeners: ((...args: Args) => unknown)[] = []
  addListener(listener: (...args: Args) => unknown): void {
    this.listeners.push(listener)
  }
  fire(...args: Args): unknown[] {
    return this.listeners.map((listener) => listener(...args))
  }
}

export interface FakeChrome extends ChromeApi {
  readonly area: FakeStorage
  /** Kept while the browser runs: a stopped worker finds it again. */
  readonly session: FakeStorage
  readonly alarmTimes: Map<string, AlarmTiming>
  /** When each alarm fires next. */
  readonly alarmDue: Map<string, number>
  readonly origins: Set<string>
  /** The tabs that are open, with the addresses the extension may know. */
  shownTabs: readonly Tab[]
  readonly openedTabs: { tabId: number; url: string }[]
  rules: readonly Rule[]
  optionsOpened: number
  /** What the sign-in window answers; an Error is what it throws. */
  webAuthFlow: (url: string) => Promise<string | undefined>
  /** What a permission request answers. */
  grantRequests: boolean
  readonly events: {
    readonly clicked: FakeEvent<[]>
    readonly alarm: FakeEvent<[Pick<Alarm, 'name'>]>
    readonly added: FakeEvent<[]>
    readonly removed: FakeEvent<[]>
    readonly installed: FakeEvent<[{ readonly reason: string }]>
    readonly startup: FakeEvent<[]>
    readonly message: FakeEvent<Parameters<MessageListener>>
    readonly stored: FakeEvent<[]>
    readonly tab: FakeEvent<[number, TabChange]>
  }
  /** Sends as a page would and answers what the listener replied. */
  send(message: unknown, sender?: MessageSender): Promise<unknown>
}

export function fakeChrome(): FakeChrome {
  const area = fakeStorage()
  const session = fakeStorage()
  const events: FakeChrome['events'] = {
    clicked: new FakeEvent(),
    alarm: new FakeEvent(),
    added: new FakeEvent(),
    removed: new FakeEvent(),
    installed: new FakeEvent(),
    startup: new FakeEvent(),
    message: new FakeEvent(),
    stored: new FakeEvent(),
    tab: new FakeEvent(),
  }
  const alarmTimes = new Map<string, AlarmTiming>()
  const alarmDue = new Map<string, number>()
  const origins = new Set<string>(['https://cybond.crawfordyoung.dev/*'])
  const fake: FakeChrome = {
    area,
    session,
    events,
    alarmTimes,
    alarmDue,
    origins,
    shownTabs: [],
    openedTabs: [],
    rules: [],
    optionsOpened: 0,
    grantRequests: true,
    webAuthFlow: () => Promise.reject(new Error('The user did not approve access.')),
    send: (message, sender = { id: EXTENSION_ID }) =>
      new Promise((resolve) => {
        const kept = events.message.fire(message, sender, resolve)
        if (!kept.includes(true)) resolve(undefined)
      }),
    action: { onClicked: events.clicked },
    alarms: {
      create: async (name, timing) => {
        alarmTimes.set(name, timing)
        alarmDue.set(name, timing.when ?? Date.now() + timing.periodInMinutes! * MINUTE_MS)
      },
      clear: async (name) => alarmTimes.delete(name),
      get: async (name) => {
        const scheduledTime = alarmDue.get(name)
        return scheduledTime === undefined || !alarmTimes.has(name)
          ? undefined
          : { name, scheduledTime }
      },
      onAlarm: events.alarm,
    },
    declarativeNetRequest: {
      getDynamicRules: async () => fake.rules,
      updateDynamicRules: async ({ removeRuleIds, addRules }: RuleUpdate) => {
        const kept = fake.rules.filter(({ id }) => !removeRuleIds.includes(id))
        const taken = new Set(kept.map(({ id }) => id))
        if (addRules.some(({ id }) => taken.has(id))) throw new Error('duplicate rule id')
        fake.rules = [...kept, ...addRules]
      },
    },
    identity: {
      getRedirectURL: (path) => `https://${EXTENSION_ID}.chromiumapp.org/${path}`,
      launchWebAuthFlow: ({ url }) => fake.webAuthFlow(url),
    },
    permissions: {
      contains: async ({ origins: asked = [] }) => asked.every((origin) => origins.has(origin)),
      getAll: async () => ({ origins: [...origins] }),
      request: async ({ origins: asked = [] }) => {
        if (fake.grantRequests) for (const origin of asked) origins.add(origin)
        return fake.grantRequests
      },
      remove: async ({ origins: asked = [] }) => {
        for (const origin of asked) origins.delete(origin)
        return true
      },
      onAdded: events.added,
      onRemoved: events.removed,
    },
    runtime: {
      id: EXTENSION_ID,
      getURL: (path) => `chrome-extension://${EXTENSION_ID}${path}`,
      openOptionsPage: async () => void (fake.optionsOpened += 1),
      sendMessage: (message) => fake.send(message),
      onInstalled: events.installed,
      onStartup: events.startup,
      onMessage: events.message as ChromeEvent<MessageListener>,
    },
    storage: { local: area, session, onChanged: events.stored },
    tabs: {
      query: async () => fake.shownTabs,
      update: async (tabId, { url }) => fake.openedTabs.push({ tabId, url }),
      onUpdated: events.tab,
    },
  }
  return fake
}

/** `navigator.locks`, exclusive locks only: one holder per name, first come first served. */
export class FakeLocks {
  private readonly tails = new Map<string, Promise<unknown>>()
  request<T>(name: string, run: () => Promise<T>): Promise<T> {
    const before = this.tails.get(name) ?? Promise.resolve()
    const mine = before.then(run, run)
    this.tails.set(
      name,
      mine.catch(() => undefined),
    )
    return mine
  }
}
