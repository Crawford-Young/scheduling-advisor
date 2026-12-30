import type { ChromeApi } from './chrome-api'
import type { Snapshot } from './messages'
import { ask, byId, follow, onClick, say } from './page'
import { blockedText, checkedText, createClock, noticeText } from './text'

// The page shown in place of a blocked site. Its address carries the listed
// site's name and nothing else; the address asked for is not kept anywhere.

declare const chrome: ChromeApi

const clock = createClock()
const domain = new URLSearchParams(window.location.search).get('site') ?? ''
const title = byId('title')
const state = byId('state')
const problem = byId('problem')
const checked = byId('checked')
const open = byId('open')
const pause = byId('pause')
const check = byId('check')

function draw(snapshot: Snapshot): void {
  const now = Date.now()
  const text = blockedText(snapshot, domain, now, clock)
  document.title = text.title
  say(title, text.title)
  say(state, text.state)
  say(problem, noticeText(snapshot))
  say(checked, checkedText(snapshot, now, clock))
  say(open, text.open ? `Open ${domain}` : '')
  // Only ever a site on the list: anything else could be written in the address.
  if (text.open) open.setAttribute('href', `https://${domain}/`)
  pause.hidden = !text.pause
}

const redraw = follow(chrome, draw)
onClick(check, async () => {
  await ask(chrome, 'check')
  await redraw()
})
onClick(pause, async () => {
  await ask(chrome, 'pause')
  await redraw()
  // The button is gone now, and the focus with it.
  ;(open.hidden ? check : open).focus()
})
