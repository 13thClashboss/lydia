/**
 * Free on-device voice: system text-to-speech, system speech recognition,
 * and a cache for Gemini voice previews so re-testing a voice costs no quota.
 * Works in browsers and in the Android app's WebView (which exposes the
 * phone's built-in TTS voices).
 */

/* ---------------- Device text-to-speech ---------------- */

export const hasDeviceTts = () =>
  typeof window !== 'undefined' && 'speechSynthesis' in window;

/**
 * Google Speech Services voices — Google's own nice voices, built into most
 * Android phones. Free and on-device: using them costs no Gemini API quota
 * (they're a different thing from the Gemini cloud voices).
 */
export const isGoogleVoice = (v: SpeechSynthesisVoice) => /google/i.test(v.name);

/** English device voices, friendly female ones first. May be empty until voices load. */
export function getDeviceVoices(): SpeechSynthesisVoice[] {
  if (!hasDeviceTts()) return [];
  const all = window.speechSynthesis.getVoices();
  const english = all.filter((v) => /^en([-_]|$)/i.test(v.lang));
  const list = english.length ? english : all;
  const score = (v: SpeechSynthesisVoice) =>
    (isGoogleVoice(v) ? 0 : 4) +
    (/en[-_]US/i.test(v.lang) ? 0 : 2) +
    (/female|zira|samantha|aria|jenny|google us english/i.test(v.name) ? 0 : 1);
  return [...list].sort((a, b) => score(a) - score(b) || a.name.localeCompare(b.name));
}

/** Resolve once the voice list is populated (it loads async on Android/Chrome). */
export function whenVoicesReady(): Promise<SpeechSynthesisVoice[]> {
  return new Promise((resolve) => {
    const now = getDeviceVoices();
    if (now.length || !hasDeviceTts()) return resolve(now);
    const done = () => resolve(getDeviceVoices());
    window.speechSynthesis.addEventListener('voiceschanged', done, { once: true });
    setTimeout(done, 1500);
  });
}

/** Speak with the device voice. Resolves when done (or stopped). */
export async function speakDevice(
  text: string,
  opts: { voiceName?: string; rate?: number; pitch?: number } = {},
): Promise<void> {
  if (!hasDeviceTts()) return;
  const clean = text.replace(/\[\[REMEMBER:[^\]]*\]\]/g, '').replace(/[*_#>`~]/g, '').trim();
  if (!clean) return;
  const voices = await whenVoicesReady();
  await new Promise<void>((resolve) => {
    const utter = new SpeechSynthesisUtterance(clean.slice(0, 900));
    const pick =
      voices.find((v) => v.name === opts.voiceName) ?? voices[0];
    if (pick) utter.voice = pick;
    utter.rate = Math.min(2, Math.max(0.5, opts.rate ?? 1));
    utter.pitch = Math.min(2, Math.max(0.5, opts.pitch ?? 1));
    utter.onend = () => resolve();
    utter.onerror = () => resolve();
    window.speechSynthesis.cancel();
    window.speechSynthesis.speak(utter);
  });
}

export function stopDeviceSpeech() {
  if (hasDeviceTts()) window.speechSynthesis.cancel();
}

/* ---------------- Device speech recognition ---------------- */

type RecognitionCtor = new () => any;

function recognitionCtor(): RecognitionCtor | null {
  if (typeof window === 'undefined') return null;
  const w = window as any;
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

export const hasDeviceRecognition = () => recognitionCtor() !== null;

export interface DeviceRecognition {
  /** Resolves with the transcript, or null if nothing was heard / it failed. */
  result: Promise<string | null>;
  stop: () => void;
}

/** Listen once with the device's built-in speech recognition (free, no key). */
export function startDeviceRecognition(): DeviceRecognition | null {
  const Ctor = recognitionCtor();
  if (!Ctor) return null;
  const rec = new Ctor();
  rec.lang = 'en-US';
  rec.interimResults = false;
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
      done(typeof text === 'string' && text.trim() ? text.trim() : null);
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
