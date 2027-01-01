# Lydia — your own AI companion app (web core)

A clean, beginner-friendly AI chat app with a glowing orb, bring-your-own APIs,
auto-fallback between providers, voice in/out, and local memory. Dark blue/black,
mobile-first. No subscription, no ads, no account — it runs on API keys the user
owns, stored only on their device.

This is the shared web core: it installs as a **PWA** (progressive web app) from
any HTTPS host, and the same code is wrapped with **Capacitor** for the Android
app in `android/` (hence `base: './'` — relative asset paths everywhere, so it
works hosted at any path). The Android app adds the big one: an **on-device AI
model** (LiteRT-LM) that runs entirely on the phone — free, private, offline,
no API key. Windows via Tauri is still planned.

## Install it as an app (PWA)

1. Host the production build (`dist/`) over **HTTPS** — any static host works
   (GitHub Pages, Netlify, Cloudflare Pages, your own server). PWA install does
   not work from a downloaded file or plain HTTP (localhost is the exception).
2. Open the hosted page on the phone:
   - **Android / Chrome:** tap **Install app** in the app (greeting screen or
     Settings → Your Data), or Chrome menu ⋮ → **Install app** / **Add to Home
     screen**.
   - **iPhone / Safari:** Share button → **Add to Home Screen**.
   - **Desktop Chrome/Edge:** install icon in the address bar.
3. Lydia lands on the home screen with her orb icon, opens full-screen, and the
   app shell is cached for instant/offline opening. AI replies still need
   internet. API calls are never cached by the service worker.

A single-file HTML build also works for quick testing (inline the JS/CSS from
`dist/`), but it can't be installed as a PWA and some providers/browsers block
API calls from local files — hosting is the supported path.

## Run it locally

```bash
npm install
npm run dev        # dev server; open the printed network URL on a phone (same Wi-Fi)
npm run build      # type-checks, then builds into dist/
npm run preview    # serves the production build locally
```

## First use

No setup popup and no Gemini by default: a fresh install opens straight
into chat and works out of the box — Kilo Gateway (free, no key) for chat,
the device Google voice for speaking, device listening for voice-in, and
the free local call mode. Everything else is an optional upgrade in
Settings: free provider presets (OpenRouter, Requesty, NVIDIA NIM, Groq,
Cloudflare), an on-device model, Piper/Kokoro/Supertonic/ZipVoice local voices (auto-added to
the voice-out chain when downloaded), or a Gemini key (only needed for
image generation and Gemini Live calls).

Connection tests send a tiny real chat request (not a model-list call, which
some newer keys are rejected by) and show the provider's actual error message
in plain English when something fails. Keys are trimmed of stray whitespace
and stored only in the device's localStorage.

Settings (gear icon): Providers (add/remove/test, one-tap free providers),
On-device model (Android app: download/load the phone-local brain), Models &
Voice (ordered fallback chains per role — chat, voice out, voice in — plus
voice picker with test button), Character (name/personality/greeting), Memory
(view/edit/delete), Your Data (install, backup/restore, wipe). The 📞 button
starts a live voice call (free unlimited local call by default; Gemini
Live optional, free tier ~20 sessions/day — see below).

**Local voices (Android app):** Settings → Models & Voice → Local voices
downloads Piper (~64 MB, fast — start here), Supertonic 3 (~129 MB, clean
44.1 kHz, 10 voices) or Kokoro-82M full-quality fp32 (~320 MB, best
quality, 11 voices; the old int8 pack sounded scratchy on Android and is
migrated by re-download) or ZipVoice
(~163 MB incl. vocoder, voice cloning that also uses the transcript —
record or import 5–30s of a voice you have permission to use, with the
exact transcript typed in; the audio stays on the phone) neural TTS
models via sherpa-onnx. They run on
the phone: free, unlimited, offline, no quota. Any can sit anywhere in the
voice-out fallback chain. **Local call mode** keeps device recognition active during speech.
Speak to interrupt, or tap the orb. Overlap and echo rejection depend on
the installed recognizer and audio route.

