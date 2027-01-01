import { render, screen, within } from '@testing-library/react'
import { axe } from 'jest-axe'
import { describe, expect, it } from 'vitest'

import PrivacyPage, { metadata } from './page'

/** The "Google user data" section of the rendered page. */
function googleSection(): HTMLElement {
  return screen.getByRole('heading', { name: 'Google user data' }).parentElement!
}

/** The whole text of the Google user data bullet that starts with `label`. */
function bullet(label: string): string {
  return within(googleSection()).getByText(label).closest('li')!.textContent!
}

describe('PrivacyPage', () => {
  it('renders the policy heading', () => {
    render(<PrivacyPage />)
    expect(screen.getByRole('heading', { name: /privacy policy/i, level: 1 })).toBeInTheDocument()
  })

  it('discloses Google as a third-party ad vendor', () => {
    render(<PrivacyPage />)
    // getAllByText, not getByText: both phrases appear in more than one bullet,
    // and an ancestor <li> matches alongside the text node itself.
    expect(screen.getAllByText(/third-party vendor/i).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/DoubleClick/i).length).toBeGreaterThan(0)
  })

  it('links to the Google ads opt-out', () => {
    render(<PrivacyPage />)
    expect(screen.getByRole('link', { name: /ads settings/i })).toHaveAttribute(
      'href',
      'https://adssettings.google.com',
    )
  })

  it('links to the industry opt-out at aboutads.info', () => {
    render(<PrivacyPage />)
    expect(screen.getByRole('link', { name: /aboutads\.info/i }).getAttribute('href')).toMatch(
      /^https:\/\/www\.aboutads\.info/,
    )
  })

  it('says who sees ads: signed-in members without a paid plan only', () => {
    render(<PrivacyPage />)
    const advertising = screen.getByRole('heading', { name: 'Advertising' }).parentElement!
    expect(advertising.textContent).toMatch(/signed-in members without a paid plan/i)
    expect(advertising.textContent).toMatch(/paid plan see no ads/i)
    expect(advertising.textContent).toMatch(/signed-out visitors see no ads/i)
  })

  it("explains consent in the EEA, the UK and Switzerland through Google's message", () => {
    render(<PrivacyPage />)
    const advertising = screen.getByRole('heading', { name: 'Advertising' }).parentElement!
    expect(advertising.textContent).toMatch(
      /European Economic Area, the United Kingdom or Switzerland/,
    )
    expect(advertising.textContent).toMatch(/Google asks for your consent/i)
  })

  it('discloses account data and session cookies', () => {
    render(<PrivacyPage />)
    expect(screen.getAllByText(/session cookie/i).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/Google account/i).length).toBeGreaterThan(0)
  })

  it('lists the time zone cookie among the cookies it sets', () => {
    render(<PrivacyPage />)
    const cookies = screen.getByRole('heading', { name: 'Cookies' }).parentElement!
    expect(within(cookies).getByText('Time zone cookie.')).toBeInTheDocument()
    expect(cookies.textContent).toMatch(/your device's time zone/i)
    expect(cookies.textContent).toMatch(/not a tracking cookie/i)
  })

  it('says Cy can be sent the gear the person lists', () => {
    render(<PrivacyPage />)
    expect(document.body.textContent).toMatch(
      /If you list gear on your profile page, Cy can look up that list, with the activity titles it sits under, when it helps answer you, and it is then sent to Anthropic too\./,
    )
  })

  it('says Cy can be sent the templates the person saved, with the gear they name', () => {
    render(<PrivacyPage />)
    expect(document.body.textContent).toContain(
      "If you save event templates, Cy can also look them up when it helps answer you: each one's name, title, length, short lines about its details and the gear it needs, which are then sent to Anthropic too.",
    )
  })

  it('says in the Google section that an imported activity can be named in the gear list', () => {
    render(<PrivacyPage />)
    const google = screen.getByRole('heading', { name: 'Google user data' }).closest('section')
    expect(google?.textContent).toMatch(
      /If you mark an activity imported from Google "Uses gear", its title can be sent to Anthropic with your gear list\./,
    )
  })

  describe('the browser extension', () => {
    function extensionText(): string {
      render(<PrivacyPage />)
      const section = screen.getByRole('heading', { name: 'Browser extension' }).closest('section')!
      // The anchor a store listing links to.
      expect(section).toHaveAttribute('id', 'browser-extension')
      return section.textContent!
    }

    it('says what it reads from Cybond, how often, and that it changes nothing', () => {
      const text = extensionText()
      expect(text).toContain('the sites you chose to block, with the event titles that open each')
      expect(text).toContain(
        'the start, end and title of your events in the next 24 hours whose titles match',
      )
      expect(text).toContain('No other events, and no other details of an event')
      expect(text).toContain('It cannot change anything in Cybond')
      expect(text).toContain(
        'It asks about every 5 minutes, and at times in between, such as when your browser starts, when one of those events starts or ends, or when you ask it to',
      )
    })

    it('says what it keeps on the device', () => {
      const text = extensionText()
      expect(text).toContain(
        'your sign-in to Cybond, your blocked sites, the last event times and titles it read, when it last checked, any pause you started and, at most until you close the browser, which tabs it has asked to move',
      )
      expect(text).toContain('stay in the browser')
    })

    it('says that no browsing leaves the device', () => {
      const text = extensionText()
      expect(text).toContain('checked against your list on your device')
      expect(text).toContain(
        'your browser tells it the address of each page you open there. It uses that only to move a blocked page to its own, and does not keep it',
      )
      expect(text).toContain(
        'It needs access to Cybond to read your list, so your browser tells it the addresses of Cybond pages too; it ignores them',
      )
      expect(text).toContain(
        'It never sends the pages you visit, your browsing history, or whether a site was blocked',
      )
      expect(text).toContain('not sold, used for advertising')
    })

    it('says how to remove it, and its access', () => {
      const text = extensionText()
      expect(text).toContain('Remove it in your browser')
      expect(text).toContain('Connected apps')
      expect(text).toContain('Site blocking')
    })
  })

  it('lists blocked sites among what is stored and what deleting the account removes', () => {
    render(<PrivacyPage />)
    const collected = screen.getByRole('heading', { name: 'Information collected' }).parentElement!
    expect(collected.textContent).toMatch(
      /Sites you choose to block, and the event titles that open them, are stored too and are visible only to you\./,
    )
    const deletion = screen.getByRole('heading', { name: 'Data deletion' }).parentElement!
    expect(deletion.textContent).toMatch(/profile, preferences, and blocked sites/)
  })

  it('says in the Google section that an imported event can open a blocked site', () => {
    render(<PrivacyPage />)
    expect(bullet('Browser extension.')).toMatch(
      /its title, start and end time are sent to the extension in your own browser/,
    )
  })

  it('covers GDPR, CCPA, and data deletion', () => {
    render(<PrivacyPage />)
    expect(screen.getByRole('heading', { name: /your rights \(GDPR\)/i })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: /your rights \(CCPA\)/i })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: /data deletion/i })).toBeInTheDocument()
  })

  it('offers a contact address for rights requests', () => {
    render(<PrivacyPage />)
    const contacts = screen.getAllByRole('link', { name: 'hello@crawfordyoung.dev' })
    expect(contacts.length).toBeGreaterThan(0)
    expect(contacts[0]).toHaveAttribute('href', 'mailto:hello@crawfordyoung.dev')
  })

  it('links onward to the terms page', () => {
    render(<PrivacyPage />)
    expect(screen.getByRole('link', { name: /terms of service/i })).toHaveAttribute(
      'href',
      '/terms',
    )
  })

  it('has a Google user data section after Information collected', () => {
    render(<PrivacyPage />)
    const headings = screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)
    const collected = headings.indexOf('Information collected')
    expect(collected).toBeGreaterThan(-1)
    expect(headings[collected + 1]).toBe('Google user data')
  })

  it('states the Google data commitments', () => {
    render(<PrivacyPage />)
    expect(
      screen.getAllByText(/see, create, change, and delete events on Google calendars you own/i)
        .length,
    ).toBeGreaterThan(0)
    expect(document.body.textContent).not.toMatch(/see and edit events/i)
    expect(screen.getAllByText(/not used for advertising/i).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/encrypted/i).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/train AI models/i).length).toBeGreaterThan(0)
  })

  it('names who receives Google data, with no open-ended feature exception', () => {
    render(<PrivacyPage />)
    const shared = bullet('Who it is shared with.')
    expect(shared).toMatch(
      /Google user data is not sold or used for advertising\. Apart from Anthropic, apps you connect yourself, and the providers that host Cybond's servers and database, your Google Calendar data is not sent to anyone else, except to comply with the law or as part of a merger or acquisition with notice to you/i,
    )
    expect(document.body.textContent).not.toMatch(/where needed to provide the feature/i)
    expect(document.body.textContent).not.toMatch(/not transferred to third parties/i)
  })

  it('no longer claims one permission or that no calendar events are stored', () => {
    render(<PrivacyPage />)
    const text = document.body.textContent
    expect(text).not.toMatch(/one permission/i)
    expect(text).not.toMatch(/does not store copies/i)
    expect(text).not.toMatch(/does not copy/i)
  })

  it('names the import and its two read-only permissions under Data accessed', () => {
    render(<PrivacyPage />)
    const section = googleSection()
    expect(section.textContent).toMatch(/when you choose to import events from it/i)
    const accessed = bullet('Data accessed.')
    expect(accessed).toMatch(/two more permissions, both read-only/i)
    expect(accessed).toMatch(/view events on all your calendars/i)
    expect(accessed).toMatch(/see the list of Google calendars you're subscribed to/i)
  })

  it('says what connecting shares about the Google account, and that only its ID is kept', () => {
    render(<PrivacyPage />)
    const accessed = bullet('Data accessed.')
    expect(accessed).toMatch(
      /Connecting also shares which Google account you chose: Google sends its name, email address, and profile image along with the permission/,
    )
    expect(accessed).toMatch(
      /Of those details, connecting keeps only that account's ID, to know which account your calendar comes from/,
    )
    expect(accessed).toMatch(/It can be a different account from the one you sign in with/)
  })

  it('says which calendars are read and which event fields are copied', () => {
    render(<PrivacyPage />)
    const accessed = bullet('Data accessed.')
    expect(accessed).toMatch(/reads events only from the calendars you pick/i)
    expect(accessed).toMatch(/your primary calendar is picked for you; you can untick it/i)
    expect(accessed).toMatch(
      /copies each event's title, start and end time, location, and description, and for a repeating event its repeat pattern/i,
    )
    expect(accessed).toMatch(
      /Google returns other fields too, such as guests, the organizer, and meeting links; Cybond does not store them/i,
    )
  })

  it('describes when the import syncs, without promising a schedule', () => {
    render(<PrivacyPage />)
    const used = bullet('How it is used.')
    expect(used).toMatch(/copying events from the calendars you picked into your Cybond calendar/i)
    expect(used).toMatch(
      /when you open your calendar, or Cy or an app you connected reads your\s+schedule, and the last sync is more than an hour old/i,
    )
    expect(used).toMatch(
      /when you first load the calendar list and it picks your primary calendar/i,
    )
    expect(used).toMatch(/no background schedule/i)
    expect(document.body.textContent).not.toMatch(/hourly|every hour/i)
  })

  it('keeps imported events private to their owner and names who else can read them', () => {
    render(<PrivacyPage />)
    const shared = bullet('Who it is shared with.')
    expect(shared).toMatch(/stored as your own Cybond events, set to private/i)
    expect(shared).toMatch(/unless you change an event's visibility yourself/i)
    expect(shared).toMatch(/Anthropic, the AI provider that runs Cy/i)
    expect(shared).toMatch(
      /when you send Cy a message, your events for the current week \(title, start time, whether each is fixed or completed, and a summary of any details you added\)/i,
    )
    expect(shared).toMatch(
      /are sent to Anthropic, the AI provider that runs Cy, so Cy can answer with your schedule in view/i,
    )
    expect(shared).toMatch(/when Cy looks up your schedule, the events it reads also include/i)
    expect(shared).toMatch(/location and description/i)
    expect(shared).toMatch(/if you connect an app to your Cybond account yourself/i)
    expect(shared).toMatch(/read, change, and delete your events, imported ones included/i)
    expect(shared).toMatch(/remove those apps under Connected apps in Settings/i)
  })

  // The habits and the other series have a cap each, so one "20" is not the sum.
  it('says how many habits and other repeating series go with a message', () => {
    render(<PrivacyPage />)
    const shared = bullet('Who it is shared with.')
    expect(shared).toMatch(
      /up to 20 of your habits \(title, repeat pattern, time, length, end date, weekly target, and how many times you did it this week\)/i,
    )
    expect(shared).toMatch(
      /up to 20 of your other repeating series \(title, repeat pattern, time, length, and end date\), ended ones too/i,
    )
    expect(shared).not.toMatch(/up to 20 of your repeating series/i)
  })

  // #429: imported events are no longer in what goes with every message.
  it('says how imported events can still reach Cy', () => {
    render(<PrivacyPage />)
    const shared = bullet('Who it is shared with.')
    expect(shared).not.toMatch(/including any imported from Google Calendar/i)
    expect(shared).toMatch(/imported from Google Calendar are left out/i)
    // More than one way, so never "only when Cy looks it up".
    expect(shared).not.toMatch(/sent only when/i)
    expect(shared).toMatch(/when Cy looks up your schedule or habits/i)
    // What Cybond writes and the person sends: the day reflection, "Ask Cy for a
    // plan", and the line a confirm card sends.
    expect(shared).toMatch(/a message that names them, including one Cybond writes for you/i)
    expect(shared).toMatch(/a reflection on your day/i)
    expect(shared).toMatch(/a request for a session plan/i)
    expect(shared).toMatch(/your answer on a card where Cy suggests a change/i)
    // What was sent once is replayed as chat history.
    expect(shared).toMatch(/recent messages of a chat, yours and Cy's, are sent again/i)
  })

  it('says that what an import leaves behind stays imported, and what counts as your own', () => {
    render(<PrivacyPage />)
    const shared = bullet('Who it is shared with.')
    expect(shared).toMatch(
      /events and repeating series can stay in Cybond after their link to Google is gone/i,
    )
    expect(shared).toMatch(
      /Cybond still treats them as imported and leaves them out in the same way/i,
    )
    expect(shared).toMatch(
      /A few imported before Cybond began keeping this, whose link to Google was already gone, count as ones you added yourself\. So does any copy or template you make from an imported event\. Those can be sent like the rest\./,
    )
    expect(shared).toMatch(/delete an imported repeating series or end it early/i)
    expect(shared).toMatch(
      /disconnect and remove imported events \(a repeating series keeps its own record\)/i,
    )
    expect(shared).toMatch(
      /a repeating event in Google ends, stops repeating, or is changed to a different kind of repeat/i,
    )
    expect(shared).toMatch(/copy or template/i)
  })

  it('says that it keeps where an imported event came from, and the days you deleted', () => {
    render(<PrivacyPage />)
    expect(bullet('Storage and protection.')).toMatch(
      /Cybond keeps which Google event, and for many repeating ones which day of it, an imported event or repeating series came from, for as long as that event or series exists\. It also keeps which days of an imported repeating series you deleted, so that they stay deleted\. Pressing Restore, deleting the series, or some later changes to its times or time zone can clear that\./,
    )
  })

  it('says what the import stores', () => {
    render(<PrivacyPage />)
    const stored = bullet('Storage and protection.')
    expect(stored).toMatch(/stores a copy of the fields listed above for each imported event/i)
    expect(stored).toMatch(
      /for every calendar on your Google calendar list, not only the ones you pick/i,
    )
    expect(stored).toMatch(/name, time zone, and your access level/i)
    expect(stored).toMatch(/Google's identifier for each imported event/i)
  })

  it("discloses stored calendar identifiers, the primary one being the person's email address", () => {
    render(<PrivacyPage />)
    const stored = bullet('Storage and protection.')
    expect(stored).toMatch(/Google's identifier for the calendar/i)
    expect(stored).toMatch(/for your primary calendar, that identifier is your email address/i)
    expect(stored).toMatch(/whether it is your primary calendar/i)
    expect(stored).toMatch(
      /a marker Google gives Cybond to fetch only what changed, when it last synced, whether the last sync failed, and how many events it imported/i,
    )
  })

  it('describes the disconnect choice and what happens to imported events', () => {
    render(<PrivacyPage />)
    const retained = bullet('Retention and deletion.')
    expect(retained).toMatch(/stops the import/i)
    expect(retained).toMatch(/asks whether to keep them or remove the upcoming ones/i)
    expect(retained).toMatch(/marked fixed or completed, and any that already happened, stay/i)
    expect(retained).toMatch(/Unticking a calendar stops its import and keeps its events/i)
    expect(retained).toMatch(/until you delete them or your account is deleted/i)
    expect(retained).toMatch(
      /the identifiers of events you kept, or deleted yourself, stay with your account after you disconnect/i,
    )
    expect(retained).toMatch(
      /an event you deleted is not imported again and an event you kept is not imported twice/i,
    )
    expect(retained).toMatch(
      /identifiers of the events removed at disconnect are generally deleted with them, so those events can be imported again/i,
    )
  })

  it('says what a merged series keeps, and that removing imported events leaves it', () => {
    render(<PrivacyPage />)
    expect(bullet('Retention and deletion.')).toContain(
      'If you merge an imported repeating series into another in Cybond, the merged series and its events stay when you remove the imported events. Cybond still leaves them out of what it sends to Cy with each message. It also keeps which Google events they came from, even after Restore, so as not to import them a second time.',
    )
  })

  it('says the sign-in name and image are shown to other users, and bounds only the first import to 30 days', () => {
    render(<PrivacyPage />)
    const text = document.body.textContent ?? ''
    expect(text).toMatch(
      /your name and profile image also appear on your Cybond profile, in user search, and to your friends/i,
    )
    expect(text).toMatch(
      /The first import reaches back 30 days; later syncs pick up the events Google reports as new or changed/i,
    )
    expect(text).not.toMatch(/from the past 30 days onward/i)
  })

  it('names the first-sync match, the kept series record, Restore and kept unimported ids', () => {
    render(<PrivacyPage />)
    expect(bullet('Data accessed.')).toMatch(
      /on the first sync, a one-time event whose title and start time exactly match one of your Cybond events is not copied/i,
    )
    const stored = bullet('Storage and protection.')
    expect(stored).toMatch(/also for events it did not import/i)
    const retained = bullet('Retention and deletion.')
    expect(retained).toMatch(
      /an imported repeating series keeps its own record \(title, description, location, repeat pattern, and which Google event it came from\), ended at that moment/i,
    )
    expect(retained).toMatch(/generally deleted with them/i)
    expect(retained).toMatch(
      /Restore in Settings clears the identifiers of events you deleted, so that they can be imported again from a calendar you still pick\. An ended series can keep its list of deleted days until you delete the series\./i,
    )
  })

  it('keeps the Limited Use statement word for word', () => {
    render(<PrivacyPage />)
    expect(bullet('Limited Use.')).toBe(
      "Limited Use. Cybond's use and transfer of information received from Google APIs to any other app adheres to the Google API Services User Data Policy, including the Limited Use requirements.",
    )
  })

  it('names each Google user data disclosure: accessed, used, shared, protected, retained', () => {
    render(<PrivacyPage />)
    expect(screen.getByText('Data accessed.')).toBeInTheDocument()
    expect(screen.getByText('How it is used.')).toBeInTheDocument()
    expect(screen.getByText('Who it is shared with.')).toBeInTheDocument()
    expect(screen.getByText('Storage and protection.')).toBeInTheDocument()
    expect(screen.getByText('Retention and deletion.')).toBeInTheDocument()
  })

  it('states how long Google data is kept and how it is protected', () => {
    render(<PrivacyPage />)
    expect(screen.getAllByText(/AES-256/).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/until you disconnect Google Calendar/i).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/for as long as your account exists/i).length).toBeGreaterThan(0)
  })

  it('says which tokens a disconnect deletes, and which stays for a sign-in', () => {
    render(<PrivacyPage />)
    expect(screen.getAllByText(/deletes the stored calendar tokens/i)).toHaveLength(2)
    expect(
      screen.getByText(
        /a token from signing in with Google, which cannot reach your calendar, may stay until your account is deleted/i,
      ),
    ).toBeInTheDocument()
  })

  it('keeps Google user data out of advertising', () => {
    render(<PrivacyPage />)
    expect(
      screen.getAllByText(/never receive or use information from your Google account/i).length,
    ).toBeGreaterThan(0)
  })

  it('links the Google API Services User Data Policy for Limited Use', () => {
    render(<PrivacyPage />)
    expect(screen.getByText(/Limited Use\./)).toBeInTheDocument()
    expect(
      screen.getByRole('link', { name: 'Google API Services User Data Policy' }),
    ).toHaveAttribute('href', 'https://developers.google.com/terms/api-services-user-data-policy')
  })

  it('says Cy chat messages and the weekly schedule context go to the AI provider that runs Cy', () => {
    render(<PrivacyPage />)
    const collected = screen.getByRole('heading', { name: 'Information collected' }).parentElement!
    const cy = within(collected).getByText(/Cy chat\./).parentElement!
    expect(cy.textContent).toMatch(/messages you send Cy/i)
    expect(cy.textContent).toMatch(/weekly schedule/i)
    expect(cy.textContent).toMatch(/AI provider that runs Cy/i)
    expect(collected.textContent).toMatch(/visible only to you/i)
  })

  it('says when a disconnect leaves the grant at Google in place', () => {
    render(<PrivacyPage />)
    expect(
      screen.getByText(/unless another Cybond account still has the same Google account/),
    ).toBeInTheDocument()
  })

  it('names what is kept of a session’s sharing choice, and that it outlives a disconnect', () => {
    render(<PrivacyPage />)
    expect(
      screen.getByText(
        /for a session whose sharing you changed, the level you chose, which details you hid, the date it was for, and any nearby dates the choice covers/,
      ),
    ).toBeInTheDocument()
    expect(
      screen.getByText(
        /If a repeating series stays after you disconnect, so do the sharing choices kept for its sessions/,
      ),
    ).toBeInTheDocument()
  })

  it('is effective January 1, 2027', () => {
    render(<PrivacyPage />)
    expect(screen.getByText(/Effective January 1, 2027/)).toBeInTheDocument()
  })

  // Settings first, email second, everywhere the page says how to delete.
  it('sends deletion requests to Settings first and email second', () => {
    render(<PrivacyPage />)
    const section = (name: string): string =>
      screen.getByRole('heading', { name }).parentElement!.textContent!.replace(/\s+/g, ' ')
    const way = /yourself in Settings, under Delete account/i
    for (const name of ['Data deletion', 'Your rights (GDPR)', 'Your rights (CCPA)']) {
      expect(section(name)).toMatch(way)
      expect(section(name).search(way)).toBeLessThan(section(name).lastIndexOf('email'))
    }
    const retained = screen.getByText('Retention and deletion.').closest('li')!
    expect(retained.textContent).toMatch(/in Settings, under Delete account/i)
    expect(section('Data deletion')).toContain(
      'Our payment provider keeps its own records of payments you made.',
    )
    expect(section('Data deletion')).not.toMatch(/refund|price|plan\b/i)
  })

  it('says which record of a deal is kept after a deletion, why, and for how long', () => {
    render(<PrivacyPage />)
    const section = (name: string): string =>
      screen.getByRole('heading', { name }).parentElement!.textContent!.replace(/\s+/g, ' ')
    expect(section('Data deletion')).toContain(
      'Our payment provider keeps its own records of payments you made. Our database provider keeps recovery copies for a limited time, and server logs are kept as described above; both then expire. If your account received free tokens from a deal, we also keep one small record for each deal: a code made from your sign-in email with a secret key, which deal it was, and the day you deleted your account. It does not contain your email or your name. We use it only to avoid giving the same deal, or a second sign-up deal, to the same email and to count how often a deal was given. We delete it after 12 months, or when the deal ends if that is later.',
    )
    for (const name of ['Your rights (GDPR)', 'Your rights (CCPA)']) {
      expect(section(name)).toContain(
        'yourself in Settings, under Delete account. The records we may keep are described under Data deletion. To ',
      )
    }
    const used = screen.getByText('How it is used.').closest('li')!
    expect(used.textContent!.replace(/\s+/g, ' ')).toContain(
      'and to your friends. Cybond makes a code from your email address when your account is created during a sign-up deal, when you enter a deal code, and when you delete your account. The first two are only compared with the codes kept of deleted accounts, and are not stored. The last is kept only if your account got free tokens from a deal, as described under Data deletion. Cybond uses calendar access only',
    )
    const retained = screen.getByText('Retention and deletion.').closest('li')!
    expect(retained.textContent!.replace(/\s+/g, ' ')).toContain(
      'All of it is deleted with your account. You can delete your account in Settings, under Delete account; what is kept after that is listed under Data deletion. Or email hello@crawfordyoung.dev.',
    )
  })

  it('says disconnecting keeps the rest of the data unless upcoming imported events are removed', () => {
    render(<PrivacyPage />)
    const deletion = screen.getByRole('heading', { name: 'Data deletion' }).parentElement!
    expect(deletion.textContent).toMatch(
      /leaves the rest of your data in place, unless you choose to remove upcoming imported events/i,
    )
  })

  it('passes axe accessibility check', async () => {
    const { container } = render(<PrivacyPage />)
    expect(await axe(container)).toHaveNoViolations()
  })
})

describe('privacy metadata', () => {
  it('keeps its title and description', () => {
    expect(metadata.title).toBe('Privacy Policy | Cybond')
    expect(metadata.description).toBe(
      'What cybond.crawfordyoung.dev collects, why, and what you can do about it.',
    )
  })

  it('points canonical and og:url at /privacy on the canonical origin', () => {
    expect(metadata.alternates?.canonical).toBe('https://cybond.crawfordyoung.dev/privacy')
    expect(metadata.openGraph?.url).toBe('https://cybond.crawfordyoung.dev/privacy')
  })
})
