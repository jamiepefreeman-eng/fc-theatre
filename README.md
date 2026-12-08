# Theatre Control

Live theatre sound-cue playback by **Freeman Creative**. Mac and Windows.

## What it does

- **Cue list with a big GO button.** Space fires the cue on standby and moves to the next one.
- **Full control of each cue:** volume, pan, in/out trim points, fade in and fade out (drag them on the waveform), loop, and a 5-band EQ (low cut, low, mid, high, high cut). The low and high bands switch between shelf and PEQ, with Q. You can also drag the points on the EQ graph, scroll over a point to change its Q, and double-click a point to reset it with presets such as Telephone, Old radio and Distant. Changes apply live, even while a cue is playing.
- **Fade cues and Stop cues** let you fade a playing track to any level (and stop it), or stop it, as its own step in the show.
- **Pre-wait, Auto-continue and Auto-follow** let you chain cues together.
- **Hotkeys** fire sound effects instantly (doorbell on `D`, phone on `F1`…) without touching standby.
- **Now Playing panel** shows each playing cue's time left, with pause, fade and stop buttons and a live volume slider.
- **Master volume, stereo meter and output-device choice** (for example a USB interface going to the board).
- **Show Mode** locks editing for the performance.
- **YouTube import.** Paste a link anywhere with ⌘/Ctrl+V, or click ▶ YouTube. The audio downloads to `Music/Theatre Control/YouTube` and appears as a new cue. The first time you use it, the app sets up the downloader (yt-dlp) automatically.
- **Remote control from a phone or tablet.** Click **Remote** in the top bar and turn it on. Then scan the QR code, or type the address into any browser on the same Wi-Fi. You get GO, Previous/Next, Pause, Fade All, Stop All, the cue list with tap-to-fire, a Now Playing list, and master volume. A PIN is optional. No app needed.
- **MIDI control.** Plug in any USB MIDI controller (pads, buttons, faders) and click **MIDI** in the top bar. Click **Learn**, then press a button to map it. You can map GO, Pause, Fade All, Stop All, Next/Previous, Preview, and a fader or knob for Master volume. To give a cue its own pad, select the cue and use **Trigger → MIDI → Learn**.
- **Resizable layout.** Drag the bars between any panels, and the column edges in the cue list. Theatre Control remembers your layout. Double-click a bar to reset it, or use **View → Reset Layout**.
- **Sound console mic scenes (X32 / M32 / X Air).** Click **Console**, then **Find** or type the console's IP, and connect. Add your actor mic channels (for example `1-12`). Theatre Control can copy their names from the console. In the scene grid, tick which mics are on in each scene. Link a scene to any cue (**Trigger → Mic scene**), or add a **🎤 Mic cue**. When the cue fires, only that scene's mics are unmuted and every other actor mic is muted. Band and playback channels are never touched. You can also assign mics to DCAs for each scene. The **MICS** strip shows what's live on the console, and clicking a mic turns it on or off by hand.
- **Volume automation.** Click **∿ Volume line** under the waveform. Click to add a point and drag points to set the level over time. Double-click or right-click a point to remove it. Playback follows the line, including after pause/resume, in loops, and while you edit it live.
- **Mic levels per scene.** In **Console**, tick **Levels** to give each mic a fader level (dB) in each scene; blank means leave that fader alone. Or set the faders on the desk by ear and click **⤓** on the scene to capture them. When the scene fires, those faders are set.
- **Only live mics on the desk.** In **Console**:
  - Pick a **Live mics DCA**. Theatre Control keeps every unmuted mic on it, so spilling that DCA on the X32 shows exactly who's on.
  - Tick **Dark scribble strips**. Muted actors' scribble strips go blank and live ones keep their colour. The real colours are read from the desk first and restored when you turn this off.
