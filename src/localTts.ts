import { Capacitor, registerPlugin } from '@capacitor/core';

/**
 * Bridge to the native LocalTts plugin (Android app only): Kokoro-82M,
 * Piper and Supertonic 3 neural voices running on the phone via sherpa-onnx. Free, unlimited,
 * offline — no key, no quota. Models download on demand; in the browser/PWA
 * every call is a safe "not available".
 */

export type LocalVoiceEngine = 'piper' | 'kokoro' | 'supertonic' | 'zipvoice';

export interface LocalVoiceModelInfo {
  engine: LocalVoiceEngine;
  label: string;
  downloaded: boolean;
  /** An older model pack is on disk and must be re-downloaded (Kokoro int8 -> fp32). */
  outdated?: boolean;
  downloading?: boolean;
  downloadPercent?: number;
  downloadPhase?: string;
  downloadedBytes: number;
  sizeBytes: number;
}

interface LocalTtsPlugin {
  listModels(): Promise<{ models: LocalVoiceModelInfo[]; speaking: boolean }>;
  listVoices(opts: { engine: LocalVoiceEngine }): Promise<{ voices: { id: string; name: string }[] }>;
  downloadModel(opts: { engine: LocalVoiceEngine }): Promise<{ engine: string; alreadyDownloaded: boolean }>;
  cancelDownload(): Promise<void>;
  deleteModel(opts: { engine: LocalVoiceEngine }): Promise<void>;
  speak(opts: { engine: LocalVoiceEngine; text: string; voice?: string; speed?: number }): Promise<void>;
  stop(): Promise<void>;
  listClones(): Promise<{ clones: ClonedVoice[] }>;
  saveClone(opts: { name: string; transcript: string; wavBase64: string }): Promise<{ clone: ClonedVoice }>;
  deleteClone(opts: { id: string }): Promise<void>;
  addListener(
    event: 'downloadProgress' | 'speakingState',
    cb: (data: any) => void,
  ): Promise<{ remove: () => Promise<void> }>;
}

const Native = registerPlugin<LocalTtsPlugin>('LocalTts');

/** A ZipVoice voice clone: reference recording + what was said in it, stored on-device. */
export interface ClonedVoice {
  id: string;
  name: string;
  transcript: string;
  durationSec: number;
  createdAt: number;
}

export const hasLocalVoices = (): boolean => Capacitor.isNativePlatform();

/** Beginner order: Piper first (small + fast), then the quality upgrades. */
export const LOCAL_VOICE_ENGINES: {
  engine: LocalVoiceEngine;
  label: string;
  size: string;
  blurb: string;
  recommended?: boolean;
}[] = [
  {
    engine: 'piper',
    label: 'Piper — fast & small',
    size: '~64 MB',
    blurb:
      'Start here. Natural, clear American female voice (Lessac), starts speaking almost instantly, easy on battery. Free and unlimited once downloaded.',
    recommended: true,
  },
  {
    engine: 'kokoro',
    label: 'Kokoro — best quality (full)',
    size: '~320 MB',
    blurb:
      'Studio-grade voice that rivals paid cloud voices, with 11 voices to pick from. This is the full-quality version — the old compressed one sounded scratchy on Android. A little slower to start and heavier on battery.',
  },
  {
    engine: 'supertonic',
    label: 'Supertonic — clean & fast',
    size: '~129 MB',
    blurb:
      'Very clean 44.1 kHz voice (Supertonic 3), 10 voices, and faster than Kokoro on most phones. Great middle ground between Piper and Kokoro.',
  },
  {
    engine: 'zipvoice',
    label: 'ZipVoice — clone a voice (uses transcript)',
    size: '~163 MB',
    blurb:
      'Record or import 5–30 seconds of a voice and ZipVoice learns to speak in it — your own voice, or someone who said yes. It reads the transcript of your recording too, so the words must match the audio exactly. Free, unlimited and offline; the audio never leaves your phone.',
  },
];

/** Kokoro v0.19 English speakers; id = speaker id the model uses. */
export const KOKORO_VOICES: { id: number; name: string }[] = [
  { id: 1, name: 'Bella — warm American female (default)' },
  { id: 0, name: 'Bella + Sarah mix — American female' },
  { id: 3, name: 'Sarah — American female' },
  { id: 2, name: 'Nicole — American female' },
  { id: 4, name: 'Sky — American female' },
  { id: 7, name: 'Emma — British female' },
  { id: 8, name: 'Isabella — British female' },
  { id: 5, name: 'Adam — American male' },
  { id: 6, name: 'Michael — American male' },
  { id: 9, name: 'George — British male' },
  { id: 10, name: 'Lewis — British male' },
];

