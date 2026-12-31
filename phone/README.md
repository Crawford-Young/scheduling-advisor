# Cybond phone app

```sh
cd phone
pnpm install
pnpm start        # then open it in Expo Go or a simulator
just phone        # from the repo root: every check and both bundles
```

Reminders work in Expo Go on iOS and Android: the phone sets them itself. On Android, Expo Go warns
that push notifications need a build of the app; Cybond uses none. Expo Go asks for notifications
under its own name, and `app.json` has no effect there: whether Android shows a reminder at the
exact minute can only be seen in a build.

On a phone: `INSTALL.md`. Layout and rules: `../docs/agents/phone.md`.
