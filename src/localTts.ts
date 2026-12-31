import { Capacitor, registerPlugin } from '@capacitor/core';

/**
 * Bridge to the native LocalTts plugin (Android app only): Kokoro-82M and
 * Piper neural voices running on the phone via sherpa-onnx. Free, unlimited,
 * offline — no key, no quota. Models download on demand; in the browser/PWA
 * every call is a safe "not available".
 */

export type LocalVoiceEngine = 'piper' | 'kokoro';

export interface LocalVoiceModelInfo {
  engine: LocalVoiceEngine;
  label: string;
  downloaded: boolean;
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
  addListener(
    event: 'downloadProgress' | 'speakingState',
    cb: (data: any) => void,
  ): Promise<{ remove: () => Promise<void> }>;
}

const Native = registerPlugin<LocalTtsPlugin>('LocalTts');

export const hasLocalVoices = (): boolean => Capacitor.isNativePlatform();

/** Beginner order: Piper first (small + fast), Kokoro as the quality upgrade. */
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
    label: 'Kokoro — best quality',
    size: '~98 MB',
    blurb:
      'Studio-grade voice that rivals paid cloud voices, with 11 voices to pick from. A little slower to start and heavier on battery — the quality upgrade.',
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

/**
 * Speak with a downloaded local neural voice, sentence by sentence.
 * Resolves true if speech played, false if the model isn't there / failed,
 * so the voice chain can fall through to the next lane.
 */
export async function speakLocalDetailed(
  engine: LocalVoiceEngine,
  text: string,
  opts: { voice?: string; speed?: number } = {},
): Promise<{ ok: boolean; error?: string }> {
  if (!hasLocalVoices()) return { ok: false, error: 'Local voices need the Android app.' };
  const clean = text.replace(/\[\[REMEMBER:[^\]]*\]\]/g, '').replace(/[*_#>`~]/g, '').trim();
  if (!clean) return { ok: false, error: 'Nothing to say.' };
  try {
    await Native.speak({
      engine,
      text: clean.slice(0, 4000),
      voice: opts.voice ?? '',
      speed: opts.speed ?? 1,
    });
    return { ok: true };
  } catch (e: any) {
    // Never let a native voice failure bubble up as an app crash — the
    // caller shows this message and falls through to the next voice lane.
    return { ok: false, error: e?.message ?? 'The local voice failed.' };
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