/** Supertonic 3 speakers; id = speaker id the model uses (F1-F5, then M1-M5). */
export const SUPERTONIC_VOICES: { id: number; name: string }[] = [
  { id: 0, name: 'F1 — female (default)' },
  { id: 1, name: 'F2 — female' },
  { id: 2, name: 'F3 — female' },
  { id: 3, name: 'F4 — female' },
  { id: 4, name: 'F5 — female' },
  { id: 5, name: 'M1 — male' },
  { id: 6, name: 'M2 — male' },
  { id: 7, name: 'M3 — male' },
  { id: 8, name: 'M4 — male' },
  { id: 9, name: 'M5 — male' },
];

/* Cached download state so the voice chain can decide synchronously. */
let downloadedCache = new Set<LocalVoiceEngine>();

export const localVoiceDownloaded = (engine: LocalVoiceEngine): boolean =>
  downloadedCache.has(engine);

export async function refreshLocalVoiceState(): Promise<LocalVoiceModelInfo[]> {
  if (!hasLocalVoices()) return [];
  const res = await Native.listModels();
  const models = Array.isArray(res?.models) ? res.models : [];
  downloadedCache = new Set(models.filter((m) => m?.downloaded).map((m) => m.engine));
  return models;
}

export async function downloadLocalVoice(
  engine: LocalVoiceEngine,
  onProgress: (percent: number, phase: string) => void,
): Promise<void> {
  const handle = await Native.addListener('downloadProgress', (d) => {
    if (d?.engine === engine) onProgress(d.percent ?? 0, d.phase ?? 'downloading');
  });
  try {
    await Native.downloadModel({ engine });
  } finally {
    await handle.remove().catch(() => {});
    await refreshLocalVoiceState().catch(() => {});
  }
}

export const cancelLocalVoiceDownload = (): Promise<void> =>
  hasLocalVoices() ? Native.cancelDownload().catch(() => {}) : Promise.resolve();

export async function deleteLocalVoice(engine: LocalVoiceEngine): Promise<void> {
  if (!hasLocalVoices()) return;
  await Native.deleteModel({ engine });
  await refreshLocalVoiceState().catch(() => {});
}

/** Native generation/playback progress (slow engines report per chunk). */
export interface LocalSpeechProgress {
  phase: 'generating' | 'playing';
  chunk: number;
  chunks: number;
  elapsedMs: number;
}

/**
 * Speak with a downloaded local neural voice, sentence by sentence.
 * Resolves true if speech played, false if the model isn't there / failed,
 * so the voice chain can fall through to the next lane.
 *
 * Inactivity timeout: if the native side reports no progress (and does
 * not settle) for a full minute, stop it and fail with a friendly error
 * instead of leaving the UI in "generating" forever — ZipVoice on a
 * phone once sat there for minutes. Progress events reset the timer, so
 * a long reply that keeps generating/playing is never cut off; only a
 * wedged generation is. The native side has its own shorter stall
 * limits and normally rejects first with the same message.
 */
export async function speakLocalDetailed(
  engine: LocalVoiceEngine,
  text: string,
  opts: {
    voice?: string;
    speed?: number;
    onProgress?: (p: LocalSpeechProgress) => void;
  } = {},
): Promise<{ ok: boolean; error?: string }> {
  if (!hasLocalVoices()) return { ok: false, error: 'Local voices need the Android app.' };
  const clean = text.replace(/\[\[REMEMBER:[^\]]*\]\]/g, '').replace(/[*_#>`~]/g, '').trim();
  if (!clean) return { ok: false, error: 'Nothing to say.' };
  let handle: { remove: () => Promise<void> } | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const result = await new Promise<{ ok: boolean; error?: string }>((resolve) => {
      let settled = false;
      const done = (r: { ok: boolean; error?: string }) => {
        if (!settled) {
          settled = true;
          resolve(r);
        }
      };
      const armInactivityTimer = () => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          stopLocalSpeech();
          done({
            ok: false,
            error:
              'The cloned voice is taking too long to generate on this phone, ' +
              'so I stopped it and switched voices. Try again, or pick ' +
              'Kokoro/Supertonic for everyday replies.',
          });
        }, 60_000);
      };
      armInactivityTimer();
      Native.addListener('speakingState', (d: any) => {
        if (d?.engine !== engine) return;
        if (d?.phase === 'generating' || d?.phase === 'playing') {
          armInactivityTimer();
          opts.onProgress?.({
            phase: d.phase,
            chunk: d.chunk ?? 1,
            chunks: d.chunks ?? 1,
            elapsedMs: d.elapsedMs ?? 0,
          });
        }
      })
        .then((h) => {
          handle = h;
          if (settled) h.remove().catch(() => {});
        })
        .catch(() => {});
      Native.speak({
        engine,
        text: clean.slice(0, 4000),
        voice: opts.voice ?? '',
        speed: opts.speed ?? 1,
      }).then(
        () => done({ ok: true }),
        (e: any) => done({ ok: false, error: e?.message ?? 'The local voice failed.' }),
      );
    });
    return result;
  } finally {
    if (timer) clearTimeout(timer);
    // Assigned inside the addListener .then above; TS can't see that.
    await (handle as { remove: () => Promise<void> } | null)?.remove().catch(() => {});
  }
}

