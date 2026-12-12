# SAPI5 Dublaj (YouTube + Udemy)

A Chrome/Edge extension that translates the subtitles of YouTube and Udemy videos into a target
language (Turkish by default) and reads them aloud with the speech engines on your computer. While
you watch, it lowers the original audio and speaks the translation sentence by sentence.

## Features

- **Voices:** The browser's voices (including the "Online (Natural)" voices in Edge) and, through
  an optional bridge, Windows SAPI5 voices.
- **Speech rate:** Text is read at the rate you choose. If the translation does not fit the video,
  there are two options:
  - slow the video down temporarily (default),
  - speed the speech up, to a limit you set.
- **Holding the video until speech is ready:** The video is held while subtitles load, while a
  translation is pending or before the voice has started, so no part passes in silence.
- **Reading from where you are:** When you press play, seek forward or back, or pause and resume,
  the rest of the current sentence is read straight away.
- **Reading time estimate:** The reading speed of the selected voice is measured and learned. If a
  voice ignores the rate setting, the extension notices and warns you.
- **Shortcut:** `Alt+Shift+D` turns dubbing on and off.

## Installation

1. Download the repository (Code → Download ZIP) and extract it to a folder.
2. Open `chrome://extensions` (`edge://extensions` in Edge) in the browser, turn on
   **Developer mode** and choose the folder with **Load unpacked**.
3. *(Optional, for Windows SAPI5 voices)* Run `native\kur.bat`. The bridge (`sapi5host.exe`) is
   compiled from source with the .NET Framework 4 compiler and registered with Chrome and Edge for
   the current user only; no administrator rights are needed.
   To remove it: `powershell -ExecutionPolicy Bypass -File native\kur.ps1 -Kaldir`
4. Reload the extension; a "Windows SAPI5" group appears in the voice list.

## Usage

In the window that opens when you click the extension icon you can:

- turn dubbing on and off and choose the target language and the voice,
- set the speech rate, what to do when speech falls behind, the volume and how much the original
  audio is lowered,
- try the selected voice and rate with "Sesi dene" (the duration of the test is shown).

The window also shows the current speech and video speed. The extension's interface is in Turkish.

## Limitations

- It works only on videos that have subtitles (automatic captions on YouTube count).
- Translation is done with Google Translate, so the result is machine translation.
- The video can be slowed down and held only if the player allows its speed to be changed; if it
  does not, the extension says so and switches to speeding up the speech.
- An update may be needed if Udemy or YouTube change their page structure.
- On Udemy courses only the subtitles you can access with your own account are used; this is for
  personal use.

## Files

| File | Role |
|---|---|
| `manifest.json` | Extension definition (Manifest V3) |
| `content.js` | Fetches subtitles, manages translation, synchronises speech and video speed |
| `inject.js` | Watches the YouTube player's subtitle requests |
| `background.js` | Lists voices, starts speech, makes translation requests |
| `popup.html/js/css` | Settings window |
| `native/` | Windows SAPI5 bridge (C# source code and install script) |
