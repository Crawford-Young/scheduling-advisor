// The parts of the extension platform this extension uses, written out by hand:
// the published typings would be one more package for a handful of calls.

/** An event a listener can be added to. */
export interface ChromeEvent<Listener> {
  addListener(listener: Listener): void
}

export interface StorageArea {
  get(keys: readonly string[]): Promise<Record<string, unknown>>
  set(items: Readonly<Record<string, unknown>>): Promise<void>
  remove(keys: readonly string[]): Promise<void>
  setAccessLevel(options: { readonly accessLevel: 'TRUSTED_CONTEXTS' }): Promise<void>
}

export interface Alarm {
  readonly name: string
  /** When it fires next, in milliseconds. */
  readonly scheduledTime: number
}

export interface AlarmTiming {
  readonly when?: number
  readonly periodInMinutes?: number
}

export interface PermissionSet {
  readonly origins?: readonly string[]
}

export interface RuleCondition {
  readonly resourceTypes: readonly string[]
  readonly requestDomains?: readonly string[]
  readonly excludedRequestDomains?: readonly string[]
  readonly initiatorDomains?: readonly string[]
  readonly excludedInitiatorDomains?: readonly string[]
}

export interface RuleAction {
  readonly type: 'allow' | 'block' | 'redirect'
  readonly redirect?: { readonly extensionPath: string }
}

export interface Rule {
  readonly id: number
  readonly priority: number
  readonly action: RuleAction
  readonly condition: RuleCondition
}

export interface RuleUpdate {
  readonly removeRuleIds: readonly number[]
  readonly addRules: readonly Rule[]
}

export interface MessageSender {
  readonly id?: string
}

export type MessageListener = (
  message: unknown,
  sender: MessageSender,
  sendResponse: (reply: unknown) => void,
) => boolean

export interface Tab {
  readonly id?: number
  /** Told only for a site the extension has access to. */
  readonly url?: string
}

export interface TabChange {
  readonly url?: string
}

export interface ChromeApi {
  readonly action: { readonly onClicked: ChromeEvent<() => void> }
  readonly alarms: {
    create(name: string, timing: AlarmTiming): Promise<void>
    clear(name: string): Promise<boolean>
    get(name: string): Promise<Alarm | undefined>
    readonly onAlarm: ChromeEvent<(alarm: Pick<Alarm, 'name'>) => void>
  }
  readonly declarativeNetRequest: {
    getDynamicRules(): Promise<readonly { readonly id: number }[]>
    updateDynamicRules(update: RuleUpdate): Promise<void>
  }
  readonly identity: {
    getRedirectURL(path: string): string
    launchWebAuthFlow(details: {
      readonly url: string
      readonly interactive: boolean
    }): Promise<string | undefined>
  }
  readonly permissions: {
    contains(permissions: PermissionSet): Promise<boolean>
    getAll(): Promise<PermissionSet>
    request(permissions: PermissionSet): Promise<boolean>
    remove(permissions: PermissionSet): Promise<boolean>
    readonly onAdded: ChromeEvent<() => void>
    readonly onRemoved: ChromeEvent<() => void>
  }
  readonly runtime: {
    readonly id: string
    getURL(path: string): string
    openOptionsPage(): Promise<void>
    sendMessage(message: unknown): Promise<unknown>
    readonly onInstalled: ChromeEvent<(details: { readonly reason: string }) => void>
    readonly onStartup: ChromeEvent<() => void>
    readonly onMessage: ChromeEvent<MessageListener>
  }
  readonly storage: {
    readonly local: StorageArea
    /** In memory: it outlives the service worker and ends with the browser. */
    readonly session: StorageArea
    readonly onChanged: ChromeEvent<() => void>
  }
  readonly tabs: {
    query(filter: Readonly<Record<string, never>>): Promise<readonly Tab[]>
    update(tabId: number, properties: { readonly url: string }): Promise<unknown>
    readonly onUpdated: ChromeEvent<(tabId: number, change: TabChange) => void>
  }
}