export async function speakLocal(
  engine: LocalVoiceEngine,
  text: string,
  opts: { voice?: string; speed?: number } = {},
): Promise<boolean> {
  return (await speakLocalDetailed(engine, text, opts)).ok;
}

export function stopLocalSpeech() {
  if (hasLocalVoices()) Native.stop().catch(() => {});
}

/* ---------------- Voice clones (ZipVoice) ---------------- */

export async function listClonedVoices(): Promise<ClonedVoice[]> {
  if (!hasLocalVoices()) return [];
  const res = await Native.listClones();
  return Array.isArray(res?.clones) ? res.clones : [];
}

export async function saveClonedVoice(
  name: string,
  transcript: string,
  wavBase64: string,
): Promise<ClonedVoice> {
  const res = await Native.saveClone({ name, transcript, wavBase64 });
  return res.clone;
}

export async function deleteClonedVoice(id: string): Promise<void> {
  if (!hasLocalVoices()) return;
  await Native.deleteClone({ id });
}

/** Sentence to read aloud while recording a clone — varied sounds, ~15 seconds. */
export const CLONE_PROMPT_TEXT =
  'Hi, this is my voice. I like bright mornings, strong coffee, and long drives ' +
  'with good music. The quick brown fox jumps over the lazy dog near the river bank.';

/**
 * Record the mic to a 24 kHz mono 16-bit WAV (ZipVoice's native rate).
 * Returns a handle: stop() resolves the WAV as base64 + duration, cancel()
 * throws the take away. Auto-stops at maxSec so a forgotten recording
 * can't run forever.
 */
export async function startCloneRecording(maxSec = 30): Promise<{
  stop: () => Promise<{ wavBase64: string; durationSec: number }>;
  cancel: () => void;
}> {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
  const ctx = new AudioContext();
  const source = ctx.createMediaStreamSource(stream);
  const processor = ctx.createScriptProcessor(4096, 1, 1);
  const chunks: Float32Array[] = [];
  let frames = 0;
  const maxFrames = maxSec * ctx.sampleRate;
  processor.onaudioprocess = (e) => {
    if (frames >= maxFrames) return;
    const data = e.inputBuffer.getChannelData(0);
    chunks.push(new Float32Array(data));
    frames += data.length;
  };
  source.connect(processor);
  processor.connect(ctx.destination);
  let done = false;
  const teardown = () => {
    try { processor.disconnect(); } catch { /* already gone */ }
    try { source.disconnect(); } catch { /* already gone */ }
    stream.getTracks().forEach((t) => t.stop());
    ctx.close().catch(() => {});
  };
  return {
    stop: async () => {
      if (done) throw new Error('Recording already finished.');
      done = true;
      const sampleRate = ctx.sampleRate;
      teardown();
      const total = chunks.reduce((n, c) => n + c.length, 0);
      const merged = new Float32Array(total);
      let off = 0;
      for (const c of chunks) { merged.set(c, off); off += c.length; }
      const durationSec = total / sampleRate;
      // Keep the FULL take: ZipVoice needs the audio to match the
      // transcript word for word (a trimmed window breaks that and
      // degrades/truncates its output).
      return { wavBase64: await encodeWavBase64(merged, sampleRate, 24000), durationSec };
    },
    cancel: () => {
      if (done) return;
      done = true;
      teardown();
    },
  };
}

export interface ImportedCloneAudio {
  wavBase64: string;
  /** Seconds actually kept for the clone (5–30). */
  durationSec: number;
  /** Seconds in the file the user picked. */
  originalDurationSec: number;
  /** True when the file was longer than 30s and only the first 30s was kept. */
  trimmed: boolean;
}

