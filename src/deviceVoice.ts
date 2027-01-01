import { cleanDictation } from './voiceFlow';
/**
 * Free on-device voice: system text-to-speech, system speech recognition,
 * and a cache for Gemini voice previews so re-testing a voice costs no quota.
 * In the Android app this uses a native TextToSpeech plugin — the WebView's
 * built-in speechSynthesis is missing/unreliable on many phones, which made
 * voice replies come back silent. Browsers use speechSynthesis directly.
 */
import { Capacitor, registerPlugin } from '@capacitor/core';

interface DeviceTtsPlugin {
  speak(opts: { text: string; voiceName?: string; rate?: number; pitch?: number }): Promise<void>;
  stop(): Promise<void>;
}
const NativeTts = registerPlugin<DeviceTtsPlugin>('DeviceTts');
const isNative = () => Capacitor.isNativePlatform();

/* ---------------- Device text-to-speech ---------------- */

export const hasDeviceTts = () =>
  isNative() || (typeof window !== 'undefined' && 'speechSynthesis' in window);

/**
 * Prime audio inside a user tap (mic/send button). Browsers and WebViews
 * block audio that starts long after the tap — e.g. after a local model
 * finishes generating — unless playback was unlocked during a gesture.
 */
export function unlockSpeech() {
  try {
    if (!isNative() && hasDeviceTts()) {
      const utter = new SpeechSynthesisUtterance(' ');
      utter.volume = 0;
      window.speechSynthesis.speak(utter);
    }
    const silent = new Audio(
      'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQAAAAA=',
    );
    silent.volume = 0;
    silent.play().catch(() => {});
  } catch {
    /* unlocking is best-effort */
  }
}

/**
 * Google Speech Services voices — Google's own nice voices, built into most
 * Android phones. Free and on-device: using them costs no Gemini API quota
 * (they're a different thing from the Gemini cloud voices).
 */
export const isGoogleVoice = (v: SpeechSynthesisVoice) => /google/i.test(v?.name ?? '');

/**
 * English device voices, friendly female ones first. May be empty until voices load.
 * NOTE: on Android, hasDeviceTts() is true via the native plugin even when the
 * WebView has no speechSynthesis at all — never dereference it unguarded, or
 * any screen that lists voices (Settings → Models & Voice) crashes to blank.
 */
export function getDeviceVoices(): SpeechSynthesisVoice[] {
  if (typeof window === 'undefined' || !('speechSynthesis' in window)) return [];
  let all: SpeechSynthesisVoice[] = [];
  try {
    all = window.speechSynthesis.getVoices() ?? [];
  } catch {
    return [];
  }
  const english = all.filter((v) => /^en([-_]|$)/i.test(v?.lang ?? ''));
  const list = english.length ? english : all;
  const score = (v: SpeechSynthesisVoice) =>
    (isGoogleVoice(v) ? 0 : 4) +
    (/en[-_]US/i.test(v?.lang ?? '') ? 0 : 2) +
    (/female|zira|samantha|aria|jenny|google us english/i.test(v?.name ?? '') ? 0 : 1);
  return [...list].sort((a, b) => score(a) - score(b) || (a?.name ?? '').localeCompare(b?.name ?? ''));
}

/** Resolve once the voice list is populated (it loads async on Android/Chrome). */
export function whenVoicesReady(): Promise<SpeechSynthesisVoice[]> {
  return new Promise((resolve) => {
    const now = getDeviceVoices();
    if (now.length || typeof window === 'undefined' || !('speechSynthesis' in window))
      return resolve(now);
    const done = () => resolve(getDeviceVoices());
    window.speechSynthesis.addEventListener('voiceschanged', done, { once: true });
    setTimeout(done, 1500);
  });
}

/**
 * Speak with the device voice. Resolves true if speech actually played,
 * false if no device voice could speak (so callers can say so instead of
 * failing silently).
 */
