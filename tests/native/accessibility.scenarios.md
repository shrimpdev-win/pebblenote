# Native AR-12 verification

This is the procedure for the isolated **PebbleNote Validation** build. It is not
evidence of a pass until the observations are recorded. Never select the user's
existing `com.memomaster.app` windows or profile.

Prepare a fresh profile offline with
`python tests/native/accessibility.fixture.py --profile-root NEW_PROFILE_ROOT`.
The manifest identifies the synthetic search clip and two note IDs. The fixture
keeps a search match during composition; verify a selected result is still
present before interpreting Enter as a successful shortcut guard. The generator
refuses every nonempty destination and does not touch the system clipboard.

1. Read `accessibility.inventory.ps1` output and retain the original languages,
   high-contrast state, effective display scale, and running screen readers.
2. Obtain the validation app PID, profile directory and CDP port from the runner.
   Select one returned validation window through `@oai/sky`, and verify its title.
3. Start `accessibility.mjs` for the chosen native window label. The observer
   refuses to attach when `app_info.dataDir` differs from the named test profile.
4. All native UI actions use `@oai/sky`, with a fresh state before each action and
   a state refresh afterwards. Do not use `type_text` to claim IME coverage:
   literal Unicode input bypasses the composition engine. Use `press_key` for the
   physical Latin keys processed by the currently selected native IME.
5. Save relevant Windows UIA states, app-bounded screenshots, composition traces,
   and resulting values. Preserve actual failures, unsupported environments and
   observations separately from assertions.

The native observer must observe its own real `app_info` call before accepting
IPC absence as evidence. Tauri's `invoke` property is non-writable; replacing it
silently fails in a normal native WebView. `accessibility.mjs` observes the actual
custom-protocol fetch without replacing commands, promises, or responses.
Launch fresh profiles with the raw CDP launcher. `cdp-raw.mjs` never enables
focus/visibility emulation; the accessibility helpers record the actual document
state without that override. A preceding Playwright connection can change focus
and visibility observations, even if its focus override is subsequently disabled.

If native frame capture fails, refresh the returned window selection and retry
once. UIA-only observation and supported keyboard input may remain available;
do not manufacture click coordinates. `accessibility.capture.mjs` can preserve an
actual WebView2 CDP viewport as supplementary render evidence, explicitly without
the native frame or physical desktop. Never use it for native click coordinates.
`accessibility.session.ps1` reads WTS connection/lock metadata without switching
desktops or unlocking anything.

## Input methods

Run the following with Korean, Japanese and Simplified or Traditional Chinese
input methods. File/registry presence alone does not prove an IME works. If an
already installed engine needs a temporary user profile, preserve and restore
the original language list; do not silently install software or change the
preferred display language.

`accessibility.languages.ps1 -Mode Capture -SnapshotPath FILE.json` preserves
the exact language order, input profiles, spellchecking and handwriting flags.
During the GUI owner's turn, `-Mode Enable` temporarily appends Japanese and
Simplified Chinese profiles; `-Mode Restore` reconstructs and compares the
original list. This does not install language capabilities or change the
display/input default override. Profile registration alone is not an IME PASS.

