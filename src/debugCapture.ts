/**
 * Bridge to the native "LydiaDebug" plugin (DebugPlugin.kt): screen
 * recording, screenshots, saved captures and log sharing. On the web
 * (no native plugin) logs still download as a text file.
 */
import { registerPlugin } from '@capacitor/core';
import { isNativeApp } from './localModel';
import { debugLog, formatDebugLogs } from './debugLog';

export type DebugCaptureFile = {
  name: string;
  size: number;
  time: number;
  kind: 'video' | 'image';
};

type StartResult = { started: boolean; reason?: string };
type StopResult = { stopped: boolean; name?: string; size?: number };
type ShotResult = { name: string; size: number };
type ShareResult = { ok: boolean; shared?: boolean; name?: string };

interface LydiaDebugPlugin {
  startRecording(): Promise<StartResult>;
  stopRecording(): Promise<StopResult>;
  recordingState(): Promise<{ recording: boolean; name?: string; autoStopped?: boolean }>;
  takeScreenshot(): Promise<ShotResult>;
  listCaptures(): Promise<{ captures: DebugCaptureFile[] }>;
  deleteCapture(options: { name: string }): Promise<{ ok: boolean }>;
  shareCapture(options: { name: string }): Promise<ShareResult>;
  shareLogs(options: { name: string; text: string }): Promise<ShareResult>;
  saveLogs(options: { name: string; text: string }): Promise<ShareResult>;
}

const Debug = registerPlugin<LydiaDebugPlugin>('LydiaDebug');

export function hasNativeDebug(): boolean {
  return isNativeApp();
}

/** Ask Android for screen-capture consent, then start recording the screen. */
export async function startScreenRecording(): Promise<StartResult> {
  if (!hasNativeDebug()) return { started: false, reason: 'Screen recording works in the Android app only.' };
  try {
    const res = await Debug.startRecording();
    debugLog('capture', res.started ? 'Screen recording started' : `Screen recording not started: ${res.reason ?? 'cancelled'}`);
    return res;
  } catch (e: any) {
    debugLog('capture', `startRecording failed: ${e?.message ?? e}`);
    return { started: false, reason: e?.message ?? 'Could not start recording.' };
  }
}

export async function stopScreenRecording(): Promise<StopResult> {
  if (!hasNativeDebug()) return { stopped: false };
  try {
    const res = await Debug.stopRecording();
    debugLog('capture', res.stopped ? `Recording saved: ${res.name ?? '?'} (${res.size ?? 0} bytes)` : 'Recording was not running');
    return res;
  } catch (e: any) {
    debugLog('capture', `stopRecording failed: ${e?.message ?? e}`);
    return { stopped: false };
  }
}

export async function recordingState(): Promise<{ recording: boolean; name?: string; autoStopped?: boolean }> {
  if (!hasNativeDebug()) return { recording: false };
  try {
    return await Debug.recordingState();
  } catch {
    return { recording: false };
  }
}

/** Take one screenshot of the screen (Android asks for consent each time). */
export async function takeScreenshot(): Promise<ShotResult | { error: string }> {
  if (!hasNativeDebug()) return { error: 'Screenshots work in the Android app only.' };
  try {
    const res = await Debug.takeScreenshot();
    debugLog('capture', `Screenshot saved: ${res.name} (${res.size} bytes)`);
    return res;
  } catch (e: any) {
    const error = e?.message ?? 'Screenshot failed.';
    debugLog('capture', `takeScreenshot failed: ${error}`);
    return { error };
  }
}

export async function listCaptures(): Promise<DebugCaptureFile[]> {
  if (!hasNativeDebug()) return [];
  try {
    const res = await Debug.listCaptures();
    return res.captures ?? [];
  } catch {
    return [];
  }
}

export async function deleteCapture(name: string): Promise<boolean> {
  if (!hasNativeDebug()) return false;
  try {
    const res = await Debug.deleteCapture({ name });
    if (res.ok) debugLog('capture', `Deleted capture ${name}`);
    return !!res.ok;
  } catch {
    return false;
  }
}

/** Open Android's share sheet for one saved capture. */
export async function shareCapture(name: string): Promise<boolean> {
  if (!hasNativeDebug()) return false;
  try {
    const res = await Debug.shareCapture({ name });
    return !!res.ok;
  } catch (e: any) {
    debugLog('capture', `shareCapture failed: ${e?.message ?? e}`);
    return false;
  }
}

function downloadText(name: string, text: string) {
  const blob = new Blob([text], { type: 'text/plain' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}

/** Save the log as a file (native cache) — returns its name. */
export async function saveLogs(): Promise<{ ok: boolean; name?: string; path?: string; error?: string }> {
  const text = formatDebugLogs();
  const name = `lydia-logs-${new Date().toISOString().replace(/[:.]/g, '-')}.txt`;
  if (!hasNativeDebug()) {
    downloadText(name, text);
    return { ok: true, name, path: 'download' };
  }
  try {
    const res = await Debug.saveLogs({ name, text });
    return { ok: !!res.ok, name: res.name ?? name, path: (res as any).path };
  } catch (e: any) {
    return { ok: false, error: e?.message ?? 'Could not save logs.' };
  }
}

/** Share the log file through Android's share sheet (falls back to download). */
export async function shareLogs(): Promise<{ ok: boolean; name?: string; error?: string }> {
  const text = formatDebugLogs();
  const name = `lydia-logs-${new Date().toISOString().replace(/[:.]/g, '-')}.txt`;
  if (!hasNativeDebug()) {
    downloadText(name, text);
    return { ok: true, name, path: 'download' } as any;
  }
  try {
    const res = await Debug.shareLogs({ name, text });
    return { ok: !!res.ok, name: res.name ?? name };
  } catch (e: any) {
    return { ok: false, error: e?.message ?? 'Could not share logs.' };
  }
}