export async function speakDevice(
  text: string,
  opts: { voiceName?: string; rate?: number; pitch?: number } = {},
): Promise<boolean> {
  const clean = text.replace(/\[\[REMEMBER:[^\]]*\]\]/g, '').replace(/[*_#>`~]/g, '').trim();
  if (!clean) return false;
  // Android app: native Google TTS — the reliable path.
  if (isNative()) {
    try {
      await NativeTts.speak({
        text: clean.slice(0, 1500),
        voiceName: opts.voiceName,
        rate: opts.rate ?? 1,
        pitch: opts.pitch ?? 1,
      });
      return true;
    } catch {
      /* fall through to WebView speechSynthesis as a last try */
    }
  }
  if (typeof window === 'undefined' || !('speechSynthesis' in window)) return false;
  const voices = await whenVoicesReady();
  return new Promise<boolean>((resolve) => {
    const utter = new SpeechSynthesisUtterance(clean.slice(0, 900));
    const pick =
      voices.find((v) => v.name === opts.voiceName) ?? voices[0];
    if (pick) utter.voice = pick;
    utter.rate = Math.min(2, Math.max(0.5, opts.rate ?? 1));
    utter.pitch = Math.min(2, Math.max(0.5, opts.pitch ?? 1));
    let started = false;
    let settled = false;
    const done = (ok: boolean) => {
      if (!settled) {
        settled = true;
        resolve(ok);
      }
    };
    utter.onstart = () => {
      started = true;
    };
    utter.onend = () => done(true);
    utter.onerror = () => done(started);
    window.speechSynthesis.cancel();
    window.speechSynthesis.speak(utter);
    // Some WebViews accept the utterance and never speak — don't hang forever.
    setTimeout(() => {
      if (!started) {
        window.speechSynthesis.cancel();
        done(false);
      }
    }, 3000);
  });
}

export function stopDeviceSpeech() {
  if (isNative()) NativeTts.stop().catch(() => {});
  if (typeof window !== 'undefined' && 'speechSynthesis' in window)
    window.speechSynthesis.cancel();
}

/* ---------------- Device speech recognition ---------------- */

type RecognitionCtor = new () => any;

function recognitionCtor(): RecognitionCtor | null {
  if (typeof window === 'undefined') return null;
  const w = window as any;
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

const dictation = registerPlugin<{
  listen(): Promise<{ text: string }>;
  addListener(event: 'partial', cb: (data: { text: string }) => void): Promise<{ remove(): Promise<void> }>;
  stop(): Promise<void>;
}>('Dictation');

export const hasDeviceRecognition = () => isNative() || recognitionCtor() !== null;

export interface DeviceRecognition {
  /** Resolves with the transcript, or null if nothing was heard / it failed. */
  result: Promise<string | null>;
  stop: () => void;
}

/** Listen once with the device's built-in speech recognition (free, no key). */
export function startDeviceRecognition(onError?: (message: string) => void, partial?: (text: string) => void): DeviceRecognition | null {
  if (isNative()) {
    let stopped = false;
    const listener = partial ? dictation.addListener('partial', e => { if (!stopped) partial(e.text); }).catch(() => null) : null;
    return {
      result: dictation.listen().then(({ text }) => cleanDictation(text ?? '') || null).catch((e) => {
        onError?.(e.message || 'Speech recognition unavailable.');
        return null;
      }).finally(() => {
        stopped = true;
        void listener?.then(handle => handle?.remove()).catch(() => {});
      }),
      stop: () => { stopped = true; void dictation.stop().catch(() => {}); },
    };
  }
  const Ctor = recognitionCtor();
  if (!Ctor) return null;
  const rec = new Ctor();
  rec.lang = 'en-US';
  rec.interimResults = !!partial;
  rec.continuous = false;
  rec.maxAlternatives = 1;
  let settled = false;
  const result = new Promise<string | null>((resolve) => {
    const done = (v: string | null) => {
      if (!settled) {
        settled = true;
        resolve(v);
      }
    };
    rec.onresult = (e: any) => {
      const text = e?.results?.[0]?.[0]?.transcript;
      if (e?.results?.[0]?.isFinal === false) { partial?.(text ?? ''); return; }
      done(typeof text === 'string' && text.trim() ? cleanDictation(text) : null);
    };
    rec.onerror = () => done(null);
    rec.onend = () => done(null);
    try {
      rec.start();
    } catch {
      done(null);
    }
  });
  return {
    result,
    stop: () => {
      try {
        rec.stop();
      } catch {
        /* already stopped */
      }
    },
  };
}

/* ---------------- Gemini voice-preview cache (IndexedDB) ---------------- */

const DB_NAME = 'lydia-voice-previews';
const STORE = 'previews';

function openDb(): Promise<IDBDatabase | null> {
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export const previewCacheKey = (voiceName: string, text: string) =>
  `${voiceName.trim().toLowerCase()}|${text.trim()}`;

export async function getCachedPreview(key: string): Promise<Blob | null> {
  const db = await openDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const req = db.transaction(STORE, 'readonly').objectStore(STORE).get(key);
      req.onsuccess = () => resolve(req.result instanceof Blob ? req.result : null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function putCachedPreview(key: string, blob: Blob): Promise<void> {
  const db = await openDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).put(blob, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

/** Keys of all saved previews, so the picker can mark voices already heard for free. */
export async function listCachedPreviewKeys(): Promise<Set<string>> {
  const db = await openDb();
  if (!db) return new Set();
  return new Promise((resolve) => {
    try {
      const req = db.transaction(STORE, 'readonly').objectStore(STORE).getAllKeys();
      req.onsuccess = () => resolve(new Set((req.result ?? []).map(String)));
      req.onerror = () => resolve(new Set());
    } catch {
      resolve(new Set());
    }
  });
}
