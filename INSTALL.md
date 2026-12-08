# Installing Theatre Control

Download the newest installer from the project's **GitHub → Releases** page,
under "Assets". You don't need any other software.

## Mac (Apple Silicon or Intel)
1. Download the file ending in **-mac.pkg** and double-click it.
2. macOS says it "can't verify" the installer. That's because it isn't registered
   with Apple yet (see the note at the bottom). Click **Done**, then:
   * Open **System Settings → Privacy & Security**, scroll down, and click **Open Anyway** next to the installer.
   * Enter your password if asked.
3. Click **Continue** and **Install**. Theatre Control goes straight into **Applications**
   and opens normally from there (Launchpad, Spotlight or the Applications folder).

## Windows 10 / 11
1. Download the file ending in **-setup.exe** and run it.
2. If a blue "Windows protected your PC" box appears, click **More info → Run anyway**.
3. Click through the installer. Theatre Control appears in the Start menu and on the desktop.

## YouTube import
The first time you import a YouTube link, Theatre Control downloads its YouTube
helper by itself, so the computer needs internet that one time. Nothing else
needs installing.

## Remote control (phone / tablet)
Click **Remote** in the top bar and switch it on, then scan the QR code with a
phone or tablet on the **same Wi-Fi**. The first time, the computer asks whether
to allow incoming connections. Choose **Allow**. On Windows, tick **Private networks**.

## Sound console (X32 / M32 / X Air)
Connect the console's network port to the same network as this computer, then
click **Console → Find**. On a Mac, if Theatre Control asks to find devices on your
local network, click **Allow**.

## Anti-feedback
Route the X32's Main L/R to the first two USB card outputs, or into an audio
interface, then choose that input in **Feedback → Listen to**. On a Mac, allow
Theatre Control to use the audio input when asked. Try the **Practice room** first to
see how it works without touching your desk.

## Updating
Download the newer installer and install it over the old one. Show files are kept.

## Moving a show to another computer
Keep the show file (`.fcshow`) and its audio in the same folder, then copy the
whole folder across. Theatre Control finds the audio next to the show automatically.

---
**About those warnings:** they appear because the app isn't code-signed yet.
Removing them costs money: an Apple Developer account is US$99 a year, and a
Windows signing certificate is roughly US$100–400 a year, or less through
Azure Trusted Signing. Once you have those, the build can sign the installers
automatically, and both warnings go away.
