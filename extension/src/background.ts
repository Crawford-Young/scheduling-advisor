import './zod-jitless'
import { createBlocker, EDGE_ALARM } from './blocker'
import type { ChromeApi } from './chrome-api'
import { CHECK_EVERY_MINUTES, MINUTE_MS } from './config'
import type { Replies, Request } from './messages'

// The service worker: which browser event leads to which act of the blocker.
// Every listener is added while the script first runs, or the browser would not
// start the worker for it.

declare const chrome: ChromeApi

const CHECK_ALARM = 'check'

const { locks } = navigator
const blocker = createBlocker({
  chrome,
  fetch: (input, init) => fetch(input, init),
  locks: { request: async (name, run) => await locks.request(name, run) },
  now: Date.now,
})

const answers: { readonly [Asked in Request]: () => Promise<Replies[Asked]> } = {
  snapshot: async () => {
    await blocker.apply()
    return blocker.snapshot()
  },
  check: async () => {
    await blocker.check()
    return blocker.snapshot()
  },
  pause: blocker.pause,
  signIn: blocker.signIn,
  signOut: blocker.signOut,
}

const isRequest = (message: unknown): message is Request =>
  typeof message === 'string' && Object.hasOwn(answers, message)

chrome.alarms.onAlarm.addListener(async ({ name }) => {
  // At an edge the rules follow the clock at once. The open tabs wait for the
  // check, which may tell of an event that goes on.
  if (name === EDGE_ALARM) await blocker.apply()
  await blocker.check()
})

chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  if (reason === 'install') await chrome.runtime.openOptionsPage()
  await blocker.check()
})
chrome.runtime.onStartup.addListener(blocker.check)

chrome.permissions.onAdded.addListener(async () => {
  await blocker.apply()
  await blocker.guardTabs()
})
chrome.permissions.onRemoved.addListener(blocker.apply)

chrome.tabs.onUpdated.addListener(async (tabId, { url }) => {
  if (url !== undefined) await blocker.guardTab(tabId, url)
})

chrome.action.onClicked.addListener(() => chrome.runtime.openOptionsPage())

chrome.runtime.onMessage.addListener((message, { id }, sendResponse) => {
  if (id !== chrome.runtime.id || !isRequest(message)) return false
  void answers[message]().then(sendResponse)
  return true
})

async function start(): Promise<void> {
  await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' })
  // The browser can lose an alarm, and one set before the clock went back is far
  // ahead. Any other keeps its own time.
  const next = (await chrome.alarms.get(CHECK_ALARM))?.scheduledTime ?? Infinity
  if (next - Date.now() > CHECK_EVERY_MINUTES * MINUTE_MS) {
    await chrome.alarms.create(CHECK_ALARM, { periodInMinutes: CHECK_EVERY_MINUTES })
  }
  await blocker.apply()
}

void start()