- **🏠 Home.** The between-acts state: every mic visible, everyone muted except the mics you tick on the Home row (host, announcements, a between-acts mic), with optional levels. It's on the MICS strip, in the scene grid, in any cue's mic-scene list, on MIDI and on the phone remote.
- **Mic swaps.** If an actor's pack fails, choose a spare channel under **Swap to**. Theatre Control copies their channel strip to the new channel (name, EQ, low cut, gate, compressor, fader, monitor sends), mutes the old one, and every scene follows the actor. **↩ back to** returns them to their own channel.
- **DCA groups.** In **Console**, tick **Auto-assign DCAs**. Name your DCAs (Leads, Supporting, Ensemble…), or copy the names from the console or send yours to it. Then tick each mic's DCA group(s). When a scene unmutes a mic, it joins its groups, and when the mic is muted it leaves them. In the scene grid, **Auto** uses the mic's own groups, or you can pick a DCA just for that scene.
- **Anti-feedback engine.** Click **Feedback**. Choose what it listens to: the X32's Main LR through its USB card, an audio interface such as a Focusrite, or the built-in **Practice room** with simulated feedback. Then pick a mode:
  - **Suggest** shows each ring; tap **Notch it** (also on the phone remote and MIDI).
  - **Live** cuts automatically: a narrow notch (Q 9) at −3 dB, deeper in 3 dB steps if the ring returns, never past −12 dB. Live notches lift again after 10 quiet minutes.
  - **Ring-out** is for tech rehearsal. Raise the mics slowly; the notches it finds are kept and saved with the current mic scene, then reloaded whenever that scene is recalled.

  Notches go only to the Main LR EQ bands you allow (4–6 by default). It never touches faders or mutes. **Freeze** stops all changes. The detector ignores the music Theatre Control itself is playing, sung notes with vibrato, speech, piano, glides and noise. Run its tests with `npm test`.
- **Sound effects.** The **Sound Effects** panel has 74 built-in effects in eight categories: doors and household, phones and alarms, weather and nature, bells, transport, impacts, comedy, and magic and mood. Click a pad to play it. Looping pads (rain, wind, phones ringing) stop when you press them again. Search or pick a category to find one.
  - **Edit:** right-click a pad → **Edit** (or Alt-click it) to open it in the editor below. EQ, volume, pan, in/out points, fades and the volume line work just as they do on a cue, and changes are kept on this computer. Give a pad a hotkey or a MIDI button on its Trigger tab to fire it live.
  - **Put one in the show:** drag a pad onto the cue list, or use **＋ Add to cue list**. It becomes a normal cue that keeps the pad's settings. A built-in effect is copied to Music › Theatre Control › Sound Effects first, so the show never depends on the app's own files.
  - **Your own sounds:** click **＋ Add**, or drop audio files on the panel. They're copied to Music › Theatre Control › Sound Effects and appear under **My Sounds**; type a different category in the editor to file them elsewhere. **☆ Save as sound effect** on any audio cue turns that cue, with its trims and EQ, into a pad.
  - **More room:** the ⤢ button turns the panel into a full page in place of the cue list (switch with the **Cue list / Sound effects** tabs; drag a pad over the **Cue list** tab to drop it into the show). The ⧉ button opens the pads in their own window, which you can put on a second screen; GO and hotkeys still work from it. **⇲ Dock** puts them back in the sidebar. The app remembers which you used.
  - **Phone remote:** sound effect pads appear there too.
  - The built-in effects are synthesized by `tools/make-sfx.js` when the app is built, so there are no recordings or licences involved.
