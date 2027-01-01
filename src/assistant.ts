import { Capacitor, registerPlugin } from '@capacitor/core';

/** Phase 2+3 bridge: default-assistant role, "Hey Lydia" wake word, voiceprint. */

export interface AssistLaunch {
  source: 'voice_interaction' | 'wake_word' | 'recognition' | '';
  keyword: string;
  startLocalCall: boolean;
  atMs: number;
}
export interface WakeWordStatus {
  running: boolean; paused: boolean;
  state: 'stopped' | 'listening' | 'paused' | 'error';
  modelDownloaded: boolean; modelSizeBytes: number;
  downloading: boolean; downloadPercent: number;
  lastError: string; lastDetectedAtMs: number; lastKeyword: string;
  micPermission: boolean;
}
export interface SpeakerStatus {
  enrolled: boolean; name: string; dim: number; enrolledAtMs: number;
  wavStored: boolean; modelDownloaded: boolean; modelSizeBytes: number;
  downloading: boolean; downloadPercent: number;
}

interface AssistantPlugin {
  getPendingAssist(): Promise<AssistLaunch>;
  isDefaultAssistant(): Promise<{ isDefault: boolean; roleAvailable: boolean; currentAssistant: string }>;
  requestAssistantRole(): Promise<{ granted: boolean; method: 'already' | 'role' | 'settings' }>;
  openAssistantSettings(): Promise<{ granted: boolean; method: 'settings' }>;
  wakeWordStatus(): Promise<WakeWordStatus>;
  downloadWakeWordModel(): Promise<WakeWordStatus>;
  startWakeWord(opts?: { downloadIfMissing?: boolean }): Promise<WakeWordStatus>;
  stopWakeWord(): Promise<WakeWordStatus>;
  pauseWakeWord(): Promise<WakeWordStatus>;
  resumeWakeWord(): Promise<WakeWordStatus>;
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
export const isDefaultAssistant = () =>
  hasAssistant() ? Native.isDefaultAssistant() : Promise.resolve({ isDefault: false, roleAvailable: false, currentAssistant: '' });
export const requestAssistantRole = () => Native.requestAssistantRole();
export const wakeWordStatus = () =>
  hasAssistant() ? Native.wakeWordStatus() : Promise.resolve(null as WakeWordStatus | null);
export const startWakeWord = () => Native.startWakeWord({ downloadIfMissing: true });
export const stopWakeWord = () => Native.stopWakeWord();
export const resumeWakeWord = () => Native.resumeWakeWord().catch(() => null);
export const speakerStatus = () =>
  hasAssistant() ? Native.speakerStatus() : Promise.resolve(null as SpeakerStatus | null);
export const enrollSpeaker = () => Native.enrollSpeaker({ seconds: 5 });
export const verifySpeaker = () => Native.verifySpeaker({ seconds: 3 });
export const deleteSpeakerEnrollment = () => Native.deleteSpeakerEnrollment();
