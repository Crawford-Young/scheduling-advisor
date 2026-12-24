import { FEEDBACK_WIDGET_ATTR, captureFeedbackScreenshot } from '@/lib/ui'

// What a `<use>` or a `url(#…)` paint elsewhere can draw from (it is named by an id): a hidden or
// offscreen element holding one is kept.
const SVG_SOURCES = 'svg[id], svg [id]'
const SVG_NS = 'http://www.w3.org/2000/svg'
// The library clones an `<svg>` whole, so marks inside one do nothing; a `<style>` computes to
// `display: none` but still styles the page; and the library also drops the node before a widget
// dialog, so a hidden dialog is never marked.
function isNeverMarked(element: Element): boolean {
  return (
    element.namespaceURI === SVG_NS ||
    element.tagName === 'STYLE' ||
    element.getAttribute('role') === 'dialog'
  )
}

/**
 * The report screenshot, rendered without what the viewport crop would throw away. The library
 * clones and styles every node of the document before it crops, so a dense week (one chip per
 * event) cost seconds of capture before the dialog could open (#935). An absolutely positioned
 * element lies outside the flow, so dropping it moves nothing else, and an element that is not
 * displayed has no box at all (a dense week's chips each carry a hidden action cluster, more than
 * half the page's nodes); the library already leaves out any element carrying its widget
 * attribute, so these carry it for the length of the capture.
 */
export async function captureViewportScreenshot(): Promise<string> {
  const skipped = markUnseen()
  try {
    return await captureFeedbackScreenshot()
  } finally {
    for (const element of skipped) element.removeAttribute(FEEDBACK_WIDGET_ATTR)
  }
}

function markUnseen(): readonly Element[] {
  const marked: Element[] = []
  for (const element of document.body.querySelectorAll('*')) {
    if (element.hasAttribute(FEEDBACK_WIDGET_ATTR) || isNeverMarked(element)) continue
    const style = getComputedStyle(element)
    if (!isUndisplayed(style) && !isOffscreenAbsolute(element, style)) continue
    if (element.querySelector(SVG_SOURCES) === null) {
      element.setAttribute(FEEDBACK_WIDGET_ATTR, '')
      marked.push(element)
    }
  }
  return marked
}

function isUndisplayed(style: CSSStyleDeclaration): boolean {
  return style.display === 'none'
}

function isOffscreenAbsolute(element: Element, style: CSSStyleDeclaration): boolean {
  if (style.position !== 'absolute') return false
  const rect = element.getBoundingClientRect()
  // An empty box can still show what overflows it, and absolute children are judged on their own.
  const isEmpty = rect.left === rect.right || rect.top === rect.bottom
  return !isEmpty && isOutsideViewport(rect)
}

function isOutsideViewport(rect: DOMRect): boolean {
  return (
    rect.bottom <= 0 ||
    rect.right <= 0 ||
    rect.top >= window.innerHeight ||
    rect.left >= window.innerWidth
  )
}
