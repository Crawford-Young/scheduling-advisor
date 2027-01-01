import type { Metadata } from 'next'
import Link from 'next/link'

import { publicPageMetadata } from '@/lib/public-page-metadata'

export const metadata: Metadata = publicPageMetadata({
  path: '/privacy',
  title: 'Privacy Policy | Cybond',
  description: 'What cybond.crawfordyoung.dev collects, why, and what you can do about it.',
})

/**
 * Legal boilerplate — deliberately NOT product-voice gated. The source of truth
 * is `docs/web/adsense-approval/content/privacy-policy.md`; this is a
 * transcription of it plus the cybond-specific additions, and the required
 * strings (`third-party vendor`, `DoubleClick`, `Ads Settings`, `session
 * cookie`, `Google account`) are asserted by tests here and in every sibling
 * repo. A future copy pass must not rewrite this into product voice.
 */
const EFFECTIVE_DATE = 'January 1, 2027'
const CONTACT_EMAIL = 'hello@crawfordyoung.dev'
const ADS_SETTINGS_URL = 'https://adssettings.google.com'
const ABOUT_ADS_URL = 'https://www.aboutads.info/choices/'
const GOOGLE_AD_POLICIES_URL = 'https://policies.google.com/technologies/ads'
const GOOGLE_API_USER_DATA_POLICY_URL =
  'https://developers.google.com/terms/api-services-user-data-policy'

const LINK_CLASS = 'text-foreground underline underline-offset-4'

function ExternalLink({
  href,
  children,
}: {
  readonly href: string
  readonly children: React.ReactNode
}): React.JSX.Element {
  return (
    <Link href={href} target="_blank" rel="noreferrer" className={LINK_CLASS}>
      {children}
    </Link>
  )
}

function ContactLink(): React.JSX.Element {
  return (
    <Link href={`mailto:${CONTACT_EMAIL}`} className={LINK_CLASS}>
      {CONTACT_EMAIL}
    </Link>
  )
}

