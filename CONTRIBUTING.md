# Contributing

Thanks for your interest in PebbleNote.

## Reporting a problem

Open an issue and include:

- what you did, what you expected, and what happened
- the app version (Settings > Help & about) and your Windows version
- the diagnostic information from **Settings > Backup & data > Advanced settings > Copy diagnostics** (it contains no clip or note contents; file paths may include your Windows user name)

Please do not paste clipboard contents, note contents or personal data into an issue.

## Development

Requirements and commands are in the README under "Build from source". Before opening a pull request, run:

```bash
pnpm build
pnpm test
cd src-tauri && cargo test --locked
```

Browser tests (`pnpm exec playwright test`) cover the React UI against a mock IPC layer; run the ones related to your change.

## Pull requests

- Keep a pull request to one topic.
- Add or update a test for a behavior change.
- User-visible text lives in `src/i18n/` (Korean is the source; English, Japanese, Simplified and Traditional Chinese follow). Add new keys to all five files.

## Downloads

Installers are distributed only through the official site, <https://shrimpdev.win/en/programs/pebblenote/>. This repository does not publish binaries.
