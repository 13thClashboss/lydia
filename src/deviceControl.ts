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
  listApps(): Promise<{ apps: InstalledApp[] }>;
  openApp(opts: { name: string }): Promise<{ label: string; packageName: string }>;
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

/* ---------------- Command parsing ---------------- */

export type DeviceCommand =
  | { kind: 'openApp'; name: string }
  | { kind: 'openAppAndPlay'; name: string }
  | { kind: 'media'; action: string; percent?: number }
  | { kind: 'flashlight'; mode: 'on' | 'off' | 'toggle' }
  | { kind: 'timer'; seconds: number; label?: string }
  | { kind: 'alarm'; hour: number; minute: number; label?: string }
  | { kind: 'settings'; panel: string }
  | { kind: 'call'; target: string }
  | { kind: 'text'; target: string; body: string };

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
  if (!text || text.includes('?')) return null;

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
    if (!/^(music|song|songs|track|tracks|audio|playback|something|anything|some)\b/.test(nl) &&
        !/^(a|an|the)\s/.test(nl) &&
        !/\b(game|chess|guitar|piano|football|basketball|soccer|tennis|video|movie|film|episode)\b/.test(nl)) {
      return { command: { kind: 'openAppAndPlay', name }, needsConfirm: false };
    }
  }

  // Media transport
  if (/^(pause|stop)(?:\s+(?:the\s+)?(?:music|song|track|playback|audio))?$/.test(lower))
    return { command: { kind: 'media', action: lower.startsWith('stop') ? 'stop' : 'pause' }, needsConfirm: false };
  if (/^(play|resume)(?:\s+(?:some\s+|the\s+)?(?:music|song|songs|track|tracks|playback|audio|something|anything))?$/.test(lower))
    return { command: { kind: 'media', action: 'play' }, needsConfirm: false };
  if (/^(next|skip)(?:\s+(?:song|track))?$/.test(lower) || /^skip\s+(?:this|it)$/.test(lower))
    return { command: { kind: 'media', action: 'next' }, needsConfirm: false };
  if (/^(previous|prev|last|back)(?:\s+(?:song|track))?$/.test(lower) && /(song|track)/.test(lower))
    return { command: { kind: 'media', action: 'previous' }, needsConfirm: false };

  // Volume
  if (/^(?:turn\s+)?(?:the\s+)?volume\s+up$/.test(lower) || /^louder$/.test(lower))
    return { command: { kind: 'media', action: 'volumeUp' }, needsConfirm: false };
  if (/^(?:turn\s+)?(?:the\s+)?volume\s+down$/.test(lower) || /^quieter$/.test(lower) || /^softer$/.test(lower))
    return { command: { kind: 'media', action: 'volumeDown' }, needsConfirm: false };
  if (/^mute(?:\s+(?:the\s+)?(?:music|volume|sound))?$/.test(lower))
    return { command: { kind: 'media', action: 'mute' }, needsConfirm: false };
  if (/^unmute(?:\s+(?:the\s+)?(?:music|volume|sound))?$/.test(lower))
    return { command: { kind: 'media', action: 'unmute' }, needsConfirm: false };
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

  // Alarm: "set an alarm for 7:30 am", "wake me at 7", "alarm at 6:45 pm"
  m = lower.match(
    /^(?:set\s+)?(?:an?\s+)?alarm\s+(?:for\s+|at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s+(?:called|named)\s+(.+))?$/,
  ) || lower.match(/^wake\s+me\s+(?:up\s+)?at\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/);
  if (m) {
    let hour = parseInt(m[1], 10);
    const minute = m[2] ? parseInt(m[2], 10) : 0;
    const meridiem = m[3];
    if (hour >= 1 && hour <= 12 && minute < 60) {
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

/** Run a matched command. Returns the confirmation line to show/speak. */
export async function executeDeviceCommand(command: DeviceCommand): Promise<string> {
  if (!hasDeviceControl()) {
    return 'Device controls need the Android app — they don\'t work in the browser version.';
  }
  switch (command.kind) {
    case 'openApp': {
      const { label } = await Native.openApp({ name: command.name });
      return `Opening ${label}.`;
    }
    case 'openAppAndPlay': {
      const { label } = await Native.openApp({ name: command.name });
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
  'Open Spotify',
  'Play music on Metrolist',
  'Pause music / Next song',
  'Volume up / Volume to 40%',
  'Flashlight on',
  'Set a timer for 5 minutes',
  'Set an alarm for 7:30 AM',
  'Open Wi-Fi settings',
  'Call 555-1234 (asks first)',
  'Text 555-1234 saying on my way (asks first)',
];
