import { Capacitor, registerPlugin } from '@capacitor/core';
import { cleanDictation, cleanupTranscript } from './voiceFlow';

/**
 * Built-in Whisper voice-in (Wispr Flow style).
 *
 * On the Android app, sherpa-onnx runs Whisper tiny.en fully on the phone
 * (see WhisperPlugin.kt): free, private, no key, no quota. The model is
 * downloaded once in the background and kept in app storage. This module
 * captures 16 kHz mono PCM from the mic, transcribes it (with live partials
 * while you talk), and returns the same Wispr-cleaned text every other
 * voice surface uses: fillers dropped, punctuation and "I" fixed, drag-free
 * dictation. When the model is not ready yet, callers fall back to the
 * device recognizer so voice never stops working.
 */

export interface WhisperStatus {
  ready: boolean;
  downloading: boolean;
  percent: number;
  phase: string;
  sizeBytes: number;
  requiresDownload: boolean;
}

interface WhisperNativePlugin {
  status(): Promise<WhisperStatus>;
  download(): Promise<{ ready: boolean; alreadyDownloaded: boolean }>;
  cancelDownload(): Promise<void>;
  deleteModel(): Promise<{ ready: boolean }>;
  transcribe(opts: { pcm: string; sampleRate?: number }): Promise<{ text: string }>;
}

const Native = registerPlugin<WhisperNativePlugin>('Whisper');

export const hasWhisper = (): boolean => Capacitor.isNativePlatform();

let readyCache = false;

/** Synchronous check for hot paths (barge-in monitor, call loop). */
export const whisperReadySync = (): boolean => readyCache;

export async function whisperStatus(): Promise<WhisperStatus | null> {
  if (!hasWhisper()) return null;
  try {
    const st = await Native.status();
    readyCache = !!st.ready;
    return st;
  } catch {
    return null;
  }
}

/** Refresh the cached ready flag from native. Safe on web (returns false). */
export async function refreshWhisperReady(): Promise<boolean> {
  const st = await whisperStatus();
  return !!st?.ready;
}

export async function whisperDownload(): Promise<boolean> {
  if (!hasWhisper()) return false;
  const result = await Native.download();
  readyCache = !!result.ready;
  return readyCache;
}

export async function whisperDeleteModel(): Promise<void> {
  if (!hasWhisper()) return;
  readyCache = false;
  await Native.deleteModel().catch(() => {});
}

/**
 * Make sure the model is on its way: returns true when ready, otherwise
 * starts the one-time download in the background (the native download
 * service shows progress) and returns false.
 */
export async function ensureWhisper(): Promise<boolean> {
  if (!hasWhisper()) return false;
  const st = await whisperStatus();
  if (!st) return false;
  if (st.ready) return true;
  if (!st.downloading) void Native.download().then((r) => { readyCache = !!r.ready; }).catch(() => {});
  return false;
}

/* ---------------- PCM audio helpers ---------------- */

const WHISPER_RATE = 16000;

/** Float32 stereo/mono samples (any rate) -> 16 kHz mono. */
export function downsample16k(input: Float32Array, inputRate: number): Float32Array {
  if (inputRate === WHISPER_RATE) return input.slice();
  const ratio = inputRate / WHISPER_RATE;
  const outLength = Math.max(0, Math.floor(input.length / ratio));
  const out = new Float32Array(outLength);
  for (let i = 0; i < outLength; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.max(start + 1, Math.floor((i + 1) * ratio));
    let sum = 0;
    let count = 0;
    for (let j = start; j < end && j < input.length; j++) {
      sum += input[j];
      count++;
    }
    out[i] = count ? sum / count : 0;
  }
  return out;
}

