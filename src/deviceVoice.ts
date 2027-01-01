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
  opts: {
    voiceName?: string;
    rate?: number;
    pitch?: number;
    /** Fired when this utterance starts playing (text/voice sync highlight). */
    onStart?: () => void;
  } = {},
): Promise<boolean> {
  const clean = text.replace(/\[\[REMEMBER:[^\]]*\]\]/g, '').replace(/[*_#>`~]/g, '').trim();
  if (!clean) return false;
  // Android app: native Google TTS — the reliable path.
  if (isNative()) {
    try {
      // Native TTS has no start event; firing just before the call is
      // within a beat of audible start and keeps the highlight in sync.
      opts.onStart?.();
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
      opts.onStart?.();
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

/* ---------------- Transcript cleanup (Wispr-style voice-in) ---------------- */

/**
 * Clean a raw recognizer transcript the way Wispr Flow does by default:
 * filler words dropped, spacing around punctuation fixed, sentences
 * capitalized, "i" -> "I", spoken punctuation at the end ("... period",
 * "... question mark", "new line") turned into the real thing, and a
 * final transcript gets its closing period. Partials (final=false) get
 * everything except the closing period, so live text doesn't gain and
 * lose a "." as you keep talking.
 */
export function cleanupTranscript(raw: string, final = false): string {
  let text = (raw ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  // Spoken punctuation / line breaks (only where they can't be real words:
  // at the very end, or standing alone).
  text = text
    .replace(/\s+(?:new paragraph)\s*$/i, '\n\n')
    .replace(/\s+(?:new line)\s*$/i, '\n')
    .replace(/\s+(?:question mark)\s*$/i, '?')
    .replace(/\s+(?:exclamation (?:point|mark))\s*$/i, '!')
    .replace(/\s+(?:full stop|period)\s*$/i, '.')
    .replace(/\s+(?:comma)\s*$/i, ',');
  // Filler words.
  text = text.replace(/(^|\s)(?:um+|uh+|erm+|hmm+)(?=[\s,.!?]|$)/gi, '$1');
  // Spacing around punctuation + doubled punctuation.
  text = text
    .replace(/\s+([,.!?;:])/g, '$1')
    .replace(/([,.!?;:])([A-Za-z])/g, '$1 $2')
    .replace(/\.{2,}/g, '…')
    .replace(/([!?])[!?]+/g, '$1')
    .replace(/,{2,}/g, ',')
    .replace(/\s+/g, ' ')
    .replace(/ ([,.!?;:])/g, '$1')
    .trim();
  // "i" and its contractions.
  text = text
    .replace(/\bim\b/g, "I'm")
    .replace(/\bive\b/g, "I've")
    .replace(/\bi'm\b/g, "I'm")
    .replace(/\bi've\b/g, "I've")
    .replace(/\bi'll\b/g, "I'll")
    .replace(/\bi'd\b/g, "I'd")
    .replace(/\bi\b/g, 'I');
  // Capitalize the first letter and after sentence terminators.
  text = text.replace(/(^|[.!?…]\s+|\n\s*)([a-z])/g, (_m, pre, ch) => pre + ch.toUpperCase());
  if (final) {
    // A trailing comma from spoken punctuation reads as a period at the end.
    text = text.replace(/,$/, '.');
    const words = text.split(/\s+/).filter(Boolean).length;
    if (words >= 2 && /[A-Za-z0-9]$/.test(text)) text += '.';
  }
  return text.trim();
}

/* ---------------- Sentence streaming (text/voice sync) ---------------- */

const ABBREVIATIONS = new Set([
  'mr', 'mrs', 'ms', 'dr', 'prof', 'sr', 'jr', 'st', 'vs', 'etc', 'approx',
  'fig', 'no', 'vol', 'pp', 'e.g', 'i.e', 'u.s', 'u.k', 'a.m', 'p.m', 'al',
]);

/**
 * Incremental sentence splitter for streamed LLM text. Feed chunks with
 * push(); it returns each sentence the moment its terminator is confirmed
 * (one following character seen, so "3." + "5" and "Dr." + " Smith" don't
 * split wrong), letting speech start on sentence one while the rest is
 * still generating. flush() returns whatever is left at end of stream.
 * A long clause with no terminator is cut at a comma/semicolon so speech
 * never lags a paragraph behind the text.
 */
export class SentenceStreamer {
  private buffer = '';

  push(chunk: string): string[] {
    this.buffer += chunk;
    return this.extract(false);
  }

  flush(): string[] {
    return this.extract(true);
  }

  /** Text received but not yet handed out as a sentence. */
  get pending(): string {
    return this.buffer;
  }

  private extract(final: boolean): string[] {
    const out: string[] = [];
    for (;;) {
      const cut = this.findCut(final);
      if (cut < 0) break;
      const sentence = this.buffer.slice(0, cut).trim();
      this.buffer = this.buffer.slice(cut).replace(/^\s+/, '');
      if (sentence) out.push(sentence);
    }
    if (final) {
      const rest = this.buffer.trim();
      this.buffer = '';
      if (rest) out.push(rest);
    }
    return out;
  }

  /** Index just past the next sentence, or -1 if none is confirmed yet. */
  private findCut(final: boolean): number {
    const buf = this.buffer;
    for (let i = 0; i < buf.length; i++) {
      const ch = buf[i];
      if (ch === '\n') {
        // A line break ends a sentence once the line has real content.
        if (buf.slice(0, i).trim().length >= 2) return i + 1;
        continue;
      }
      if (ch !== '.' && ch !== '!' && ch !== '?' && ch !== '…') continue;
      // Consume the terminator run plus closing quotes/brackets.
      let end = i + 1;
      while (end < buf.length && '.!?…'.includes(buf[end])) end++;
      while (end < buf.length && '"\')\]}”’'.includes(buf[end])) end++;
      const next = buf[end];
      if (next === undefined) {
        // Terminator is the last thing received: unconfirmed (the next
        // chunk could turn "3." into "3.5") unless the stream is done.
        return final ? end : -1;
      }
      if (!/\s/.test(next)) continue; // e.g. decimal point, "example.com"
      if (ch === '.') {
        const before = buf.slice(0, i);
        const word = (before.match(/([A-Za-z]+(?:\.[A-Za-z]+)?)$/)?.[1] ?? '').toLowerCase();
        if (ABBREVIATIONS.has(word)) continue;
        if (/^[A-Z]$/.test(before.slice(-1))) continue; // initial, "J. Smith"
        if (/\d$/.test(before) && /^\s*\d/.test(buf.slice(end))) continue;
      }
      return end;
    }
    // No terminator: cut a long clause at its last comma/semicolon so a
    // run-on reply still starts speaking instead of buffering forever.
    if (!final && buf.length > 160) {
      const clause = Math.max(buf.lastIndexOf(', ', 160), buf.lastIndexOf('; ', 160));
      if (clause >= 70) return clause + 1;
      if (buf.length > 240) {
        const space = buf.lastIndexOf(' ', 240);
        if (space >= 70) return space;
      }
    }
    return -1;
  }
}

/** Split finished text into sentences (same rules as the streamer). */
export function splitSentences(text: string): string[] {
  const streamer = new SentenceStreamer();
  return [...streamer.push(text), ...streamer.flush()];
}

/**
 * True when a recognition partial is most likely Lydia's own voice coming
 * back through the mic (barge-in echo), not the user talking over her:
 * most of its words appear in what she just said.
 */
export function isEchoOfSpeech(partial: string, spoken: string): boolean {
  const words = (s: string) =>
    s.toLowerCase().replace(/[^a-z0-9' ]/g, ' ').split(/\s+/).filter(Boolean);
  const heard = words(partial);
  if (!heard.length) return true;
  const said = new Set(words(spoken));
  if (!said.size) return false;
  const matched = heard.filter((w) => said.has(w)).length;
  return matched / heard.length >= 0.6;
}

/* ---------------- Call foreground service + native recognition ---------------- */

/**
 * Native bridge (CallService.kt): the microphone/media-playback foreground
 * service that keeps a call alive backgrounded, screen-off, and after the
 * task is swiped from Recents, plus Android SpeechRecognizer streaming
 * (the WebView has no speech recognition, so this is the phone's ears).
 * Integrator: registerPlugin(CallPlugin.class) in MainActivity.
 */
interface LydiaCallPlugin {
  startCall(opts: { title: string; status: string }): Promise<void>;
  updateCall(opts: { status: string }): Promise<void>;
  stopCall(): Promise<void>;
  startRecognition(opts: { sessionId: string }): Promise<void>;
  stopRecognition(opts: { sessionId: string }): Promise<void>;
  cancelRecognition(opts: { sessionId: string }): Promise<void>;
  addListener(
    event: string,
    cb: (data: any) => void,
  ): Promise<{ remove: () => Promise<void> }>;
}
const NativeCall = registerPlugin<LydiaCallPlugin>('LydiaCall');

/** Start the call foreground service (no-op on web; never throws). */
export async function startCallService(title: string, status: string): Promise<void> {
  if (!isNative()) return;
  try {
    await NativeCall.startCall({ title, status });
  } catch {
    /* plugin not registered yet / FGS refused: call still works in-app */
  }
}

export async function updateCallService(status: string): Promise<void> {
  if (!isNative()) return;
  try {
    await NativeCall.updateCall({ status });
  } catch {
    /* best-effort notification text */
  }
}

export async function stopCallService(): Promise<void> {
  if (!isNative()) return;
  try {
    await NativeCall.stopCall();
  } catch {
    /* already stopped */
  }
}

/** "End call" tapped on the call notification. Returns an unsubscribe fn. */
export const onCallEndRequested = (cb: () => void) => onCallEvent('callEndRequested', cb);

/** Audio focus lost mid-call (e.g. a real phone call came in). */
export const onCallAudioFocusLost = (cb: () => void) => onCallEvent('callAudioFocusLost', cb);

function onCallEvent(event: string, cb: () => void): () => void {
  if (!isNative()) return () => {};
  let handle: { remove: () => Promise<void> } | null = null;
  let dead = false;
  NativeCall.addListener(event, () => cb())
    .then((h) => {
      if (dead) h.remove().catch(() => {});
      else handle = h;
    })
    .catch(() => {});
  return () => {
    dead = true;
    handle?.remove().catch(() => {});
  };
}

/* ---------------- Device speech recognition (streaming) ---------------- */

type RecognitionCtor = new () => any;

function recognitionCtor(): RecognitionCtor | null {
  if (typeof window === 'undefined') return null;
  const w = window as any;
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

/**
 * Codex's native Dictation plugin: single-shot listen with partials.
 * Kept as the fallback when the session-scoped LydiaCall recognizer
 * (below, which supports cancel + barge-in monitors) is unavailable.
 */
const dictation = registerPlugin<{
  listen(): Promise<{ text: string }>;
  addListener(event: 'partial', cb: (data: { text: string }) => void): Promise<{ remove(): Promise<void> }>;
  stop(): Promise<void>;
}>('Dictation');

/**
 * True when device speech recognition can hear the user: native
 * SpeechRecognizer in the Android app (the default, free voice-in lane),
 * Web Speech API in browsers that offer it.
 */
export const hasDeviceRecognition = () => isNative() || recognitionCtor() !== null;

export interface DeviceRecognition {
  /** Resolves with the cleaned final transcript, or null if nothing heard. */
  result: Promise<string | null>;
  /** Finish now and resolve with whatever was heard so far. */
  stop: () => void;
  /** Abort and resolve null immediately. */
  cancel: () => void;
}

/** Final transcript: Wispr cleanup, then Codex's question-mark/punctuation pass. */
function finalizeTranscript(raw: string): string | null {
  const cleaned = cleanupTranscript(raw, false).replace(/,$/, '.');
  if (!cleaned) return null;
  const punctuated = cleanDictation(cleaned);
  if (/[.!?…]$/.test(punctuated)) return punctuated;
  return punctuated.split(/\s+/).filter(Boolean).length >= 2 ? `${punctuated}.` : punctuated;
}

export interface RecognitionOptions {
  /** Live partial transcript (cleaned, no closing period) as you talk. */
  onPartial?: (partial: string) => void;
  /** Recognition itself failed (no mic permission, no recognizer, …). */
  onError?: (message: string) => void;
}

let recognitionSeq = 0;

/**
 * Listen once with streaming partials (Wispr-style): onPartial fires with
 * the cleaned-so-far transcript while the user is still talking, and
 * result resolves with the cleaned, punctuated final transcript when
 * they stop. Free, on-device where the platform allows it.
 * Both call shapes are in use: an options object (calls) and positional
 * (onError, onPartial) (chat dictation / assistant panel).
 */
export function startDeviceRecognition(
  optsOrOnError: RecognitionOptions | ((message: string) => void) = {},
  partial?: (text: string) => void,
): DeviceRecognition | null {
  const opts: RecognitionOptions =
    typeof optsOrOnError === 'function'
      ? { onError: optsOrOnError, onPartial: partial }
      : optsOrOnError;
  if (isNative()) return startNativeRecognition(opts);
  const Ctor = recognitionCtor();
  if (!Ctor) return null;
  const rec = new Ctor();
  rec.lang = 'en-US';
  rec.interimResults = true;
  rec.continuous = false;
  rec.maxAlternatives = 1;
  let settled = false;
  let latest = '';
  let resolveResult: (v: string | null) => void = () => {};
  const result = new Promise<string | null>((resolve) => {
    resolveResult = resolve;
  });
  const done = (v: string | null) => {
    if (!settled) {
      settled = true;
      resolveResult(v && v.trim() ? finalizeTranscript(v) : null);
    }
  };
  rec.onresult = (e: any) => {
    let finalText = '';
    let interimText = '';
    for (let i = 0; i < (e?.results?.length ?? 0); i++) {
      const alt = e.results[i]?.[0]?.transcript ?? '';
      if (e.results[i]?.isFinal) finalText += alt;
      else interimText += alt;
    }
    latest = (finalText + interimText).trim();
    if (latest) opts.onPartial?.(cleanupTranscript(latest, false));
    if (finalText.trim()) done(finalText);
  };
  rec.onerror = (e: any) => {
    const code = e?.error ?? 'unknown';
    if (code !== 'no-speech' && code !== 'aborted') opts.onError?.(`Speech recognition failed (${code}).`);
    done(latest || null);
  };
  rec.onend = () => done(latest || null);
  try {
    rec.start();
  } catch (err: any) {
    opts.onError?.(err?.message ?? 'Speech recognition could not start.');
    done(null);
  }
  return {
    result,
    stop: () => {
      try {
        rec.stop();
      } catch {
        done(latest || null);
      }
    },
    cancel: () => {
      try {
        rec.abort();
      } catch {
        /* already stopped */
      }
      done(null);
    },
  };
}

function startNativeRecognition(opts: RecognitionOptions): DeviceRecognition {
  const sessionId = `rec-${++recognitionSeq}-${Date.now()}`;
  let settled = false;
  let latest = '';
  let resolveResult: (v: string | null) => void = () => {};
  const result = new Promise<string | null>((resolve) => {
    resolveResult = resolve;
  });
  const handles: { remove: () => Promise<void> }[] = [];
  const cleanupListeners = () => {
    handles.forEach((h) => h.remove().catch(() => {}));
    handles.length = 0;
  };
  const done = (v: string | null) => {
    if (settled) return;
    settled = true;
    cleanupListeners();
    resolveResult(v && v.trim() ? finalizeTranscript(v) : null);
  };
  const listen = (event: string, cb: (data: any) => void) => {
    NativeCall.addListener(event, (data: any) => {
      if (data?.sessionId === sessionId) cb(data);
    })
      .then((h) => {
        if (settled) h.remove().catch(() => {});
        else handles.push(h);
      })
      .catch(() => {});
  };
  listen('recognitionPartial', (d) => {
    if (typeof d.text === 'string' && d.text.trim()) {
      latest = d.text;
      opts.onPartial?.(cleanupTranscript(latest, false));
    }
  });
  listen('recognitionFinal', (d) => done(typeof d.text === 'string' ? d.text : latest || null));
  listen('recognitionError', (d) => {
    // A recognizer error after real speech still yields what was heard;
    // only a bare failure (nothing heard) is reported as an error.
    if (!latest.trim() && d?.message) opts.onError?.(String(d.message));
    done(latest || null);
  });
  // Fallback: Codex's Dictation plugin, if the LydiaCall recognizer
  // isn't registered/available on this build. Same partial/final/cancel
  // contract, so callers (incl. the barge-in monitor) don't care.
  let dictationActive = false;
  const startDictationFallback = () => {
    dictationActive = true;
    let listener: Promise<{ remove: () => Promise<void> } | null> | null = null;
    listener = dictation
      .addListener('partial', (e) => {
        if (!settled && typeof e.text === 'string' && e.text.trim()) {
          latest = e.text;
          opts.onPartial?.(cleanupTranscript(latest, false));
        }
      })
      .catch(() => null);
    dictation
      .listen()
      .then(({ text }) => done(text?.trim() ? text : latest || null))
      .catch((err: any) => {
        if (!latest.trim()) {
          opts.onError?.(err?.message ?? 'Speech recognition unavailable.');
        }
        done(latest || null);
      })
      .finally(() => {
        void listener?.then((h) => h?.remove()).catch(() => {});
      });
  };
  NativeCall.startRecognition({ sessionId }).catch(() => {
    if (!settled && !latest.trim()) startDictationFallback();
    else done(latest || null);
  });
  return {
    result,
    stop: () => {
      if (dictationActive) {
        dictation.stop().catch(() => done(latest || null));
        setTimeout(() => done(latest || null), 1500);
        return;
      }
      // stopListening makes the recognizer deliver its final result;
      // the safety timer covers a recognizer that never answers.
      NativeCall.stopRecognition({ sessionId }).catch(() => done(latest || null));
      setTimeout(() => done(latest || null), 1500);
    },
    cancel: () => {
      if (dictationActive) dictation.stop().catch(() => {});
      else NativeCall.cancelRecognition({ sessionId }).catch(() => {});
      done(null);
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
