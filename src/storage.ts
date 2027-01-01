import {
  Chat,
  DEFAULT_GREETING,
  DEFAULT_PERSONALITY,
  Lane,
  Memory,
  Provider,
  Role,
  Settings,
  defaultSettings,
} from './types';

// The first MVP build shipped defaults personalized to one person. Detect those
// untouched defaults by their distinctive wording and swap in the generic ones —
// anything the user actually customized is left alone.
const isOldPersonalizedPersonality = (text: string) =>
  text.includes('hands-on fixer') && text.includes('GUI-first guidance');
const isOldPersonalizedGreeting = (text: string) =>
  text === "Hey, I'm Lydia — your app, your rules. What are we getting into?" ||
  /^Hey \w+\. I'm Lydia — your app, your rules\./.test(text);

const KEYS = {
  settings: 'lydia.settings.v1',
  chats: 'lydia.chats.v1',
  memories: 'lydia.memories.v1',
};

function load<T>(key: string, fallback: () => T): T {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback();
    return JSON.parse(raw) as T;
  } catch {
    return fallback();
  }
}

function save(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* storage full or unavailable — app keeps working in-memory */
  }
}

const asString = (v: unknown, fallback = ''): string =>
  typeof v === 'string' ? v : fallback;
const asNumber = (v: unknown, fallback: number): number =>
  typeof v === 'number' && Number.isFinite(v) ? v : fallback;
const asBool = (v: unknown, fallback: boolean): boolean =>
  typeof v === 'boolean' ? v : fallback;

/**
 * Turn anything that claims to be Settings (old save, restored backup,
 * hand-edited JSON) into a complete, safe Settings object. Every field is
 * type-checked and falls back to the default when missing/wrong, so a stale
 * or partial save can never crash a screen (e.g. Models & Voice reading
 * deviceVoiceRate.toFixed() or roles.tts.some() on undefined).
 */
export function normalizeSettings(raw: unknown): Settings {
  const s = (raw && typeof raw === 'object' ? raw : {}) as Partial<Settings>;
  const d = defaultSettings();

  const character = {
    name: asString(s.character?.name, d.character.name) || d.character.name,
    personality: asString(s.character?.personality, d.character.personality),
    greeting: asString(s.character?.greeting, d.character.greeting),
  };
  if (isOldPersonalizedPersonality(character.personality)) {
    character.personality = DEFAULT_PERSONALITY;
  }
  if (isOldPersonalizedGreeting(character.greeting)) {
    character.greeting = DEFAULT_GREETING;
  }

  const providers: Provider[] = (Array.isArray(s.providers) ? s.providers : d.providers)
    .filter((p) => p && typeof p === 'object')
    .map((p) => ({
      id: asString(p.id),
      name: asString(p.name, 'Provider'),
      type: p.type === 'gemini' ? ('gemini' as const) : ('openai' as const),
      // Pasted keys/addresses often carry stray spaces/newlines — clean them.
      baseUrl: asString(p.baseUrl).trim(),
      apiKey: asString(p.apiKey).trim(),
    }))
    .filter((p) => p.id !== '');

  const cleanLanes = (v: unknown, fallback: Lane[]): Lane[] =>
    Array.isArray(v)
      ? v
          .filter((l) => l && typeof l === 'object')
          .map((l) => ({
            providerId: asString((l as Lane).providerId),
            model: asString((l as Lane).model),
          }))
      : fallback;
  const roles: Record<Role, Lane[]> = {
    chat: cleanLanes(s.roles?.chat, d.roles.chat),
    tts: cleanLanes(s.roles?.tts, d.roles.tts),
    stt: cleanLanes(s.roles?.stt, d.roles.stt),
  };

  return {
    providers,
    roles,
    character,
    voiceName: asString(s.voiceName, d.voiceName) || d.voiceName,
    speakReplies: asBool(s.speakReplies, d.speakReplies),
    // Old "speak replies" toggle -> reply style (on meant always speak).
    replyStyle:
      s.replyStyle === 'always' || s.replyStyle === 'never' || s.replyStyle === 'match'
        ? s.replyStyle
        : s.speakReplies
          ? 'always'
          : 'match',
    deviceVoiceName: asString(s.deviceVoiceName),
    onboarded: asBool(s.onboarded, d.onboarded),
    localFirst: asBool(s.localFirst, d.localFirst),
    localTier:
      s.localTier === 'low' || s.localTier === 'mid' || s.localTier === 'high'
        ? s.localTier
        : d.localTier,
    deviceVoiceRate: asNumber(s.deviceVoiceRate, d.deviceVoiceRate),
    deviceVoicePitch: asNumber(s.deviceVoicePitch, d.deviceVoicePitch),
    // Smart routing / local voices / call mode are newer — old saves get defaults.
    smartRouting: asBool(s.smartRouting, true),
    kokoroVoice: asNumber(s.kokoroVoice, d.kokoroVoice),
    supertonicVoice: asNumber(s.supertonicVoice, d.supertonicVoice),
    // Renamed from pocketCloneId when Pocket was removed; old saves keep their clone.
    cloneId: asString(s.cloneId) || asString((s as { pocketCloneId?: unknown }).pocketCloneId),
    localVoiceSpeed: asNumber(s.localVoiceSpeed, d.localVoiceSpeed),
    callMode:
      s.callMode === 'auto' || s.callMode === 'local' || s.callMode === 'gemini'
        ? s.callMode
        : d.callMode,
    // Wake-word slider/gate are newer — old saves get the defaults
    // (70 = normal speaking volume, gate on once enrolled).
    wakeWordSensitivity: Math.round(
      Math.min(100, Math.max(0, asNumber(s.wakeWordSensitivity, d.wakeWordSensitivity))),
    ),
    wakeWordVoiceGate: asBool(s.wakeWordVoiceGate, d.wakeWordVoiceGate),
  };
}

