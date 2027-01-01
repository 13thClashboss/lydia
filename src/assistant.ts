import { Capacitor, registerPlugin } from '@capacitor/core';

/**
 * Phase 2+3 bridge: default-assistant role, "Lydia" / "Hey Lydia" wake
 * word (always-on, auto-rearming natively after a trigger), voiceprint.
 *
 * Wake settings live in Settings (wakeWordSensitivity 0-100, default 70 =
 * normal speaking volume; wakeWordVoiceGate, default on). This module
 * keeps a localStorage mirror so startWakeWord() can always pass the
 * current values to native, and pushes live changes through
 * setWakeWordSensitivity / setWakeWordVoiceGate. Native persists them in
 * WakeWordService prefs, so they survive process death; a live change
 * recreates the sherpa spotter in place without stopping listening.
 */

export interface AssistLaunch {
  source: 'voice_interaction' | 'wake_word' | 'recognition' | '';
  keyword: string;
  startLocalCall: boolean;
  atMs: number;
}
export interface WakeWordStatus {
  sensitivity: number; running: boolean; paused: boolean;
  state: 'stopped' | 'listening' | 'paused' | 'error';
  modelDownloaded: boolean; modelSizeBytes: number;
  downloading: boolean; downloadPercent: number;
  lastError: string; lastDetectedAtMs: number; lastKeyword: string;
  micPermission: boolean;
  voiceGateEnabled?: boolean;
  /** 'none' | 'manual' | 'call' | 'mic_yield' | 'temp' — only manual stays paused. */
  pauseReason?: string;
  /** When the auto-rearm watchdog may fire (0 = not armed). */
  autoRearmAtMs?: number;
  /** Voice-gate outcome of the last detection, for calibration. */
  lastGateResult?: string;
  lastGateScore?: number;
  lastGateAtMs?: number;
  lastGateError?: string;
}
export interface SpeakerStatus {
  enrolled: boolean; name: string; dim: number; enrolledAtMs: number;
  wavStored: boolean; modelDownloaded: boolean; modelSizeBytes: number;
  downloading: boolean; downloadPercent: number;
}

export interface WakeWordSettings {
  /** 0-100 slider. 70 (default) = normal volume, 50 = old loud-voice tuning. */
  sensitivity: number;
  /** Only the enrolled voice may wake Lydia (no enrollment = any voice). */
  voiceGateEnabled: boolean;
}
export const DEFAULT_WAKE_WORD_SETTINGS: WakeWordSettings = {
  sensitivity: 70,
  voiceGateEnabled: true,
};
export const clampWakeSensitivity = (v: number): number =>
  Math.round(Math.min(100, Math.max(0, Number.isFinite(v) ? v : DEFAULT_WAKE_WORD_SETTINGS.sensitivity)));

/** Plain-English label for a slider position (Settings UI). */
export const wakeSensitivityLabel = (v: number): string => {
  const s = clampWakeSensitivity(v);
  if (s < 35) return 'Strict — loud, clear voice only, fewest false wakes';
  if (s < 60) return 'Balanced — clear voice at normal distance';
  if (s < 85) return 'Normal volume — everyday speaking voice (recommended)';
  return 'Very eager — quiet / far voice, may false-wake on TV or chat';
};

interface AssistantPlugin {
  setSensitivity(opts: { value: number }): Promise<WakeWordStatus>;
  launchCall(opts: { engine: 'local' | 'gemini' }): Promise<void>;
  speaker(opts: { enabled: boolean }): Promise<void>;
  unlock(): Promise<void>;
  getPendingAssist(): Promise<AssistLaunch>;
  isDefaultAssistant(): Promise<{ isDefault: boolean; roleAvailable: boolean; currentAssistant: string }>;
  requestAssistantRole(): Promise<{ granted: boolean; method: 'already' | 'role' | 'settings' }>;
  openAssistantSettings(): Promise<{ granted: boolean; method: 'settings' }>;
  wakeWordStatus(): Promise<WakeWordStatus>;
  downloadWakeWordModel(): Promise<WakeWordStatus>;
  startWakeWord(opts?: {
    downloadIfMissing?: boolean;
    sensitivity?: number;
    voiceGateEnabled?: boolean;
  }): Promise<WakeWordStatus>;
  stopWakeWord(): Promise<WakeWordStatus>;
  pauseWakeWord(): Promise<WakeWordStatus>;
  resumeWakeWord(): Promise<WakeWordStatus>;
  /** Live slider/gate push; resolves the fresh status. */
  setWakeWordSensitivity(opts: { sensitivity: number }): Promise<WakeWordStatus>;
  setWakeWordVoiceGate(opts: { enabled: boolean }): Promise<WakeWordStatus>;
  speakerStatus(): Promise<SpeakerStatus>;
  downloadSpeakerModel(): Promise<{ modelDownloaded: boolean }>;
  enrollSpeaker(opts?: { seconds?: number; name?: string; fromStoredWav?: boolean }):
    Promise<{ enrolled: boolean; name?: string; dim?: number; seconds: number; rms: number; wavStored: boolean; error?: string }>;
  verifySpeaker(opts?: { seconds?: number; threshold?: number }):
    Promise<{ match: boolean; score: number; threshold: number; quiet: boolean }>;
  deleteSpeakerEnrollment(): Promise<{ enrolled: boolean }>;
  addListener(event: 'assistLaunch', cb: (d: AssistLaunch) => void): Promise<{ remove(): Promise<void> }>;
  addListener(event: 'wakeWordDownloadProgress', cb: (d: { percent: number }) => void): Promise<{ remove(): Promise<void> }>;
  addListener(event: 'speakerModelProgress', cb: (d: { percent: number }) => void): Promise<{ remove(): Promise<void> }>;
}

