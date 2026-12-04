/**
 * Dialogs keep the page's 16px phone gutter. The library's dialog content is
 * `w-full` up to `max-w-lg`, so at 390px it ran edge to edge; this caps it at
 * the viewport less 2rem, and from `sm` up restores the library's own cap.
 */
export const DIALOG_GUTTER_CLASS = 'max-w-[calc(100vw-2rem)] sm:max-w-lg'