- **Spotify remote.** The **Spotify** button in the top bar controls the Spotify app on this computer, for pre-show, interval and rehearsal music. The music plays from Spotify itself, not through Theatre Control's EQ, so set Spotify's output to the interface or desk channel you want.
  - **Controls:** play and pause, skip, shuffle, repeat, volume, and smooth **fade out** (then pause) and **fade in**. You can also pick which Spotify device to control and browse **your playlists** or **search**.
  - **Spotify cues:** **♫ Spotify cue** in the toolbar, or **＋ Cue** on any playlist. Each one can play a playlist or song, fade it in, fade out, fade to a volume, pause, resume or skip, so pressing GO can fade the house music.
  - **Phone remote:** it shows what's playing, with transport and fade buttons.
  - **Two ways to connect.** Choose at the top of the Spotify window:
    - **Direct (no setup, the default):** Theatre Control talks straight to the Spotify app on this computer. You don't need a developer app or a sign-in, and there's no user limit.
      - **Mac:** play, pause, skip, shuffle, repeat, seek, volume and fades, plus playing any song or playlist link you paste. The first time, macOS asks once to let Theatre Control control Spotify. If you said no, allow it in System Settings › Privacy & Security › Automation.
      - **Windows:** play, pause, skip, shuffle, repeat, seek and what's playing, through Windows' media controls. Volume and fades work by moving Spotify's slider in the Windows volume mixer. Windows can't tell Spotify *what* to play, so start the playlist in Spotify and control it from Theatre Control. Spotify's mixer slider only exists once Spotify has played something.
    - **Spotify account:** adds your playlists, search, choosing other devices, and choosing what plays on Windows. It needs **Spotify Premium** and your own app from developer.spotify.com/dashboard. Add the redirect URI `http://127.0.0.1/callback`, tick Web API, and paste its Client ID into Theatre Control; the Spotify window walks you through it. Theatre Control stores only a sign-in token (encrypted where the OS allows), never your password.
  - **Spotify's limits:** in Spotify account mode, a developer app in Spotify's Development Mode works for its owner plus up to 5 people you add under the app's **User Management**. Spotify's terms are for personal listening, not playing to a public audience; for house music in a venue, use music you're licensed to play.
- **Clock.** The top-bar clock follows the computer's own clock by default, so recent time-zone rule changes are handled. **Settings → Clock** also lets you pick a fixed offset or a named zone, 12- or 24-hour time, and whether to show seconds.
- **Collect show.** Use **File → Collect Show Into One Folder** (or Settings) to copy every cue's audio into an **Audio** folder next to the show file. Then you can copy that one folder to a client's computer or a USB stick.
- **Automatic backups.** While there are changes, a backup is saved every 3 minutes to a **Backups** folder next to the show (or into the app's own folder for a show that isn't saved yet). The newest 20 are kept. **File → Open Backups Folder** shows them; open one like any show. Saving is crash-safe: a show file is never left half-written.
- **Saving.** Shows save as `.fcshow` files. Audio stays where it is on disk. If you keep the audio in a folder next to the show file, you can move the whole folder to another computer.

## Keyboard

| Key | Action |
|---|---|
| Space | GO |
| Esc | Fade everything out (Esc twice = stop now) |
| Shift+Esc | Stop everything now |
| P | Pause / resume everything |
| ↑ / ↓ | Move standby |
| Enter | Preview selected cue |
| ⌘/Ctrl+D | Duplicate cue |
| Delete | Delete cue |
| ⌘/Ctrl+Z | Undo |
| ⌘/Ctrl+S / O / N | Save / Open / New |

## Your logo

Your Freeman Creative logos are in the `assets` folder:
- `FC_Emblem.png` is the FC mark in the top bar.
- `FC_Full_Logo_White.png` is the full logo on the start screen and in Settings → About.
- `icon.png` is the app icon, made from the stacked logo's mark.

To change one, replace the file and keep the same name.

## Install

See **[INSTALL.md](INSTALL.md)**. Download the `.pkg` (Mac) or `-setup.exe` (Windows)
from **Releases**, then run it. You don't need any other software.

## How the installers get built

Every push to `main` makes GitHub build both installers (`.github/workflows/build-installers.yml`)
and post them as a Release named after the version in `package.json`. To publish a new
version, bump `"version"` in `package.json` and push. You can also start a build by hand:
**Actions → Build installers → Run workflow**.

## For development

```bash
npm install
npm start
```

`npm start` first runs `tools/make-sfx.js`, which builds the built-in sound effects into `assets/sfx/` (they aren't stored in git).

## Notes

- YouTube changes often. If downloads start failing, open **Settings → Update downloader**.
- Only use audio you have the rights to use in your production.
