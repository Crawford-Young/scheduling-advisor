# Put the app on a phone, for free

Nothing here needs a paid account. None of it has been tried on a real phone yet.

|                      | iPhone                                 | Android                                |
| -------------------- | -------------------------------------- | -------------------------------------- |
| How                  | Expo Go, with the app served from a PC | An APK file you download               |
| Works without the PC | No                                     | Yes                                    |
| Demo mode            | Yes                                    | Yes                                    |
| Signing in           | Probably, in Expo Go                   | Should work in the APK, not in Expo Go |
| Accounts             | A free Expo account                    | A GitHub account, to download the file |

**Try the demo** on the first screen shows made-up events. It needs no Cybond account, and what you do
in it is gone when the app closes.

**Sign in with Cybond** opens the browser and comes back to the app. If it doesn't come back, close the
browser and try once more; the demo works either way. Check-ins made without a network wait on the
phone and are sent later. Removing the app deletes the ones still waiting.

## Android

1. On the phone, signed in to GitHub, open this repo's **Actions** tab and choose **Phone APK**.
2. Under **Event**, choose **push**, and open the newest run with a green tick. Under **Artifacts**,
   download `cybond-android`. Files are kept for 30 days. If there is none, clear the filter and press
   **Run workflow** on `main`, which needs write access to this repo. After about 10 minutes, take the
   file from that run: it is the newest one under **Event**, **workflow_dispatch**.
3. Unzip it and open `cybond.apk`. Android asks once to allow installs from your browser or file app.
   Play Protect may warn about an unknown developer; choose to install anyway.

To update, do the same again: it installs over the old one and keeps its data. The file is signed
with the public test key that every React Native project shares, so install only files from this
repo's **Phone APK** runs. An app signed with a different key cannot update this one: remove the old
one first, and its data goes with it.

The APK is for 64-bit ARM phones, which is nearly every Android phone in use.

## iPhone, from a Windows PC

Once:

1. Make a free account at expo.dev.
2. On the iPhone, install **Expo Go** from the App Store and sign in to that account in it.
3. On the PC, install **Git** and **Node.js 24**. Then open a new PowerShell window (the first line
   lets it run the tools that Node installs):

   ```powershell
   Set-ExecutionPolicy -Scope CurrentUser RemoteSigned
   npm install --global pnpm@11
   git clone https://github.com/Crawford-Young/scheduling-advisor.git
   cd scheduling-advisor\phone
   pnpm install
   pnpm exec expo login
   ```

Each time:

1. Put the PC and the iPhone on the same Wi-Fi.
2. In `scheduling-advisor\phone`:

   ```powershell
   git pull
   pnpm install
   pnpm start
   ```

3. If Windows asks about the firewall, allow private networks.
4. Point the iPhone's camera at the QR code and open it in Expo Go. Leave the PC running: the app
   comes from it.

If the phone cannot reach the PC, stop it with Ctrl+C and run `pnpm start --tunnel`, which goes
through Expo's servers instead of the Wi-Fi. It may ask to install one more package.

The App Store's Expo Go runs one SDK at a time. At the end of December 2026 that was SDK 58, the one
in `package.json`. Expo plans the move to SDK 59 for early January 2027. From then on Expo Go will say
that this project needs another version, until the app has moved to SDK 59 too.

### An iPhone without the PC

Not set up here. Building the app for an iPhone needs a Mac. A build signed with a free Apple ID stops
working after 7 days and has to be installed again; a free Apple ID allows three such apps. TestFlight
and the App Store need Apple's paid program.
