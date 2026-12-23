import { FEEDBACK_WIDGET_ATTR, captureFeedbackScreenshot } from '@/lib/ui'

/**
 * The report screenshot, rendered without what the viewport crop would throw away. The library
 * clones and styles every node of the document before it crops, so a dense week (one chip per
 * event) cost seconds of capture before the dialog could open (#935). An absolutely positioned
 * element lies outside the flow, so dropping it moves nothing else; the library already leaves
 * out any element carrying its widget attribute, so the ones fully outside the window carry it
 * for the length of the capture.
 */
export async function captureViewportScreenshot(): Promise<string> {
  const skipped = markOffscreenAbsolutes()
  try {
    return await captureFeedbackScreenshot()
  } finally {
    for (const element of skipped) element.removeAttribute(FEEDBACK_WIDGET_ATTR)
  }
}

function markOffscreenAbsolutes(): readonly Element[] {
  const marked: Element[] = []
  for (const element of document.body.querySelectorAll('*')) {
    if (element.hasAttribute(FEEDBACK_WIDGET_ATTR)) continue
    if (getComputedStyle(element).position !== 'absolute') continue
    const rect = element.getBoundingClientRect()
    // An empty box can still show what overflows it, and absolute children are judged on their own.
    const isEmpty = rect.left === rect.right || rect.top === rect.bottom
    if (!isEmpty && isOutsideViewport(rect)) {
      element.setAttribute(FEEDBACK_WIDGET_ATTR, '')
      marked.push(element)
    }
  }
  return marked
}

function isOutsideViewport(rect: DOMRect): boolean {
  return (
    rect.bottom <= 0 ||
    rect.right <= 0 ||
    rect.top >= window.innerHeight ||
    rect.left >= window.innerWidth
  )
}
