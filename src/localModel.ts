import { Capacitor, registerPlugin } from '@capacitor/core';

/**
 * Bridge to the native LocalModel Capacitor plugin (Android app only).
 * In the browser/PWA every call is a safe no-op / "not available" — the
 * on-device brain needs the real Android app, where LiteRT-LM runs the model.
 */

export type LocalTier = 'low' | 'mid' | 'high';

export interface LocalModelInfo {
  tier: LocalTier;
  label: string;
  modelName: string;
  blurb: string;
  sizeBytes: number;
  downloaded: boolean;
  downloading?: boolean;
  downloadPercent?: number;
  downloadedBytes: number;
  loaded: boolean;
  backend: string | null;
}

export interface DeviceInfo {
  totalRamGB: number;
  model: string;
  androidVersion: string;
  recommendedTier: LocalTier;
}

interface LocalModelPlugin {
  deviceInfo(): Promise<DeviceInfo>;
  listModels(): Promise<{ models: LocalModelInfo[]; loadedTier: string | null; backend: string | null }>;
  downloadModel(opts: { tier: LocalTier }): Promise<{ tier: string; alreadyDownloaded: boolean }>;
  cancelDownload(): Promise<void>;
  deleteModel(opts: { tier: LocalTier }): Promise<void>;
  loadModel(opts: { tier: LocalTier; backend?: 'gpu' | 'cpu' }): Promise<{ tier: string; backend: string }>;
  unloadModel(): Promise<void>;
  chat(opts: {
    system: string;
    messages: { role: string; content: string }[];
  }): Promise<{ text: string; cancelled?: boolean }>;
  cancelChat(): Promise<void>;
  addListener(
    event: 'downloadProgress' | 'token',
    cb: (data: any) => void,
  ): Promise<{ remove: () => Promise<void> }>;
}

const Native = registerPlugin<LocalModelPlugin>('LocalModel');

export const isNativeApp = (): boolean => Capacitor.isNativePlatform();

/** Tier catalog mirrored for the browser explanation screen. */
export const LOCAL_TIERS: { tier: LocalTier; label: string; modelName: string; size: string; blurb: string }[] = [
  {
    tier: 'low',
    label: 'Light',
    modelName: 'Qwen3 0.6B',
    size: '~330 MB',
    blurb: 'Fast chat and simple commands on older phones (4–6 GB RAM).',
  },
  {
    tier: 'mid',
    label: 'Balanced',
    modelName: 'Gemma 4 E2B',
    size: '~2.3 GB',
    blurb: 'Best all-rounder and the fastest smart choice. Smarter chat, understands images and audio. Phones with 8 GB RAM or more.',
  },
  {
    tier: 'high',
    label: 'Powerful',
    modelName: 'Gemma 4 E4B',
    size: '~3.2 GB',
    blurb: 'Smartest on-device brain, but the slowest. Choose Balanced if replies feel slow. Flagship phones with 12 GB RAM or more.',
  },
];

export const tierLabel = (tier: LocalTier): string => {
  const t = LOCAL_TIERS.find((x) => x.tier === tier);
  return t ? `On-device · ${t.modelName}` : 'On-device model';
};

/* Cached state so chat can decide synchronously whether local is ready. */
let loadedTierCache: LocalTier | null = null;
let downloadedCache = new Set<LocalTier>();

export const localLoadedTier = (): LocalTier | null => loadedTierCache;
export const localDownloaded = (tier: LocalTier): boolean => downloadedCache.has(tier);

export async function refreshLocalState(): Promise<LocalModelInfo[]> {
  if (!isNativeApp()) return [];
  const { models, loadedTier } = await Native.listModels();
  downloadedCache = new Set(models.filter((m) => m.downloaded).map((m) => m.tier));
  loadedTierCache = (loadedTier as LocalTier | null) ?? null;
  return models;
}

export async function getDeviceInfo(): Promise<DeviceInfo | null> {
  if (!isNativeApp()) return null;
  try {
    return await Native.deviceInfo();
  } catch {
    return null;
  }
}

export async function downloadLocalModel(
  tier: LocalTier,
  onProgress: (percent: number, doneBytes: number, totalBytes: number) => void,
): Promise<void> {
  const handle = await Native.addListener('downloadProgress', (d) => {
    if (d?.tier === tier) onProgress(d.percent ?? 0, d.downloadedBytes ?? 0, d.totalBytes ?? 0);
  });
  try {
    await Native.downloadModel({ tier });
  } finally {
    await handle.remove().catch(() => {});
    await refreshLocalState().catch(() => {});
  }
}

export const cancelLocalDownload = () => Native.cancelDownload().catch(() => {});

export async function deleteLocalModel(tier: LocalTier): Promise<void> {
  await Native.deleteModel({ tier });
  if (loadedTierCache === tier) loadedTierCache = null;
  await refreshLocalState().catch(() => {});
}

export async function loadLocalModel(tier: LocalTier): Promise<string> {
  const { backend } = await Native.loadModel({ tier, backend: 'gpu' });
  loadedTierCache = tier;
  return backend;
}

export async function unloadLocalModel(): Promise<void> {
  await Native.unloadModel().catch(() => {});
  loadedTierCache = null;
}

/** Make sure the chosen tier is downloaded + loaded. Throws plain-English errors. */
export async function ensureLocalReady(tier: LocalTier): Promise<void> {
  if (!isNativeApp()) throw new Error('On-device models need the Android app.');
  if (loadedTierCache === tier) return;
  await refreshLocalState();
  if (!downloadedCache.has(tier)) {
    throw new Error(
      'The on-device model is not downloaded yet. Open Settings → On-device model to download it (Wi-Fi recommended).',
    );
  }
  await loadLocalModel(tier);
}

/**
 * Stream a reply from the on-device model. Matches the cloud lanes'
 * onChunk interface so api.ts can treat it as just another lane.
 */
export async function chatLocal(
  tier: LocalTier,
  system: string,
  turns: { role: 'user' | 'assistant'; content: string }[],
  onChunk: (t: string) => void,
  signal: AbortSignal,
): Promise<string> {
  await ensureLocalReady(tier);
  let streamed = '';
  let streamError: string | null = null;
  const handle = await Native.addListener('token', (d) => {
    if (d?.error) streamError = String(d.error);
    if (d?.text) {
      streamed += d.text;
      onChunk(d.text);
    }
  });
  const onAbort = () => {
    Native.cancelChat().catch(() => {});
  };
  signal.addEventListener('abort', onAbort);
  try {
    const result = await Native.chat({ system, messages: turns });
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
    const text = (result.text || streamed).trim();
    if (!text) {
      throw new Error(
        streamError
          ? `The on-device model stopped (${streamError}).`
          : 'The on-device model sent back an empty reply.',
      );
    }
    return text;
  } finally {
    signal.removeEventListener('abort', onAbort);
    await handle.remove().catch(() => {});
  }
}
