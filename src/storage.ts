import {
  Chat,
  DEFAULT_GREETING,
  DEFAULT_PERSONALITY,
  Memory,
  Settings,
  defaultSettings,
} from './types';

// The first MVP build shipped defaults personalized to one person. Detect those
// untouched defaults by their distinctive wording and swap in the generic ones —
// anything the user actually customized is left alone.
const isOldPersonalizedPersonality = (text: string) =>
  text.includes('hands-on fixer') && text.includes('GUI-first guidance');
const isOldPersonalizedGreeting = (text: string) =>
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

export const loadSettings = (): Settings => {
  const s = load<Settings>(KEYS.settings, defaultSettings);
  // Merge with defaults so older saves don't break when new fields appear.
  // Saved providers/keys/chats always win over defaults — nothing is wiped.
  const d = defaultSettings();
  const character = { ...d.character, ...(s.character ?? {}) };
  if (isOldPersonalizedPersonality(character.personality)) {
    character.personality = DEFAULT_PERSONALITY;
  }
  if (isOldPersonalizedGreeting(character.greeting)) {
    character.greeting = DEFAULT_GREETING;
  }
  const providers = (s.providers ?? d.providers).map((p) => ({
    ...p,
    // Pasted keys often carry stray spaces/newlines — clean them on load.
    apiKey: (p.apiKey ?? '').trim(),
    baseUrl: (p.baseUrl ?? '').trim(),
  }));
  return {
    ...d,
    ...s,
    // Old "speak replies" toggle -> reply style (on meant always speak).
    replyStyle: s.replyStyle ?? (s.speakReplies ? 'always' : 'match'),
    // Smart routing is new — old saves don't have it, default it ON.
    smartRouting: s.smartRouting ?? true,
    // Local voices / call mode are new — old saves get the defaults.
    kokoroVoice: s.kokoroVoice ?? d.kokoroVoice,
    localVoiceSpeed: s.localVoiceSpeed ?? d.localVoiceSpeed,
    callMode: s.callMode ?? d.callMode,
    providers,
    roles: { ...d.roles, ...(s.roles ?? {}) },
    character,
  };
};
export const saveSettings = (s: Settings) => save(KEYS.settings, s);

export const loadChats = (): Chat[] => load<Chat[]>(KEYS.chats, () => []);
export const saveChats = (c: Chat[]) => save(KEYS.chats, c);

export const loadMemories = (): Memory[] =>
  load<Memory[]>(KEYS.memories, () => []).map((m) => ({
    ...m,
    // First build prefixed captured memories with the user's name; genericize.
    text: m.text.replace(/^\w+ asked to remember:/, 'User asked to remember:'),
  }));
export const saveMemories = (m: Memory[]) => save(KEYS.memories, m);

export function wipeAll() {
  Object.values(KEYS).forEach((k) => localStorage.removeItem(k));
}
