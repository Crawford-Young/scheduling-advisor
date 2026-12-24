## What

Updates `@crawfordyoung/ui` from 0.56.0 to 0.61.2. Held class: design, new dependency version. Refs #138.

- `tailwind.config.ts` mirrors the library's 19 new or changed colour keys.
- Density overrides the library now covers are gone. The event editor marks a time invalid only when it is the wrong one.
- Docs name library identifiers instead of bundled file line numbers, which change with every release.
- Five first-run tests wait for step 2 before pressing its Next. On a busy machine one of them could press step 1's, still disabled while it saved.

What looks or acts different:

- Control borders and the muted, success and warning text have more contrast.
- A pressed toggle is a tint. The library also gives it an accent border; the calendar's view buttons and the day-rating buttons keep their neutral one. The switch's off track is darker.
- Focus rings show for keyboard focus only. In forced-colours mode a focused calendar day has a clear outline.
- The library sheet's close button moved (the event editor places its own, as before), and the chat button lost its tinted shadow.
- Touch areas are larger. All-day events are at least 44px tall on touch.
- The default font stacks changed.
- New on touch: while a selection exists in the calendar, a tap adds or removes an event.
- Long menus and selects scroll inside a maximum height. Chart tooltips wrap.
- Toasts follow the app's theme. Before, they followed the device's, so a dark app on a light device showed a light toast.
- The Day, Month and Year selects above the profile week and Cy's week card draw their own box and arrow.
- Badges that are not links or buttons no longer change colour on hover.
- An event's popover can be scrolled from the keyboard when it is taller than the screen, and long words in it wrap.
- A feedback screenshot shows inner scroll areas where they were scrolled to.

The app keeps its own filter that leaves `display: none` nodes out of a feedback screenshot. On a dense week, measured on 0.60.0, the library alone skips 15 of the 156 hidden wrappers. With the app's filter a capture took 2.4 to 2.7 s in three runs, without it 4.5 to 5.3 s.

Before and after, dark and light, at 1280px and 390px. The toast pictures are taken with the device set to the opposite theme. The event editor and Cy popup pictures are from 0.61.2 on this branch. The others were taken on 0.61.1, before the last two merges of main; 0.61.2 changes only the forced-colours outline.

<details><summary>Event editor</summary>

