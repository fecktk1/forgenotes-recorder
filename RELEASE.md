# Windows recorder release and Store submission

This repository ships Windows only. macOS ships separately from `fecktk1/forgenotes-recorder-mac`.

## Version 1.7.1
Stacked on 1.7.0.
- **Stop works on every recording.** With "Upload automatically" on, the upload that follows Stop was given the Stop button and left it disabled after a successful upload, so on the next recording in the same run Stop, the tray's Stop and Save, the floating bar's Stop and Stop and Quit did nothing (Stop and Quit quit after its wait, keeping the saved minutes). Since 1.4 (1735a39, 8 September). The upload after Stop now uses no button, and Start always brings Stop back enabled. Test: `scripts/test-stop-button.cjs`.

Notes for the GitHub release (paste-ready):
```
ForgeNotes Recorder 1.7.1 for Windows
- Fixes Stop doing nothing on a second recording when Upload automatically is on.
```
## Version 1.7.0
Stacked on 1.6.0.
- **Record video** of an Online call (paid plans; server fecktk1/social-os#943, live 2 December 2026). Off unless turned on, under "Record the call audio". At Start a picker shows each window and screen with a picture (this app's own windows left out); Cancel does not start, "Record without video" starts audio only. Only the pick is recorded: if it is gone when the capture starts, no video is recorded and the window says so.
- The picked source is recorded as a third track beside the microphone and the call audio: the same one-minute segments, the same local copy and recovery, uploaded after the audio as track `video` (720p at most, 10 fps, about 600 kbit/s, VP9). A window that closes stops the video; the audio carries on. A video part the server refuses, that will not upload, or that is damaged on disk drops the rest of the video, never the meeting. The server builds one mp4 on the meeting's audio clock, shown in the meeting's Video view.
- `onnxruntime-node` (pulled in by transformers.js) is overridden to `onnxruntime-common`: the captions use the browser build, and this keeps `tar` out of the app's dependencies. Build-time `tar` advisories of 1-2 December are excepted until 9 December (fixed only in tar 8.1.0, inside the cooldown).
- New shared file `renderer/screen-video.js` (tests: `scripts/test-screen-video.cjs`; on a real screen, `npm run test:screen-video`).

Notes for the GitHub release (paste-ready):
```
ForgeNotes Recorder 1.7.0 for Windows
- Record video of an online call (Pro and up): turn on Record video, press Start and pick the call's window or a screen. Only what you pick is recorded, with the audio, and the meeting page shows the video next to the transcript.
- Off unless you turn it on. If the window you picked has closed, ForgeNotes records audio only and says so.
```

## Version 1.6.0 (not released)

Stacked on 1.5.0 (Mute my microphone).

- **Live captions** while recording, made on this computer: Whisper base.en on WebGPU (transformers.js 3.8.1), from a merged copy of the microphone and the call audio every 5 seconds. A preview only: nothing is stored or uploaded and the server transcript stays the one that counts. The model (about 80 MB) is downloaded once from huggingface.co and cached. The same feature as the macOS app, with its fix that loads the speech engine from inside the app (the page's Content-Security-Policy refuses cdn.jsdelivr.net): `script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; connect-src 'self' https:`.
- Unavailable (said in the panel, nothing downloaded) without WebGPU or where Windows offers no graphics adapter; any failure stops the captions with a sentence and never touches the recording.
- Muted, the captions hear only the call; muted with no call audio they say there is nothing to caption. Pause captions what was said up to it. Silence is not transcribed, and what Whisper writes for music or a quiet room ("[Music]", "(upbeat music)", "you you you", "Thank you.") is left out. Each chunk ends at a quiet moment, and the first words of a recording are kept while the model loads.
- The panel follows the newest words unless you scroll up (Latest brings it back). Turn off in the panel says where to turn them back on: **Live captions while recording** in Settings > Recording.
- Packaging: only `transformers.min.js` and ONNX Runtime's `.mjs` and `.wasm` from `@huggingface/transformers/dist` ship; onnxruntime-node, onnxruntime-web, onnxruntime-common, sharp and @img are left out. `sharp` is pinned to 0.35.5 (as in the macOS app) for GHSA-f88m-g3jw-g9cj, GHSA-rgj7-g3m4-5g8c and GHSA-wq5f-xc86-pv6w in 0.34.x; it does not ship.

Notes for the GitHub release (paste-ready):

```
ForgeNotes Recorder 1.6.0 for Windows

- Live captions while you record, made on this computer. Nothing is uploaded or kept, and your transcript still arrives after upload as before. The first time, ForgeNotes downloads the speech model (about 80 MB).
- Needs a graphics card that supports WebGPU. Without one, the window says captions are unavailable and recording works as always.
- Turn captions off in the window, or in Settings > Recording.
```

## Version 1.5.0 (not released)

- **Mute my microphone** for Online call recordings: the call audio keeps recording while nothing from your microphone is saved. In the window, the tray popover and the floating bar, one click either way, and Alt+Shift+M from any app during a call recording. Settings > Microphone chooses Alt+Shift+M, Ctrl+Alt+Shift+M or Off; the app never switches by itself. Every surface says "Microphone muted. Call audio is still recording." ("Nothing is being recorded." when the call audio could not be captured).
- **Start with my microphone muted** in Settings > Microphone (off by default), for every Online call recording, calendar ones included.
- In person recordings have no mute (Pause is there for that).
- The floating bar shows the meeting's title again during an Online call, and steps aside (hidden, not moved) while the popover is open over it. Before Start, the muted line promises call audio only when the device check has it.
- The window opens at 860 x 680 and is never less than 680 high, so the record pane shows its controls, the muted sentence, call-audio guidance and three lines of captions at once; a window saved smaller is raised at launch. Settings captions take a second line instead of being cut. With live captions on, the floating bar widens so a title such as "Untitled meeting" still shows whole. While call audio is still starting or being checked, the muted line makes no claim about it.
- Popover and bar polish: meeting titles have the row (Record is a normal button), recent recordings say their day, the line kept before Start is one line, the floating bar grows for a meeting title (up to 640 px, on its left), and captions under the bar start at a sentence or a whole word. Settings captions never leave a word alone on their last line.
- Muting or unmuting never moves a button: the popover keeps room for the muted sentence during a call, and Mute and Pause keep one width whatever they say. The floating bar is a little wider, and its label is said whole or not at all. While muted with no call audio, no warning says the microphone is being recorded. The sign-in screen never mentions starting muted.
- The microphone track is disabled, not closed: it records digital silence on the recording's clock, and both tracks start a new segment at each mute and unmute. Stop on silence listens to the call while muted and stands still when muted with no call audio.
- The muted stretches are kept with the recording (they survive a crash) and sent as `mic_muted_spans` with finalize, `[]` when never muted. No other request changes.
- New shared file `renderer/mic-mute.js` (tested by `scripts/test-mic-mute.cjs`, and in the real app by `scripts/test-mute-runtime.cjs`).

Notes for the GitHub release (paste-ready):

```
ForgeNotes Recorder 1.5.0 for Windows

- Mute your microphone during an online call: the call audio keeps recording and nothing from your microphone is saved. Use the Mute button in the window, the tray or the floating bar, or press Alt+Shift+M from any app.
- Optional: start every online call with your microphone muted. Turn it on in Settings > Microphone.
```

## Version 1.4.0 (not released)

- **Meeting reminders from your calendar.** For a signed-in account with a connected calendar (Pro), a notification a minute before a meeting with other people asks "<title> is starting. Record?". **Record** starts an Online call recording titled after the meeting. Declined, all-day, solo and already-recorded meetings are skipped, each meeting is asked about once, and nothing is asked while recording. Settings > Calendar turns it off.
- **Start recording automatically when a meeting begins** (off by default): records an accepted or organized meeting at its start (up to two minutes late, then a reminder instead) and says so in a notification with **Stop**. Never while signed out, never for a declined meeting.
- The next three meetings are in the tray popover and in the window, each with **Record**.
- The scheduling rules are `calendar-schedule.js`, the same file as the macOS app's, so both apps decide alike.

Notes for the GitHub release (paste-ready):

```
ForgeNotes Recorder 1.4.0 for Windows

- Meeting reminders: if your ForgeNotes account has your calendar connected (Pro), ForgeNotes reminds you a minute before a meeting and records it on this computer when you press Record.
- Optional: start recording automatically when a meeting begins. Turn it on in Settings > Calendar.
- Your next meetings are listed in the window, each with a Record button.

Internal unsigned Windows build. Windows SmartScreen may require More info, then Run anyway.
```

Not checked yet: a real notification on screen from the installed build (a development run has no Start-menu shortcut, so Windows may not show it), and a real connected calendar end to end.

## Version 1.2.0

The app around the recorder was rebuilt (#41); capture, checkpoints and upload are unchanged.

- **One app, three surfaces.** A recordings window (the list by day, on Mica where Windows has it, one pane beside it), a tray icon with a popover to start and stop, and a bar that floats over the call while a recording runs.
- **Follows Windows.** Light or dark from the system, the system font and controls, the system's context menu for a recording. **Check for updates…** is in the tray icon's menu and in Settings; in the Store build it opens the Store page.
- **Closing the window hides it to the tray**; the recording carries on. Exit during a recording now asks, and Stop and Quit saves it first (Windows used to drop the quit without a word).
- **Follows your devices.** A headset plugged in or a new default input or output shows up without pressing anything, and the output that call audio is recorded from is named.
- Update checks repeat every six hours, since the app now stays running. Only one copy of the app runs at a time.
- `minimatch` in the build tools is pinned to 11.0.9 for the vulnerable range (GHSA-g3hv-75wg-m249): `npm audit --audit-level=low` reports 0 again.

Notes for the GitHub release (paste-ready):

```
ForgeNotes Recorder 1.2.0 for Windows

- A new app around the same recorder: your recordings by day in one window, a tray icon to start and stop from anywhere, and a small bar over your call while you record.
- Looks like Windows: light or dark with your system, Mica on Windows 11.
- Closing the window keeps ForgeNotes in the tray. Right-click the tray icon for Check for updates and Exit.
- Follows your microphone and speakers when you change them.

Internal unsigned Windows build. Windows SmartScreen may require More info, then Run anyway.
```

Checked before release: every suite on Windows 11 (build 26200), including the two new suites `test:layout` and `test:surfaces`, and a folder build. Not checked by a person before publication: physical microphone and loopback capture on the installer build, a click on the tray icon, Windows 10, and an update from an installed 1.1.1. Run [SECURITY_RELEASE_QA.md](SECURITY_RELEASE_QA.md) on the published build. The Store package (APPX) for 1.2.0 still has to be uploaded in Partner Center.

## Version 1.1.0 (release candidate, not published)

Changes since v1.0.1:

- **Recording announcement** (#15). When a recording starts, the app plays a recorded voice saying "This meeting is being recorded." once through the default audio output. On by default; **Announce recording aloud** turns it off, and a voice picker with **Preview** sits under it. It plays through the speakers and is not injected into the call, so remote participants only hear it if the speakers are on. Resuming from pause does not repeat it. If the clip cannot play, a note says so and the recording continues.
- **Security hardening** (#17). The renderer runs sandboxed; the window only shows the app's own page (other navigation, new windows and webviews are refused) and IPC is answered only for that page. The sign-in token is written to disk only when Windows can encrypt it; otherwise it is kept in memory for that run and the user signs in again on the next launch. A plaintext token left by an older version is deleted.
- **Electron 43.6.0 to 44.6.0** (Chromium 152, Node 24.18) (#17).
- **Dependencies.** `npm audit --audit-level=low` reports 0 advisories. In the installed app this updates js-yaml (used by the updater) to 4.3.2; the rest are build tools.
- Release documentation: draft-first build handoff (2b1de43) and this section.

Upgrade note: users whose Windows profile cannot encrypt with DPAPI (rare) are signed out once after updating and must sign in on every launch. Everyone else stays signed in.

Notes for the GitHub release (paste-ready):

```
ForgeNotes Recorder 1.1.0 for Windows

- Recording announcement: when you start recording, the app says "This meeting is being recorded." through your speakers. Turn it off or pick another voice under "Announce recording aloud". People on a call only hear it if your speakers are on.
- Security: the app's window is sandboxed and only shows its own page, and your sign-in is stored on disk only when Windows can encrypt it.
- Electron 44.6.0 (Chromium 152).

Internal unsigned Windows build. Windows SmartScreen may require More info, then Run anyway.
```

Status: not tagged, not released, not submitted to the Store. Before promotion, run the full [SECURITY_RELEASE_QA.md](SECURITY_RELEASE_QA.md) hardware pass on the exact draft artifacts, including the announcement (heard through the speakers and present in the saved recording) and an update from an installed 1.0.1. Then record the delivery here as was done for 1.0.1 below.

## September 8, 2026 delivery

- [Windows v1.0.1](https://github.com/fecktk1/forgenotes-recorder/releases/tag/v1.0.1) is published from `b8673cd63f22ae48157f5ea854d04bd33f7a7730`. Its EXE, blockmap, checksum and `latest.yml` are public.
- Native workflow run `34260281736` passed. The maintainer confirmed successful physical capture, sleep/wake, upload/retry and install/update tests. Exact device/OS details were not recorded.
- Microsoft Store version **1.0.1.0** is submitted for product **9P45688V8XJJ**, submission **1152921505701837283**. Partner Center shows certification in progress and automatic publishing after approval. Do not submit this version again while certification is running.
- APPX SHA256: `86B4A0B9221AEF32A34ED34D0E71B177E8CC01EDD8F54EB5B13BD6B1895C67FD`.
- No WACK report was obtained; successful packaging is not a WACK pass. The direct NSIS installer remains unsigned. Store signing/publication is separate.

For users: install `ForgeNotes-Recorder-Setup.exe` from the release above, or wait for the Microsoft Store update if using the Store edition. GitHub installations use the GitHub updater; Store installations use Store updates. After Store certification, verify the Store-installed version and repeat capture/upload on that actual build.

## Prepare a future version

Start from a clean, current `main` in this repository. Make changes on a branch, bump `package.json` and `package-lock.json` together to a **new, unused version**, and merge after review. Never move an existing distributed tag or rebuild over v1.0.1.

Local checks and packaging, without publication:

```powershell
Set-Location 'C:\Users\feckt\Projects\forgenotes-recorder'
git fetch origin
git switch main
git pull --ff-only
npm.cmd ci
npm.cmd run verify
npm.cmd test
npm.cmd run test:media-runtime
npm.cmd run dist:win
npm.cmd run dist:store
```

The build reads the existing public publishable-key configuration from ignored `config.json` or `FORGENOTES_SUPABASE_ANON_KEY`. Do not commit privileged keys. Packaging validates the app identity and version. If Windows rejects symbolic-link creation during packaging, use the existing authorized Developer Mode/elevated build setup.

## Build a draft through GitHub

Only run this after merging the new, unused package version:

```powershell
gh workflow run release-windows.yml --repo fecktk1/forgenotes-recorder --ref main -f draft=true
gh run list --repo fecktk1/forgenotes-recorder --workflow release-windows.yml --limit 5
# Replace RUN_ID with that run's ID:
gh run watch RUN_ID --repo fecktk1/forgenotes-recorder --exit-status
gh run download RUN_ID --repo fecktk1/forgenotes-recorder --name forgenotes-recorder-appx --dir release/store-submission
```

Manual dispatch defaults to a draft and creates `v<package.json version>` at the workflow commit. A tag push publishes immediately; do not use both triggers. Inspect a failed/partial run before retrying. Keep the release draft until [SECURITY_RELEASE_QA.md](SECURITY_RELEASE_QA.md) passes on the exact artifacts. Native CI cannot verify a physical microphone, Windows loopback or sleep/wake behavior.

Verify the draft has the EXE, EXE blockmap, EXE checksum and `latest.yml`. After acceptance, replace VERSION with the new package version:

```powershell
gh release edit vVERSION --repo fecktk1/forgenotes-recorder --draft=false --latest
gh release view vVERSION --repo fecktk1/forgenotes-recorder
```

The APPX belongs in Partner Center, not among the direct installer assets.

## Build a draft locally (when GitHub Actions cannot run)

The same steps as the workflow, on this machine, from the merged `main`. Use the public publishable key (`sb_publishable_…`) or the existing ignored `config.json`, never a secret key; the build refuses legacy JWT keys, which the project disabled on 2026-10-21. Save the paste-ready release notes as `release\notes.txt` first, and replace VERSION:

```powershell
Set-Location 'C:\Users\feckt\Projects\forgenotes-recorder'
git fetch origin
git switch main
git pull --ff-only
npm.cmd ci
npm.cmd audit --audit-level=low
npm.cmd run verify
npm.cmd test
npm.cmd run test:media-runtime
npm.cmd run test:shell
npm.cmd run dist:win
npm.cmd run dist:store
'release\ForgeNotes-Recorder-Setup.exe', 'release\ForgeNotes-Recorder-Setup.exe.blockmap', 'release\latest.yml' |
  ForEach-Object { if (-not (Test-Path $_)) { throw "Missing $_" } }
(Get-FileHash release\ForgeNotes-Recorder-Setup.exe -Algorithm SHA256).Hash.ToLower() + '  ForgeNotes-Recorder-Setup.exe' |
  Set-Content release\ForgeNotes-Recorder-Setup.exe.sha256 -Encoding ascii
gh release create vVERSION release\ForgeNotes-Recorder-Setup.exe release\ForgeNotes-Recorder-Setup.exe.blockmap release\latest.yml release\ForgeNotes-Recorder-Setup.exe.sha256 `
  --repo fecktk1/forgenotes-recorder --draft --target (git rev-parse HEAD) --title "vVERSION — internal Windows build" --notes-file release\notes.txt
```

A draft creates no tag and is not served to the updater. Publishing it with the `gh release edit` commands above creates the tag at `--target`. That tag matches the workflow's `v*` trigger; if Actions run then, the workflow's own `gh release create` fails because the release exists, and nothing is replaced.

## Submit a future Store update

1. Open [ForgeNotes in Partner Center](https://partner.microsoft.com/en-us/dashboard/products/9P45688V8XJJ/overview). Finish or resolve any existing certification before starting another update.
2. Start an update of this existing product. Upload the **APPX** from the successful run's `forgenotes-recorder-appx` artifact under Packages.
3. Verify the new four-part package version is higher, identity is `TheContentForge.ForgeNotes`, publisher is `CN=A84C1C04-6C8F-437D-9CBF-B6FF012AA829`, and architecture is x64. Wait for package validation.
4. Update version-specific release/certification notes, including local room recording without login, optional authenticated upload, microphone access and desktop loopback capture. Put any required reviewer credentials privately in Partner Center, never in Git or public release notes. Keep the runFullTrust explanation accurate.
5. Review each submission section, preserve intended pricing/markets, and submit for certification with the desired publishing timing.
6. Check the certification result. If accepted with automatic publication selected, Microsoft publishes it. If rejected, address the actual report and use an appropriate new build/version. After publication, test installation/update through Microsoft Store.

Reference: [Microsoft Store update submissions](https://learn.microsoft.com/en-us/windows/apps/publish/publish-your-app/msix/publish-update-to-your-app-on-store) and [package requirements](https://learn.microsoft.com/en-us/windows/apps/publish/publish-your-app/msix/app-package-requirements).