/** Float32 [-1, 1] -> base64 of 16-bit little-endian PCM. */
export function floatPcmToBase64(samples: Float32Array): string {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < samples.length; i++) {
    const v = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(i * 2, v < 0 ? v * 0x8000 : v * 0x7fff, true);
  }
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function concatFloat(parts: Float32Array[], total: number): Float32Array {
  const out = new Float32Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

function rms(samples: Float32Array): number {
  if (!samples.length) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
  return Math.sqrt(sum / samples.length);
}

/** Wispr-style final pass shared with every other voice surface. */
export function finalizeWhisperText(raw: string): string {
  const cleaned = cleanupTranscript(raw, false).replace(/,$/, '.');
  if (!cleaned) return '';
  const punctuated = cleanDictation(cleaned);
  if (/[.!?…]$/.test(punctuated)) return punctuated;
  return punctuated.split(/\s+/).filter(Boolean).length >= 2 ? `${punctuated}.` : punctuated;
}

export interface WhisperRecognitionOptions {
  /** Live cleaned transcript while the user is still talking. */
  onPartial?: (partial: string) => void;
  /** Recognition failed before any speech was heard. */
  onError?: (message: string) => void;
  /** RMS mic level 0..1 for the orb (optional). */
  onLevel?: (level: number) => void;
}

export interface WhisperRecognition {
  result: Promise<string | null>;
  /** Finish now and resolve with what was heard. */
  stop: () => void;
  /** Abort and resolve null immediately. */
  cancel: () => void;
}

/**
 * Listen once with Whisper: mic -> 16 kHz PCM -> on-device transcription,
 * live partials as you talk, finish on a natural pause (or stop()). The
 * same utterance buffer is re-transcribed as it grows, so partials appear
 * within about a second and the final text is exact for the full sentence.
 */
export function startWhisperRecognition(opts: WhisperRecognitionOptions = {}): WhisperRecognition | null {
  if (!hasWhisper() || !readyCache) return null;
  let settled = false;
  let cancelled = false;
  let resolveResult: (v: string | null) => void = () => {};
  const result = new Promise<string | null>((resolve) => {
    resolveResult = resolve;
  });

  let stream: MediaStream | null = null;
  let ctx: AudioContext | null = null;
  let processor: ScriptProcessorNode | null = null;
  let source: MediaStreamAudioSourceNode | null = null;
  const parts: Float32Array[] = [];
  let totalSamples = 0;
  let speechStarted = false;
  let lastLoudAt = 0;
  const micOpenedAt = Date.now();
  let lastPartialAt = 0;
  let lastPartialText = '';
  let transcribing = false;
  let silenceTimer: ReturnType<typeof setInterval> | null = null;
  let finished = false;

  const release = () => {
    if (silenceTimer) clearInterval(silenceTimer);
    silenceTimer = null;
    try {
      processor?.disconnect();
    } catch {
      /* not connected */
    }
    try {
      source?.disconnect();
    } catch {
      /* not connected */
    }
    stream?.getTracks().forEach((t) => t.stop());
    stream = null;
    ctx?.close().catch(() => {});
    ctx = null;
  };

  const settle = (text: string | null) => {
    if (settled) return;
    settled = true;
    finished = true;
    release();
    resolveResult(text && text.trim() ? finalizeWhisperText(text) : null);
  };

  const transcribe = async (): Promise<string> => {
    if (!totalSamples) return '';
    transcribing = true;
    try {
      const pcm = concatFloat(parts, totalSamples);
      const res = await Native.transcribe({ pcm: floatPcmToBase64(pcm), sampleRate: WHISPER_RATE });
      return (res?.text ?? '').trim();
    } catch {
      return '';
    } finally {
      transcribing = false;
    }
  };

  // Runs every 120 ms: drives partials, end-of-speech and max length.
  const tick = () => {
    if (finished || cancelled) return;
    const now = Date.now();
    if (speechStarted && now - lastLoudAt > 1100) {
      void finishNow();
      return;
    }
    if (speechStarted && totalSamples >= WHISPER_RATE * 25) {
      void finishNow();
      return;
    }
    if (transcribing || !speechStarted || now - lastPartialAt < 800) return;
    lastPartialAt = now;
    transcribing = true;
    const pcm = concatFloat(parts, totalSamples);
    Native.transcribe({ pcm: floatPcmToBase64(pcm), sampleRate: WHISPER_RATE })
      .then((res) => {
        const text = (res?.text ?? '').trim();
        if (text && text !== lastPartialText && !finished && !cancelled) {
          lastPartialText = text;
          opts.onPartial?.(cleanupTranscript(text, false));
        }
      })
      .catch(() => {})
      .finally(() => {
        transcribing = false;
      });
  };

  const finishNow = async () => {
    if (finished || cancelled || settled) return;
    finished = true;
    if (silenceTimer) clearInterval(silenceTimer);
    silenceTimer = null;
    try {
      processor?.disconnect();
    } catch {
      /* not connected */
    }
    try {
      source?.disconnect();
    } catch {
      /* not connected */
    }
    // Final pass on the full utterance while the mic is still held so the
    // last word isn't clipped; then release everything.
    const text = await transcribe();
    settle(text || lastPartialText || null);
  };

  const begin = async () => {
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
    } catch {
      if (!cancelled) {
        opts.onError?.('Microphone access was blocked. Allow microphone access and try again.');
        settle(null);
      }
      return;
    }
    if (cancelled || settled) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    ctx = new AudioContext();
    await ctx.resume().catch(() => {});
    if (cancelled || settled || !ctx) return;
    source = ctx.createMediaStreamSource(stream);
    processor = ctx.createScriptProcessor(4096, 1, 1);
    const rate = ctx.sampleRate;
    processor.onaudioprocess = (e) => {
      if (finished || cancelled) return;
      const input = e.inputBuffer.getChannelData(0);
      const level = rms(input);
      opts.onLevel?.(Math.min(1, level * 4));
      const pcm = downsample16k(input, rate);
      if (!speechStarted) {
        // Wait for real speech so silence doesn't get sent to Whisper.
        if (level > 0.012) {
          speechStarted = true;
          lastLoudAt = Date.now();
          parts.push(pcm);
          totalSamples += pcm.length;
        } else if (Date.now() - micOpenedAt > 12000) {
          // 12 s of pure silence: give up quietly instead of listening forever.
          void finishNow();
        }
        return;
      }
      if (level > 0.01) lastLoudAt = Date.now();
      parts.push(pcm);
      totalSamples += pcm.length;
    };
    source.connect(processor);
    const silent = ctx.createGain();
    silent.gain.value = 0;
    processor.connect(silent);
    silent.connect(ctx.destination);
    silenceTimer = setInterval(tick, 120);
  };

  void begin();

  return {
    result,
    stop: () => {
      if (speechStarted) void finishNow();
      else settle(lastPartialText || null);
    },
    cancel: () => {
      cancelled = true;
      settle(null);
    },
  };
}
