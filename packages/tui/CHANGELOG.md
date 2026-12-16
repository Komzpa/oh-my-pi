# Changelog

## [Unreleased]

## [19.7.0] - 2026-12-15

### Added

- Added Vim `W`, `B`, and `E` motions for navigating whitespace-delimited WORDs ([#13099](https://github.com/can1357/oh-my-pi/pull/13099) by [@Scott-Simmons](https://github.com/Scott-Simmons)).
- Added Vim `s`/`S` (substitute characters / lines, Visual `S` changes whole lines) and the linewise line motions `-`, `+`, and `_` ([#20037](https://github.com/can1357/oh-my-pi/pull/20037) by [@lericson](https://github.com/lericson))
- Added Vim redo (`Ctrl+R`) and counted undo (`3u`); undo and redo return the cursor to where the change began, as in Vim ([#20037](https://github.com/can1357/oh-my-pi/pull/20037) by [@lericson](https://github.com/lericson))
- Added Vim registers: named `"a`–`"z` (uppercase appends), `"0` for yanks, `"1`–`"9` and `"-` for deletes, and the `"_` black hole ([#20037](https://github.com/can1357/oh-my-pi/pull/20037) by [@lericson](https://github.com/lericson))
- Added Vim `X`, `Y`, `~`, the case operators `g~`/`gu`/`gU` (with `g~~`/`guu`/`gUU`), `gJ`, `ge`/`gE`, `gp`/`gP`, `gv`, and `gi` ([#20037](https://github.com/can1357/oh-my-pi/pull/20037) by [@lericson](https://github.com/lericson))
- Added Vim counted inserts (`3ix`, `2ofoo`), Visual `p`/`P`/`r`/`u`/`U`/`~`, and Visual `X`/`D`/`Y`/`C`/`R` on whole lines ([#20037](https://github.com/can1357/oh-my-pi/pull/20037) by [@lericson](https://github.com/lericson))
- Added Vim `gj`/`gk` to move by screen row through wrapped lines ([#20037](https://github.com/can1357/oh-my-pi/pull/20037) by [@lericson](https://github.com/lericson))
- Added `Editor.onHistorySearch`, which Vim's Normal-mode `/` and `?` call so the host can open its prompt-history search ([#20037](https://github.com/can1357/oh-my-pi/pull/20037) by [@lericson](https://github.com/lericson))
- Added Vim `:` in Normal mode on an empty prompt: it types `/` in Insert mode, so the slash-command menu opens ([#20037](https://github.com/can1357/oh-my-pi/pull/20037) by [@lericson](https://github.com/lericson))
- Added Vim `"+p`/`"*p` to put the system clipboard; `Editor.onYank` now also gets the register name ([#20037](https://github.com/can1357/oh-my-pi/pull/20037) by [@lericson](https://github.com/lericson))
- Added `vimMode` and `configureEditor` options to `HtmlFormDialog` and `HookEditorComponent`: with `vimMode` their text boxes are Vim-mode editors (a form's one-line fields and "Other" answers too; passwords stay plain), `j`/`k` step between a form's option rows, and `Escape` leaves Insert mode before it closes or cancels anything ([#20037](https://github.com/can1357/oh-my-pi/pull/20037) by [@lericson](https://github.com/lericson))
- Added `Editor.vimStartMode` and `Editor.resetVimMode()`: each prompt (on enabling Vim mode, after a submit, on reset) starts in the start mode; Normal-mode `k`/`j`/`-`/`+` past the first or last line step through prompt history ([#20037](https://github.com/can1357/oh-my-pi/pull/20037) by [@lericson](https://github.com/lericson))
- Added `Editor.captureHistoryState()`, which hosts override so a remembered draft (and Vim's `k`/`j` history steps) brings back the attachments they keep beside the text; `CustomEditor` implements it ([#20037](https://github.com/can1357/oh-my-pi/pull/20037) by [@lericson](https://github.com/lericson))
- Render gaps longer than two seconds now log a bounded pipeline timeline for diagnosis.
- Added optional runtime HUD/input allocation against rendered sibling rows in normal and resize Composer frames ([#16520](https://github.com/can1357/oh-my-pi/pull/16520) by [@Komzpa](https://github.com/Komzpa))
- `nativeTspConnection()` now lets native hosts advertise custom features during the handshake, access the terminal’s `audio-endpoints`, and receive other replies through `onReply`.
- A `change` `UiEvent` can now carry a string `value` containing the text returned by Tern’s editor after a pasted-text chip is edited.
- Commit hashes in Markdown code spans now appear as chips with the `icon.commit` glyph and a link-colored hash.
- Set `SurfaceTemplate.holdDock` to `false` to let the inline dock follow shrinking content instead of staying at the bottom of the screen below blank rows.
- Kitty-compatible terminals that support file transfers can now load inline images from file paths instead of receiving base64 data. Enable this with `BlobFiles` and `setBlobFiles` from `@oh-my-pi/pi-tui/native/blobs`; set `PI_NO_KITTY_FILES=1` to disable it.

### Changed

- The ASCII symbol set now displays the tool icon (`icon.extensionTool`) as `#` instead of `TL`.

### Fixed

- Fixed Tern Plan Review annotations being dropped before they reached omp, so saved comments now enable Refine ([#20250](https://github.com/can1357/oh-my-pi/pull/20250) by [@ash-miku](https://github.com/ash-miku))
- Fixed Ctrl+[ not leaving Vim Insert, Replace or Visual mode, or cancelling a pending operator, under the Kitty keyboard protocol or modifyOtherKeys; inside the Vim modes it now does what Escape does ([#19547](https://github.com/can1357/oh-my-pi/issues/19547), [#20209](https://github.com/can1357/oh-my-pi/pull/20209) by [@JamieJ5926](https://github.com/JamieJ5926))
- Truncated `ast_grep` results show the exact next offset (`use skip=N for the next page`) in the result view and the native view; results recorded without it keep the generic hint ([#20203](https://github.com/can1357/oh-my-pi/pull/20203) by [@MikeeI](https://github.com/MikeeI))
- Fixed the dot between extension statuses in the status bar drawing in the accent colour instead of the dim separator colour ([#15740](https://github.com/can1357/oh-my-pi/issues/15740), [#20218](https://github.com/can1357/oh-my-pi/pull/20218) by [@JamieJ5926](https://github.com/JamieJ5926))
- Fixed the cursor drifting left while typing Korean in Paradev terminals ([#20246](https://github.com/can1357/oh-my-pi/pull/20246) by [@HuitaePark](https://github.com/HuitaePark))
- Fixed the TUI in a Herdr desktop terminal staying at the smaller size Herdr reported for a peek, drawing in the top part of the pane over stale rows until the window was resized ([#20222](https://github.com/can1357/oh-my-pi/pull/20222) by [@bbelchak](https://github.com/bbelchak))
- Zellij's own dark or light report now sets the detected appearance, so a light Zellij theme over a dark host background is no longer detected as dark ([#20132](https://github.com/can1357/oh-my-pi/issues/20132), [#20207](https://github.com/can1357/oh-my-pi/pull/20207) by [@JamieJ5926](https://github.com/JamieJ5926)).
- Fixed Ctrl+V doing nothing in an `ask` form's text inputs, textareas, and Other answers. Clipboard images still require an open option note ([#20217](https://github.com/can1357/oh-my-pi/pull/20217) by [@SuperUserA](https://github.com/SuperUserA))
- `repairTaskParams()` now promotes a JSON-string `tasks` payload to an array and repairs item prose, so a string-encoded batch call reaches validation intact ([#20190](https://github.com/can1357/oh-my-pi/pull/20190) by [@arfoux](https://github.com/arfoux))
- Fixed Vim `.` not retyping the inserted text when the keys arrived in one burst (e.g. `ccfoo` typed quickly) ([#20037](https://github.com/can1357/oh-my-pi/pull/20037) by [@lericson](https://github.com/lericson))
- Fixed Vim `w`, `b`, and `e` stopping at the end of the line; they now cross lines like Vim's, and `dw`, `d}`, and `2D` follow Vim's rules for multi-line and end-of-line spans ([#20037](https://github.com/can1357/oh-my-pi/pull/20037) by [@lericson](https://github.com/lericson))
- Fixed Vim `gg`, `G`, `dd`, and linewise puts landing in column 0 instead of the first non-blank; `dk` on the first line no longer deletes it; `D`/`C` no longer leave `j`/`k` stuck at line end ([#20037](https://github.com/can1357/oh-my-pi/pull/20037) by [@lericson](https://github.com/lericson))
- Fixed Vim `v$` not selecting through the line break and `g`-commands (`gg`, `gU`) doing nothing in Visual mode ([#20037](https://github.com/can1357/oh-my-pi/pull/20037) by [@lericson](https://github.com/lericson))
- Fixed Vim `cc`, `cj`, and other linewise changes keeping the start of the line when the cursor was mid-line, and storing the old text so `p` spliced it into a line instead of putting it back as whole lines ([#20037](https://github.com/can1357/oh-my-pi/pull/20037) by [@lericson](https://github.com/lericson))
- Fixed Vim `di(`, `ci{`, and other bracket objects doing nothing when the cursor is before the brackets; like Vim 9.2 they now use the next pair ahead ([#20037](https://github.com/can1357/oh-my-pi/pull/20037) by [@lericson](https://github.com/lericson))
- Keep the working-row animation moving without keyboard input when synchronized output is unavailable ([#16542](https://github.com/can1357/oh-my-pi/pull/16542) by [@Komzpa](https://github.com/Komzpa)).
- Fixed every keypress in a long session rescanning the whole retained transcript: `TranscriptContainer` now tracks writes to the child array it owns and skips retained-history reconciliation on stable renders, and still reconciles when the children array is replaced from outside ([#16542](https://github.com/can1357/oh-my-pi/pull/16542) by [@Komzpa](https://github.com/Komzpa))
- Fixed typing stalls when frequent background updates repeatedly postponed the pending keypress repaint.
- Fixed soft-requirement skips of `wait` calls rendering nothing in `render()`; only interrupt skips are hidden now, so the "waiting for <tool>" status shows ([#16535](https://github.com/can1357/oh-my-pi/pull/16535) by [@Komzpa](https://github.com/Komzpa))
- Compact read rows now name why a read failed, so a failed `skill://`, `rule://` or file read keeps its diagnostic when previews are off ([#16516](https://github.com/can1357/oh-my-pi/pull/16516) by [@Komzpa](https://github.com/Komzpa))
- Pressing `n` on Other now edits the custom answer like Enter, keeping its text and images ([#16510](https://github.com/can1357/oh-my-pi/pull/16510) by [@Komzpa](https://github.com/Komzpa))
- Fixed SIXEL composer chip thumbnails leaving stale pixels after the chip or editor moves: thumbnails now use the shared SIXEL fitter, are placed from the editor's rendered height, and show only on Konsole, where the SIXEL delete is confirmed; other SIXEL terminals keep the icon ([#15988](https://github.com/can1357/oh-my-pi/pull/15988) by [@Komzpa](https://github.com/Komzpa))
- Markdown file references now show language icons for recognized file types and retain the generic file icon for unknown types.
- Resizing now avoids stalls from off-screen Kitty images and flashing in long transcripts. The visible screen redraws immediately, and scrollback rebuilds in the background without blocking subsequent resizes.
- Fixed the terminal cursor disappearing when a focused dialog forwards edits to an editor. Use `EditorTerm.caretFocus` to specify which other node can keep the editor’s caret visible while focused ([#22064](https://github.com/can1357/oh-my-pi/issues/22064), [#22115](https://github.com/can1357/oh-my-pi/pull/22115) by [@J4ck1e2000](https://github.com/J4ck1e2000)).

## [19.6.1] - 2026-12-14

### Added

- Markdown replies now render callouts (including GitHub-style alerts), expanded details, tab panels, columns, numbered steps with status indicators, before-and-after stats, trees, cards, and an inference badge. Columns and cards appear side by side when the terminal is wide enough.
- File references such as `src/foo.ts:42` appear as compact labels and link to the file when it exists.
- Diff blocks highlight additions, deletions, and hunk headers and show the changed file’s path.

### Changed

- Markdown headings at levels 3–6 now use distinct styles instead of displaying hash marks.

### Fixed

- Tern no longer resends unchanged transcript content when forking or rebuilding long sessions, or reuploads images it already has when resuming a session.
- Fixed stray text at startup and images appearing as rows of boxes in terminals launched from a Tern shell, including editor terminals that use xterm.js.

## [19.6.0] - 2026-12-12

### Changed

- Persistent thinking now uses a single infinity symbol in the Unicode and Nerd Font presets.

### Fixed

- Fixed long sessions in Tern losing recent prompts and replies while keeping old tool cards ([#22592](https://github.com/can1357/oh-my-pi/pull/22592) by [@kevcube](https://github.com/kevcube)).

## [19.5.1] - 2026-12-11

### Added

- Set `TERN_TSP=0` to use omp’s text interface instead of Tern’s native surfaces for a single run, even when `PI_TUI_NATIVE=1` is set. This has the same effect as setting `PI_TUI_NATIVE=0`.

## [19.5.0] - 2026-12-11

### Added

- Added `Host.presentNow()` to display pending changes immediately, before synchronous work can delay the next frame.
- Added `SurfaceTemplate.coverInline` to let a view temporarily replace Tern’s inline transcript without discarding it. The covering view appears as a chat positioned at its latest message; when Tern’s `inline` feature is disabled, the view appears within the inline transcript instead.

### Fixed

- Fixed stray `$` or `$$` appearing in streamed Markdown after text that resembles the start of a math expression.
- Fixed stale-width TUI frames piling up during Windows terminal resizes, including when opening or closing Herdr’s Files panel ([#22445](https://github.com/can1357/oh-my-pi/issues/22445)).

## [19.4.11] - 2026-12-10

### Fixed

- Fixed inline images in Windows Terminal looking squashed and blurry when the profile sets a custom cell width or height (`font.cellWidth` / `font.cellHeight`): the cell shape is now read from Windows Terminal's settings ([#22385](https://github.com/can1357/oh-my-pi/pull/22385) by [@nszceta](https://github.com/nszceta)).
- Fixed images scaled to fit a width or height cap being squeezed horizontally to whole columns instead of keeping their aspect ratio ([#22385](https://github.com/can1357/oh-my-pi/pull/22385) by [@nszceta](https://github.com/nszceta)).

## [19.4.10] - 2026-12-09

### Changed

- JSON views display long arrays more compactly: scalar values appear ten per row, boolean arrays use a ■/□ strip and show counts and positions of the less common value when collapsed, and arrays spanning more than 50 rows are grouped into index ranges with previews.

### Fixed

- Fixed a pre-painted hyperlink splitting when its OSC 8 target contains Markdown-sensitive characters, such as `@` in an email-like path ([#22350](https://github.com/can1357/oh-my-pi/pull/22350) by [@nurseiit](https://github.com/nurseiit))
- Fixed an issue on Windows where the TUI could freeze and stop responding to keyboard input, including Esc, if the terminal stopped reading output ([#22230](https://github.com/can1357/oh-my-pi/issues/22230)).

## [19.4.9] - 2026-12-08

### Added

- Added `Host.renew()` to replace the document in Tern’s main view on the next frame and start at the end of the new document instead of preserving the previous scroll position.

### Fixed

- Fixed an issue where exiting while terminal output was backed up could hang or leave synchronized output enabled ([#21761](https://github.com/can1357/oh-my-pi/pull/21761) by [@asuffield](https://github.com/asuffield)).

## [19.4.8] - 2026-12-07

### Fixed

- Fixed `visibleWidth` to measure Indic conjuncts and other complex-script clusters consistently with text slicing and truncation, preventing terminal rows from misaligning or overflowing ([#22037](https://github.com/can1357/oh-my-pi/issues/22037)).

## [19.4.7] - 2026-12-06

### Fixed

- Fixed old terminal frames, with the transcript rows they rendered, staying in memory after later frames replaced them ([#22011](https://github.com/can1357/oh-my-pi/pull/22011) by [@H4vC](https://github.com/H4vC))
- Fixed omp falling back to 16 colors in a Windows console started outside a Windows Terminal shell (Win+R, shortcuts), which drew thinking text in the same color as the answer
- Fixed Tern native resume showing a blank transcript when rendered text contained a lone UTF-16 surrogate; such characters are now sent as U+FFFD ([#21891](https://github.com/can1357/oh-my-pi/issues/21891))

## [19.4.6] - 2026-12-06

### Fixed

- Fixed terminal input on Windows arriving at about 100 KB/s, which made an image pasted through the terminal (OSC 5522, e.g. Tern's Paste) take seconds; the console is now read in batches
- Fixed the mouse wheel recalling composer history instead of scrolling the terminal in inline sessions on terminals that honor alternate scroll (DEC 1007) on the normal screen, such as Kaku: it is now set only while the alternate screen is up ([#21897](https://github.com/can1357/oh-my-pi/issues/21897))

## [19.4.5] - 2026-12-05

- Fixed prompts replayed after a scrollback clear losing their OSC 133 marks, except in VS Code ([#21752](https://github.com/can1357/oh-my-pi/pull/21752) by [@rafi](https://github.com/rafi))
- Fixed closing the terminal producing a spurious "Cleanup callback failed: setRawMode failed" error on exit ([#21755](https://github.com/can1357/oh-my-pi/issues/21755), [#21774](https://github.com/can1357/oh-my-pi/pull/21774) by [@koeria](https://github.com/koeria))

### Added

- Native surfaces send program stylesheets registered with `installNativeStylesheet` to terminals with the `styles` feature, for the `el` nodes components describe; `nativeFeature(name)` reports a native terminal's features

### Fixed

- Fixed closing the terminal producing a spurious "Cleanup callback failed: setRawMode failed" error on exit ([#21755](https://github.com/can1357/oh-my-pi/issues/21755), [#21774](https://github.com/can1357/oh-my-pi/pull/21774) by [@koeria](https://github.com/koeria))

## [19.4.4] - 2026-12-04

### Fixed

- A terminal started from Kitty (Zed, VS Code, iTerm2) is no longer detected as Kitty, and terminals omp does not recognize by name (Hyper, Apple Terminal, Tabby, mintty) no longer take the identity of the terminal they were launched from
- Fixed inline images showing as empty rows in Zed's terminal when Zed was launched from a Ghostty shell ([#21733](https://github.com/can1357/oh-my-pi/pull/21733) by [@Adrastopoulos](https://github.com/Adrastopoulos))
- Fixed iTerm2 images turning into blank placeholder blocks past `tui.maxInlineImages`; iTerm2 images now stay drawn and are no longer capped ([#13675](https://github.com/can1357/oh-my-pi/issues/13675), [#21565](https://github.com/can1357/oh-my-pi/pull/21565) by [@JamieJ5926](https://github.com/JamieJ5926)).

## [19.4.3] - 2026-12-04

### Fixed

- Fixed resizes in Herdr desktop app terminals erasing their scrollback and replaying the whole transcript; they now repaint in place ([#21099](https://github.com/can1357/oh-my-pi/issues/21099), [#21569](https://github.com/can1357/oh-my-pi/pull/21569) by [@JamieJ5926](https://github.com/JamieJ5926))
- Fixed streamed thinking, tool output and edits sometimes never appearing in Tern: when Tern loses an update, the transcript is sent again in place
- Fixed output from other programs writing to the same terminal corrupting omp's escape sequences mid-write: large writes now end only between sequences
- Fixed stray program output (a library's `console.log`, native diagnostics, inherited child processes) appearing on screen or corrupting the display while omp runs; it now goes to the omp log until omp hands the terminal back
- Fixed the mouse wheel not scrolling full-screen pages without mouse reporting (`/changelog`, `/tools` and other long reports) in iTerm2, which only sends wheel arrow keys on the alternate screen once the app enables alternate scroll (DEC 1007)

## [19.4.2] - 2026-12-03

### Breaking Changes

- Moved `TerminalIdentity.glyphs` to `TerminalCapabilities.glyphs`. Glyph Protocol confirmations now notify `onCapabilities` listeners.

### Changed

- Improved terminal rendering speed and responsiveness, especially when scrolling or displaying Markdown, diffs, and full-screen transcripts ([#21365](https://github.com/can1357/oh-my-pi/pull/21365) by [@asuffield](https://github.com/asuffield)).

### Fixed

- Fixed multiline pastes in tmux with `extended-keys` enabled so they preserve line breaks without inserting stray characters or corrupting the display ([#21159](https://github.com/can1357/oh-my-pi/issues/21159)).
- Reactive values and effects now stop immediately if disposed during a refresh, such as when a `For` or `Index` list entry is removed ([#21248](https://github.com/can1357/oh-my-pi/pull/21248) by [@eggpeat](https://github.com/eggpeat)).
- Rex now shows desktop notification text instead of ringing the terminal bell and marks typos with colored wavy underlines ([#21313](https://github.com/can1357/oh-my-pi/pull/21313) by [@paulodearaujo](https://github.com/paulodearaujo)).
- Fixed inline images in Warp appearing as compressed strips by using the iTerm2 image protocol ([#21109](https://github.com/can1357/oh-my-pi/issues/21109), [#21238](https://github.com/can1357/oh-my-pi/pull/21238) by [@koeria](https://github.com/koeria)).

## [19.4.1] - 2026-12-01

### Changed

- Improved rendering performance of streaming source previews by reusing syntax highlighting for completed lines, including parallel previews that share a header and repeated grep patterns ([#21202](https://github.com/can1357/oh-my-pi/pull/21202) by [@JustasMasiulis](https://github.com/JustasMasiulis)).

### Fixed

- Fixed links with no visible text (empty, whitespace-only or image-only) disappearing when `tui.showLinkUrl` is off. These links now keep their URL suffix ([#13960](https://github.com/can1357/oh-my-pi/pull/13960) by [@pbondoer](https://github.com/pbondoer)).
- Fixed key hints ignoring a theme's `symbols.overrides` for `key.*` keys. Custom glyphs such as the Esc symbol now appear in the interrupt hint ([#20926](https://github.com/can1357/oh-my-pi/issues/20926), [#21128](https://github.com/can1357/oh-my-pi/pull/21128) by [@JamieJ5926](https://github.com/JamieJ5926)).
- Fixed edit diffs losing each line's original spacing when changed words are highlighted. Long replacements with many differing words now skip word-level highlighting so rendering stays responsive ([#21201](https://github.com/can1357/oh-my-pi/pull/21201) by [@JustasMasiulis](https://github.com/JustasMasiulis)).
- Fixed oversized bracketed pastes sending their leftover content as keystrokes after hitting the size limit. Anything past the limit is now discarded up to the end of the paste ([#21124](https://github.com/can1357/oh-my-pi/pull/21124) by [@JamieJ5926](https://github.com/JamieJ5926)).
- Fixed custom themes without a `btwMode` color failing to load. The color now falls back to `accent` ([#21185](https://github.com/can1357/oh-my-pi/pull/21185) by [@ahashim](https://github.com/ahashim)).
- Fixed JPEG, WebP and other non-PNG images leaving blank rows when written to scrollback on Kitty with in-place resize (Herdr, `PI_TUI_RESIZE_IN_PLACE`) ([#21150](https://github.com/can1357/oh-my-pi/issues/21150)).
- Fixed italic text, such as thinking blocks, showing as reverse-video standout under `screen*` terminfo sessions like byobu or GNU screen ([#21043](https://github.com/can1357/oh-my-pi/pull/21043) by [@Shra1V32](https://github.com/Shra1V32)).

## [19.4.0] - 2026-11-30

### Added

- Added an opt-in `codeFrame` option (`MarkdownOptions.codeFrame` / `MarkdownLook.codeFrame`) that draws code blocks with dashed hairlines instead of ``` fence rows and shows the language on the top line. The native view ignores this option ([#20913](https://github.com/can1357/oh-my-pi/pull/20913) by [@wapenshaw](https://github.com/wapenshaw)).
- The native renderer now shows blobs referenced by picker item and scope marks (`mark.blob`).

### Fixed

- Resizing or scrolling a long session with many edit diffs or grep results no longer re-highlights them in bursts, because the syntax highlight cache is now limited by size rather than by entry count.
- Figures and images no longer render at half resolution on Retina iTerm2 before the window is first resized ([#20979](https://github.com/can1357/oh-my-pi/issues/20979)).
- In rxvt, Shift+Insert/Delete/Home/End now register immediately and no longer swallow the next key typed ([#21121](https://github.com/can1357/oh-my-pi/issues/21121)).
- A UI computation that throws an error now keeps reporting that error on later reads instead of returning an empty value, and one failing UI update no longer stops other pending updates ([#20625](https://github.com/can1357/oh-my-pi/issues/20625)).
- On Ghostty, images in a resumed session's scrollback now appear instead of showing as blank rows ([#20523](https://github.com/can1357/oh-my-pi/issues/20523)).
- Theme names that contain path separators are now treated as unknown themes and fall back to the default, so they can no longer load files from outside the themes directory ([#20407](https://github.com/can1357/oh-my-pi/pull/20407) by [@JamieJ5926](https://github.com/JamieJ5926)).
- Fullscreen mode now keeps your reading position when a terminal resize rewraps transcript text ([#20976](https://github.com/can1357/oh-my-pi/pull/20976) by [@camjac251](https://github.com/camjac251)).
- Docked reports and prompts now shrink to fit when the dock is taller than the terminal, so their top edges stay visible ([#20788](https://github.com/can1357/oh-my-pi/pull/20788) by [@jaredlyon](https://github.com/jaredlyon)).

## [19.3.0] - 2026-11-28

### Breaking Changes

- `MarkdownLook.linkUrls` is now required. Include it when calling `setMarkdownLook`.
- Replace `TermBackendOptions.tickInterval` and `TermBackend.setReduceMotion()` with the `spinnerInterval` and `reduceMotion` options on `TermBackendOptions` or `HostOptions`. Import `DEFAULT_SPINNER_INTERVAL_MS` instead of `SPINNER_INTERVAL_MS` from `term/paint`. Custom painters can use `spinnerIndex` with `PaintContext.spinnerInterval`; a value of `0` keeps spinners still ([#20844](https://github.com/can1357/oh-my-pi/issues/20844)).

### Added

- Terminal canvas views can handle mouse clicks, movement, and scroll wheel events with `onMouse` ([#20819](https://github.com/can1357/oh-my-pi/issues/20819)).
- Native picker hosts now receive the caret `anchor` alongside the `query` range.
- Use `MarkdownOptions.linkUrls` or `MarkdownLook.linkUrls` to control whether the URL appears after the label of a named OSC 8 hyperlink ([#13162](https://github.com/can1357/oh-my-pi/pull/13162) by [@pavel-kalmykov](https://github.com/pavel-kalmykov)).
- Set `HostOptions.clear` to clear the terminal display when the renderer draws its first frame.
- Change how scrollback is handled on resize without restarting the driver using `ProcessTerminalDriver.setResizeScrollback()` or `FrameWriter.setResizeScrollback()` ([#20845](https://github.com/can1357/oh-my-pi/issues/20845)).
- Added opt-in fullscreen terminal rendering with a scrollable transcript, a pinned dock, a draggable scrollbar, character, word, and line selection, and incremental search. On exit, choose whether to append the transcript or restore the original screen unchanged ([#2040](https://github.com/can1357/oh-my-pi/issues/2040), [#2103](https://github.com/can1357/oh-my-pi/pull/2103) by [@shoucandanghehe](https://github.com/shoucandanghehe), [#20766](https://github.com/can1357/oh-my-pi/pull/20766) by [@camjac251](https://github.com/camjac251)).
- `TextEdit.paste` identifies edits produced by a bracketed paste ([#20681](https://github.com/can1357/oh-my-pi/issues/20681)).
- Use `Host.requestFrame()` to schedule a terminal frame even when the display hasn't changed ([#20704](https://github.com/can1357/oh-my-pi/pull/20704) by [@JustasMasiulis](https://github.com/JustasMasiulis)).
- Use `Host.contentInHistory(node)` to check whether the terminal has acknowledged any of a main node’s own content in scrollback, rather than just the separator above it ([#20724](https://github.com/can1357/oh-my-pi/pull/20724) by [@JustasMasiulis](https://github.com/JustasMasiulis)).
- Added the `tool.gl` symbol for GitLab to the Unicode, Nerd Font, and ASCII presets ([#20396](https://github.com/can1357/oh-my-pi/pull/20396) by [@asuffield](https://github.com/asuffield)).
- Terminal painters can attach marks that are emitted once when a row enters scrollback, without repeating on redraw.

### Changed

- Updated the dark and light theme palettes for better readability and consistency.

### Fixed

- Bottom-aligned inline docks stay on the last row during transcript updates and resizes, while prompts in short sessions no longer jump to the bottom during a resize. An explicit display reset still starts a fresh viewport ([#20912](https://github.com/can1357/oh-my-pi/pull/20912) by [@thebtf](https://github.com/thebtf)).
- Navigating question options with the arrow keys in Tern no longer scrolls the chat back to the question on every keypress.
- Editing large documents and updating or closing views with many reactive values is faster.
- Resizing panes in Herdr no longer triggers repeated redraws.
- SIXEL and iTerm2 images no longer overflow their rows, scroll the terminal unexpectedly, lose their bottom row in terminals such as xterm.js, or overlap the transcript and dock as they scroll offscreen ([#20752](https://github.com/can1357/oh-my-pi/issues/20752), [#20915](https://github.com/can1357/oh-my-pi/pull/20915) by [@eggpeat](https://github.com/eggpeat)).
- Fast Vietnamese Telex typing on Windows no longer drops or duplicates characters.
- Streaming code blocks enter terminal scrollback as their lines move offscreen, without waiting for the block to finish.
- Reduced idle CPU usage on Windows after `/restart`.
- Tern recovers more reliably when a surface is lost or a TSP response is malformed.
- Tern keeps typing responsive while the agent streams and dismisses submitted forms immediately, even when the terminal is slow to acknowledge frames.
- Inverse video styling no longer spills into padding or borders at the end of wrapped lines.
- Fixed Windows input handling so raw key records no longer appear as composer text and Windows Terminal pastes preserve the original text, including CJK characters and line breaks ([#20718](https://github.com/can1357/oh-my-pi/issues/20718)).
- With `codeIndent: 0`, code fences align with the code at column zero, so copying the full block preserves its Markdown ([#20752](https://github.com/can1357/oh-my-pi/issues/20752)).
- Avoided redraw flashes during streaming by ignoring inherited synchronized-update hints inside tmux and screen panes ([#20091](https://github.com/can1357/oh-my-pi/issues/20091)).
- Rex now uses Kitty Unicode placeholders for inline images by default. In tmux, terminals without placeholder support use SIXEL when available or skip the image instead of drawing it at the cursor ([#19830](https://github.com/can1357/oh-my-pi/issues/19830), [#19396](https://github.com/can1357/oh-my-pi/issues/19396)).
- Catppuccin, Rosé Pine, GitHub Dark, and Celestial now use their own palette text color for the composer and messages ([#16374](https://github.com/can1357/oh-my-pi/issues/16374)).

## [19.2.1] - 2026-11-25

### Breaking Changes

- Removed the public `oneLine` export from `@oh-my-pi/pi-tui/term/painters/picker`; use `flattenLine` from `@oh-my-pi/pi-tui/text/sanitize` instead.

### Added

- Added the `change` UI event for annotated images, delivered to the node’s `onChange` handler without an associated item.

### Fixed

- Panes in a background Tern tab no longer log frame-acknowledgment stall warnings.

## [19.2.0] - 2026-11-25

### Added

- Added `@oh-my-pi/pi-tui`, a terminal UI with a unified Tern Surface Protocol node tree, native and terminal rendering, reactive signals, compiler-free JSX, role-based painters and widgets, terminal input and capability support, multiplexer and image handling, resize policies, notifications, Markdown and text utilities, themes, and terminal testing utilities.
- Added checkout event support to TSP connections and hosts.
- Added `label` to editor terminal decoration ranges: replacement text drawn in place of a range on rows where it fits and the caret is outside it.

### Changed

- Hosts now report when the terminal displays the checkout itself through `checkoutShown`.
- Theme files are polled for changes, keeping live reload working when editors replace files during save.
- Terminal animations now skip unchanged frames and share redraws with streaming content; shimmer motion runs at 20 fps.

### Fixed

- Fixed streaming Tern content being unnecessarily redrawn as newly inserted when content above it changes.
- Fixed keyboard events used to open a page from being delivered to the newly opened page as well.
- Fixed detection of LaTeX blocks beginning with `\begin`.
- Fixed Cmd+A selection in terminal-forwarded editors and inputs so typing, deletion, and paste replace the selected text.
- Fixed native overlays losing alignment with their anchored fields when the fields move or share local keys.
- Fixed native menu and tree interactions being delivered to the wrong control or branch, and prevented clicks behind modal sheets from moving focus outside the modal.
- Fixed terminal-row modal sheets allowing interaction with the content behind them, incorrect click and hover targets after scrolling, and mouse settings not being restored after closing fullscreen views.
- Fixed terminal replies leaking into the shell prompt after returning from a native session, including after fatal errors.
- Improved handling of large Tern transcript redraws when resuming sessions or returning from a subagent view.