## Galaxy S25+ setup and verification

1. Grant microphone and notification access. Pick Lydia under Settings →
   Apps → Choose default apps → Digital assistant app. Set Advanced features →
   Side button → Long press to Digital assistant. Check that a long press over
   another app opens a listening panel and dismissal returns to that app.
2. Under Device control enroll your voice and enable wake detection. Try
   “Hey Lydia” and “Lydia” twice each, then try a different speaker. Adjust
   sensitivity and repeat with the display locked. Android may require unlock
   to proceed. Voice matching can make mistakes and does not replace a PIN.
3. Interrupt a spoken answer mid-sentence. Switch apps, remove the launcher
   from Recents and speak again. End from the call notification. Verify wake
   detection resumes. Force stop, process death and vendor battery restrictions
   can interrupt calls and wake detection.
4. Check app opening, media, timers and browser control. Decline a call or
   text confirmation and check that nothing was sent. Review screen and
   notification access before enabling them. Configured fallback models can
   receive tool results after approval.

For offline regression tests start Vite on port 5180 and run the three
Python scripts in scripts/ ending in smoke.py with Playwright and Chromium.
These simulate providers and Android bridges. Run Android unit tests with
Gradle using :app:testDebugUnitTest.

## Defaults (Dec 2026, all editable in Settings)

- Chat: Kilo Gateway `kilo-auto/free` (free, no key); on-device model
  first when downloaded + enabled; coding/hard questions route to cloud
  lanes (smart routing)
- Voice out: device Google voice (free, offline); a downloaded
  Piper/Kokoro/Supertonic/ZipVoice local voice auto-joins as 1st try
- Voice in: device listening (free, no key)
- Calls: local call (free, unlimited) by default; Gemini Live optional
- Gemini is never a default — it is an optional provider the user can
  add (image generation + Gemini Live need a free Gemini key)
- OpenAI-compatible providers stream via `/chat/completions`; Gemini
  (when added) streams via `streamGenerateContent?alt=sse`
- On error/rate-limit before any text arrives, the next lane in the chain
  answers automatically and the reply shows which provider/model was used

## Layout

- `src/App.tsx` — chat UI, orb states, voice recording, memory capture
- `src/Orb.tsx` — canvas orb (idle / listening / thinking / speaking)
- `src/Settings.tsx` — all settings tabs
- `src/api.ts` — provider calls: chat streaming + fallback, TTS, STT, key test,
  plain-English error surfacing
- `src/pwa.ts` — service-worker registration + install-prompt handling
- `src/storage.ts` — localStorage persistence with settings migration
  (saved keys/chats are never clobbered by new defaults)
- `src/types.ts` — shared types, model/voice catalogs, provider presets, defaults
- `src/localModel.ts` — bridge to the native on-device model plugin (Android)
- `src/LiveCall.tsx` — Gemini Live voice-call mode
- `src/LocalCall.tsx` — local calls with speech interruption
- `src/localTts.ts` — bridge to the native Kokoro/Piper/Supertonic/ZipVoice voice plugin (Android)
- `android/` — Capacitor Android app; `LocalModelPlugin.kt` is the LiteRT-LM
  native plugin (download/load/stream chat)
- `public/manifest.webmanifest`, `public/sw.js`, `public/icons/` — PWA pieces

## Android app + on-device models

The Android app (`android/`, Capacitor, appId `app.lydia.assistant`) is the
same web core plus a native `LocalModel` plugin wrapping **LiteRT-LM**. In
Settings → **On-device model** the user downloads one tier (Wi-Fi
recommended; downloads resume if interrupted) and it becomes the default
brain — chat and voice chat run on the phone, cloud providers become the
fallback for hard questions and live calls:

