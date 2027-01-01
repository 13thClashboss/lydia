import { describeUtility, parseUtility, type Utility } from './utilityCommands';
import { Capacitor, registerPlugin } from '@capacitor/core';

/**
 * Jarvis device tools (Phase 1): deterministic local commands — open apps,
 * media, volume, flashlight, timers/alarms, settings, call/text intents.
 * Matched commands run on the phone instantly, no model call, no quota.
 * Anything not matched falls through to the normal chat brains.
 */

export interface InstalledApp {
  label: string;
  packageName: string;
}

export interface DeviceCapabilities {
  native: boolean;
  appCount: number;
  hasFlashlight: boolean;
  flashlightOn: boolean;
  volumePercent: number;
}

interface DeviceControlPlugin {
  utility(request: Utility): Promise<{ message?: string }>;
  listApps(): Promise<{ apps: InstalledApp[] }>;
  openApp(opts: { name: string }): Promise<{ label: string; packageName: string }>;
  openRandomApp(): Promise<{ label: string; packageName: string }>;
  resolveApp(opts: { name: string }): Promise<{ label: string; packageName: string }>;
  openUrl(opts: { url: string }): Promise<{ url: string }>;
  media(opts: { action: string; percent?: number }): Promise<{ action: string; volumePercent: number }>;
  flashlight(opts: { mode: 'on' | 'off' | 'toggle' }): Promise<{ on: boolean }>;
  setTimer(opts: { seconds: number; label?: string }): Promise<{ seconds: number }>;
  setAlarm(opts: { hour: number; minute: number; label?: string }): Promise<{ hour: number; minute: number }>;
  openSettings(opts: { panel: string }): Promise<{ panel: string }>;
  callNumber(opts: { target: string }): Promise<{ target: string; dialed: boolean }>;
  textNumber(opts: { target: string; body: string }): Promise<{ target: string }>;
  capabilities(): Promise<DeviceCapabilities>;
  getPendingShare(): Promise<{ text: string }>;
  addListener(
    event: 'sharedText',
    cb: (data: { text: string }) => void,
  ): Promise<{ remove: () => Promise<void> }>;
}

const Native = registerPlugin<DeviceControlPlugin>('DeviceControl');

export const hasDeviceControl = (): boolean => Capacitor.isNativePlatform();

export async function getDeviceCapabilities(): Promise<DeviceCapabilities | null> {
  if (!hasDeviceControl()) return null;
  try {
    return await Native.capabilities();
  } catch {
    return null;
  }
}

export async function listInstalledApps(): Promise<InstalledApp[]> {
  if (!hasDeviceControl()) return [];
  try {
    return (await Native.listApps()).apps ?? [];
  } catch {
    return [];
  }
}

export async function getPendingSharedText(): Promise<string> {
  if (!hasDeviceControl()) return '';
  try {
    return (await Native.getPendingShare()).text ?? '';
  } catch {
    return '';
  }
}

export function onSharedText(cb: (text: string) => void): () => void {
  if (!hasDeviceControl()) return () => {};
  let handle: { remove: () => Promise<void> } | null = null;
  Native.addListener('sharedText', (d) => {
    if (d?.text) cb(d.text);
  })
    .then((h) => {
      handle = h;
    })
    .catch(() => {});
  return () => {
    handle?.remove().catch(() => {});
  };
}

/* ---------------- Default music app ---------------- */
const DEFAULT_MUSIC_KEY = 'lydia-default-music-app';
export function getDefaultMusicApp(): string {
  try { return localStorage.getItem(DEFAULT_MUSIC_KEY) ?? ''; } catch { return ''; }
}
export function setDefaultMusicApp(name: string) {
  try {
    if (name.trim()) localStorage.setItem(DEFAULT_MUSIC_KEY, name.trim());
    else localStorage.removeItem(DEFAULT_MUSIC_KEY);
  } catch { /* storage unavailable */ }
}

/* ---------------- Command parsing ---------------- */

export type DeviceCommand =
  | { kind: 'utility'; request: Utility }
  | { kind: 'openApp'; name: string }
  | { kind: 'openRandomApp' }
  | { kind: 'playMusic' }
  | { kind: 'setDefaultMusicApp'; name: string }
  | { kind: 'search'; query: string }
  | { kind: 'openBrowser' }
  | { kind: 'listApps' }
  | { kind: 'openAppAndPlay'; name: string }
  | { kind: 'media'; action: string; percent?: number }
  | { kind: 'flashlight'; mode: 'on' | 'off' | 'toggle' }
  | { kind: 'timer'; seconds: number; label?: string }
  | { kind: 'alarm'; hour: number; minute: number; label?: string }
  | { kind: 'settings'; panel: string }
  | { kind: 'call'; target: string }
  | { kind: 'text'; target: string; body: string }
  /** Accessibility screen read/act (automation.ts). snapshotId guards stale indexes. */
  | { kind: 'screen'; action: string; index?: number; snapshotId?: number; text?: string; direction?: string }
  | { kind: 'notifications' }
  | { kind: 'replyNotification'; key: string; body: string };

export interface ParsedCommand {
  command: DeviceCommand;
  /** Call/text ask first; everything else just does it. */
  needsConfirm: boolean;
  confirmPrompt?: string;
}

const WORD_NUMBERS: Record<string, number> = {
  a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7,
  eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, fifteen: 15, twenty: 20,
  thirty: 30, forty: 40, fortyfive: 45, fifty: 50, sixty: 60, ninety: 90,
};

function parseAmount(raw: string): number | null {
  const t = raw.trim().toLowerCase().replace(/-/g, '');
  if (/^\d+(\.\d+)?$/.test(t)) return parseFloat(t);
  return WORD_NUMBERS[t.replace(/\s+/g, '')] ?? null;
}

function clean(text: string): string {
  return text
    .trim()
    .replace(/[.!]+$/, '')
    .replace(/^(hey\s+lydia|lydia)[,!\s]+/i, '')
    .replace(/^(please\s+|can you\s+|could you\s+|would you\s+)/i, '')
    .trim();
}

const SETTINGS_PANELS: Record<string, string> = {
  wifi: 'wifi', 'wi-fi': 'wifi', bluetooth: 'bluetooth', display: 'display',
  brightness: 'display', sound: 'sound', volume: 'sound', battery: 'battery',
  apps: 'apps', accessibility: 'accessibility', notifications: 'notifications',
  notification: 'notifications', location: 'location', date: 'date', time: 'date',
};

/**
 * Conservative matcher: only clear device commands match. Questions,
 * explanations and anything ambiguous return null and go to the model.
 */