/**
 * Import an audio file (mp3/wav/m4a/ogg/…) as a clone reference:
 * decode with WebAudio, downmix to mono, keep up to 30 seconds WHOLE
 * (ZipVoice needs the audio to match the transcript word for word),
 * resample to 24 kHz and encode the same 16-bit WAV the mic
 * recording path produces, so saving goes through the identical native path.
 */
export async function importCloneAudioFile(file: File): Promise<ImportedCloneAudio> {
  const Ctx: typeof AudioContext | undefined =
    window.AudioContext ?? (window as any).webkitAudioContext;
  if (!Ctx) throw new Error('This device cannot decode audio files — record the voice instead.');
  const ctx = new Ctx();
  try {
    let buffer: AudioBuffer;
    try {
      buffer = await ctx.decodeAudioData(await file.arrayBuffer());
    } catch {
      throw new Error(
        `Could not read “${file.name}” — try an mp3, wav, m4a or ogg file with clear speech.`,
      );
    }
    const originalDurationSec = buffer.duration;
    if (originalDurationSec < 5) {
      throw new Error(
        `That file is only ${originalDurationSec.toFixed(1)}s — a clone needs at least 5 seconds of clear speech (10–20s works best).`,
      );
    }
    // Downmix every channel to mono (average).
    const mono = new Float32Array(buffer.length);
    for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
      const data = buffer.getChannelData(ch);
      for (let i = 0; i < buffer.length; i++) mono[i] += data[i] / buffer.numberOfChannels;
    }
    const maxFrames = Math.floor(30 * buffer.sampleRate);
    const kept = mono.length > maxFrames ? mono.subarray(0, maxFrames) : mono;
    return {
      wavBase64: await encodeWavBase64(kept, buffer.sampleRate, 24000),
      durationSec: kept.length / buffer.sampleRate,
      originalDurationSec,
      trimmed: kept.length < mono.length,
    };
  } finally {
    ctx.close().catch(() => {});
  }
}

/** Resample float PCM to targetRate and encode a 16-bit mono WAV as base64. */
async function encodeWavBase64(samplesIn: Float32Array, fromRate: number, targetRate: number): Promise<string> {
  // Proper band-limited resample via OfflineAudioContext. The old
  // box-average downsample muffled/aliased the reference, which the clone
  // then reproduced as scratchy, robotic quality.
  let samples = samplesIn;
  if (fromRate !== targetRate && typeof OfflineAudioContext !== 'undefined') {
    try {
      const frames = Math.max(1, Math.round((samplesIn.length / fromRate) * targetRate));
      const off = new OfflineAudioContext(1, frames, targetRate);
      const buf = off.createBuffer(1, samplesIn.length, fromRate);
      buf.copyToChannel(samplesIn as Float32Array<ArrayBuffer>, 0);
      const src = off.createBufferSource();
      src.buffer = buf;
      src.connect(off.destination);
      src.start();
      const rendered = await off.startRendering();
      samples = rendered.getChannelData(0);
      fromRate = targetRate;
    } catch { /* fall through to the manual resampler below */ }
  }
  const ratio = fromRate / targetRate;
  const outLen = Math.floor(samples.length / ratio);
  const buffer = new ArrayBuffer(44 + outLen * 2);
  const view = new DataView(buffer);
  const writeStr = (off: number, str: string) => {
    for (let i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + outLen * 2, true);
  writeStr(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, targetRate, true);
  view.setUint32(28, targetRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, outLen * 2, true);
  for (let i = 0; i < outLen; i++) {
    let sample: number;
    if (ratio >= 1) {
      // Downsampling: average the source window instead of point-sampling
      // (less aliasing).
      const start = Math.floor(i * ratio);
      const end = Math.min(samples.length, Math.floor((i + 1) * ratio));
      let sum = 0;
      for (let j = start; j < end; j++) sum += samples[j];
      sample = sum / Math.max(1, end - start);
    } else {
      // Upsampling (e.g. a 16 kHz voice note): linear-interpolate between
      // source samples — a window average would produce silence here.
      const pos = i * ratio;
      const lo = Math.floor(pos);
      const hi = Math.min(samples.length - 1, lo + 1);
      sample = samples[lo] + (samples[hi] - samples[lo]) * (pos - lo);
    }
    const v = Math.max(-1, Math.min(1, sample));
    view.setInt16(44 + i * 2, Math.round(v * 32767), true);
  }
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}