After selecting the correct input profile, Microsoft documents Right Alt for
[Korean/English mode](https://learn.microsoft.com/globalization/input/korean-ime),
Ctrl + Caps Lock for
[Japanese Hiragana mode](https://support.microsoft.com/en-us/windows/hardware/input-devices/microsoft-japanese-ime),
and Shift for
[Pinyin Chinese/English mode](https://support.microsoft.com/en-gb/windows/hardware/input-devices/microsoft-simplified-chinese-ime).
Verify the resulting native candidate/composition UI instead of assuming the
shortcut succeeded. Do not use Windows-key shortcuts in this automation flow.
Record the actual key `code`, `keyCode`, `isComposing`, and composition events.
A trusted `insertText` or key event with an empty `code` is not proof that the key
passed through the OS IME. Compare a supported Shift+letter chord if needed; do
not substitute synthetic composition events or an undocumented input API. An
installed on-screen keyboard may be tried through its normal observed UI.

| Surface | Action | Required observation |
| --- | --- | --- |
| Flyout search | Start composition with native keys; navigate candidates; use Space/Enter to select/commit | Trusted `compositionstart/update/end`; composing key flags; composed query; no `clip_paste`, `clip_paste_plain`, `clip_delete` or `flyout_hide` caused by candidate keys |
| Flyout search | Press a separate Enter after composition has ended | Production handler reaches the validation-only clipboard guard; distinguish this from a successful OS paste |
| Note title | Compose and confirm a title | Title retains intended text; editor focus does not move on the IME's commit key |
| Library rename | Compose and confirm text, then explicitly finish renaming | No premature mutation on the composition key; one final name persists |
| Shortcut recorder | Compose while recording | Composition keys do not register an unintended shortcut |

The current validation build blocks clipboard writers before opening the OS
clipboard. Keep capture paused and verify that state at each stage. An existing
user application shares the clipboard station, so actual paste/capture remains
unverified in this session. Do not disable the guard or write synthetic clipboard
contents. The separate Enter check proves handler dispatch only.

## Windows accessibility and keyboard

- Inspect actual Windows UIA names/roles/states through `sky.get_window_state`.
  Chromium CDP accessibility trees are supplementary evidence, not a substitute
  for Windows UIA or a screen reader.
- Use Tab/Shift+Tab through search, header, filters and list. Use Ctrl+Tab for
  filter changes, Shift+F10 for the selected card's menu, arrow keys within the
  menu, Escape to restore focus, and keyboard access to preview/close controls.
- Inspect Settings switches for their label and current value. Toggle an
  innocuous validation-profile option and confirm the new state.
- Start the installed Narrator through its returned application or explicit
  `Narrator.exe` path. Validate its navigation/focus behavior. Distinguish this
  from listening to spoken output if no audio evidence is available. Restore
  Narrator's initial running state afterwards.
  Use the configured Narrator key (Caps Lock or Insert) with Tab to read the
  current item; these commands are documented in
  [Microsoft's Narrator command reference](https://support.microsoft.com/en-us/accessibility/windows/narrator/appendix-b-narrator-keyboard-commands-and-touch-gestures).

## Contrast, scale and restoration

- Record effective `devicePixelRatio`, native display scale, app font size and
  window bounds. Browser zoom/font-size tests do not prove Windows DPI coverage.
- Move only the validation window across the three active monitors and record
  their existing scale factors. Do not change global display scaling: the user's
  running note windows may persist geometry changes. If all scales are equal,
  mixed-DPI coverage remains unverified. Distinguish a real titlebar drag from
  the validation position probe; both can produce actual OS move events.
- Test high-contrast mode temporarily through the Windows Settings UI, with
  screenshot/UIA verification of focus, switches, buttons and errors. Restore
  the original OS state and capture the restored values. Avoid Print Screen
  shortcuts so the system clipboard cannot be changed accidentally. Windows
  high-contrast controls are documented in
  [Microsoft's contrast guide](https://support.microsoft.com/en-US/accessibility/windows/change-color-contrast-in-windows).
- Check the 11/20 px app settings, narrow note, background image and each skin.
  Record actual environment coverage; do not infer Windows 11/Mica from Windows
  10 results or infer every color/state from a representative screenshot.
- Finish by rerunning the inventory and comparing language list, accessibility
  state and scale against the baseline. Leave the user's profile untouched.

## Transparent note surface (F4-20, F6-9)

Use an isolated profile with one opaque image-backed note and one transparent
note. On Windows 10 and Windows 11, check that the actual desktop shows through
the transparent note while text, selection, typing, scrolling, titlebar dragging
and resizing remain usable. Hover/focus must expose readable controls. Turning
transparency off restores the saved color/image, including GIF playback.

Change the default in Settings, create a note, then apply it to existing notes.
Confirm that the default alone leaves existing notes unchanged, bulk apply skips
the trash, and a later per-note change remains independent. Restart normally and
confirm persistence. Check red trash icons in the flyout, note menu and library
with the system's actual display scaling. Browser alpha/color tests establish
CSS behavior only; record native compositing and hit testing separately.

2026-10-20 deployment: browser regression passed; native visual/hit-test checks
were not executed because the Computer Use kernel failed to initialize.
