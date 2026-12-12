# Security

## Reporting a vulnerability

Please report security problems privately by email to **shrimpdev001@gmail.com**. Do not open a public issue for a vulnerability.

Include the app version, your Windows version, and the steps to reproduce. Do not include real clipboard or note contents.

## Scope notes

- PebbleNote stores its data locally under `%APPDATA%\PebbleNote` **without encryption**. Anyone with access to the Windows account can read it. This is a documented limitation, not a vulnerability.
- The app does not send data over the network and has no account or sync.
- Official installers are distributed only through <https://shrimpdev.win/en/programs/pebblenote/>. They are not code-signed yet.

## Supported versions

Only the latest released version receives fixes.
