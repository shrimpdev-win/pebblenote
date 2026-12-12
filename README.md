<div align="center">

<img src="src-tauri/icons/128x128.png" width="96" height="96" alt="PebbleNote icon">

# PebbleNote

Clipboard history and desktop sticky notes for Windows. Everything stays on your PC.

[![Download — shrimpdev.win](https://img.shields.io/badge/Download-shrimpdev.win-2563eb?style=for-the-badge)](https://shrimpdev.win/en/programs/pebblenote/)

[![Checks](https://github.com/shrimpdev-win/pebblenote/actions/workflows/check.yml/badge.svg)](https://github.com/shrimpdev-win/pebblenote/actions/workflows/check.yml)
[![License: GPL-3.0-only](https://img.shields.io/badge/License-GPL--3.0--only-blue.svg)](LICENSE)
[![Version 0.3.0](https://img.shields.io/badge/version-0.3.0-blue.svg)](https://shrimpdev.win/en/programs/pebblenote/)
![Stack](https://img.shields.io/badge/stack-Tauri%202%20%C2%B7%20React%2019%20%C2%B7%20Rust-orange.svg)
![Platform](https://img.shields.io/badge/platform-Windows%2010%20%7C%2011%20x64-lightgrey.svg)
![Languages](https://img.shields.io/badge/UI-Korean%20%C2%B7%20English%20%C2%B7%20Japanese%20%C2%B7%20Chinese-informational.svg)

**[Official Website & Windows Download (shrimpdev.win)](https://shrimpdev.win/en/programs/pebblenote/)**

**English** | [한국어](README.ko.md)

</div>

![Sticky notes made with PebbleNote](docs/screenshots/desktop.png)

PebbleNote lives in the Windows tray. It keeps what you copy (text, images, links) in a searchable history, and lets you keep sticky notes on screen or on the desktop. There is no account, no sync and no telemetry.

## Features

- **Clipboard history** (`Ctrl+Shift+V`): text, links, colors, code, images and file paths are recorded as you copy. Search as you type, filter by tab, pin items, paste into the window you were typing in, and undo a delete within 5 seconds.
- **Screen captures**: `Win+Shift+S` and `PrtSc` captures are kept as images with thumbnails and a preview. Text inside images can be searched and copied (Windows built-in OCR, processed on the device).
- **Sticky notes** (`Ctrl+Shift+N`): borderless note windows with a title, rich text (checklists, highlight, text color, font, size), Markdown input, and images. Position and size are restored.
- **One Settings button per note**: a panel beside the note groups its look (paper color, background image or GIF, paper strength), its placement (normal, on top, on the desktop) and its actions.
- **Notes on the desktop**: keep a note behind your other windows, on the desktop, and add files, folders and shortcuts to it as icons that open with a click.
- **Snap notes together**: notes snap to each other's edges while you move or resize them. This can be turned off in Settings.
- **Note library**: search all notes, reopen hidden ones, and restore deleted notes from a 30-day trash.
- **Privacy controls**: honors the "exclude from clipboard history" flag used by password managers, an excluded-apps list, pause, and limits on how long and how much is kept.
- **Backup and export**: daily automatic backups (the newest 7 are kept), restore, and zip export/import (Markdown plus images).
- **Five UI languages**: Korean, English, Japanese, Simplified Chinese and Traditional Chinese.

![A note with its settings panel](docs/screenshots/decorate.png)

## Download and install

Get the Windows installer from the official site:

- English: <https://shrimpdev.win/en/programs/pebblenote/>
- 한국어: <https://shrimpdev.win/ko/programs/pebblenote/>
- 中文: <https://shrimpdev.win/zh/programs/pebblenote/>
- 日本語: <https://shrimpdev.win/ja/programs/pebblenote/>

Notes:

- **Requirements**: Windows 10 or 11 (x64) and the Microsoft Edge WebView2 runtime. The installer downloads the runtime if it is missing.
- **Not code-signed yet**: Windows SmartScreen may show a warning. Choose **More info > Run anyway**.
- **Updating**: there is no automatic update. Run the new installer over the existing installation; your data is kept.
- **Going back**: data opened with 0.3.0 cannot be opened by 0.2.0 or earlier. Export a copy first (Settings > Backup & data) if you may want to go back.

## First run

A welcome window explains what is recorded and shows the default shortcuts. Nothing is recorded until you press **Start recording**.

| Action | Default shortcut |
|---|---|
| Open clipboard history | `Ctrl+Shift+V` |
| New note | `Ctrl+Shift+N` |
| Show or hide all notes | `Ctrl+Shift+H` |

Shortcuts can be changed in Settings > Shortcuts. The full user guide is in [docs/GUIDE.md](docs/GUIDE.md) (Korean).

## Privacy

- All data is stored on this PC under `%APPDATA%\PebbleNote`. Nothing is sent over the network.
- Data is stored **without encryption**. If you share the PC, use pause, the excluded-apps list, a short retention period, or delete history.
- Deleted history can remain in automatic backups until 7 newer backups have replaced the older copies. Delete the files in the `backups` folder to remove them immediately.

## Build from source

Requirements:

- Windows 10 22H2 or later, or Windows 11, with the WebView2 runtime
- Node.js 22 and pnpm 9
- Rust 1.98.0 (x64 MSVC, see `rust-toolchain.toml`) and the Visual Studio C++ Build Tools

```bash
pnpm install               # install dependencies
pnpm tauri dev             # run in development (Vite on :1420 + debug Rust build)
pnpm build                 # type check and bundle the frontend
pnpm test                  # unit tests
pnpm exec playwright install chromium
pnpm exec playwright test  # the real React UI against a controllable mock IPC
cd src-tauri && cargo test --locked   # Rust tests on isolated databases and files
pnpm tauri build           # release build and NSIS installer
```

The installer is written to `src-tauri/target/release/bundle/nsis/`.

## Project layout

```
src/         React 19 + TypeScript frontend (clipboard window, notes, library, settings, i18n)
src-tauri/   Rust backend (Tauri 2): clipboard capture, SQLite storage, windows, tray, backup
tests/       unit tests, Playwright browser tests, native validation harness
docs/        user guide and screenshots
```

## Contributing and security

See [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md). Changes are listed in [CHANGELOG.md](CHANGELOG.md) (Korean).

## License

Copyright © 2026 shrimpdev. Released under the [GNU General Public License v3.0 (GPL-3.0-only)](LICENSE). Third-party licenses are listed in [THIRD-PARTY-NOTICES.txt](THIRD-PARTY-NOTICES.txt).
