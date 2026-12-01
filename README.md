# ForgeNotes Recorder (desktop)

A tiny Electron app with two recording setups: **Online call** records your microphone and
system/call audio as separate tracks; **In person / room** records one room microphone and asks
ForgeNotes to separate the speakers during transcription. Both use the same
`create-session → upload-file → finalize-session` flow as the web app.

## How audio capture works

- **Microphone** → `getUserMedia` on the selected input device.
- **System / call audio** → `getDisplayMedia({ audio: true })`, which the Electron main process
  answers with **system loopback audio** (`setDisplayMediaRequestHandler` → `audio: 'loopback'`).
  On Windows this is the WASAPI loopback of everything playing out of your default output — so
  whatever you hear on the call is captured. No virtual cable or native addon required.
- If system capture is blocked or returns no audio track, the app records **mic-only** and shows a
  visible warning (never a silent failure).

The video track that `getDisplayMedia` returns is stopped immediately — only audio is recorded.

## First-time setup (dev run)

1. Install [Node.js](https://nodejs.org) (18+).
2. From this folder:
   ```sh
   npm install
   ```
3. Create your config:
   ```sh
   copy config.example.json config.json   # Windows
   # cp config.example.json config.json   # macOS/Linux
   ```
   Then open `config.json` and paste the **public Supabase publishable key** (`sb_publishable_…`) into `supabaseAnonKey`.
   It's the same key the web app ships — copy it from Netlify (`VITE_SUPABASE_ANON_KEY`) or from
   the web app's network requests. **Never** put the service-role key here. `config.json` is
   git-ignored.
4. Start it:
   ```sh
   npm start
   ```

## Using it

1. Choose **Record locally** or sign in to your ForgeNotes account.
2. Select Online call or In person / room, choose your microphone, and check the input meters.
3. Start recording. With **Announce recording aloud** on (the default), the app plays a recorded voice saying “This meeting is being recorded.” once through your default audio output, right after capture starts. Pick the voice under the checkbox; **Preview** plays it. It is not injected into the call: remote participants only hear it if your speakers are on. Pause/resume when needed; resuming does not repeat it.
4. **Stop and save** keeps the recording on this device. Use **Play recording**, **Open folder**, or **Upload & transcribe** in the local library. Upload requires an authorized account. Automatic upload is opt-in.

Completed one-minute segments are checkpointed to disk during capture. Restarting after a crash exposes committed checkpoints; the current segment and any disk write still in flight can be lost. Successful upload retains the local copy until you choose Discard.

**Stop a recording by itself** is off unless you choose a time (Never, 5, 10 or 20 minutes). It is the
same setting as on the web: it is kept with your account and this app uses the last value it saw (signed
out, it is kept on this computer). When every captured track (microphone and call audio) has been quiet
for that long minus a minute, the app asks “Still there?” with a chime, a notification, a flashing taskbar
button and the window title, and stops a minute later if nobody chooses **Keep recording**. Nothing is
trimmed: the quiet part is kept and uploaded like the rest.

**Times.** A meeting's start and end are the recording's own (`started_at` / `ended_at`, kept in
`meta.json`), however late it is uploaded. Segment offsets and durations, and the length sent at
upload, count captured audio only: the recording's clock stops while paused and while the computer
sleeps. A sleep ends the current segment and waking starts a new one.

**This install's id.** Each upload also sends `device_id`: an opaque id made once and kept in
`device-id.txt` in the app's data folder (`win-` and a random UUID). ForgeNotes uses it only for
"one live recording at a time per account", and only alongside the recording's own start; it is
not sent for a recording whose start is unknown. When the file cannot be written, no id is sent.

## Mute my microphone

For an **Online call**, where the app records two tracks: your microphone and the call audio. Mute stops your microphone being recorded while the call audio carries on, for someone who listens without speaking: a phone call or a person in the room stays out of the meeting.

- **Mute microphone** is under the record button, in the tray popover and in the bar that floats over the call. One click mutes, one click unmutes. Before Start it chooses whether the recording starts muted. **Alt+Shift+M** mutes and unmutes from any app while a call is being recorded. Settings > Microphone chooses the shortcut: Alt+Shift+M, Ctrl+Alt+Shift+M, or Off. The app never switches to the other keys by itself. If Windows refuses the chosen keys (another app holds them), Settings says so in words. The shortcut is held only during a call recording.
- While muted, the window, the floating bar, the popover and the tray icon's tooltip say "Microphone muted. Call audio is still recording." If the call audio could not be captured, they say "Microphone muted. Nothing is being recorded." Mute stays available then, and the app never unmutes by itself.
- **Start with my microphone muted** (Settings > Microphone, off by default) applies to every Online call recording however it starts, the calendar's included. Nothing else is remembered: each recording starts from that setting.
- In person recordings have one microphone and nothing else, so there is no Mute: use Pause.
- How it works: the microphone track is disabled, not closed (Windows keeps showing the microphone as in use). It goes on delivering digital silence on the recording's clock, so the microphone keeps its segments and uploads, aligned with the call audio. Both tracks start a new segment at each mute and unmute, so a muted stretch is encoded on its own and decodes to digital silence. Stop on silence leaves the muted microphone out and listens to the call; muted with no call audio, its timer stands still. The spoken announcement is unchanged.
- The muted stretches are kept in `meta.json` (`micMutedSpans`) as they happen, so a recording recovered after a crash keeps them, and the upload sends them with finalize as `mic_muted_spans`: `[{ start_ms, end_ms }]` on the recording's clock from its start, `[]` when never muted.

## Live captions

While a recording runs, the window shows what is being said, a few seconds behind, under the meters ("Live captions"). They are a preview: nothing is stored or uploaded, and the transcript ForgeNotes makes after upload is the one that counts.

- Made on this computer. Whisper base.en runs on the graphics card through WebGPU (transformers.js, `renderer/transcriber.js`), on a merged copy of the microphone and the call audio, transcribed every 5 seconds. Audio never leaves the computer for captions. The model (about 80 MB) is downloaded once from huggingface.co the first time captions start, and kept in the app's cache; the speech engine's own files ship inside the app (`node_modules/@huggingface/transformers/dist`), never fetched from a CDN.
- They follow the newest words by themselves. Scrolling up stops that (to read what was said earlier) and shows **Latest**; Latest, scrolling back to the end, or the next recording follows again.
- **Turn off** in the panel, or **Live captions while recording** in Settings > Recording, turns them off; the same setting turns them back on, during a recording too. Turned off during a recording, a line says where to turn them back on; turned off, the next recordings show no panel and the floating bar no Captions button.
- Muted, the microphone gives the captions silence, so they caption the call audio only; muted with no call audio the panel says "muted, nothing to caption". Pause captions what was said up to it, then pauses them.
- What Whisper writes for sound that is not speech is left out: bracketed labels such as [Music] or (upbeat music), a chunk that is only "you", "Thank you." or one word over and over, silence (not transcribed at all), and a chunk the model itself judges not to be speech (its no-speech probability over 0.6 with an average log-probability under -1, read from its output as it runs, since transformers.js 3.8.1 does not return them).
- Without WebGPU, or where Windows offers it no graphics adapter (a blocked driver, a virtual machine, Remote Desktop), the panel says captions are unavailable and nothing is downloaded. Any failure (the download, the model, the graphics card) ends the captions with a sentence saying so; the recording is never touched.
- The floating bar shows **Captions** while they run; it opens the latest words under the bar.
- Checks: `npm run test:capture-runtime` (`scripts/test-captions-runtime.cjs`: no network, a stand-in for the engine), `npm run test:layout` (`scripts/test-captions-layout.cjs`), `npm run test:surfaces` (`scripts/test-live-captions-scroll.cjs`). By hand, with the network and a WebGPU machine: `npm run check:live-captions` (the engine and model load inside the app's Content-Security-Policy) and `npm run check:live-captions-speech` (real speech with known words, made by `scripts/make-caption-speech.ps1`: word error rate, how far behind, pause, mute).

## Quick notes

A personal note (a thought, an idea) that belongs to no meeting. Press **Alt+Shift+N** from any app, type, and press Enter. Shift+Enter is a new line, Escape puts the panel away with the text still in it. New Note is also in the tray popover, the tray menu and the File menu.

- The note is written to this computer first (`notes-outbox.json` in the app data folder) and uploaded after, so it is never lost to a dropped connection, being signed out or a quit. It is removed from this computer only when the server has it.
- A note written while signed in is uploaded only to that account. A note written while signed out is uploaded to the account that signs in next.
- Change the shortcut, or turn it off, in Settings under Quick notes: press Change, then the keys (a modifier other than Shift alone, with a letter, a number or a function key). If another app already holds the shortcut, ForgeNotes says so and keeps the one it had. With the usual shortcut, it takes its second choice when the first is held, and the menus show which one it got.
- Notes are private to the account and are read at notes.thecontentforge.io under Notes.

## Meeting reminders from your calendar

For someone signed in whose ForgeNotes account has a connected Google Calendar or Outlook (Pro, set up on the web under Settings > Calendar). Without it nothing changes.

- A minute before a meeting with at least one other person, Windows shows "<title> is starting. Record?" ("has started" once it has, for up to five minutes). **Record** brings ForgeNotes forward and starts an Online call recording with the meeting's title. Clicking the notification itself opens ForgeNotes with the title filled in, without recording. All-day events, events you declined, events with nobody else invited and meetings already recorded (on another device, say) are left alone; each meeting is asked about once, and nothing is asked while a recording runs. When several are due at once there is one notification: a recording that starts by itself first, then the earliest, then the one with the most people.
- **Start recording automatically when a meeting begins** (Settings > Calendar, off by default) records a meeting you organize or accepted at its start time, with no click, and shows "Recording started" with **Stop**. It starts up to two minutes late (the computer was asleep, say); after that you get the reminder instead. A tentative or unanswered invitation only gets the reminder. The spoken announcement works as for any other recording.
- The next three meetings are in the tray popover and under New Recording in the window, each with **Record** (which records without bringing the window forward).
- Turning **Meeting reminders from your calendar** off stops all of it, the lists included. Both settings are kept on this computer (`calendar.json` in the app data folder); the meetings already asked about are kept in `calendar-handled.json` so a restart does not ask again.
- The main process reads `forgenotes_upcoming_events` as the signed-in person every 5 minutes, at sign-in, and when the window is focused or the computer wakes if the list is more than a minute old; errors wait 1, 2, 5, 15, then 30 minutes and are written once to `upload-log.txt`. The rules are `calendar-schedule.js`, the same file as in the macOS app (tested by `scripts/test-calendar-schedule.cjs`); the Windows plumbing is `calendar-service.js`.

ForgeNotes only reads the calendar and records on this computer, as when you press Start.

## Building an installer

```sh
npm run dist:win
```
Produces `release/ForgeNotes-Recorder-Setup.exe` — an NSIS installer branded with the
ForgeNotes icon (Start-menu shortcut + uninstaller, choose-install-dir).

For distribution to other machines, bundle a `config.json` (or have each user create one). Code
signing (Authenticode) is a later step — for now the installer is unsigned (SmartScreen may warn;
"More info → Run anyway"), intended for internal use. The **macOS** build lives in its own repo:
[forgenotes-recorder-mac](https://github.com/fecktk1/forgenotes-recorder-mac).

## Troubleshooting

**`Cannot create symbolic link … A required privilege is not held by the client`** during
`npm run dist:win` — electron-builder unpacks its `winCodeSign` tooling, which contains macOS
symlinks that Windows only lets you create with extra privilege. The app itself packages fine
(`release/win-unpacked/`); only the NSIS installer step needs this. Fix either way:
- Run `npm run dist:win` from an **Administrator** PowerShell, **or**
- Turn on **Developer Mode** (Settings → System → For developers → Developer Mode → On), then build normally.

## Recording and playback notes

- Long recordings upload as private one-minute WebM segments for reliability. ForgeNotes creates
  one normalized playback file after upload, so owners and shared-link viewers never see segments.
- In-person mode sends `room_single_mic`; the transcription worker diarizes that microphone rather
  than labeling every voice as the owner.
- Recording is started from the app window or the tray popover; the only system-wide shortcut is the one for a quick note.
- Announcement voices: the clips are pre-rendered files in `renderer/announce/` (made with Kokoro-82M, Apache-2.0), listed in
  `renderer/announce/voices.json` together with the default voice. To change the voices, edit that file and
  add or remove the matching `<id>.mp3`; `npm run verify` checks the list against the files. No system
  speech voice is used.
- The macOS build is a separate app: [forgenotes-recorder-mac](https://github.com/fecktk1/forgenotes-recorder-mac).

## GitHub release workflow

The repository secret `FORGENOTES_SUPABASE_ANON_KEY` (the name predates the key) must contain only
the public Supabase publishable key, `sb_publishable_…`. The project disabled its legacy JWT keys on
2026-10-21, so the build refuses one: every sign-in from it would fail. Pushing a version tag (for example `v0.4.0`) builds the x64 installer on Windows, publishes
the installer plus SHA-256 checksum, and keeps the runtime service-role credential out of the app.

See [RELEASE.md](RELEASE.md) for Windows 1.0.0 builds, GitHub publication and Microsoft Store submission.