export default function PrivacyPage(): React.JSX.Element {
  return (
    <main className="mx-auto max-w-3xl px-6 py-16">
      <Link href="/" className="text-muted-foreground text-sm underline underline-offset-4">
        Back to Cybond
      </Link>

      <h1 className="mt-8 text-4xl font-bold tracking-tight">Privacy Policy</h1>
      <p className="text-muted-foreground mt-3">Effective {EFFECTIVE_DATE}.</p>

      <div className="text-muted-foreground mt-14 space-y-12 leading-relaxed">
        <section>
          <h2 className="text-foreground mb-3 text-xl font-semibold">What this policy covers</h2>
          <p>
            This policy applies to cybond.crawfordyoung.dev, operated by Crawford Young. It explains
            what information the site collects, why, and what you can do about it.
          </p>
          <p className="mt-3">
            It does not cover sites this one links to. Once you follow a link away from
            cybond.crawfordyoung.dev, that site&apos;s own policy applies.
          </p>
        </section>

        <section>
          <h2 className="text-foreground mb-3 text-xl font-semibold">Information collected</h2>
          <ul className="mt-3 list-disc space-y-3 pl-5">
            <li>
              <strong className="text-foreground">Account information.</strong> Signing in uses your{' '}
              <strong className="text-foreground">Google account</strong>. Cybond receives only your
              name, email address, and profile image — the <code>openid</code>, <code>email</code>,
              and <code>profile</code> scopes. Calendar access is a separate, optional connection
              you grant explicitly; it is never part of signing in.
            </li>
            <li>
              <strong className="text-foreground">Session cookie.</strong> Signing in sets an
              HTTP-only <strong className="text-foreground">session cookie</strong> so you stay
              logged in. It is not used for advertising or tracking.
            </li>
            <li>
              <strong className="text-foreground">Your content.</strong> Habits, events, and chat
              conversations you create are stored so the product can function. They are visible only
              to you unless you explicitly mark an event public or share your profile. Sites you
              choose to block, and the event titles that open them, are stored too and are visible
              only to you.
            </li>
            <li>
              <strong className="text-foreground">Cy chat.</strong> When you send a message to Cy,
              the messages you send Cy and your weekly schedule context are sent to the AI provider
              that runs Cy, so Cy can reply. That is Anthropic. The Google user data section below
              says what the context holds. If you list gear on your profile page, Cy can look up
              that list, with the activity titles it sits under, when it helps answer you, and it is
              then sent to Anthropic too. If you save event templates, Cy can also look them up when
              it helps answer you: each one&apos;s name, title, length, short lines about its
              details and the gear it needs, which are then sent to Anthropic too.
            </li>
            <li>
              <strong className="text-foreground">Server logs.</strong> The hosting provider
              (Vercel) records standard request data — IP address, user agent, requested path,
              timestamp — for security and reliability. These logs are retained by Vercel under
              their own policy and are not used to build a profile of you.
            </li>
            <li>
              <strong className="text-foreground">Analytics.</strong> Aggregate page-view counts via
              Vercel Analytics and Vercel Speed Insights. These measure traffic and page performance
              in aggregate. They do not use cookies and do not track you across other sites.
            </li>
          </ul>
        </section>

        <section>
          <h2 className="text-foreground mb-3 text-xl font-semibold">Google user data</h2>
          <p>
            Cybond receives information from your Google account in three cases: when you sign in,
            when you choose to connect Google Calendar, and when you choose to import events from
            it. Connecting Google Calendar and importing from it are both optional.
          </p>
          <ul className="mt-3 list-disc space-y-3 pl-5">
            <li>
              <strong className="text-foreground">Data accessed.</strong> Signing in gives Cybond
              your name, email address, and profile image. If you connect Google Calendar, Cybond
              asks Google for permission to see, create, change, and delete events on Google
              calendars you own. Connecting also shares which Google account you chose: Google sends
              its name, email address, and profile image along with the permission. Of those
              details, connecting keeps only that account&apos;s ID, to know which account your
              calendar comes from. It can be a different account from the one you sign in with. If
              you also choose to import events, Cybond asks for two more permissions, both
              read-only: to view events on all your calendars, and to see the list of Google
              calendars you&apos;re subscribed to. Cybond lists your calendars so you can pick which
              ones to import, and reads events only from the calendars you pick. When you first load
              the list, your primary calendar is picked for you; you can untick it. From each
              calendar you pick, Cybond copies each event&apos;s title, start and end time,
              location, and description, and for a repeating event its repeat pattern. The first
              import reaches back 30 days; later syncs pick up the events Google reports as new or
              changed. On the first sync, a one-time event whose title and start time exactly match
              one of your Cybond events is not copied. Google returns other fields too, such as
              guests, the organizer, and meeting links; Cybond does not store them. Cybond does not
              access your contacts, email, files, or any other Google data.
            </li>
            <li>
              <strong className="text-foreground">How it is used.</strong> Your name, email address,
              and profile image identify your account and are shown to you in the app; your name and
              profile image also appear on your Cybond profile, in user search, and to your friends.
              Cybond makes a code from your email address when your account is created during a
              sign-up deal, when you enter a deal code, and when you delete your account. The first
              two are only compared with the codes kept of deleted accounts, and are not stored. The
              last is kept only if your account got free tokens from a deal, as described under Data
              deletion. Cybond uses calendar access only to provide features you can see in the app:
              adding an event to your primary Google Calendar when you accept a suggested time, and,
              if you turn on the import, copying events from the calendars you picked into your
              Cybond calendar. The import checks Google for changes when you pick a calendar, when
              you first load the calendar list and it picks your primary calendar, when you press
              Sync now, and when you open your calendar, or Cy or an app you connected reads your
              schedule, and the last sync is more than an hour old. There is no background schedule:
              while you are not using Cybond, nothing is synced. Google user data is not used for
              advertising, and it is not used to develop or train AI models.
            </li>
            <li>
              <strong className="text-foreground">Who it is shared with.</strong> Imported events
              are stored as your own Cybond events, set to private, so friends and visitors to your
              profile do not see them unless you change an event&apos;s visibility yourself. When
              you send Cy a message, your events for the current week (title, start time, whether
              each is fixed or completed, and a summary of any details you added), up to 20 of your
              habits (title, repeat pattern, time, length, end date, weekly target, and how many
              times you did it this week), and up to 20 of your other repeating series (title,
              repeat pattern, time, length, and end date), ended ones too, are sent to Anthropic,
              the AI provider that runs Cy, so Cy can answer with your schedule in view. Events and
              repeating series imported from Google Calendar are left out of that. They are still
              sent to Anthropic when Cy looks up your schedule or habits to answer you, and when you
              send Cy a message that names them, including one Cybond writes for you, such as a
              reflection on your day, a request for a session plan, or your answer on a card where
              Cy suggests a change. The recent messages of a chat, yours and Cy&apos;s, are sent
              again with each new message in it. Some imported events and repeating series can stay
              in Cybond after their link to Google is gone. Cybond still treats them as imported and
              leaves them out in the same way. This can happen when you delete an imported repeating
              series or end it early, when you disconnect and remove imported events (a repeating
              series keeps its own record), or when a repeating event in Google ends, stops
              repeating, or is changed to a different kind of repeat. A few imported before Cybond
              began keeping this, whose link to Google was already gone, count as ones you added
              yourself. So does any copy or template you make from an imported event. Those can be
              sent like the rest. When Cy looks up your schedule, the events it reads also include
              their end time, location and description. If you connect an app to your Cybond account
              yourself, it can read, change, and delete your events, imported ones included, within
              the permissions you give it; you can see and remove those apps under Connected apps in
              Settings. Google user data is not sold or used for advertising. Apart from Anthropic,
              apps you connect yourself, and the providers that host Cybond&apos;s servers and
              database, your Google Calendar data is not sent to anyone else, except to comply with
              the law or as part of a merger or acquisition with notice to you.
            </li>
            <li>
              <strong className="text-foreground">Gear.</strong> If you mark an activity imported
              from Google &quot;Uses gear&quot;, its title can be sent to Anthropic with your gear
              list.
            </li>
            <li>
              <strong className="text-foreground">Browser extension.</strong> If you connect the
              Cybond browser extension and an imported event&apos;s title is one you chose to open a
              blocked site, its title, start and end time are sent to the extension in your own
              browser.
            </li>
            <li>
              <strong className="text-foreground">Storage and protection.</strong> Cybond stores
              your name, email address, and profile image, and the access and refresh tokens Google
              issues so the calendar connection keeps working. The tokens are encrypted with AES-256
              before they are stored, and all traffic between your browser, Cybond, and Google
              travels over HTTPS. If you import events, Cybond stores a copy of the fields listed
              above for each imported event. For every calendar on your Google calendar list, not
              only the ones you pick, it stores Google&apos;s identifier for the calendar (for your
              primary calendar, that identifier is your email address), its name, time zone, and
              your access level, and whether it is your primary calendar. For each calendar it
              syncs, it also keeps a marker Google gives Cybond to fetch only what changed, when it
              last synced, whether the last sync failed, and how many events it imported, changed,
              or removed. And it keeps Google&apos;s identifier for each imported event, and also
              for events it did not import (matches, ones you deleted, and moved or cancelled
              dates), with Google&apos;s version tag and, for a repeating event, the dates Google
              moved or skipped and, for a session whose sharing you changed, the level you chose,
              which details you hid, the date it was for, and any nearby dates the choice covers, so
              a later sync updates the copy instead of adding a second one. Cybond keeps which
              Google event, and for many repeating ones which day of it, an imported event or
              repeating series came from, for as long as that event or series exists. It also keeps
              which days of an imported repeating series you deleted, so that they stay deleted.
              Pressing Restore, deleting the series, or some later changes to its times or time zone
              can clear that.
            </li>
            <li>
              <strong className="text-foreground">Retention and deletion.</strong> Your name, email
              address, and profile image are kept for as long as your account exists. The calendar
              tokens are kept only until you disconnect Google Calendar or your account is deleted,
              whichever comes first. Disconnecting from the app&apos;s settings deletes the stored
              calendar tokens immediately, revokes the grant at Google unless another Cybond account
              still has the same Google account&apos;s calendar connected, and stops the import. A
              token from signing in with Google, which cannot reach your calendar, may stay until
              your account is deleted. If you have imported events, Cybond asks whether to keep them
              or remove the upcoming ones: removing deletes the upcoming imported events, and events
              you marked fixed or completed, and any that already happened, stay; an imported
              repeating series keeps its own record (title, description, location, repeat pattern,
              and which Google event it came from), ended at that moment. Unticking a calendar stops
              its import and keeps its events. Imported events you keep are your own Cybond events
              and stay until you delete them or your account is deleted. The calendar list and the
              identifiers of events you kept, or deleted yourself, stay with your account after you
              disconnect, so if you reconnect, an event you deleted is not imported again and an
              event you kept is not imported twice. If a repeating series stays after you
              disconnect, so do the sharing choices kept for its sessions. The identifiers of the
              events removed at disconnect are generally deleted with them, so those events can be
              imported again if you pick their calendar again. Restore in Settings clears the
              identifiers of events you deleted, so that they can be imported again from a calendar
              you still pick. An ended series can keep its list of deleted days until you delete the
              series. If you merge an imported repeating series into another in Cybond, the merged
              series and its events stay when you remove the imported events. Cybond still leaves
              them out of what it sends to Cy with each message. It also keeps which Google events
              they came from, even after Restore, so as not to import them a second time. All of it
              is deleted with your account. You can delete your account in Settings, under Delete
              account; what is kept after that is listed under Data deletion. Or email{' '}
              <ContactLink />.
            </li>
            <li>
              <strong className="text-foreground">Limited Use.</strong> Cybond&apos;s use and
              transfer of information received from Google APIs to any other app adheres to the{' '}
              <ExternalLink href={GOOGLE_API_USER_DATA_POLICY_URL}>
                Google API Services User Data Policy
              </ExternalLink>
              , including the Limited Use requirements.
            </li>
          </ul>
        </section>

        <section id="browser-extension">
          <h2 className="text-foreground mb-3 text-xl font-semibold">Browser extension</h2>
          <p>
            The Cybond Site Blocker is an optional browser extension. It blocks the sites you list
            in Settings, under Site blocking, except during the events you choose. It does nothing
            with your account until you connect it by signing in to Cybond.
          </p>
          <ul className="mt-3 list-disc space-y-3 pl-5">
            <li>
              <strong className="text-foreground">What it reads.</strong> From Cybond, the extension
              reads the sites you chose to block, with the event titles that open each, and the
              start, end and title of your events in the next 24 hours whose titles match. No other
              events, and no other details of an event, are sent to it. It cannot change anything in
              Cybond. It asks about every 5 minutes, and at times in between, such as when your
              browser starts, when one of those events starts or ends, or when you ask it to.
            </li>
            <li>
              <strong className="text-foreground">What it stores on your device.</strong> The
              extension keeps your sign-in to Cybond, your blocked sites, the last event times and
              titles it read, when it last checked, any pause you started and, at most until you
              close the browser, which tabs it has asked to move, so it can keep working between
              requests. They stay in the browser you installed it in, and are sent nowhere except
              the sign-in, which goes to Cybond with each request.
            </li>
            <li>
              <strong className="text-foreground">What it never does.</strong> The sites you open
              are checked against your list on your device. If you allow the extension access to a
              site on your list, your browser tells it the address of each page you open there. It
              uses that only to move a blocked page to its own, and does not keep it. It needs
              access to Cybond to read your list, so your browser tells it the addresses of Cybond
              pages too; it ignores them. It never sends the pages you visit, your browsing history,
              or whether a site was blocked to Cybond or to anyone else. What it reads is not sold,
              used for advertising, or shared with anyone.
            </li>
            <li>
              <strong className="text-foreground">What Cybond records.</strong> Cybond keeps when
              the extension was connected and last used, and shows you both in Settings. Its
              requests appear in the server logs described above, like any other request.
            </li>
            <li>
              <strong className="text-foreground">How to remove it.</strong> Remove it in your
              browser, on its extensions page: that deletes what it stored on your device. To end
              its access to your account, disconnect it in Settings, under Connected apps. Your list
              of sites stays under Site blocking until you remove the sites or delete your account.
            </li>
          </ul>
        </section>

        <section>
          <h2 className="text-foreground mb-3 text-xl font-semibold">Advertising</h2>
          <p>
            Cybond shows ads served by Google to signed-in members without a paid plan. Members on a
            paid plan see no ads, and signed-out visitors see no ads.
          </p>
          <p className="mt-3">
            Advertising runs on Google&apos;s own cookies, described below. Ads never receive or use
            information from your Google account or your Google Calendar.
          </p>
          <ul className="mt-3 list-disc space-y-3 pl-5">
            <li>Google is a third-party vendor and uses cookies to serve ads on this site.</li>
            <li>
              Google&apos;s use of advertising cookies — including the DoubleClick cookie — enables
              it and its partners to serve ads to you based on your visit to this site and other
              sites on the internet.
            </li>
            <li>
              If you are in the European Economic Area, the United Kingdom or Switzerland, Google
              asks for your consent through its own message before it uses cookies to personalize
              ads. Until you answer, Google serves no personalized ads.
            </li>
            <li>
              You may opt out of personalized advertising by visiting{' '}
              <ExternalLink href={ADS_SETTINGS_URL}>Ads Settings</ExternalLink>.
            </li>
            <li>
              Many other third-party vendors&apos; cookies can be disabled at{' '}
              <ExternalLink href={ABOUT_ADS_URL}>www.aboutads.info</ExternalLink>.
            </li>
            <li>
              Third-party vendors&apos; use of cookies on this site is governed by{' '}
              <ExternalLink href={GOOGLE_AD_POLICIES_URL}>
                Google&apos;s advertising policies
              </ExternalLink>
              .
            </li>
          </ul>
        </section>

        <section>
          <h2 className="text-foreground mb-3 text-xl font-semibold">Cookies</h2>
          <p>A cookie is a small file a site stores in your browser.</p>
          <ul className="mt-3 list-disc space-y-3 pl-5">
            <li>
              The sign-in session cookie described above. It is HTTP-only and not readable by
              scripts.
            </li>
            <li>Advertising cookies are set by Google as described above.</li>
            <li>
              <strong className="text-foreground">Time zone cookie.</strong> Once you are signed in,
              a cookie named tz holds your device&apos;s time zone (for example America/New_York) so
              dates and your weekly habit counts follow your own clock. It holds nothing else and is
              not a tracking cookie.
            </li>
            <li>
              <strong className="text-foreground">Preference storage.</strong> Your light/dark theme
              choice is stored locally in your browser. It never leaves your device and is not a
              tracking cookie.
            </li>
          </ul>
          <p className="mt-3">
            You can block or delete cookies through your browser settings. Blocking the session
            cookie will sign you out; blocking advertising cookies simply means you see less
            relevant ads.
          </p>
        </section>

        <section>
          <h2 className="text-foreground mb-3 text-xl font-semibold">Your rights (GDPR)</h2>
          <p>
            If you are in the European Economic Area or the United Kingdom, you have the right to
            access, correct, or erase personal data held about you, to object to or restrict its
            processing, and to data portability.
          </p>
          <p className="mt-3">
            You can delete your account and its data yourself in Settings, under Delete account. The
            records we may keep are described under Data deletion. To exercise any of these rights,
            email <ContactLink />. You also have the right to complain to your local data protection
            authority.
          </p>
        </section>

        <section>
          <h2 className="text-foreground mb-3 text-xl font-semibold">Your rights (CCPA)</h2>
          <p>
            If you are a California resident, you have the right to know what personal information
            is collected and to request its deletion.
          </p>
          <p className="mt-3">
            <strong className="text-foreground">
              Personal information is not sold, and never has been.
            </strong>{' '}
            You can delete your account and its data yourself in Settings, under Delete account. The
            records we may keep are described under Data deletion. To make a request, email{' '}
            <ContactLink />.
          </p>
        </section>

        <section>
          <h2 className="text-foreground mb-3 text-xl font-semibold">Data deletion</h2>
          <p>
            Deleting your account removes the content stored against it — your habits, events, chat
            conversations, profile, preferences, and blocked sites — along with the Google tokens
            held for any calendar connection you granted.
          </p>
          <p className="mt-3">
            You can delete your account yourself in Settings, under Delete account. It is deleted
            right away, and it cannot be undone. Or email <ContactLink /> from the address you
            signed in with. Our payment provider keeps its own records of payments you made. Our
            database provider keeps recovery copies for a limited time, and server logs are kept as
            described above; both then expire. If your account received free tokens from a deal, we
            also keep one small record for each deal: a code made from your sign-in email with a
            secret key, which deal it was, and the day you deleted your account. It does not contain
            your email or your name. We use it only to avoid giving the same deal, or a second
            sign-up deal, to the same email and to count how often a deal was given. We delete it
            after 12 months, or when the deal ends if that is later.
          </p>
          <p className="mt-3">
            You can also disconnect Google Calendar at any time from the app&apos;s settings without
            deleting your account; that deletes the stored calendar tokens and leaves the rest of
            your data in place, unless you choose to remove upcoming imported events.
          </p>
        </section>

        <section>
          <h2 className="text-foreground mb-3 text-xl font-semibold">Contact</h2>
          <p>
            Questions about this policy: <ContactLink />.
          </p>
        </section>

        <section>
          <h2 className="text-foreground mb-3 text-xl font-semibold">Changes to this policy</h2>
          <p>
            This policy may be updated as the site changes. The effective date above reflects the
            most recent revision. Material changes will be noted on this page rather than announced
            separately.
          </p>
        </section>
      </div>

      <p className="text-muted-foreground mt-16 text-sm">
        See also the{' '}
        <Link href="/terms" className={LINK_CLASS}>
          Terms of Service
        </Link>
        .
      </p>
    </main>
  )
}