| Tier | Model | Download | For |
|---|---|---|---|
| Light | Qwen3 0.6B (int4) | ~330 MB | Older phones, 4–6 GB RAM |
| Balanced | Gemma 4 E2B | ~2.3 GB | 8 GB+ RAM; chat + image/audio understanding |
| Powerful | Gemma 4 E4B | ~3.2 GB | Flagships, 12 GB+ RAM |

Models come from the `litert-community` Hugging Face repos and are stored in
the app's private storage. GPU backend first, CPU fallback. The web/PWA
version shows the same screen with an explanation (browsers can't run these
models).

### Assistant shortcut

In Lydia, open Settings → Device control → Make Lydia default assistant.
Choose Lydia in Android. If the power button still opens the power menu,
select **Digital assistant** in the phone's long-press or side-button settings.
Some phones only provide a corner swipe or a Home gesture.

On an unlocked phone, invoke the assistant over another app. Speak immediately or use the
keyboard, then close with Back, the X, or a tap outside. Verify the original app
returns and the conversation is in Lydia's chat history. Repeat after opening
Lydia from the launcher. The launcher should still show the full app.
The panel shares the existing chat provider and voice settings.

### Galaxy S25+ controls and attachments

On One UI, check Settings → Apps → Choose default apps → Digital assistant
app, then Settings → Advanced features → Side button → Long press → Digital
assistant. Labels vary by One UI version. These shortcuts depend on Android.

- Try “Battery level”, “Open camera”, “Directions to Central Park”, “Create
  a calendar event called Team lunch” or “Draft an email to alex@example.com”.
  Calendar titles and email recipients are prefilled. Check the event time or
  message before saving or sending. Directions open Google Maps or a browser.
- With Lydia enabled under Accessibility → Installed apps, try “Go home”,
  “Show recent apps”, “Open quick settings” and “Show notifications”.
- In the panel, tap **+ → View screen text and controls**. Review the app name,
  scroll, or choose a labeled control and confirm the tap. Android must expose
  one underlying application. Locked, protected, split-screen or custom views
  may be unavailable. Reopen the picker when the screen changes. The kill
  switch under Device control pauses accessibility actions.
- Edit screen text before attaching it. Remove personal details. Sending a
  question with an attachment shares that material with Gemini using your key.
  The question and response appear in chat history. Attach the source again
  for a new question. Photos and PDFs support up to 8 MB and text up to 128 KB.
- In a Gemini Live call, camera sharing sends up to one JPEG per second.
  Stop sharing separately from muting. Desktop browsers with a display picker
  can also share a screen. Provider availability, quotas and model support vary.

The shared TypeScript modules in `src/utilityCommands.ts`, `src/attachments.ts`
and `src/LiveVision.tsx` handle parsing, files and video. A future Windows
adapter can implement supported utility commands without Android APIs.
Accessibility and native intents remain Android-specific.

For browser smoke tests run Vite on 127.0.0.1 port 5180, then run
`python scripts/smoke.py` and `python scripts/assistant_smoke.py` with Python
Playwright and Chromium installed. The tests simulate speech, camera frames,
streamed replies and Android bridge calls. Use `gradle connectedDebugAndroidTest`
with an attached Android device for intent routing checks.

### Get the APK (no Android Studio needed)

GitHub Actions builds it: repo → **Actions** → **Build Lydia Android APK** →
latest run → **Artifacts** → download `lydia-debug-apk`, unzip, and install
`lydia-debug.apk` on the phone (allow "install unknown apps" for your
browser/files app when Android asks). It's a debug-signed build — perfect for
personal use and testing; a Play Store release would need a signed release
build later.

### Build it yourself

```bash
npm install
npm run build
npx cap sync android
cd android && ./gradlew assembleDebug   # APK in app/build/outputs/apk/debug/
# or: npx cap open android  (Android Studio)
```

Needs JDK 21 and the Android SDK. Still to do for a polished release: move
API keys to Android Keystore-backed secure storage, signed release build,
test voice + local model on a real device. Windows via Tauri wraps the same
`dist/`.
