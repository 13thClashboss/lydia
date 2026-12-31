# Lydia — your own AI companion app (web core)

A clean, beginner-friendly AI chat app with a glowing orb, bring-your-own APIs,
auto-fallback between providers, voice in/out, and local memory. Dark blue/black,
mobile-first. No subscription, no ads, no account — it runs on API keys the user
owns, stored only on their device.

This is the shared web core: it installs as a **PWA** (progressive web app) from
any HTTPS host, and the same code can later be wrapped with **Capacitor** for an
Android APK and **Tauri** for a Windows app (hence `base: './'` — relative asset
paths everywhere, so it works hosted at any path).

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

The setup wizard offers three paths — nothing is forced:

- **Google Gemini (free):** step-by-step to a free key from
  https://aistudio.google.com/apikey (no credit card), paste, live test.
- **Another provider:** presets for OpenRouter and Groq, plus any
  OpenAI-compatible address (including a local proxy on your own computer;
  key can be blank for local setups).
- **Skip:** explore the app first; add a provider anytime in
  Settings → Providers. Chatting unlocks as soon as one provider is connected.

Connection tests send a tiny real chat request (not a model-list call, which
some newer keys are rejected by) and show the provider's actual error message
in plain English when something fails. Keys are trimmed of stray whitespace
and stored only in the device's localStorage.

Settings (gear icon): Providers (add/remove/test), Models & Voice (ordered
fallback chains per role — chat, voice out, voice in — plus voice picker with
test button), Character (name/personality/greeting), Memory (view/edit/delete),
Your Data (install, backup/restore, wipe).

## Defaults (Dec 2026, all editable in Settings)

- Chat: `gemini-4-hydrogen` → backup `gemini-3.8-flash` (both free tier)
- Voice out: `gemini-3.8-flash-tts`, voice **Kore** (clear, calm female);
  falls back to the device's built-in speech synthesis
- Voice in: `gemini-transcribe-1`; falls back with a plain-English notice
- Streaming via Gemini `streamGenerateContent?alt=sse` with `x-goog-api-key`
  header; OpenAI-compatible providers stream via `/chat/completions`
- On error/rate-limit before any text arrives, the next lane in the chain
  answers automatically and the reply shows which provider/model was used

## Layout

- `src/App.tsx` — chat UI, orb states, voice recording, memory capture
- `src/Orb.tsx` — canvas orb (idle / listening / thinking / speaking)
- `src/Settings.tsx` — setup wizard + all settings tabs
- `src/api.ts` — provider calls: chat streaming + fallback, TTS, STT, key test,
  plain-English error surfacing
- `src/pwa.ts` — service-worker registration + install-prompt handling
- `src/storage.ts` — localStorage persistence with settings migration
  (saved keys/chats are never clobbered by new defaults)
- `src/types.ts` — shared types, model/voice catalogs, provider presets, defaults
- `public/manifest.webmanifest`, `public/sw.js`, `public/icons/` — PWA pieces

## Later: native wraps

```bash
npm install @capacitor/core @capacitor/cli @capacitor/android
npx cap init Lydia app.lydia.assistant --web-dir=dist
npm run build
npx cap add android
npx cap sync
npx cap open android   # build/sign the APK in Android Studio
```

Then: move API keys to Android Keystore-backed secure storage, add mic
permission strings, and test voice on a real device. Windows via Tauri wraps
the same `dist/`.
