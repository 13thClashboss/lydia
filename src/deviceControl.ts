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
      const { label } = await Native.openApp({ name: command.name });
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
        const { label } = await Native.openApp({ name: def });
        await new Promise((r) => setTimeout(r, 1200));
        await Native.media({ action: 'play' });
        return `Opening ${label} and playing.`;
      }
      await Native.media({ action: 'play' });
      return 'Playing.';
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
      return apps.length
        ? `Installed apps (${apps.length}): ${apps.map((a) => a.label).join(', ')}`
        : 'No launchable apps found.';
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
Rules: when the user asks for a phone action, emit the matching tool marker instead of explaining or refusing — never claim you cannot control apps, music, or the browser. Never assume Spotify or any music app — use play_music or the user's stated default. Keep your visible reply to one short sentence; the app adds the result. You can use tools over multiple steps: after a tool runs, you get its result back and can call another tool or give your final answer. Figure requests out yourself instead of asking the user or refusing — if you need information (like which apps exist), get it with a tool. Only emit tools needed for the request. Note: restart/replay sends the previous-track key (most players restart the song); exact in-song seeking is not available yet.${def ? ` The user's default music app is ${def} — use it for music requests, never Spotify unless they ask.` : ' No default music app is set yet; if they name one, remember it.'}`;
}
export const DEVICE_TOOL_PROMPT = deviceToolPrompt();

const TOOL_MARKER = /\[\[TOOL:([a-z_]+)((?:\s+[a-zA-Z]+=[^\]]*?)?)\]\]/g;

function parseToolArgs(raw: string): Record<string, string> {
  const args: Record<string, string> = {};
  const re = /([a-zA-Z]+)=([^=]*?)(?=\s+[a-zA-Z]+=|$)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw.trim())) !== null) args[m[1]] = m[2].trim();
  return args;
}

function toolToCommand(name: string, a: Record<string, string>): ParsedCommand | null {
  switch (name) {
    case 'utility': {
      const request = parseUtility(a.request ?? '');
      return request ? { command: { kind:'utility', request }, needsConfirm:false } : null;
    }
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
      const ok = ['play','pause','stop','next','previous','restart','rewind','fastForward','mute','unmute','volumeUp','volumeDown','playPause'];
      return ok.includes(a.action)
        ? { command: { kind: 'media', action: a.action }, needsConfirm: false } : null;
    }
    case 'volume': {
      const percent = parseInt(a.percent ?? '', 10);
      return Number.isFinite(percent)
        ? { command: { kind: 'media', action: 'setVolume', percent: Math.min(100, Math.max(0, percent)) }, needsConfirm: false } : null;
    }
    case 'flashlight':
      return ['on','off','toggle'].includes(a.mode)
        ? { command: { kind: 'flashlight', mode: a.mode as 'on'|'off'|'toggle' }, needsConfirm: false } : null;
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
      return a.panel ? { command: { kind: 'settings', panel: a.panel }, needsConfirm: false } : null;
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
      return null;
  }
}

/** Strip tool markers from model text; return clean text + commands. */
export function extractToolCalls(text: string): { clean: string; calls: ParsedCommand[] } {
  const calls: ParsedCommand[] = [];
  const clean = text.replace(TOOL_MARKER, (_m, name, rawArgs) => {
    const parsed = toolToCommand(String(name), parseToolArgs(String(rawArgs ?? '')));
    if (parsed) calls.push(parsed);
    return '';
  }).replace(/\n{3,}/g, '\n\n').trim();
  return { clean, calls };
}

/** Hide complete or partial tool markers while streaming. */
export function stripToolMarkers(text: string): string {
  return text.replace(TOOL_MARKER, '').replace(/\[\[TOOL:[^\]]*$/, '').trim();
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

export function normalizePhrase(text: string): string {
  return clean(text).toLowerCase().replace(/[^a-z0-9 ]+/g, '').replace(/\s+/g, ' ').trim();
}

export function loadLearnedSkills(): LearnedSkill[] {
  try {
    const raw = JSON.parse(localStorage.getItem(SKILLS_KEY) ?? '[]');
    if (!Array.isArray(raw)) return [];
    return raw.filter(
      (s) => s && typeof s.phrase === 'string' && Array.isArray(s.commands) && s.commands.length > 0,
    );
  } catch {
    return [];
  }
}

function saveLearnedSkills(skills: LearnedSkill[]) {
  try {
    localStorage.setItem(SKILLS_KEY, JSON.stringify(skills.slice(0, 200)));
  } catch { /* storage full — skills are a bonus, never break chat */ }
}

/** Exact-phrasing match against learned skills (instant, no model). */
export function matchLearnedSkill(text: string): LearnedSkill | null {
  const norm = normalizePhrase(text);
  if (!norm) return null;
  return loadLearnedSkills().find((s) => normalizePhrase(s.phrase) === norm) ?? null;
}

/** Save phrasing -> commands as a skill. Call/text are never learned. */
export function learnSkill(phrase: string, commands: DeviceCommand[]): LearnedSkill | null {
  const safe = commands.filter((c) => c.kind !== 'call' && c.kind !== 'text' && c.kind !== 'listApps');
  if (!phrase.trim() || safe.length === 0) return null;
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
  }
}