const Native = registerPlugin<AssistantPlugin>('Assistant');
export const hasAssistant = (): boolean => Capacitor.isNativePlatform();

const WAKE_KEY = 'lydia-wake-word-on';
export const wakeWordWanted = (): boolean => {
  try { return localStorage.getItem(WAKE_KEY) === '1'; } catch { return false; }
};
export const setWakeWordWanted = (on: boolean) => {
  try { localStorage.setItem(WAKE_KEY, on ? '1' : '0'); } catch { /* ignore */ }
};

const WAKE_SETTINGS_KEY = 'lydia-wake-word-settings';
export const getWakeWordSettings = (): WakeWordSettings => {
  try {
    const raw = JSON.parse(localStorage.getItem(WAKE_SETTINGS_KEY) ?? 'null') as
      Partial<WakeWordSettings> | null;
    return {
      sensitivity: clampWakeSensitivity(
        typeof raw?.sensitivity === 'number' ? raw.sensitivity : DEFAULT_WAKE_WORD_SETTINGS.sensitivity,
      ),
      voiceGateEnabled: typeof raw?.voiceGateEnabled === 'boolean'
        ? raw.voiceGateEnabled
        : DEFAULT_WAKE_WORD_SETTINGS.voiceGateEnabled,
    };
  } catch {
    return { ...DEFAULT_WAKE_WORD_SETTINGS };
  }
};
const mirrorWakeWordSettings = (s: WakeWordSettings) => {
  try { localStorage.setItem(WAKE_SETTINGS_KEY, JSON.stringify(s)); } catch { /* ignore */ }
};

/**
 * Push the Settings values to native (call on slider/toggle change and
 * once on app start). Returns the native status, or null when the native
 * side isn't there / doesn't know the method yet — the mirror still
 * holds the values so the next startWakeWord() carries them.
 */
export async function syncWakeWordSettings(
  partial: Partial<WakeWordSettings>,
): Promise<WakeWordStatus | null> {
  const next: WakeWordSettings = {
    sensitivity: clampWakeSensitivity(
      partial.sensitivity ?? getWakeWordSettings().sensitivity,
    ),
    voiceGateEnabled: partial.voiceGateEnabled ?? getWakeWordSettings().voiceGateEnabled,
  };
  mirrorWakeWordSettings(next);
  if (!hasAssistant()) return null;
  try {
    let status: WakeWordStatus | null = null;
    if (partial.sensitivity !== undefined) {
      status = await Native.setWakeWordSensitivity({ sensitivity: next.sensitivity });
    }
    if (partial.voiceGateEnabled !== undefined) {
      status = await Native.setWakeWordVoiceGate({ enabled: next.voiceGateEnabled });
    }
    return status;
  } catch {
    return null;
  }
}
export const setWakeWordSensitivity = (sensitivity: number) =>
  syncWakeWordSettings({ sensitivity });
export const setWakeWordVoiceGate = (enabled: boolean) =>
  syncWakeWordSettings({ voiceGateEnabled: enabled });

export async function getPendingAssist(): Promise<AssistLaunch | null> {
  if (!hasAssistant()) return null;
  try {
    const r = await Native.getPendingAssist();
    return r?.source ? r : null;
  } catch { return null; }
}
export function onAssistLaunch(cb: (d: AssistLaunch) => void): () => void {
  if (!hasAssistant()) return () => {};
  let handle: { remove: () => Promise<void> } | null = null;
  Native.addListener('assistLaunch', cb).then((h) => { handle = h; }).catch(() => {});
  return () => { handle?.remove().catch(() => {}); };
}
export const setSensitivity = (value: number) => Native.setSensitivity({ value });
export const launchCall = (engine: 'local' | 'gemini') => Native.launchCall({ engine });
export const routeSpeaker = (enabled: boolean) => Native.speaker({ enabled });
export const unlockPhone = () => hasAssistant() ? Native.unlock() : Promise.resolve();
export const isDefaultAssistant = () =>
  hasAssistant() ? Native.isDefaultAssistant() : Promise.resolve({ isDefault: false, roleAvailable: false, currentAssistant: '' });
export const requestAssistantRole = () => Native.requestAssistantRole();
export const wakeWordStatus = () =>
  hasAssistant() ? Native.wakeWordStatus() : Promise.resolve(null as WakeWordStatus | null);
export const startWakeWord = (settings?: Partial<WakeWordSettings>) => {
  const s = settings ? { ...getWakeWordSettings(), ...settings } : getWakeWordSettings();
  const clean: WakeWordSettings = {
    sensitivity: clampWakeSensitivity(s.sensitivity),
    voiceGateEnabled: s.voiceGateEnabled,
  };
  mirrorWakeWordSettings(clean);
  return Native.startWakeWord({
    downloadIfMissing: true,
    sensitivity: clean.sensitivity,
    voiceGateEnabled: clean.voiceGateEnabled,
  });
};
export const stopWakeWord = () => Native.stopWakeWord();
export const pauseWakeWord = () => Native.pauseWakeWord().catch(() => null);
/**
 * Fast-path rearm after a call. Native also auto-rearms on its own
 * (watchdog), so a missed call here no longer leaves the wake word dead.
 */
export const resumeWakeWord = () => Native.resumeWakeWord().catch(() => null);
export const speakerStatus = () =>
  hasAssistant() ? Native.speakerStatus() : Promise.resolve(null as SpeakerStatus | null);
export const enrollSpeaker = () => Native.enrollSpeaker({ seconds: 5 });
export const verifySpeaker = () => Native.verifySpeaker({ seconds: 3 });
export const deleteSpeakerEnrollment = () => Native.deleteSpeakerEnrollment();