![Event editor, dark, 1280px](https://raw.githubusercontent.com/Crawford-Young/scheduling-advisor/7bae91c0ae778540633ae6bb8d1217566404a995/ui-library-0-61-1-2026-12-24/editor-dark-1280.png)
![Event editor, light, 1280px](https://raw.githubusercontent.com/Crawford-Young/scheduling-advisor/7bae91c0ae778540633ae6bb8d1217566404a995/ui-library-0-61-1-2026-12-24/editor-light-1280.png)
![Event editor, dark, 390px](https://raw.githubusercontent.com/Crawford-Young/scheduling-advisor/7bae91c0ae778540633ae6bb8d1217566404a995/ui-library-0-61-1-2026-12-24/editor-dark-390.png)
![Event editor, light, 390px](https://raw.githubusercontent.com/Crawford-Young/scheduling-advisor/7bae91c0ae778540633ae6bb8d1217566404a995/ui-library-0-61-1-2026-12-24/editor-light-390.png)

</details>

<details><summary>Cy popup</summary>

![Cy popup, dark, 1280px](https://raw.githubusercontent.com/Crawford-Young/scheduling-advisor/7bae91c0ae778540633ae6bb8d1217566404a995/ui-library-0-61-1-2026-12-24/chat-dark-1280.png)
![Cy popup, light, 1280px](https://raw.githubusercontent.com/Crawford-Young/scheduling-advisor/7bae91c0ae778540633ae6bb8d1217566404a995/ui-library-0-61-1-2026-12-24/chat-light-1280.png)
![Cy popup, dark, 390px](https://raw.githubusercontent.com/Crawford-Young/scheduling-advisor/7bae91c0ae778540633ae6bb8d1217566404a995/ui-library-0-61-1-2026-12-24/chat-dark-390.png)
![Cy popup, light, 390px](https://raw.githubusercontent.com/Crawford-Young/scheduling-advisor/7bae91c0ae778540633ae6bb8d1217566404a995/ui-library-0-61-1-2026-12-24/chat-light-390.png)

</details>

<details><summary>Toast</summary>

![Toast, dark, 1280px](https://raw.githubusercontent.com/Crawford-Young/scheduling-advisor/5cc76b6b9cf1b3e16ad8b0c6eb6eca8bf8486172/ui-library-0-61-1-2026-12-24/toast-dark-1280.png)
![Toast, light, 1280px](https://raw.githubusercontent.com/Crawford-Young/scheduling-advisor/5cc76b6b9cf1b3e16ad8b0c6eb6eca8bf8486172/ui-library-0-61-1-2026-12-24/toast-light-1280.png)
![Toast, dark, 390px](https://raw.githubusercontent.com/Crawford-Young/scheduling-advisor/5cc76b6b9cf1b3e16ad8b0c6eb6eca8bf8486172/ui-library-0-61-1-2026-12-24/toast-dark-390.png)
![Toast, light, 390px](https://raw.githubusercontent.com/Crawford-Young/scheduling-advisor/5cc76b6b9cf1b3e16ad8b0c6eb6eca8bf8486172/ui-library-0-61-1-2026-12-24/toast-light-390.png)

</details>

<details><summary>Profile week selects</summary>

![Profile week selects, dark, 1280px](https://raw.githubusercontent.com/Crawford-Young/scheduling-advisor/5cc76b6b9cf1b3e16ad8b0c6eb6eca8bf8486172/ui-library-0-61-1-2026-12-24/profile-dark-1280.png)
![Profile week selects, light, 1280px](https://raw.githubusercontent.com/Crawford-Young/scheduling-advisor/5cc76b6b9cf1b3e16ad8b0c6eb6eca8bf8486172/ui-library-0-61-1-2026-12-24/profile-light-1280.png)
![Profile week selects, dark, 390px](https://raw.githubusercontent.com/Crawford-Young/scheduling-advisor/5cc76b6b9cf1b3e16ad8b0c6eb6eca8bf8486172/ui-library-0-61-1-2026-12-24/profile-dark-390.png)
![Profile week selects, light, 390px](https://raw.githubusercontent.com/Crawford-Young/scheduling-advisor/5cc76b6b9cf1b3e16ad8b0c6eb6eca8bf8486172/ui-library-0-61-1-2026-12-24/profile-light-390.png)

</details>

<details><summary>Calendar</summary>

![Calendar, dark, 1280px](https://raw.githubusercontent.com/Crawford-Young/scheduling-advisor/5cc76b6b9cf1b3e16ad8b0c6eb6eca8bf8486172/ui-library-0-61-1-2026-12-24/calendar-dark-1280.png)
![Calendar, light, 1280px](https://raw.githubusercontent.com/Crawford-Young/scheduling-advisor/5cc76b6b9cf1b3e16ad8b0c6eb6eca8bf8486172/ui-library-0-61-1-2026-12-24/calendar-light-1280.png)
![Calendar, dark, 390px](https://raw.githubusercontent.com/Crawford-Young/scheduling-advisor/5cc76b6b9cf1b3e16ad8b0c6eb6eca8bf8486172/ui-library-0-61-1-2026-12-24/calendar-dark-390.png)
![Calendar, light, 390px](https://raw.githubusercontent.com/Crawford-Young/scheduling-advisor/5cc76b6b9cf1b3e16ad8b0c6eb6eca8bf8486172/ui-library-0-61-1-2026-12-24/calendar-light-390.png)

</details>

<details><summary>Settings</summary>

![Settings, dark, 1280px](https://raw.githubusercontent.com/Crawford-Young/scheduling-advisor/5cc76b6b9cf1b3e16ad8b0c6eb6eca8bf8486172/ui-library-0-61-1-2026-12-24/settings-dark-1280.png)
![Settings, light, 1280px](https://raw.githubusercontent.com/Crawford-Young/scheduling-advisor/5cc76b6b9cf1b3e16ad8b0c6eb6eca8bf8486172/ui-library-0-61-1-2026-12-24/settings-light-1280.png)
![Settings, dark, 390px](https://raw.githubusercontent.com/Crawford-Young/scheduling-advisor/5cc76b6b9cf1b3e16ad8b0c6eb6eca8bf8486172/ui-library-0-61-1-2026-12-24/settings-dark-390.png)
![Settings, light, 390px](https://raw.githubusercontent.com/Crawford-Young/scheduling-advisor/5cc76b6b9cf1b3e16ad8b0c6eb6eca8bf8486172/ui-library-0-61-1-2026-12-24/settings-light-390.png)

</details>

<details><summary>Events</summary>

![Events, dark, 1280px](https://raw.githubusercontent.com/Crawford-Young/scheduling-advisor/5cc76b6b9cf1b3e16ad8b0c6eb6eca8bf8486172/ui-library-0-61-1-2026-12-24/events-dark-1280.png)
![Events, light, 1280px](https://raw.githubusercontent.com/Crawford-Young/scheduling-advisor/5cc76b6b9cf1b3e16ad8b0c6eb6eca8bf8486172/ui-library-0-61-1-2026-12-24/events-light-1280.png)
![Events, dark, 390px](https://raw.githubusercontent.com/Crawford-Young/scheduling-advisor/5cc76b6b9cf1b3e16ad8b0c6eb6eca8bf8486172/ui-library-0-61-1-2026-12-24/events-dark-390.png)
![Events, light, 390px](https://raw.githubusercontent.com/Crawford-Young/scheduling-advisor/5cc76b6b9cf1b3e16ad8b0c6eb6eca8bf8486172/ui-library-0-61-1-2026-12-24/events-light-390.png)

</details>

<details><summary>New goal</summary>

![New goal, dark, 1280px](https://raw.githubusercontent.com/Crawford-Young/scheduling-advisor/5cc76b6b9cf1b3e16ad8b0c6eb6eca8bf8486172/ui-library-0-61-1-2026-12-24/goal-new-dark-1280.png)
![New goal, light, 1280px](https://raw.githubusercontent.com/Crawford-Young/scheduling-advisor/5cc76b6b9cf1b3e16ad8b0c6eb6eca8bf8486172/ui-library-0-61-1-2026-12-24/goal-new-light-1280.png)
![New goal, dark, 390px](https://raw.githubusercontent.com/Crawford-Young/scheduling-advisor/5cc76b6b9cf1b3e16ad8b0c6eb6eca8bf8486172/ui-library-0-61-1-2026-12-24/goal-new-dark-390.png)
![New goal, light, 390px](https://raw.githubusercontent.com/Crawford-Young/scheduling-advisor/5cc76b6b9cf1b3e16ad8b0c6eb6eca8bf8486172/ui-library-0-61-1-2026-12-24/goal-new-light-390.png)

</details>

<details><summary>Daily check-in</summary>

![Daily check-in, dark, 1280px](https://raw.githubusercontent.com/Crawford-Young/scheduling-advisor/5cc76b6b9cf1b3e16ad8b0c6eb6eca8bf8486172/ui-library-0-61-1-2026-12-24/reflections-dark-1280.png)
![Daily check-in, light, 1280px](https://raw.githubusercontent.com/Crawford-Young/scheduling-advisor/5cc76b6b9cf1b3e16ad8b0c6eb6eca8bf8486172/ui-library-0-61-1-2026-12-24/reflections-light-1280.png)
![Daily check-in, dark, 390px](https://raw.githubusercontent.com/Crawford-Young/scheduling-advisor/5cc76b6b9cf1b3e16ad8b0c6eb6eca8bf8486172/ui-library-0-61-1-2026-12-24/reflections-dark-390.png)
![Daily check-in, light, 390px](https://raw.githubusercontent.com/Crawford-Young/scheduling-advisor/5cc76b6b9cf1b3e16ad8b0c6eb6eca8bf8486172/ui-library-0-61-1-2026-12-24/reflections-light-390.png)

</details>


## Verified

On 0207e9e2, which has main at 53f4e3c9:

- `just lint` and `just typecheck`: no errors.
- `just test`: 20,356 passed. 100% statements, functions and lines, 99.77% branches.
- Signed-in e2e for the calendar, event editor, templates, chat, delete account, gear, settings, first run, tokens, sidebar, toasts, touch targets and accessibility: 387 passed on 84a2fb31. The one commit after it changes a unit test only.
- The full `just e2e` run, 729 passed, was on 0a84724e, two merges of main earlier.
- Automated reviews passed on 0a84724e and 58cccd56. They are not the owner's approval. The last merge has not been reviewed yet.

## Not covered

- The full e2e suite was not run locally on this head; CI runs it.
- Touch selection was tested in an emulated phone, not on a real one.
- A real Safari or iPhone was not checked. The WebKit fixes (selects in dark mode and the vertical "N events continue" strip) were read in the package source, not seen in WebKit.
- The clearer focus outline in forced-colours mode (0.61.2) was read in the package source, not seen on a device in that mode.
- The library's rows-per-page select appears on no page of this app. The app's own selects in goals are unchanged.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_018yskHYTG6Pb9SnnfkwCcdA