export function parseDeviceCommand(rawText: string): ParsedCommand | null {
  const text = clean(rawText);
  const lower = text.toLowerCase();
  const request = parseUtility(text);
  if (request && (!text.includes('?') || request.action === 'battery'))
    return { command: { kind: 'utility', request }, needsConfirm: false };
  if (!text || text.includes('?')) return null;

  // Default music app statement: save it, don't open anything.
  let m0 = text.match(/^(?:my\s+)?default music app is\s+(?:the\s+)?(.+?)(?:\s+app)?$/i) ||
    text.match(/^set\s+(?:my\s+)?default music app\s+to\s+(?:the\s+)?(.+?)(?:\s+app)?$/i) ||
    text.match(/^(.+?)\s+is my default music app$/i);
  if (m0) {
    const name = m0[1].trim().replace(/\s+not\s+.+$/i, '');
    if (name && name.split(/\s+/).length <= 4)
      return { command: { kind: 'setDefaultMusicApp', name }, needsConfirm: false };
  }

  // Random app: actually pick one.
  if (/^(?:open|launch|start|pick|choose)\s+(?:a\s+|an\s+|any\s+)?random\s+app$/i.test(text) ||
      /^surprise me(?:\s+with an app)?$/i.test(text))
    return { command: { kind: 'openRandomApp' }, needsConfirm: false };

  // List apps / screen / notifications — information tools, instant.
  if (/^(?:what|which)\s+apps?\s+(?:do\s+i\s+have|are\s+installed|is\s+installed)(?:\s+on\s+(?:my\s+)?phone)?$/i.test(text) ||
      /^(?:list|show(?:\s+me)?)\s+(?:my\s+|the\s+|all\s+)?(?:installed\s+)?apps?$/i.test(text))
    return { command: { kind: 'listApps' }, needsConfirm: false };
  if (/^(?:what'?s|what\s+is)\s+on\s+(?:my\s+|the\s+)?screen$/i.test(text) ||
      /^(?:read|describe|look\s+at|check)\s+(?:my\s+|the\s+)?screen$/i.test(text))
    return { command: { kind: 'screen', action: 'snapshot' }, needsConfirm: false };
  if (/^(?:what'?s\s+playing|what\s+song\s+is\s+(?:this|playing)|what\s+am\s+i\s+listening\s+to)$/i.test(text) ||
      /^(?:read|check|show(?:\s+me)?)\s+(?:my\s+)?notifications?$/i.test(text) ||
      /^(?:any|what)\s+notifications?(?:\s+do\s+i\s+have)?$/i.test(text))
    return { command: { kind: 'notifications' }, needsConfirm: false };
  m0 = lower.match(/^scroll\s+(down|up)$/);
  if (m0) return { command: { kind: 'screen', action: 'scroll', direction: m0[1] }, needsConfirm: false };
  if (/^(?:press|hit)\s+(?:the\s+)?back(?:\s+button)?$/.test(lower))
    return { command: { kind: 'screen', action: 'back' }, needsConfirm: false };
  if (/^(?:go\s+)?home$/.test(lower))
    return { command: { kind: 'screen', action: 'home' }, needsConfirm: false };

  // Browser search (Phase 4 preview): opens default browser with results.
  m0 = text.match(/^(?:open\s+(?:my\s+|the\s+)?browser\s+and\s+)?(?:search|google|look up|lookup)\s+(?:for\s+|up\s+)?(.+)$/i) ||
    text.match(/^open\s+(?:my\s+|the\s+)?browser\s+and\s+search\s+(?:for\s+|up\s+)?(.+)$/i);
  if (m0) {
    const query = m0[1].trim().replace(/\s+then\s+(?:fulfil|fulfill).*$/i, '');
    if (query) return { command: { kind: 'search', query }, needsConfirm: false };
  }
  if (/^(?:open|use)\s+(?:my\s+|the\s+|your\s+)?(?:built[- ]in\s+)?browser$/i.test(text))
    return { command: { kind: 'openBrowser' }, needsConfirm: false };

  // Flashlight
  let m = lower.match(/^(?:turn\s+)?(?:the\s+)?(?:flashlight|torch)(?:\s+(on|off))?$/) ||
    lower.match(/^turn\s+(on|off)\s+(?:the\s+)?(?:flashlight|torch)$/);
  if (m) {
    const mode = (m[1] as 'on' | 'off' | undefined) ?? 'toggle';
    return { command: { kind: 'flashlight', mode }, needsConfirm: false };
  }

  // Play in a specific app: "play music on Metrolist", "play songs in Spotify",
  // "open Metrolist and play", "play Metrolist"
  m = text.match(/^play\s+(?:some\s+|the\s+)?(?:music|songs?|tracks?|audio|something|anything)\s+(?:on|in|with|using)\s+(?:the\s+)?(.+?)(?:\s+app)?$/i) ||
    text.match(/^(?:open|launch|start)\s+(?:the\s+)?(.+?)(?:\s+app)?\s+and\s+(?:play|resume)(?:\s+(?:the\s+)?(?:music|songs?|playback))?$/i);
  if (m) {
    const name = m[1].trim();
    if (name && name.split(/\s+/).length <= 4 && !/\b(how|why|what|when|where)\b/i.test(name)) {
      return { command: { kind: 'openAppAndPlay', name }, needsConfirm: false };
    }
    return null;
  }
  m = text.match(/^play\s+(?:the\s+)?([A-Za-z0-9][\w&.'-]*(?:\s+[A-Za-z0-9][\w&.'-]*){0,2})$/i);
  if (m) {
    const name = m[1].trim();
    const nl = name.toLowerCase();
    // "play music/song" is transport (below); games/instruments are chat.
    if (!/^(music|song|songs|track|tracks|audio|playback|something|anything|some|this|that|it)\b/.test(nl) &&
        !/^(a|an|the)\s/.test(nl) &&
        !/\b(game|chess|guitar|piano|football|basketball|soccer|tennis|video|movie|film|episode)\b/.test(nl)) {
      return { command: { kind: 'openAppAndPlay', name }, needsConfirm: false };
    }
  }

  // Media transport
  if (/^(pause|stop)(?:\s+(?:the\s+)?(?:music|song|track|playback|audio))?$/.test(lower))
    return { command: { kind: 'media', action: lower.startsWith('stop') ? 'stop' : 'pause' }, needsConfirm: false };
  if (/^(play|resume)(?:\s+(?:some\s+|the\s+)?(?:music|song|songs|track|tracks|playback|audio|something|anything))?$/.test(lower))
    return { command: { kind: 'playMusic' }, needsConfirm: false };
  if (/^(next|skip)(?:\s+(?:song|track))?$/.test(lower) || /^skip\s+(?:this|it)$/.test(lower))
    return { command: { kind: 'media', action: 'next' }, needsConfirm: false };

  // Restart / replay / previous / seek. Honest limit: without a
  // notification-listener or accessibility service (Phase 5) we cannot
  // seek inside another app's media session, so restart sends the
  // previous-track key (most players restart the song first, then go
  // back a track if pressed again) and rewind/fast-forward send the
  // standard media rewind/fast-forward keys, which players may honor
  // as a short jump or ignore.
  if (/^(restart|replay|repeat|start over|play again|from the (start|beginning))(?:\s+(?:this|the|that))?(?:\s+(?:song|track|music))?$/.test(lower) ||
      /^(?:play|start)\s+(?:this|the|that)\s+(?:song|track)\s+(?:again|over|from the (?:start|beginning))$/.test(lower))
    return { command: { kind: 'media', action: 'restart' }, needsConfirm: false };
  if (/^(previous|prev|last|back|go back)(?:\s+(?:song|track))?$/.test(lower))
    return { command: { kind: 'media', action: 'previous' }, needsConfirm: false };
  m = lower.match(/^(rewind|fast ?forward|skip ahead|skip back|jump ahead|jump back|go forward|seek)(?:\s+(?:by\s+)?([\w.-]+)\s*(seconds?|secs?|minutes?|mins?))?$/);
  if (m) {
    const back = /rewind|back/.test(m[1]);
    return { command: { kind: 'media', action: back ? 'rewind' : 'fastForward' }, needsConfirm: false };
  }

  // Volume
  if (/^(?:turn\s+)?(?:the\s+)?volume\s+up$/.test(lower) || /^louder$/.test(lower))
    return { command: { kind: 'media', action: 'volumeUp' }, needsConfirm: false };
  if (/^(?:turn\s+)?(?:the\s+)?volume\s+down$/.test(lower) || /^quieter$/.test(lower) || /^softer$/.test(lower))
    return { command: { kind: 'media', action: 'volumeDown' }, needsConfirm: false };
  if (/^mute(?:\s+(?:the\s+)?(?:music|volume|sound))?$/.test(lower))
    return { command: { kind: 'media', action: 'mute' }, needsConfirm: false };
  if (/^unmute(?:\s+(?:the\s+)?(?:music|volume|sound))?$/.test(lower))
    return { command: { kind: 'media', action: 'unmute' }, needsConfirm: false };
  if (/^turn\s+it\s+up$/.test(lower)) return { command: { kind: 'media', action: 'volumeUp' }, needsConfirm: false };
  if (/^turn\s+it\s+down$/.test(lower)) return { command: { kind: 'media', action: 'volumeDown' }, needsConfirm: false };
  m = lower.match(/^(?:set\s+)?(?:the\s+)?volume\s+(?:to\s+)?(max|maximum|full|half|min|minimum|zero)$/);
  if (m) {
    const percent = /max|full/.test(m[1]) ? 100 : m[1] === 'half' ? 50 : 0;
    return { command: { kind: 'media', action: 'setVolume', percent }, needsConfirm: false };
  }
  m = lower.match(/^(?:set\s+)?(?:the\s+)?volume\s+(?:to\s+)?(\d{1,3})\s*(?:%|percent)?$/);
  if (m) {
    const percent = Math.min(100, parseInt(m[1], 10));
    return { command: { kind: 'media', action: 'setVolume', percent }, needsConfirm: false };
  }

  // Timer: "set a timer for 5 minutes", "timer 90 seconds", "5 minute timer"
  m = lower.match(
    /^(?:set\s+)?(?:a\s+)?timer\s+(?:for\s+)?([\w.-]+)\s*(seconds?|secs?|minutes?|mins?|hours?|hrs?)(?:\s+(?:called|named|label(?:led)?)\s+(.+))?$/,
  ) || lower.match(
    /^([\w.-]+)\s*(seconds?|secs?|minutes?|mins?|hours?|hrs?)\s+timer$/,
  );
  if (m) {
    const amount = parseAmount(m[1]);
    if (amount != null && amount > 0) {
      const unit = m[2];
      const mult = unit.startsWith('h') ? 3600 : unit.startsWith('m') ? 60 : 1;
      const seconds = Math.round(amount * mult);
      if (seconds > 0 && seconds <= 24 * 3600) {
        return {
          command: { kind: 'timer', seconds, label: m[3]?.trim() || undefined },
          needsConfirm: false,
        };
      }
    }
    return null;
  }

  // Compound timer: "set a timer for 1 hour 30 minutes"
  m = lower.match(/^(?:set\s+)?(?:a\s+)?timer\s+(?:for\s+)?([\w.-]+)\s*hours?\s+(?:and\s+)?([\w.-]+)\s*(?:minutes?|mins?)$/);
  if (m) {
    const h = parseAmount(m[1]); const mins = parseAmount(m[2]);
    if (h != null && mins != null) {
      const seconds = Math.round(h * 3600 + mins * 60);
      if (seconds > 0 && seconds <= 24 * 3600)
        return { command: { kind: 'timer', seconds }, needsConfirm: false };
    }
    return null;
  }

  // Alarm: "set an alarm for 7:30 am", "wake me at 7", "alarm at 6:45 pm"
  m = lower.match(
    /^(?:set\s+)?(?:an?\s+)?alarm\s+(?:for\s+|at\s+)?(\d{1,2}|[a-z]+)(?::(\d{2}))?\s*(am|pm)?(?:\s+(?:called|named)\s+(.+))?$/,
  ) || lower.match(/^wake\s+me\s+(?:up\s+)?at\s+(\d{1,2}|[a-z]+)(?::(\d{2}))?\s*(am|pm)?$/);
  if (m) {
    let hour = /^\d+$/.test(m[1]) ? parseInt(m[1], 10) : (parseAmount(m[1]) ?? NaN);
    const minute = m[2] ? parseInt(m[2], 10) : 0;
    const meridiem = m[3];
    if ((meridiem ? hour >= 1 && hour <= 12 : hour >= 0 && hour <= 23) && minute < 60) {
      if (meridiem === 'pm' && hour < 12) hour += 12;
      if (meridiem === 'am' && hour === 12) hour = 0;
      if (!meridiem && hour >= 1 && hour <= 11) {
        // No am/pm given: keep as-is (morning) — the clock app shows it
        // for review before saving, so nothing silently wrong.
      }
      return {
        command: { kind: 'alarm', hour, minute, label: m[4]?.trim() || undefined },
        needsConfirm: false,
      };
    }
    return null;
  }

  // Settings panels: "open wifi settings", "open settings"
  m = lower.match(/^open\s+(?:the\s+)?([\w-]+)\s+settings$/);
  if (m && SETTINGS_PANELS[m[1]]) {
    return { command: { kind: 'settings', panel: SETTINGS_PANELS[m[1]] }, needsConfirm: false };
  }
  if (/^open\s+(?:the\s+)?settings$/.test(lower)) {
    return { command: { kind: 'settings', panel: 'main' }, needsConfirm: false };
  }

  // Call: "call 555-1234", "call mom" — always confirm first.
  m = text.match(/^call\s+(.+)$/i);
  if (m) {
    const target = m[1].trim();
    if (target && target.split(/\s+/).length <= 4 && !/^me\b/i.test(target)) {
      return {
        command: { kind: 'call', target },
        needsConfirm: true,
        confirmPrompt: `Open the dialer for ${target}? You'll tap call yourself.`,
      };
    }
    return null;
  }

  // Text: "text 555-1234 saying on my way", "text mom: running late"
  m = text.match(/^text\s+(.+?)(?:\s+saying\s+|:\s*)(.+)$/i);
  if (m) {
    const target = m[1].trim();
    const body = m[2].trim();
    if (target && body && target.split(/\s+/).length <= 4) {
      return {
        command: { kind: 'text', target, body },
        needsConfirm: true,
        confirmPrompt: `Open messages to ${target} with "${body}" ready? You'll tap send yourself.`,
      };
    }
    return null;
  }

  // Open app: "open Spotify", "launch the camera app"
  m = text.match(/^(?:open|launch|start)\s+(?:the\s+)?(.+?)(?:\s+app)?$/i);
  if (m) {
    const name = m[1].trim();
    // Guard against chat asks that happen to start with open/start.
    if (
      name &&
      name.split(/\s+/).length <= 4 &&
      !/^(a|an|the)\s+(chat|conversation|file|document|image|picture|link|website|page|browser)\b/i.test(name) &&
      !/\b(how|why|what|when|where)\b/i.test(name)
    ) {
      return { command: { kind: 'openApp', name }, needsConfirm: false };
    }
    return null;
  }

  return null;
}

/**
 * Compound commands: "open Spotify and play", "flashlight on then set a
 * timer for 5 minutes", "pause and turn the volume down". Splits on
 * then / and then / ; and parses each part; returns [] unless EVERY part
 * parses (a half-understood compound must go to the model, not half-run).
 * Callers that can run a list should prefer this over parseDeviceCommand.
 */
export function parseDeviceCommands(rawText: string): ParsedCommand[] {
  const parts = clean(rawText)
    .split(/\s*(?:;|\band then\b|\bthen\b)\s*/i)
    .map((x) => x.trim())
    .filter(Boolean);
  if (parts.length < 2) {
    const single = parseDeviceCommand(rawText);
    return single ? [single] : [];
  }
  const parsed = parts.map((part) => parseDeviceCommand(part));
  return parsed.every(Boolean) ? (parsed as ParsedCommand[]) : [];
}

function formatDuration(seconds: number): string {
  if (seconds < 60) return `${seconds} second${seconds === 1 ? '' : 's'}`;
  if (seconds < 3600) {
    const mins = Math.round(seconds / 60);
    return `${mins} minute${mins === 1 ? '' : 's'}`;
  }
  const hrs = Math.round((seconds / 3600) * 10) / 10;
  return `${hrs} hour${hrs === 1 ? '' : 's'}`;
}

function formatTime(hour: number, minute: number): string {
  const meridiem = hour >= 12 ? 'PM' : 'AM';
  const h12 = hour % 12 === 0 ? 12 : hour % 12;
  return `${h12}:${String(minute).padStart(2, '0')} ${meridiem}`;
}

/**
 * Open an app, and if the native fuzzy match misses, figure it out from
 * the installed list ourselves (token overlap) before giving up — the
 * error then names the closest real apps instead of dead-ending.
 */
async function openAppWithFallback(name: string): Promise<string> {
  try {
    return (await Native.openApp({ name })).label;
  } catch (firstError) {
    const apps = await listInstalledApps();
    if (!apps.length) throw firstError;
    const want = name.toLowerCase().replace(/[^a-z0-9 ]+/g, '').split(/\s+/).filter(Boolean);
    const scored = apps
      .map((a) => {
        const label = a.label.toLowerCase();
        const tokens = label.replace(/[^a-z0-9 ]+/g, '').split(/\s+/).filter(Boolean);
        let score = 0;
        for (const w of want) {
          if (tokens.includes(w)) score += 3;
          else if (label.includes(w) || w.includes(label)) score += 2;
          else if (tokens.some((t) => t.startsWith(w.slice(0, 4)) && w.length >= 4)) score += 1;
        }
        return { a, score };
      })
      .filter((x) => x.score > 0)
      .sort((x, y) => y.score - x.score);
    if (scored.length && scored[0].score >= 3) {
      return (await Native.openApp({ name: scored[0].a.label })).label;
    }
    const close = scored.slice(0, 5).map((x) => x.a.label);
    throw new Error(
      close.length
        ? `I could not find an app called "${name}". Closest installed: ${close.join(', ')}. Say one of those and I will open it.`
        : `I could not find an app called "${name}" on this phone. Ask me to list your apps and I will show what is installed.`,
    );
  }
}

/** Run a matched command. Returns the confirmation line to show/speak. */
export async function executeDeviceCommand(command: DeviceCommand): Promise<string> {
  if (!hasDeviceControl()) {
    return 'Device controls need the Android app — they don\'t work in the browser version.';
  }
  switch (command.kind) {
    case 'utility': {
      const { request } = command;
      const { action } = request;
      if (action === 'home' || action === 'notifications' || action === 'recents' || action === 'quickSettings') {
        const { actOnScreen } = await import('./automation');
        await actOnScreen({ action });
      } else {
        const result = await Native.utility(request);
        if (result.message) return result.message;
      }
      if (action === 'calendar') return 'Calendar draft opened. Check the date and time before saving.';
      if (action === 'email') return 'Email draft opened. Review it in your email app.';
      return describeUtility(request) + ' — requested.';
    }
    case 'openApp': {
      const label = await openAppWithFallback(command.name);
      return `Opening ${label}.`;
    }
    case 'openRandomApp': {
      const { label } = await Native.openRandomApp();
      return `Random pick: opening ${label}.`;
    }
    case 'setDefaultMusicApp': {
      const { label } = await Native.resolveApp({ name: command.name });
      setDefaultMusicApp(label);
      return `Got it — ${label} is your default music app now.`;
    }
    case 'playMusic': {
      const def = getDefaultMusicApp();
      if (def) {
        const label = await openAppWithFallback(def);
        await new Promise((r) => setTimeout(r, 1200));
        await Native.media({ action: 'play' });
        return `Opening ${label} and playing.`;
      }
      try {
        await Native.media({ action: 'play' });
        return 'Playing.';
      } catch {
        // Nothing to resume and no default set: find a music app that IS
        // installed and start it, instead of dead-ending. Preference order
        // only breaks ties among installed apps; it never invents one.
        const apps = await listInstalledApps();
        const known = ['metrolist', 'spotify', 'youtube music', 'apple music', 'tidal', 'deezer', 'soundcloud', 'poweramp', 'musicolet', 'vlc'];
        const found = known
          .map((k) => apps.find((a) => a.label.toLowerCase() === k || a.label.toLowerCase().includes(k)))
          .find(Boolean);
        if (!found)
          return 'No default music app is set and I could not find a music app installed. Tell me which app to use for music and I will remember it.';
        const { label } = await Native.openApp({ name: found.label });
        await new Promise((r) => setTimeout(r, 1200));
        await Native.media({ action: 'play' }).catch(() => {});
        return `Opening ${label} and playing. Say "my default music app is ${label}" and I will always use it.`;
      }
    }
    case 'search': {
      const url = `https://www.google.com/search?q=${encodeURIComponent(command.query)}`;
      await Native.openUrl({ url });
      return `Searching for "${command.query}" in your browser.`;
    }
    case 'openBrowser': {
      await Native.openUrl({ url: 'https://www.google.com' });
      return 'Opening your browser.';
    }
    case 'listApps': {
      const apps = await listInstalledApps();
      if (!apps.length) return 'No launchable apps found.';
      // Cap the list fed back to the model (a phone can have 300+ apps);
      // alphabetical so a pick-any / find-one task still works.
      const labels = apps.map((a) => a.label).sort((a, b) => a.localeCompare(b));
      const shown = labels.slice(0, 160);
      return `Installed apps (${apps.length}): ${shown.join(', ')}${labels.length > shown.length ? `, …and ${labels.length - shown.length} more` : ''}`;
    }
    case 'screen': {
      // Dynamic import: automation.ts imports this file, so a static
      // import back would be a cycle.
      const { executeScreenTool } = await import('./automation');
      return executeScreenTool(command);
    }
    case 'notifications': {
      const { executeNotificationsTool } = await import('./automation');
      return executeNotificationsTool();
    }
    case 'replyNotification': {
      const { replyToNotification } = await import('./automation');
      await replyToNotification(command.key, command.body, true);
      return 'Reply sent.';
    }
    case 'openAppAndPlay': {
      const label = await openAppWithFallback(command.name);
      // Give the app a moment to start its media session, then press play.
      await new Promise((r) => setTimeout(r, 1200));
      await Native.media({ action: 'play' });
      return `Opening ${label} and playing.`;
    }
    case 'media': {
      const { volumePercent } = await Native.media({
        action: command.action,
        percent: command.percent,
      });
      switch (command.action) {
        case 'play': return 'Playing.';
        case 'pause': return 'Paused.';
        case 'stop': return 'Stopped.';
        case 'next': return 'Next track.';
        case 'previous': return 'Previous track.';
        case 'restart': return 'Restarting the song.';
        case 'rewind': return 'Rewinding.';
        case 'fastForward': return 'Fast-forwarding.';
        case 'mute': return 'Muted.';
        case 'unmute': return `Unmuted — volume ${volumePercent}%.`;
        case 'setVolume': return `Volume set to ${volumePercent}%.`;
        default: return `Volume ${volumePercent}%.`;
      }
    }
    case 'flashlight': {
      const { on } = await Native.flashlight({ mode: command.mode });
      return on ? 'Flashlight on.' : 'Flashlight off.';
    }
    case 'timer': {
      await Native.setTimer({ seconds: command.seconds, label: command.label });
      return `Timer set for ${formatDuration(command.seconds)} — check the clock app to confirm it.`;
    }
    case 'alarm': {
      await Native.setAlarm({ hour: command.hour, minute: command.minute, label: command.label });
      return `Alarm set for ${formatTime(command.hour, command.minute)} — check the clock app to confirm it.`;
    }
    case 'settings': {
      await Native.openSettings({ panel: command.panel });
      return command.panel === 'main'
        ? 'Opening Settings.'
        : `Opening ${command.panel} settings.`;
    }
    case 'call': {
      const { dialed } = await Native.callNumber({ target: command.target });
      return dialed
        ? `Dialer open for ${command.target} — tap call when ready.`
        : `Dialer open — I couldn't turn "${command.target}" into a number, so pick the contact there.`;
    }
    case 'text': {
      await Native.textNumber({ target: command.target, body: command.body });
      return `Message to ${command.target} ready in your messaging app — tap send when ready.`;
    }
  }
}

/** Example commands shown in Settings. */
export const DEVICE_COMMAND_EXAMPLES: string[] = [
  'Battery level',
  'Open camera',
  'Directions to Central Park',
  'Create a calendar event called Team lunch',
  'Draft an email to alex@example.com',
  'Go home / Show recent apps / Open quick settings / Show notifications (Accessibility)',
  'Open Spotify',
  'Open a random app',
  'Play music (uses your default music app)',
  'Search for Jarvis',
  'Play music on Metrolist',
  'Pause music / Next song / Restart this song',
  'Volume up / Volume to 40%',
  'Flashlight on',
  'Set a timer for 5 minutes',
  'Set an alarm for 7:30 AM',
  'Open Wi-Fi settings',
  'Call 555-1234 (asks first)',
  'Text 555-1234 saying on my way (asks first)',
];


/* ---------------- Model tool-calling + learned skills ----------------
 * The model can act on the phone by emitting markers like
 * [[TOOL:media action=previous]] in its reply. The app strips the
 * markers, executes them, and shows the result. When a phrasing the
 * instant parser missed gets solved this way, the phrasing -> tool
 * mapping is saved as a learned skill, so next time it runs instantly
 * with no model call. Call/text tools still need on-screen confirmation
 * and are never learned.
 */

export function deviceToolPrompt(): string {
  const def = getDefaultMusicApp();
  return `Phone tools: you can control the phone yourself by putting a tool marker anywhere in your reply. The app executes it and shows the user the result. Available tools:
[[TOOL:open_app name=Spotify]]
[[TOOL:open_app_and_play name=Metrolist]]
[[TOOL:open_random_app]]
[[TOOL:play_music]] (opens the user's default music app and plays)
[[TOOL:search query=jarvis]] (opens the default browser with search results — you CAN browse/search this way, never claim you can't)
[[TOOL:open_browser]]
[[TOOL:list_apps]] (returns installed app names — use it to figure requests out yourself: e.g. for a random app, list apps, pick one yourself, then open_app it; for "what music apps do I have", list and answer)
[[TOOL:media action=play]] (actions: play, pause, stop, next, previous, restart, rewind, fastForward, mute, unmute, volumeUp, volumeDown)
[[TOOL:volume percent=40]]
[[TOOL:flashlight mode=on]] (on, off, toggle)
[[TOOL:timer seconds=300]]
[[TOOL:alarm hour=7 minute=30]]
[[TOOL:settings panel=wifi]] (wifi, bluetooth, display, sound, battery, apps, accessibility, notifications, location, date, main)
[[TOOL:call target=555-1234]] and [[TOOL:text target=555-1234 body=on my way]] (these ask the user to confirm first)
[[TOOL:screen action=snapshot]] (read what is on the phone screen now: numbered elements you can act on)
[[TOOL:screen action=click index=12 snapshotId=3]] (index + snapshotId from the LATEST screen snapshot; also longClick, focus, scroll direction=down, back, home, recents, notifications)
[[TOOL:screen action=type index=5 snapshotId=3 text=hello there]] (type into an editable element; never into a password field — that is blocked)
[[TOOL:notifications]] (read current notifications, including what music is playing)
[[TOOL:reply_notification key=KEY_FROM_NOTIFICATIONS body=on my way]] (asks the user to confirm first)
[[TOOL:utility request=open camera]] (utility requests: open camera, battery level, go home, open recents, open quick settings, directions to <place>, create a calendar event called <title>, draft an email to <address>)
Screen recipes: to tap/type in an app, FIRST open_app it, then screen snapshot, then click/type an index from that snapshot, then snapshot again to see the result — repeat until done. If accessibility is off, the snapshot result tells you exactly what to ask the user to enable; relay that instead of refusing. For questions needing current web info use the browse tools (visible in-app browser); use [[TOOL:search]] only when the user wants results opened in their own browser app.
Rules: use the exact [[TOOL:…]] marker form only — never <tool_call> wrappers, JSON, or a name prefix. When the user asks for a phone action, emit the matching tool marker instead of explaining or refusing — never claim you cannot control apps, music, or the browser. Never assume Spotify or any music app — use play_music or the user's stated default. Keep your visible reply to one short sentence; the app adds the result. You can use tools over multiple steps: after a tool runs, you get its result back and can call another tool or give your final answer. Figure requests out yourself instead of asking the user or refusing — if you need information (like which apps exist), get it with a tool. Only emit tools needed for the request. Note: restart/replay sends the previous-track key (most players restart the song); exact in-song seeking is not available yet.${def ? ` The user's default music app is ${def} — use it for music requests, never Spotify unless they ask.` : ' No default music app is set yet; if they name one, remember it.'}`;
}
export const DEVICE_TOOL_PROMPT = deviceToolPrompt();

// Tolerates what small/local models actually emit instead of the canonical
// [[TOOL:…]] marker: single brackets, bare TOOL:…, wrapper tokens
// (<|tool_call:start|>, <tool_call>, call:tool_call:start|>, …), a stray
// "name" prefix before the marker, name=<tool> forms, and JSON tool calls
// ({"tool":"phone","action":"openApp","name":"Facebook"} and friends).
// One shared scanner lives here; browserAgent.ts and phone/agentLoop.ts
// reuse it so every surface recognises, executes, and strips the same
// variants. Canonical form stays [[TOOL:…]] in the prompts.

export interface ToolMarkupCall {
  /** Normalised tool name, e.g. open_app, phone, browse. '' = markup with no usable name (strip only). */
  name: string;
  args: Record<string, string>;
  raw: string;
  start: number;
  end: number;
}

const KNOWN_TOOL_NAMES = new Set([
  'utility', 'open', 'launch_app', 'play', 'pause', 'next', 'previous',
  'restart', 'screenshot', 'read_screen', 'open_app', 'open_random_app',
  'play_music', 'search', 'list_apps', 'open_browser', 'open_app_and_play',
  'media', 'volume', 'flashlight', 'timer', 'alarm', 'settings', 'screen',
  'notifications', 'list_notifications', 'reply_notification', 'call',
  'text', 'phone', 'browse', 'routines', 'routine', 'tap', 'scroll',
]);

const ARG_KEY_ALIASES: Record<string, string> = {
  name: 'name', app: 'name', query: 'query', action: 'action',
  percent: 'percent', mode: 'mode', seconds: 'seconds', label: 'label',
  hour: 'hour', minute: 'minute', panel: 'panel', target: 'target',
  body: 'body', index: 'index', snapshotid: 'snapshotId', text: 'text',
  direction: 'direction', key: 'key', url: 'url', submit: 'submit',
  request: 'request', recipient: 'recipient', channel: 'channel',
  draftid: 'draftId', ms: 'ms', id: 'id',
};
const ARG_KEY_RE = new RegExp(
  `\\s+(?:${Object.keys(ARG_KEY_ALIASES).join('|')})\\s*[:=]`,
  'i',
);
// Values that are always one token; everything else may contain spaces and
// runs until the next known key or the end of the marker.
const SINGLE_TOKEN_KEYS = new Set([
  'action', 'percent', 'mode', 'seconds', 'hour', 'minute', 'panel',
  'index', 'snapshotId', 'direction', 'key', 'url', 'submit', 'ms', 'id',
  'channel',
]);
const FREE_TEXT_KEYS = new Set([
  'name', 'query', 'target', 'body', 'text', 'recipient', 'label', 'request',
]);

export function normalizeToolName(raw: string): string {
  return raw
    .trim()
    .replace(/^TOOL\s*:\s*/i, '')
    .replace(/^(?:functions?)[._]/i, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
}

const canonicalArgKey = (raw: string): string | null =>
  ARG_KEY_ALIASES[raw.toLowerCase().replace(/[_-]/g, '')] ?? null;

/** Index just past the matching close bracket, or -1 if unterminated. */
function balancedEnd(text: string, start: number, open: string, close: string): number {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (ch === '\\') i += 1;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === open) depth += 1;
    else if (ch === close) {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

function unquote(value: string): string {
  return value
    .replace(/\\n/g, '\n')
    .replace(/\\"/g, '"')
    .replace(/\\'/g, "'")
    .replace(/\\\\/g, '\\');
}

/**
 * Parse `key=value` / `key: value` pairs. Splits only on KNOWN keys, so a
 * body/query containing "x=y" survives. Returns how much of `raw` was
 * consumed, so bare markers don't swallow trailing prose after a
 * single-token arg ("TOOL:media action=pause All done.").
 */
function parseMarkupArgs(
  raw: string,
  bare: boolean,
): { args: Record<string, string>; consumed: number } {
  const args: Record<string, string> = {};
  let pos = 0;
  let consumed = 0;
  while (pos < raw.length) {
    const sep = raw.slice(pos).match(/^[\s,;]+/);
    if (sep) pos += sep[0].length;
    const keyMatch = raw.slice(pos).match(/^([A-Za-z][A-Za-z0-9_-]*)\s*[:=]\s*/);
    if (!keyMatch) break;
    const key = canonicalArgKey(keyMatch[1]);
    if (!key) break;
    pos += keyMatch[0].length;
    const rest = raw.slice(pos);
    let value: string;
    let valueEnd: number;
    const quote = rest[0] === '"' || rest[0] === "'" ? rest[0] : null;
    if (quote) {
      let i = 1;
      while (i < rest.length && rest[i] !== quote) {
        if (rest[i] === '\\') i += 1;
        i += 1;
      }
      value = unquote(rest.slice(1, i));
      valueEnd = pos + Math.min(i + 1, rest.length);
    } else if (rest[0] === '{' || rest[0] === '[') {
      const end = balancedEnd(rest, 0, rest[0], rest[0] === '{' ? '}' : ']');
      const slice = end === -1 ? rest : rest.slice(0, end);
      value = slice.trim();
      valueEnd = pos + slice.length;
    } else {
      const boundary = rest.search(ARG_KEY_RE);
      const segment = boundary === -1 ? rest : rest.slice(0, boundary);
      if (SINGLE_TOKEN_KEYS.has(key)) {
        const token = segment.match(/^[^\s,;\]]+/)?.[0] ?? '';
        value = token.replace(/[.!?)]+$/, '');
        valueEnd = pos + value.length;
      } else {
        let cut = segment.length;
        if (bare) {
          // "name=Facebook. Opening it now." — the sentence after a bare
          // marker is prose, not part of the value.
          const sentence = segment.search(/[.!?]\s+(?=[A-Z"“(])/);
          if (sentence !== -1) cut = sentence;
        }
        const trimmed = segment.slice(0, cut).replace(/[\s,;.]+$/, '').replace(/\]+$/, '');
        value = trimmed.trim();
        valueEnd = pos + segment.slice(0, cut).replace(/[\s,;.]+$/, '').length;
      }
    }
    args[key] = value;
    pos = valueEnd;
    consumed = valueEnd;
  }
  return { args, consumed };
}

/* ---------------- JSON tool calls ---------------- */

function scalarArgs(obj: Record<string, unknown>): Record<string, string> {
  const args: Record<string, string> = {};
  for (const [rawKey, value] of Object.entries(obj)) {
    const key = canonicalArgKey(rawKey);
    if (!key || value == null) continue;
    args[key] =
      typeof value === 'string' ? value
      : typeof value === 'number' || typeof value === 'boolean' ? String(value)
      : JSON.stringify(value);
  }
  return args;
}

type Span = { start: number; end: number; raw: string };
const makeCall = (name: string, args: Record<string, string>, span: Span): ToolMarkupCall =>
  ({ name, args, ...span });

/**
 * Interpret a parsed JSON value as tool call(s). Explicit tool/name/
 * function fields count anywhere; a bare {"action":"openApp","name":…}
 * only counts when standalone (whole reply / fenced / wrapper-enclosed),
 * so ordinary JSON answers are never executed.
 */
function jsonToCalls(value: unknown, span: Span, standalone: boolean): ToolMarkupCall[] | null {
  if (Array.isArray(value)) {
    const calls = value.flatMap((item) => jsonToCalls(item, span, standalone) ?? []);
    return calls.length ? calls : null;
  }
  if (!value || typeof value !== 'object') return null;
  const obj = value as Record<string, unknown>;
  const list = obj.tool_calls ?? obj.toolCalls;
  if (Array.isArray(list)) {
    const calls = list.flatMap((item) => jsonToCalls(item, span, standalone) ?? []);
    return calls.length ? calls : null;
  }
  const nested = obj.tool_call ?? obj.toolCall ?? obj.function_call ?? obj.functionCall;
  if (nested && typeof nested === 'object') return jsonToCalls(nested, span, standalone);
  // {"phone": {"action": "openApp", "name": "Facebook"}}
  const keys = Object.keys(obj);
  if (keys.length === 1 && KNOWN_TOOL_NAMES.has(normalizeToolName(keys[0])) &&
      obj[keys[0]] && typeof obj[keys[0]] === 'object') {
    const inner = obj[keys[0]] as Record<string, unknown>;
    return [makeCall(normalizeToolName(keys[0]), scalarArgs(inner), span)];
  }
  const explicit =
    (typeof obj.tool === 'string' && obj.tool) ||
    (typeof obj.tool_name === 'string' && obj.tool_name) ||
    (typeof obj.toolName === 'string' && obj.toolName) ||
    (typeof obj.function === 'string' && obj.function) ||
    (typeof nested === 'string' && nested) ||
    null;
  const nameIsTool =
    typeof obj.name === 'string' && KNOWN_TOOL_NAMES.has(normalizeToolName(obj.name));
  const toolRaw = explicit || (nameIsTool ? (obj.name as string) : null);
  let argObj: Record<string, unknown> = {};
  const rawArgs = obj.arguments ?? obj.args ?? obj.parameters ?? obj.params ?? obj.input;
  if (typeof rawArgs === 'string') {
    try { argObj = JSON.parse(rawArgs) as Record<string, unknown>; } catch { argObj = {}; }
  } else if (rawArgs && typeof rawArgs === 'object') {
    argObj = rawArgs as Record<string, unknown>;
  }
  const args = { ...scalarArgs(obj), ...scalarArgs(argObj) };
  if (nameIsTool && explicit == null) delete args.name;
  if (toolRaw) return [makeCall(normalizeToolName(toolRaw), args, span)];
  if (standalone && typeof obj.action === 'string') {
    const action = obj.action.replace(/[_-]/g, '').toLowerCase();
    if (action === 'openapp' && typeof obj.name === 'string')
      return [makeCall('phone', args, span)];
    if ((action === 'draft' || action === 'senddraft') && (obj.recipient || obj.draftId || obj.draft_id))
      return [makeCall('phone', args, span)];
    if ((action === 'search' && obj.query) || (action === 'navigate' && obj.url))
      return [makeCall('browse', args, span)];
  }
  return null;
}

/** Salvage a truncated JSON tool call (stream cut off / model stopped). */
function salvageJsonCall(fragment: string, span: Span): ToolMarkupCall | null {
  if (!/"(?:tool|tool_call|tool_calls|function|tool_name|name)"\s*:/.test(fragment))
    return null;
  let tool = '';
  const args: Record<string, string> = {};
  const pairRe = /"([A-Za-z][A-Za-z0-9_-]*)"\s*:\s*(?:"((?:[^"\\]|\\.)*)"|(-?\d+(?:\.\d+)?|true|false))/g;
  let m: RegExpExecArray | null;
  while ((m = pairRe.exec(fragment)) !== null) {
    const [, rawKey, strValue, scalar] = m;
    const value = strValue !== undefined ? unquote(strValue) : scalar;
    const lower = rawKey.toLowerCase();
    if (['tool', 'function', 'tool_name', 'toolname'].includes(lower)) {
      if (!tool) tool = normalizeToolName(value);
      continue;
    }
    if (lower === 'name' && !tool && KNOWN_TOOL_NAMES.has(normalizeToolName(value))) {
      tool = normalizeToolName(value);
      continue;
    }
    const key = canonicalArgKey(rawKey);
    if (key) args[key] = value;
  }
  // Markup either way: strip it even when nothing is executable.
  return makeCall(KNOWN_TOOL_NAMES.has(tool) ? tool : '', args, span);
}

/* ---------------- Wrapper tokens ---------------- */

// <|tool_call:start|>, <|anything|>, <tool_call>, </tool_call>,
// <tool_call|>, call:tool_call:start|>, tool_call:end|> …
const WRAPPER_SRC =
  '<\\|[^<>\\n]*?\\|>|<\\/?\\|?tool_?call\\b[^<>\\n]*?>|call\\s*:\\s*tool_?call(?::(?:start|end))?\\s*(?:\\|>)?|tool_?call(?::(?:start|end))\\s*(?:\\|>)?';
const WRAPPER_AT = new RegExp(`^(?:${WRAPPER_SRC})`, 'i');
const WRAPPER_GLOBAL = new RegExp(`(?:${WRAPPER_SRC})`, 'gi');

const stripStandaloneWrappers = (text: string): string =>
  text.replace(WRAPPER_GLOBAL, '');

/** Consume trailing closers ( ]], </tool_call>, <|tool_call:end|>, … ). */
function consumeClosers(text: string, pos: number): number {
  let p = pos;
  for (;;) {
    const m = text.slice(p).match(new RegExp(`^\\s*(?:\\]\\]|${WRAPPER_SRC})`, 'i'));
    if (!m) return p;
    p += m[0].length;
  }
}

/* ---------------- Marker parsing ---------------- */

interface ParsedMarker { name: string; args: Record<string, string>; end: number }

const POSITIONAL_NAME_TOOLS = new Set(['open_app', 'open_app_and_play', 'open', 'launch_app', 'play']);
const PHONE_ACTIONS = new Set([
  'click', 'longclick', 'type', 'cleartext', 'scroll', 'back', 'home',
  'openapp', 'wait', 'snapshot', 'draft', 'senddraft', 'askuser', 'manual', 'done',
]);
const BROWSE_ACTIONS = new Set([
  'open', 'navigate', 'goto', 'visit', 'search', 'click', 'type', 'scroll',
  'back', 'forward', 'reload', 'snapshot', 'read', 'close', 'wait', 'done',
]);

function positionalArgs(name: string, rest: string): Record<string, string> | null {
  const trimmed = rest.trim().replace(/[.!?]+$/, '');
  if (!trimmed) return null;
  if (POSITIONAL_NAME_TOOLS.has(name)) return { name: trimmed };
  if (name === 'search') return { query: trimmed };
  if (name === 'media') return { action: trimmed.split(/\s+/)[0] };
  if (name === 'flashlight') return { mode: trimmed.split(/\s+/)[0].toLowerCase() };
  if (name === 'settings') return { panel: trimmed.split(/\s+/)[0].toLowerCase() };
  if (name === 'phone' || name === 'browse') {
    const [first, ...tail] = trimmed.split(/\s+/);
    const actionKey = first.replace(/[_-]/g, '').toLowerCase();
    const known = name === 'phone' ? PHONE_ACTIONS : BROWSE_ACTIONS;
    if (!known.has(actionKey)) return null;
    const args: Record<string, string> = { action: first };
    const remainder = tail.join(' ');
    if (remainder) {
      if (actionKey === 'openapp') args.name = remainder;
      else if (actionKey === 'search') args.query = remainder;
      else if (actionKey === 'navigate' || actionKey === 'goto' || actionKey === 'visit') args.url = remainder;
      else args.text = remainder;
    }
    return args;
  }
  return null;
}

/**
 * End offset for a bare marker's args region: a trailing fragment that
 * could still grow into the next arg ("action=openApp n") is markup too,
 * while real prose after a single-token arg ("action=pause All done.")
 * is left alone.
 */
function bareArgsEnd(region: string, consumed: number): number {
  const tail = region.slice(consumed);
  return /^\s*(?:[A-Za-z][A-Za-z0-9_-]*\s*[:=]?\s*)?$/.test(tail)
    ? region.length
    : consumed;
}

/** Parse a TOOL: marker (bracketed or bare) starting at `pos`. */
function parseToolMarkerAt(text: string, pos: number): ParsedMarker | null {
  const head = text.slice(pos).match(/^(\[\[?)?\s*TOOL\s*:\s*/i);
  if (!head) return null;
  const bracketed = Boolean(head[1]);
  let p = pos + head[0].length;
  const firstWord = text.slice(p).match(/^[A-Za-z][A-Za-z0-9_-]*/)?.[0];
  if (!firstWord) return { name: '', args: {}, end: consumeClosers(text, p) };
  // Multi-word tool names: "open app", "open app and play", "list apps"…
  let name = normalizeToolName(firstWord);
  let nameEnd = p + firstWord.length;
  for (let words = 1; words < 4; words += 1) {
    const next = text.slice(nameEnd).match(/^[ -]([A-Za-z][A-Za-z0-9_-]*)/);
    if (!next) break;
    const candidate = `${name}_${normalizeToolName(next[1])}`;
    if (!KNOWN_TOOL_NAMES.has(candidate)) break;
    name = candidate;
    nameEnd += next[0].length;
  }
  p = nameEnd;
  const afterName = text.slice(p).match(/^\s*/)?.[0].length ?? 0;
  const argsStart = p + afterName;

  // TOOL:phone {"action":"openApp","name":"Facebook"}
  if (text[argsStart] === '{') {
    const end = balancedEnd(text, argsStart, '{', '}');
    const jsonEnd = end === -1 ? text.length : end;
    const span: Span = { start: pos, end: jsonEnd, raw: text.slice(pos, jsonEnd) };
    let args: Record<string, string> = {};
    try {
      const parsed = JSON.parse(text.slice(argsStart, jsonEnd)) as Record<string, unknown>;
      const nested = jsonToCalls(parsed, span, true);
      args = nested?.[0]?.args ?? scalarArgs(parsed);
    } catch {
      args = salvageJsonCall(text.slice(argsStart, jsonEnd), span)?.args ?? {};
    }
    return { name, args, end: consumeClosers(text, jsonEnd) };
  }
  // TOOL:phone(action=openApp, name=Facebook)
  if (text[argsStart] === '(') {
    const end = balancedEnd(text, argsStart, '(', ')');
    const innerEnd = end === -1 ? text.length : end - 1;
    const { args } = parseMarkupArgs(text.slice(argsStart + 1, innerEnd), false);
    return { name, args, end: consumeClosers(text, end === -1 ? text.length : end) };
  }
  if (bracketed) {
    const close = text.slice(p).search(/\]\]|\]/);
    const regionEnd = close === -1 ? text.length : p + close;
    const closeLen = close === -1 ? 0 : (text.startsWith(']]', regionEnd) ? 2 : 1);
    const { args } = parseMarkupArgs(text.slice(p, regionEnd), false);
    const finalArgs = Object.keys(args).length
      ? args
      : positionalArgs(name, text.slice(argsStart, regionEnd)) ?? args;
    return { name, args: finalArgs, end: consumeClosers(text, regionEnd + closeLen) };
  }
  // Bare: args run to end of line / next wrapper / next marker.
  const tail = text.slice(p);
  const terminator = tail.search(
    new RegExp(`\\n|\\[\\[?TOOL\\s*:|\\]\\]|${WRAPPER_SRC}`, 'i'),
  );
  const region = terminator === -1 ? tail : tail.slice(0, terminator);
  const { args, consumed } = parseMarkupArgs(region, true);
  if (consumed > 0) return { name, args, end: consumeClosers(text, p + bareArgsEnd(region, consumed)) };
  const positional = positionalArgs(name, region);
  if (positional) {
    const restEnd = p + region.replace(/[\s.!?]+$/, '').length;
    return { name, args: positional, end: consumeClosers(text, restEnd) };
  }
  // Unparseable tail after a tool that takes args is still markup (e.g. a
  // half-streamed arg key, "TOOL:phone a") — strip it, never display it.
  // No-arg tools leave following prose alone.
  const noArgTools = new Set([
    'list_apps', 'open_random_app', 'play_music', 'open_browser',
    'notifications', 'list_notifications', 'pause', 'next', 'previous',
    'restart', 'screenshot', 'read_screen', 'routines',
  ]);
  return {
    name, args: {},
    end: consumeClosers(text, noArgTools.has(name) ? nameEnd : p + region.length),
  };
}

/** Parse `name=<tool> args…` / `<tool> args…` content after a wrapper. */
function parseBareToolContent(text: string, pos: number): ParsedMarker | null {
  const named = text.slice(pos).match(/^name\s*[:=]\s*"?([A-Za-z][A-Za-z0-9_-]*)"?\s*,?\s*/i);
  let name: string;
  let p: number;
  if (named && KNOWN_TOOL_NAMES.has(normalizeToolName(named[1]))) {
    name = normalizeToolName(named[1]);
    p = pos + named[0].length;
  } else {
    const word = text.slice(pos).match(/^[A-Za-z][A-Za-z0-9_-]*/)?.[0];
    if (!word || !KNOWN_TOOL_NAMES.has(normalizeToolName(word))) return null;
    name = normalizeToolName(word);
    p = pos + word.length;
    // Require args / JSON / parens / terminator right after, so a wrapper
    // followed by prose starting with e.g. "search" is not a call.
    if (!/^\s*(?:[A-Za-z][A-Za-z0-9_-]*\s*[:=]|[{(\n]|$)/.test(text.slice(p)) &&
        !WRAPPER_AT.test(text.slice(p).trimStart())) return null;
  }
  const argsStart = p + (text.slice(p).match(/^\s*/)?.[0].length ?? 0);
  if (text[argsStart] === '{') {
    const end = balancedEnd(text, argsStart, '{', '}');
    const jsonEnd = end === -1 ? text.length : end;
    const span: Span = { start: pos, end: jsonEnd, raw: text.slice(pos, jsonEnd) };
    let args: Record<string, string> = {};
    try {
      const parsed = JSON.parse(text.slice(argsStart, jsonEnd)) as Record<string, unknown>;
      args = jsonToCalls(parsed, span, true)?.[0]?.args ?? scalarArgs(parsed);
    } catch {
      args = salvageJsonCall(text.slice(argsStart, jsonEnd), span)?.args ?? {};
    }
    return { name, args, end: consumeClosers(text, jsonEnd) };
  }
  if (text[argsStart] === '(') {
    const end = balancedEnd(text, argsStart, '(', ')');
    const innerEnd = end === -1 ? text.length : end - 1;
    const { args } = parseMarkupArgs(text.slice(argsStart + 1, innerEnd), false);
    return { name, args, end: consumeClosers(text, end === -1 ? text.length : end) };
  }
  const tail = text.slice(p);
  const terminator = tail.search(new RegExp(`\\n|\\]\\]|${WRAPPER_SRC}`, 'i'));
  const region = terminator === -1 ? tail : tail.slice(0, terminator);
  const { args, consumed } = parseMarkupArgs(region, true);
  if (consumed > 0) return { name, args, end: consumeClosers(text, p + bareArgsEnd(region, consumed)) };
  const positional = positionalArgs(name, region);
  if (positional)
    return { name, args: positional, end: consumeClosers(text, p + region.replace(/[\s.!?]+$/, '').length) };
  // Wrapper-enclosed content is markup even when its args don't parse yet.
  return { name, args: {}, end: consumeClosers(text, p + region.length) };
}

/**
 * Parse a wrapper-led call: one or more wrapper tokens, an optional stray
 * "name" prefix, then a TOOL: marker / JSON / name=<tool> / bare tool.
 * Covers both reported leaks:
 *   <|tool_call:start|>name TOOL:phone action=openApp name=Facebook
 *   <|tool_call>call:tool_call:start|>name TOOL:phone …<tool_call|>
 */
function parseWrapperLedAt(text: string, pos: number): ToolMarkupCall[] | null {
  let p = pos;
  let sawWrapper = false;
  for (;;) {
    const wrapper = text.slice(p).match(WRAPPER_AT);
    if (wrapper) {
      sawWrapper = true;
      p += wrapper[0].length;
      p += text.slice(p).match(/^\s*/)?.[0].length ?? 0;
      continue;
    }
    const namePrefix = text.slice(p).match(/^name\s*[:=]?\s*(?=(?:\[\[?)?TOOL\s*:)/i);
    if (namePrefix && sawWrapper) {
      p += namePrefix[0].length;
      continue;
    }
    break;
  }
  if (!sawWrapper) return null;
  const spanFrom = (end: number): Span => ({ start: pos, end, raw: text.slice(pos, end) });
  const marker = parseToolMarkerAt(text, p);
  if (marker) return [makeCall(marker.name, marker.args, spanFrom(marker.end))];
  if (text[p] === '{') {
    const end = balancedEnd(text, p, '{', '}');
    const jsonEnd = end === -1 ? text.length : end;
    const span = spanFrom(consumeClosers(text, jsonEnd));
    if (end !== -1) {
      try {
        const calls = jsonToCalls(JSON.parse(text.slice(p, jsonEnd)), span, true);
        if (calls) return calls;
      } catch { /* fall through to salvage */ }
    }
    const salvaged = salvageJsonCall(text.slice(p, jsonEnd), span);
    // Wrapper-enclosed JSON is markup even when it doesn't parse as a call.
    return [salvaged ?? makeCall('', {}, span)];
  }
  if (text[p] === '(') {
    // call:tool_call(name=phone, action=openApp, name=Facebook)
    const end = balancedEnd(text, p, '(', ')');
    const innerEnd = end === -1 ? text.length : end - 1;
    const inner = text.slice(p + 1, innerEnd);
    const toolMatch = inner.match(/(?:^|,)\s*(?:tool|name)\s*[:=]\s*"?([A-Za-z][A-Za-z0-9_-]*)"?/i);
    if (toolMatch && KNOWN_TOOL_NAMES.has(normalizeToolName(toolMatch[1]))) {
      const rest = inner.replace(toolMatch[0], ',');
      const { args } = parseMarkupArgs(rest, false);
      const callEnd = consumeClosers(text, end === -1 ? text.length : end);
      return [makeCall(normalizeToolName(toolMatch[1]), args, spanFrom(callEnd))];
    }
    // Still arriving / unknown tool: markup, strip it.
    return [makeCall('', {}, spanFrom(consumeClosers(text, end === -1 ? text.length : end)))];
  }
  const bare = parseBareToolContent(text, p);
  if (bare) return [makeCall(bare.name, bare.args, spanFrom(bare.end))];
  return null;
}

/** Scan model text for every tool-markup variant. */
export function scanToolMarkup(text: string): ToolMarkupCall[] {
  const calls: ToolMarkupCall[] = [];
  let i = 0;
  while (i < text.length) {
    // Fenced block: a tool call only if the fence says so or the whole
    // content is one; other code blocks are never scanned inside.
    if (text.startsWith('```', i)) {
      const fenceEnd = text.indexOf('```', i + 3);
      const blockEnd = fenceEnd === -1 ? text.length : fenceEnd + 3;
      const inner = text.slice(i + 3, fenceEnd === -1 ? text.length : fenceEnd);
      const lang = inner.match(/^[A-Za-z_]*\n?/)?.[0] ?? '';
      const body = inner.slice(lang.length).trim();
      const span: Span = { start: i, end: blockEnd, raw: text.slice(i, blockEnd) };
      let fenced: ToolMarkupCall[] | null = null;
      if (/^(json|tool|tool_call)\s*\n?$/i.test(lang) || body.startsWith('{')) {
        try { fenced = jsonToCalls(JSON.parse(body), span, true); } catch { fenced = null; }
        if (!fenced && body.startsWith('{')) {
          const salvaged = salvageJsonCall(body, span);
          if (salvaged) fenced = [salvaged];
        }
      }
      if (!fenced) {
        const marker = parseToolMarkerAt(body, 0);
        if (marker && marker.end >= body.length - 2)
          fenced = [makeCall(marker.name, marker.args, span)];
      }
      if (fenced) calls.push(...fenced);
      i = blockEnd;
      continue;
    }
    const boundary = i === 0 || !/[A-Za-z0-9_]/.test(text[i - 1]);
    if (boundary && (text[i] === '<' || /^(?:call\s*:\s*)?tool_?call(?::|\s*\()/i.test(text.slice(i)))) {
      const wrapped = parseWrapperLedAt(text, i);
      if (wrapped) {
        calls.push(...wrapped);
        i = Math.max(...wrapped.map((c) => c.end));
        continue;
      }
      const wrapper = text.slice(i).match(WRAPPER_AT);
      if (wrapper) { i += wrapper[0].length; continue; } // standalone wrapper token
    }
    if (boundary) {
      // Stray "name" prefix: "name TOOL:phone …"
      const namePrefix = text.slice(i).match(/^name\s*[:=]?\s*(?=(?:\[\[?)?TOOL\s*:)/i);
      if (namePrefix) {
        const marker = parseToolMarkerAt(text, i + namePrefix[0].length);
        if (marker) {
          calls.push(makeCall(marker.name, marker.args,
            { start: i, end: marker.end, raw: text.slice(i, marker.end) }));
          i = marker.end;
          continue;
        }
      }
      // Line-start name=<tool> form.
      if ((i === 0 || text[i - 1] === '\n') && /^name\s*[:=]/i.test(text.slice(i))) {
        const bare = parseBareToolContent(text, i);
        if (bare) {
          calls.push(makeCall(bare.name, bare.args,
            { start: i, end: bare.end, raw: text.slice(i, bare.end) }));
          i = bare.end;
          continue;
        }
      }
      const marker = parseToolMarkerAt(text, i);
      if (marker) {
        calls.push(makeCall(marker.name, marker.args,
          { start: i, end: marker.end, raw: text.slice(i, marker.end) }));
        i = marker.end;
        continue;
      }
    }
    if (text[i] === '{') {
      const end = balancedEnd(text, i, '{', '}');
      if (end !== -1) {
        const span: Span = { start: i, end, raw: text.slice(i, end) };
        const standalone =
          text.slice(0, i).trim() === '' && text.slice(end).trim() === '';
        let parsed: ToolMarkupCall[] | null = null;
        try { parsed = jsonToCalls(JSON.parse(text.slice(i, end)), span, standalone); }
        catch { parsed = null; }
        if (parsed) calls.push(...parsed);
        i = end; // never scan inside a JSON object, tool or not
        continue;
      }
      // Unterminated JSON: salvage/strip only if it claims to be a tool call.
      const span: Span = { start: i, end: text.length, raw: text.slice(i) };
      const salvaged = salvageJsonCall(text.slice(i), span);
      if (salvaged) {
        calls.push(salvaged);
        i = text.length;
        continue;
      }
    }
    i += 1;
  }
  return calls;
}

function canonicalMarker(call: ToolMarkupCall): string {
  if (!call.name) return '';
  const entries = Object.entries(call.args).sort(
    ([a], [b]) => Number(FREE_TEXT_KEYS.has(a)) - Number(FREE_TEXT_KEYS.has(b)),
  );
  const rendered = entries
    .map(([key, value]) =>
      `${key}=${/[\s\]"']/.test(value) ? JSON.stringify(value) : value}`)
    .join(' ');
  return `[[TOOL:${call.name}${rendered ? ` ${rendered}` : ''}]]`;
}

/**
 * Remove tool markup from text. Calls `shouldRemove` rejects are kept —
 * rewritten in canonical [[TOOL:…]] form — so a later parser in the chain
 * (device -> browse -> phone) still executes them instead of the first
 * parser swallowing them. Standalone wrapper tokens always go.
 */
export function removeToolMarkup(
  text: string,
  shouldRemove: (call: ToolMarkupCall) => boolean = () => true,
): string {
  const calls = scanToolMarkup(text);
  if (!calls.length) return stripStandaloneWrappers(text);
  const groups = new Map<string, ToolMarkupCall[]>();
  for (const call of calls) {
    const key = `${call.start}:${call.end}`;
    groups.set(key, [...(groups.get(key) ?? []), call]);
  }
  const spans = [...groups.values()].sort((a, b) => a[0].start - b[0].start);
  let out = '';
  let cursor = 0;
  for (const group of spans) {
    const { start, end } = group[0];
    if (start < cursor) continue;
    out += stripStandaloneWrappers(text.slice(cursor, start));
    const kept = group.filter((call) => !shouldRemove(call) && call.name);
    if (kept.length) out += kept.map(canonicalMarker).join(' ');
    cursor = end;
  }
  out += stripStandaloneWrappers(text.slice(cursor));
  return out;
}

/**
 * Cut a trailing fragment that could still grow into tool markup, so
 * streaming partials never display: "<|tool_ca", "[[TO", "call:tool_ca",
 * a wrapper followed by a partial "name"/"TOOL", a half-typed JSON key…
 */
function cutPartialMarkupSuffix(text: string): string {
  // Incomplete wrapper / angle token at the end.
  const incomplete = text.match(/<\|[^<>\n]*$|<\/?\|?tool_?call[^<>\n]*$|<$/i);
  if (incomplete?.index !== undefined) return text.slice(0, incomplete.index);
  // Complete wrapper + partial name/TOOL prefix after it.
  const wrappers = [...text.matchAll(new RegExp(WRAPPER_SRC, 'gi'))];
  const last = wrappers[wrappers.length - 1];
  if (last?.index !== undefined) {
    const tail = text.slice(last.index + last[0].length).trim();
    const partialIntroducer = [
      'call:tool_call:start|>', 'call:tool_call:end|>', 'name', 'tool',
      ...KNOWN_TOOL_NAMES,
    ].some((target) => tail.length < target.length &&
      target.startsWith(tail.toLowerCase()));
    if (tail !== '' && (partialIntroducer ||
        /^(?:too|tool:?)$/i.test(tail) ||
        /^name\s*[:=]?\s*(?:T|TO|TOO|TOOL|TOOL:)?$/i.test(tail)))
      return text.slice(0, last.index);
  }
  // Partial call:tool_call… / tool_call:start… introducer.
  for (const target of ['call:tool_call:start|>', 'call:tool_call:end|>',
    'call:tool_call', 'tool_call:start|>', 'tool_call:end|>']) {
    for (let len = Math.min(target.length - 1, text.length); len >= 5; len -= 1) {
      const suffix = text.slice(-len);
      if (target.startsWith(suffix.toLowerCase()) &&
          (text.length === len || !/[A-Za-z0-9_]/.test(text[text.length - len - 1])))
        return text.slice(0, text.length - len);
    }
  }
  // Partial bracket marker: "[", "[[", "[[TO", "[TOOL", …
  const bracket = text.match(/\[\[?\s*(?:T(?:O(?:O(?:L:?)?)?)?)?$/i);
  if (bracket?.index !== undefined &&
      (bracket[0].includes('[') && (bracket[0].length >= 2 || /\bT/i.test(bracket[0]) ||
        bracket.index === 0 || /\s/.test(text[bracket.index - 1] ?? ' '))))
    return text.slice(0, bracket.index);
  // Bare uppercase TOOL introducer still arriving.
  const bareTool = text.match(/(?:^|\s)(?:TOO|TOOL:?)$/);
  if (bareTool?.index !== undefined)
    return text.slice(0, bareTool.index + (text[bareTool.index] === 'T' ? 0 : 1));
  // Stray name prefix still arriving, at line start or before partial TOOL.
  const namePartial = text.match(
    /(?:^|\n)\s*name\s*[:=]?\s*(?:T(?:O(?:O(?:L:?)?)?)?)?$/i,
  ) ?? text.match(/\sname\s*[:=]?\s+(?:T|TO|TOO|TOOL|TOOL:)$/i);
  if (namePartial?.index !== undefined)
    return text.slice(0, namePartial.index + (text[namePartial.index] === '\n' ? 1 : 0));
  // name=<tool> form still arriving: "name=pho", "name=phone act"…
  const nameEquals = text.match(/(?:^|\n)(\s*name\s*[:=]\s*"?([A-Za-z_]*)(?:\s+[A-Za-z_]*\s*[:=]?\s*)?)$/i);
  if (nameEquals?.index !== undefined && nameEquals[2] &&
      [...KNOWN_TOOL_NAMES].some((tool) => tool.startsWith(nameEquals[2].toLowerCase())))
    return text.slice(0, nameEquals.index + (text[nameEquals.index] === '\n' ? 1 : 0));
  // Half-typed JSON tool key: {"to , {"tool , {"name":"pho is salvaged by
  // the scanner; this covers the key itself still arriving.
  const jsonKey = text.match(/\{\s*"?(?:t|to|too|tool|tool_|tool_c|tool_ca|tool_cal|tool_call|f|fu|fun|func|funct|functi|functio|function|n|na|nam|name)?$/i);
  if (jsonKey?.index !== undefined) return text.slice(0, jsonKey.index);
  // Opening fence still arriving.
  const fence = text.match(/```(?:j|js|jso|json|t|to|too|tool|tool_|tool_c|tool_ca|tool_cal|tool_call)?$/i);
  if (fence?.index !== undefined) return text.slice(0, fence.index);
  return text;
}

/** Hide complete or partial tool markup of every variant while streaming. */
export function stripToolMarkup(text: string): string {
  return removeToolMarkup(cutPartialMarkupSuffix(text))
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const normalizeActionName = (raw: string) => raw.replace(/[_-]/g, '').toLowerCase();

function toolToCommand(name: string, a: Record<string, string>): ParsedCommand | null {
  switch (name) {
    case 'utility': {
      const request = parseUtility(a.request ?? '');
      return request ? { command: { kind: 'utility', request }, needsConfirm: false } : null;
    }
    case 'open':
    case 'launch_app':
      return a.name ? { command: { kind: 'openApp', name: a.name }, needsConfirm: false } : null;
    case 'play':
      return a.name
        ? { command: { kind: 'openAppAndPlay', name: a.name }, needsConfirm: false }
        : { command: { kind: 'playMusic' }, needsConfirm: false };
    case 'pause':
    case 'next':
    case 'previous':
    case 'restart':
      return { command: { kind: 'media', action: name }, needsConfirm: false };
    case 'screenshot':
    case 'read_screen':
      return { command: { kind: 'screen', action: 'snapshot' }, needsConfirm: false };
    case 'open_app':
      return a.name ? { command: { kind: 'openApp', name: a.name }, needsConfirm: false } : null;
    case 'open_random_app':
      return { command: { kind: 'openRandomApp' }, needsConfirm: false };
    case 'play_music':
      return { command: { kind: 'playMusic' }, needsConfirm: false };
    case 'search':
      return a.query ? { command: { kind: 'search', query: a.query }, needsConfirm: false } : null;
    case 'list_apps':
      return { command: { kind: 'listApps' }, needsConfirm: false };
    case 'open_browser':
      return { command: { kind: 'openBrowser' }, needsConfirm: false };
    case 'open_app_and_play':
      return a.name ? { command: { kind: 'openAppAndPlay', name: a.name }, needsConfirm: false } : null;
    case 'media': {
      const ok: Record<string, string> = {
        play: 'play', pause: 'pause', stop: 'stop', next: 'next',
        previous: 'previous', restart: 'restart', rewind: 'rewind',
        fastforward: 'fastForward', mute: 'mute', unmute: 'unmute',
        volumeup: 'volumeUp', volumedown: 'volumeDown', playpause: 'playPause',
      };
      const action = ok[normalizeActionName(a.action ?? '')];
      return action ? { command: { kind: 'media', action }, needsConfirm: false } : null;
    }
    case 'volume': {
      const percent = parseInt(a.percent ?? '', 10);
      return Number.isFinite(percent)
        ? { command: { kind: 'media', action: 'setVolume', percent: Math.min(100, Math.max(0, percent)) }, needsConfirm: false } : null;
    }
    case 'flashlight': {
      const mode = (a.mode ?? '').toLowerCase();
      return ['on','off','toggle'].includes(mode)
        ? { command: { kind: 'flashlight', mode: mode as 'on'|'off'|'toggle' }, needsConfirm: false } : null;
    }
    case 'timer': {
      const seconds = parseInt(a.seconds ?? '', 10);
      return seconds > 0 && seconds <= 24 * 3600
        ? { command: { kind: 'timer', seconds, label: a.label || undefined }, needsConfirm: false } : null;
    }
    case 'alarm': {
      const hour = parseInt(a.hour ?? '', 10);
      const minute = parseInt(a.minute ?? '0', 10);
      return hour >= 0 && hour <= 23 && minute >= 0 && minute < 60
        ? { command: { kind: 'alarm', hour, minute, label: a.label || undefined }, needsConfirm: false } : null;
    }
    case 'settings':
      return a.panel ? { command: { kind: 'settings', panel: a.panel.toLowerCase() }, needsConfirm: false } : null;
    case 'scroll': {
      const direction = (a.direction ?? 'down').toLowerCase();
      return ['up', 'down', 'left', 'right'].includes(direction)
        ? { command: { kind: 'screen', action: 'scroll', direction }, needsConfirm: false } : null;
    }
    case 'screen': {
      const ok = ['snapshot', 'click', 'longClick', 'type', 'clearText', 'focus', 'pressEnter', 'scroll', 'back', 'home', 'recents', 'notifications'];
      const action = ok.find((x) => normalizeActionName(x) === normalizeActionName(a.action ?? 'snapshot'));
      if (!action) return null;
      const index = parseInt(a.index ?? '', 10);
      const snapshotId = parseInt(a.snapshotId ?? '', 10);
      const needsIndex = ['click', 'longClick', 'type', 'clearText', 'focus'].includes(action);
      if (needsIndex && !(Number.isFinite(index) && index >= 0)) return null;
      if (action === 'type' && a.text === undefined) return null;
      return {
        command: {
          kind: 'screen', action,
          index: Number.isFinite(index) ? index : undefined,
          snapshotId: Number.isFinite(snapshotId) ? snapshotId : undefined,
          text: a.text, direction: a.direction,
        },
        needsConfirm: false,
      };
    }
    case 'notifications':
    case 'list_notifications':
      return { command: { kind: 'notifications' }, needsConfirm: false };
    case 'reply_notification':
      return a.key && a.body ? {
        command: { kind: 'replyNotification', key: a.key, body: a.body }, needsConfirm: true,
        confirmPrompt: `Send the reply "${a.body}" to that notification?`,
      } : null;
    case 'call':
      return a.target ? {
        command: { kind: 'call', target: a.target }, needsConfirm: true,
        confirmPrompt: `Open the dialer for ${a.target}? You'll tap call yourself.`,
      } : null;
    case 'text':
      return a.target && a.body ? {
        command: { kind: 'text', target: a.target, body: a.body }, needsConfirm: true,
        confirmPrompt: `Open messages to ${a.target} with "${a.body}" ready? You'll tap send yourself.`,
      } : null;
    default:
      // phone/browse belong to their own parsers; routines/tap belong to
      // the assistant-panel parser. Unknown markup is stripped, never run.
      return null;
  }
}

/**
 * Strip device tool markers from model text; return clean text + commands.
 * Phone/browse markers are preserved (canonicalised) in `clean` by default
 * so the browse/phone parsers later in the chain still execute them —
 * this parser must never consume them.
 */
export function extractToolCalls(
  text: string,
  opts: { preservePhoneBrowse?: boolean } = {},
): { clean: string; calls: ParsedCommand[] } {
  const calls: ParsedCommand[] = [];
  for (const call of scanToolMarkup(text)) {
    if (call.name === 'phone' || call.name === 'browse') continue;
    const parsed = toolToCommand(call.name, call.args);
    if (parsed) calls.push(parsed);
  }
  const clean = removeToolMarkup(
    text,
    (call) =>
      !(opts.preservePhoneBrowse !== false &&
        (call.name === 'phone' || call.name === 'browse')),
  ).replace(/\n{3,}/g, '\n\n').trim();
  return { clean, calls };
}

/** Hide complete or partial tool markers while streaming. */
export function stripToolMarkers(text: string): string {
  return stripToolMarkup(text);
}

export interface LearnedSkill {
  id: string;
  /** The exact phrasing the user used, as typed/spoken. */
  phrase: string;
  commands: DeviceCommand[];
  ts: number;
  uses: number;
}

const SKILLS_KEY = 'lydia-learned-skills';

const FILLER_WORDS = new Set([
  'please', 'hey', 'lydia', 'can', 'you', 'could', 'would', 'for', 'me',
  'some', 'just', 'now', 'thanks', 'thank', 'the', 'a', 'an',
]);

export function normalizePhrase(text: string): string {
  return clean(text)
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, '')
    .split(/\s+/)
    .filter((w) => w && !FILLER_WORDS.has(w))
    .join(' ')
    .trim();
}

/**
 * Generic follow-ups ("try again", "again", "continue", "do it", "yes",
 * "ok", …) refer to whatever just happened — they are never a skill.
 * They must never match a stored skill and never be learned, or saying
 * "try again" after any failure would replay some unrelated action.
 */
const GENERIC_FOLLOWUP_TOKENS = new Set([
  'try', 'again', 'continue', 'do', 'it', 'that', 'this', 'go', 'ahead',
  'keep', 'going', 'on', 'retry', 'repeat', 'same', 'once', 'more',
  'another', 'one', 'next', 'yes', 'yeah', 'yep', 'yup', 'sure', 'ok',
  'okay', 'k', 'kk', 'alright', 'right', 'correct', 'confirm', 'confirmed',
  'proceed', 'carry', 'sounds', 'good', 'stop', 'cancel', 'no', 'nope',
  'never', 'back', 'with', 'and', 'then', 'to', 'up', 'thing', 'time',
]);

export function isGenericFollowup(text: string): boolean {
  const norm = normalizePhrase(text);
  if (!norm) return true;
  const tokens = norm.split(' ');
  return tokens.length <= 4 && tokens.every((t) => GENERIC_FOLLOWUP_TOKENS.has(t));
}

const isQuestionOrNegation = (text: string): boolean =>
  text.includes('?') || /\b(don'?t|do not|never|stop|cancel|not)\b/i.test(text);

export function loadLearnedSkills(): LearnedSkill[] {
  try {
    const raw = JSON.parse(localStorage.getItem(SKILLS_KEY) ?? '[]');
    if (!Array.isArray(raw)) return [];
    const kinds = new Set([
      'openApp', 'openRandomApp', 'playMusic', 'setDefaultMusicApp', 'search',
      'openBrowser', 'listApps', 'openAppAndPlay', 'media', 'flashlight',
      'timer', 'alarm', 'settings',
    ]);
    const seen = new Set<string>();
    const skills = raw.filter((s) => {
      if (!s || typeof s.phrase !== 'string' || !Array.isArray(s.commands) ||
          s.commands.length === 0) return false;
      // Never replay call/text/screen/reply from storage, whatever wrote it.
      if (!s.commands.every((c: any) => c && kinds.has(c.kind))) return false;
      // Purge generic follow-ups and question/negation phrasings that an
      // older build may have learned ("try again" -> open Facebook).
      if (isGenericFollowup(s.phrase) || isQuestionOrNegation(s.phrase)) return false;
      const norm = normalizePhrase(s.phrase);
      if (!norm || seen.has(norm)) return false;
      seen.add(norm);
      return true;
    }) as LearnedSkill[];
    if (skills.length !== raw.length) saveLearnedSkills(skills); // purge for good
    return skills;
  } catch {
    return [];
  }
}

function saveLearnedSkills(skills: LearnedSkill[]) {
  try {
    localStorage.setItem(SKILLS_KEY, JSON.stringify(skills.slice(0, 200)));
  } catch { /* storage full — skills are a bonus, never break chat */ }
}

const exactishKey = (text: string): string =>
  normalizePhrase(text).replace(/\s+app$/, '');

/**
 * Learned-skill match (instant, no model): exact-ish only — identical
 * after filler/case/punctuation normalisation (a trailing "app" may come
 * or go), or the same words in a different order. No fuzzy similarity:
 * "play music on Spotify" must never replay "play music on Metrolist".
 * Generic follow-ups, questions, and negations never match.
 */
export function matchLearnedSkill(text: string): LearnedSkill | null {
  if (isGenericFollowup(text) || isQuestionOrNegation(text)) return null;
  const key = exactishKey(text);
  if (!key) return null;
  const skills = loadLearnedSkills();
  const exact = skills.find((s) => exactishKey(s.phrase) === key);
  if (exact) return exact;
  const tokens = key.split(' ');
  if (tokens.length < 3) return null;
  const sorted = [...tokens].sort().join(' ');
  return (
    skills.find(
      (s) => exactishKey(s.phrase).split(' ').sort().join(' ') === sorted,
    ) ?? null
  );
}

/** Save phrasing -> commands as a skill. Call/text are never learned. */
export function learnSkill(phrase: string, commands: DeviceCommand[]): LearnedSkill | null {
  // Screen indexes go stale and notifications change — those solves must
  // re-run the agent loop next time, never replay blindly.
  const safe = commands.filter(
    (c) =>
      c.kind !== 'call' && c.kind !== 'text' && c.kind !== 'listApps' &&
      c.kind !== 'screen' && c.kind !== 'notifications' &&
      c.kind !== 'replyNotification',
  );
  if (!phrase.trim() || safe.length === 0) return null;
  // Generic follow-ups, questions, negations, and markup are not skills.
  if (isGenericFollowup(phrase) || isQuestionOrNegation(phrase)) return null;
  if (/TOOL\s*:|tool_?call/i.test(phrase)) return null;
  if (normalizePhrase(phrase).length < 3) return null;
  const skills = loadLearnedSkills();
  const norm = normalizePhrase(phrase);
  const existing = skills.find((s) => normalizePhrase(s.phrase) === norm);
  if (existing) {
    existing.commands = safe;
    existing.ts = Date.now();
    saveLearnedSkills(skills);
    return existing;
  }
  const skill: LearnedSkill = {
    id: Math.random().toString(36).slice(2, 10),
    phrase: phrase.trim(), commands: safe, ts: Date.now(), uses: 0,
  };
  saveLearnedSkills([skill, ...skills]);
  return skill;
}

export function recordSkillUse(id: string) {
  const skills = loadLearnedSkills();
  const s = skills.find((x) => x.id === id);
  if (s) { s.uses += 1; saveLearnedSkills(skills); }
}

export function deleteLearnedSkill(id: string) {
  saveLearnedSkills(loadLearnedSkills().filter((s) => s.id !== id));
}

export function describeCommand(c: DeviceCommand): string {
  switch (c.kind) {
    case 'utility': return describeUtility(c.request);
    case 'openApp': return `Open ${c.name}`;
    case 'openRandomApp': return 'Open a random app';
    case 'playMusic': return 'Play music (default app)';
    case 'setDefaultMusicApp': return `Default music app: ${c.name}`;
    case 'search': return `Search: ${c.query}`;
    case 'openBrowser': return 'Open browser';
    case 'listApps': return 'List installed apps';
    case 'openAppAndPlay': return `Open ${c.name} and play`;
    case 'media': return c.action === 'setVolume' ? `Volume to ${c.percent}%` : `Media: ${c.action}`;
    case 'flashlight': return `Flashlight ${c.mode}`;
    case 'timer': return `Timer ${formatDuration(c.seconds)}`;
    case 'alarm': return `Alarm ${formatTime(c.hour, c.minute)}`;
    case 'settings': return `Open ${c.panel} settings`;
    case 'call': return `Call ${c.target} (asks first)`;
    case 'text': return `Text ${c.target} (asks first)`;
    case 'screen': return c.action === 'snapshot' ? 'Read the screen' : `Screen: ${c.action}${c.index != null ? ` element ${c.index}` : ''}`;
    case 'notifications': return 'Read notifications';
    case 'replyNotification': return 'Reply to a notification (asks first)';
  }
}
