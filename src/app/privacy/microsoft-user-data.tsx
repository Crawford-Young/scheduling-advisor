const TERM_CLASS = 'text-foreground'

/** What the Outlook import reads, keeps and deletes. The page shows it only while Outlook is offered. */
export function MicrosoftUserData(): React.JSX.Element {
  return (
    <section>
      <h2 className="text-foreground mb-3 text-xl font-semibold">Microsoft user data</h2>
      <p>
        Cybond receives information from your Microsoft account only if you choose to connect
        Outlook Calendar, which is optional. Connecting it does not sign you in to Cybond.
      </p>
      <ul className="mt-3 list-disc space-y-3 pl-5">
        <li>
          <strong className={TERM_CLASS}>Data accessed.</strong> Cybond asks Microsoft for
          permission to read your calendars, to know which account you connected, including its
          email address, and to keep that access until you disconnect. It cannot create, change, or
          delete anything in Outlook. Cybond lists your calendars so you can pick which ones to
          import, and reads events only from the calendars you pick. When you first load the list,
          your default calendar is picked for you; you can untick it. From each calendar you pick,
          Cybond copies each event&apos;s title, start and end time, location, and the short preview
          Outlook keeps of its description, and for a repeating event its repeat pattern. It also
          reads whether you marked the event private, so the copy stays private too. The import
          reaches back 30 days. Cybond does not ask Microsoft for an event&apos;s guests, organizer,
          full description, or meeting links, and does not access your contacts, email messages, or
          files.
        </li>
        <li>
          <strong className={TERM_CLASS}>How it is used.</strong> Only to copy events from the
          calendars you picked into your Cybond calendar and keep the copies up to date, at the same
          moments as the Google import described above. Microsoft user data is not sold, not used
          for advertising, and not used to develop or train AI models.
        </li>
        <li>
          <strong className={TERM_CLASS}>Who it is shared with.</strong> Imported events are stored
          as your own Cybond events, set to private. They are shared the same way as events imported
          from Google, described above: with Anthropic when you use Cy, with apps you connect
          yourself, and with the providers that host Cybond&apos;s servers and database.
        </li>
        <li>
          <strong className={TERM_CLASS}>Storage and protection.</strong> Cybond stores an
          identifier for the Microsoft account you connected and the access and refresh tokens
          Microsoft issues. It does not store that account&apos;s email address. The tokens are
          encrypted with AES-256 before they are stored, and all traffic between your browser,
          Cybond, and Microsoft travels over HTTPS. For every calendar on your list, not only the
          ones you pick, Cybond stores its identifier, name, color, and your access level, and
          whether it is your default calendar. For each calendar it syncs, it keeps when it last
          synced, whether the last sync failed, and how many events it imported, changed, or
          removed. It also keeps Microsoft&apos;s identifier and version tag for each event it has
          handled, so a later sync updates the copy instead of adding a second one.
        </li>
        <li>
          <strong className={TERM_CLASS}>Retention and deletion.</strong> The tokens are kept only
          until you disconnect Outlook Calendar or your account is deleted, whichever comes first.
          Disconnecting from the app&apos;s settings deletes them immediately and stops the import.
          Microsoft may still list Cybond among your apps until you remove it in your Microsoft
          account. Imported events, the calendar list, and event identifiers are kept or removed in
          the same way as for Google, described above.
        </li>
      </ul>
    </section>
  )
}