export const loadSettings = (): Settings =>
  normalizeSettings(load<unknown>(KEYS.settings, () => null));
export const saveSettings = (s: Settings) => save(KEYS.settings, s);

export const loadChats = (): Chat[] => {
  const chats = load<unknown>(KEYS.chats, () => []);
  return Array.isArray(chats) ? (chats as Chat[]) : [];
};

// Streaming replies patch the chat many times a second. Writing the whole
// chat list to localStorage on every patch stalls the main thread as the
// history grows, so the UI uses a short trailing debounce and flushes on
// page hide / app pause.
let chatsTimer: ReturnType<typeof setTimeout> | null = null;
let pendingChats: Chat[] | null = null;

export const saveChats = (c: Chat[]) => {
  pendingChats = null;
  if (chatsTimer) {
    clearTimeout(chatsTimer);
    chatsTimer = null;
  }
  save(KEYS.chats, c);
};

export function saveChatsDebounced(c: Chat[]) {
  pendingChats = c;
  if (chatsTimer) return;
  chatsTimer = setTimeout(flushChatsSave, 400);
}

export function flushChatsSave() {
  if (chatsTimer) {
    clearTimeout(chatsTimer);
    chatsTimer = null;
  }
  if (pendingChats) {
    const c = pendingChats;
    pendingChats = null;
    save(KEYS.chats, c);
  }
}

export const loadMemories = (): Memory[] => {
  const memories = load<unknown>(KEYS.memories, () => []);
  if (!Array.isArray(memories)) return [];
  return memories
    .filter((m) => m && typeof m === 'object' && typeof (m as Memory).text === 'string')
    .map((m) => ({
      ...(m as Memory),
      // First build prefixed captured memories with the user's name; genericize.
      text: (m as Memory).text.replace(/^\w+ asked to remember:/, 'User asked to remember:'),
    }));
};
export const saveMemories = (m: Memory[]) => save(KEYS.memories, m);

export function wipeAll() {
  pendingChats = null;
  if (chatsTimer) {
    clearTimeout(chatsTimer);
    chatsTimer = null;
  }
  Object.values(KEYS).forEach((k) => localStorage.removeItem(k));
}
