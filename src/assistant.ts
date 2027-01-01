import { Capacitor, registerPlugin } from '@capacitor/core';

export interface WakeWordStatus {
  sensitivity: number; running: boolean; paused: boolean;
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
  setSensitivity(opts: { value: number }): Promise<WakeWordStatus>;
  launchCall(opts: { engine: 'local' | 'gemini' }): Promise<void>;
  speaker(opts: { enabled: boolean }): Promise<void>;
  unlock(): Promise<void>;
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
  addListener(event: 'wakeWordDownloadProgress', cb: (d: { percent: number }) => void): Promise<{ remove(): Promise<void> }>;
  addListener(event: 'speakerModelProgress', cb: (d: { percent: number }) => void): Promise<{ remove(): Promise<void> }>;
}

const Native = registerPlugin<AssistantPlugin>('Assistant');
export const hasAssistant = (): boolean => Capacitor.isNativePlatform();

export const setSensitivity = (value: number) => Native.setSensitivity({ value });
export const launchCall = (engine: 'local' | 'gemini') => Native.launchCall({ engine });
export const routeSpeaker = (enabled: boolean) => Native.speaker({ enabled });
export const unlockPhone = () => hasAssistant() ? Native.unlock() : Promise.resolve();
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
