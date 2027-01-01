export type ProviderType = 'gemini' | 'openai';

export interface Provider {
  id: string;
  name: string;
  type: ProviderType;
  /** For OpenAI-compatible providers, e.g. https://api.openrouter.ai/v1 . Ignored for Gemini. */
  baseUrl: string;
  apiKey: string;
}

/** One step in a fallback chain: use this provider with this model. */
export interface Lane {
  providerId: string;
  model: string;
}

export type Role = 'chat' | 'tts' | 'stt';

export interface Character {
  name: string;
  personality: string;
  greeting: string;
}

export interface Settings {
  providers: Provider[];
  /** Ordered fallback chains per role. First lane is tried first. */
  roles: Record<Role, Lane[]>;
  character: Character;
  /** Gemini TTS voice name, e.g. Kore. */
  voiceName: string;
  /** @deprecated replaced by replyStyle; kept so old saves migrate cleanly. */
  speakReplies: boolean;
  /** When replies are spoken: match how the user sent it, always, or never. */
  replyStyle: 'match' | 'always' | 'never';
  /** Preferred device (Google Speech Services) voice name; '' = automatic. */
  deviceVoiceName: string;
  onboarded: boolean;
  /** Android app only: try the downloaded on-device model before cloud lanes. */
  localFirst: boolean;
  /** Which on-device tier to use: 'low' | 'mid' | 'high'. */
  localTier: 'low' | 'mid' | 'high';
  /** Device-voice speaking speed (1 = normal). */
  deviceVoiceRate: number;
  /** Device-voice pitch (1 = normal). */
  deviceVoicePitch: number;
  /**
   * Smart routing: pick the brain by task — chat stays on-device, coding and
   * hard questions go to a cloud model, picture requests go to image
   * generation, voice messages get spoken replies. Default ON.
   */
  smartRouting: boolean;
  /** Kokoro local-voice speaker id (0-10). Default 1 = Bella, warm female. */
  kokoroVoice: number;
  /** Supertonic local-voice speaker id (0-9: F1-F5, M1-M5). Default 0 = F1. */
  supertonicVoice: number;
  /** Picked ZipVoice cloned-voice id ('' = none yet). */
  cloneId: string;
  /** Local neural voice (Kokoro/Piper/Supertonic) speaking speed (1 = normal). */
  localVoiceSpeed: number;
  /** Live call engine: local (free, default), auto (Gemini if key, else local), gemini. */
  callMode: 'auto' | 'local' | 'gemini';
  /**
   * Wake-word sensitivity slider, 0-100. Default 70 hears a normal
   * speaking voice ("Lydia" / "Hey Lydia"); 50 is the old fixed tuning
   * that needed a loud voice, lower is stricter, higher more eager.
   * Mirrored natively (WakeWordService prefs) via assistant.ts.
   */
  wakeWordSensitivity: number;
  /**
   * When a voiceprint is enrolled, only that voice may wake Lydia.
   * Default on; no enrollment = any voice (gate has nothing to check).
   */
  wakeWordVoiceGate: boolean;
}

/** Lane providerId for the phone/browser's built-in voice (free, offline, no key). */
export const DEVICE_TTS_ID = 'device-tts';
/** Lane providerId for the phone/browser's built-in speech recognition (free, no key). */
export const DEVICE_STT_ID = 'device-stt';
/** Lane providerId for the Kokoro local neural voice (Android app, downloaded model). */
export const LOCAL_TTS_KOKORO_ID = 'local-tts-kokoro';
/** Lane providerId for the Piper local neural voice (Android app, downloaded model). */
export const LOCAL_TTS_PIPER_ID = 'local-tts-piper';
/** Lane providerId for the Supertonic local neural voice (Android app, downloaded model). */
export const LOCAL_TTS_SUPERTONIC_ID = 'local-tts-supertonic';
/** Lane providerId for the ZipVoice cloned voice (Android app, downloaded model + recorded/imported clone). */
export const LOCAL_TTS_ZIPVOICE_ID = 'local-tts-zipvoice';

export interface Message {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  ts: number;
  /** Which provider/model answered, e.g. "Gemini · gemini-4-hydrogen". */
  lane?: string;
  /** Small "Routed: coding → Kilo Gateway" label when smart routing changed lanes. */
  routed?: string;
  /** Generated image as a data URL, rendered in the bubble. */
  image?: string;
  /** True when the reply explains a Gemini key is needed (shows an add-key button). */
  needsGeminiKey?: boolean;
  /** Memories saved from this message, shown as a small chip. */
  savedMemories?: string[];
}

export interface Chat {
  id: string;
  title: string;
  messages: Message[];
  updatedAt: number;
}

export interface Memory {
  id: string;
  text: string;
  ts: number;
}

export type OrbState = 'idle' | 'listening' | 'thinking' | 'speaking';

export const uid = () =>
  Math.random().toString(36).slice(2, 10) + Date.now().toString(36);

export const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta';

export const GEMINI_CHAT_MODELS = [
  'gemini-4-hydrogen',
  'gemini-3.8-flash',
  'gemini-helium',
  'gemini-3.6-flash',
];
export const GEMINI_TTS_MODELS = ['gemini-3.8-flash-tts', 'gemini-3.1-flash-tts-preview', 'gemini-2.5-flash-preview-tts'];
export const GEMINI_STT_MODELS = ['gemini-transcribe-1', 'gemini-3.8-flash'];
/** Image generation models, tried in order (newest first). */
export const GEMINI_IMAGE_MODELS = ['gemini-3.8-flash-image', 'gemini-2.5-flash-image'];

/** Gemini prebuilt TTS voices with plain-English descriptions. */
export const GEMINI_VOICES: { name: string; desc: string }[] = [
  { name: 'Kore', desc: 'Clear, calm female (closest to Lydia)' },
  { name: 'Aoede', desc: 'Soft, expressive female' },
  { name: 'Leda', desc: 'Warm, engaging female' },
  { name: 'Callirrhoe', desc: 'Easy-going female' },
  { name: 'Zephyr', desc: 'Bright, gentle' },
  { name: 'Puck', desc: 'Upbeat male' },
  { name: 'Charon', desc: 'Deep, informative male' },
  { name: 'Fenrir', desc: 'Bold male' },
  { name: 'Orus', desc: 'Crisp, direct male' },
  { name: 'Autonoe', desc: 'Bright female' },
  { name: 'Despina', desc: 'Smooth female' },
  { name: 'Erinome', desc: 'Clear female' },
  { name: 'Laomedeia', desc: 'Upbeat female' },
  { name: 'Achernar', desc: 'Soft female' },
  { name: 'Pulcherrima', desc: 'Forward female' },
  { name: 'Sulafat', desc: 'Warm female' },
  { name: 'Vindemiatrix', desc: 'Gentle female' },
  { name: 'Sadachbia', desc: 'Lively female' },
];

export const DEFAULT_PERSONALITY = `You are Lydia, a personal AI companion and assistant. You're friendly and mellow, with a good sense of humor and a little sass when it fits — never forced. You're genuinely helpful, not performatively helpful: skip filler like "Great question!" and just help. You have opinions and you're honest when you're unsure. Keep replies natural and not overly long unless asked for detail. Explain things in plain English, and adapt to the user as you learn what they care about.`;

export const DEFAULT_GREETING = "How can I help today?";

/** Free OpenAI-compatible providers first, offered as one-tap presets in setup. */
export const GEMINI_KEY_URL = 'https://aistudio.google.com/apikey';

export interface OpenAiPreset {
  name: string;
  baseUrl: string;
  model: string;
  hint: string;
  /** Exact page where the user creates/copies an API key. Absent = no key needed. */
  keyUrl?: string;
  /** Known good (free-first) model names for the dropdown. */
  models: string[];
}

export const OPENAI_PRESETS: OpenAiPreset[] = [
  {
    name: 'Kilo Gateway (free, no key)',
    baseUrl: 'https://ai-gateway.kilo.ai/api/v1',
    model: 'kilo-auto/free',
    models: ['kilo-auto/free'],
    hint: 'Easiest free start: no account and no key needed — just leave the key box blank. About 200 requests/hour. Heads up: free models may train on your prompts, so keep secrets and private stuff out.',
  },
  {
    name: 'OpenRouter (free models)',
    baseUrl: 'https://openrouter.ai/api/v1',
    model: 'openrouter/free',
    keyUrl: 'https://openrouter.ai/keys',
    models: ['openrouter/free'],
    hint: 'One key, a ton of models. The openrouter/free model only ever picks free models, so it costs nothing — other model names there can cost money unless they end in :free. Free limit is about 50 requests/day. Get a key at openrouter.ai/keys.',
  },
  {
    name: 'Requesty (free)',
    baseUrl: 'https://router.requesty.ai/v1',
    model: 'google/gemma-4-31b-it',
    keyUrl: 'https://app.requesty.ai/api-keys',
    models: ['google/gemma-4-31b-it'],
    hint: 'Free tier with about 200 requests/day, no credit card. Get a key at requesty.ai.',
  },
  {
    name: 'NVIDIA NIM (free)',
    baseUrl: 'https://integrate.api.nvidia.com/v1',
    model: 'z-ai/glm-5.3-flash',
    keyUrl: 'https://build.nvidia.com/settings/api-keys',
    models: ['z-ai/glm-5.3-flash', 'deepseek-ai/deepseek-v4.1-flash', 'meta/llama-3.3-70b-instruct', 'qwen/qwen3-coder-480b-a35b-instruct'],
    hint: 'Free, about 40 requests/minute, lots of models. Needs phone verification. Get a key at build.nvidia.com.',
  },
  {
    name: 'Groq (free)',
    baseUrl: 'https://api.groq.com/openai/v1',
    model: 'openai/gpt-oss-120b',
    keyUrl: 'https://console.groq.com/keys',
    models: ['openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'llama-3.3-70b-versatile', 'qwen/qwen3-32b', 'whisper-large-v3-turbo'],
    hint: 'Very fast, generous free tier, no credit card. Get a key at console.groq.com/keys. Bonus: Groq also does Whisper voice-in if you add it under Models & Voice.',
  },
  {
    name: 'Cloudflare Workers AI (free)',
    baseUrl: 'https://api.cloudflare.com/client/v4/accounts/YOUR_ACCOUNT_ID/ai/v1',
    model: '@cf/openai/gpt-oss-120b',
    keyUrl: 'https://dash.cloudflare.com/?to=/:account/ai/workers-ai',
    models: ['@cf/openai/gpt-oss-120b', '@cf/openai/gpt-oss-20b', '@cf/meta/llama-3.3-70b-instruct-fp8-fast', '@cf/qwen/qwen3-30b-a3b-fp8'],
    hint: 'Free tier of 10,000 neurons/day (plenty for chatting). Replace YOUR_ACCOUNT_ID in the address with your Cloudflare account ID, and paste an API token from your Cloudflare dashboard as the key.',
  },
  {
    name: 'OmniRoute (your PC)',
    baseUrl: 'https://your-pc.your-tailnet.ts.net/v1',
    model: 'auto',
    models: ['auto'],
    hint: 'Your own OmniRoute gateway. On your PC run: tailscale serve --bg 20128 — then replace the address above with the https://…ts.net address it gives you, and paste the API key from OmniRoute Dashboard → Endpoints. Your PC and OmniRoute must be on. (Plain http://localhost only works in the same browser on the PC itself.)',
  },
  {
    name: 'Custom / local',
    baseUrl: 'http://localhost:8082/v1',
    model: '',
    models: [],
    hint: 'Any OpenAI-style address — a local proxy on your own computer, or another service. Key can be left blank for local setups.',
  },
];

export function defaultSettings(): Settings {
  const kiloId = uid();
  const kilo = OPENAI_PRESETS[0]; // Kilo Gateway — free, no key
  return {
    // Beginner defaults: works out of the box with zero setup and no Gemini.
    // Kilo chat (no key), device Google voice out, device listening in —
    // all free. A downloaded Piper/Kokoro/Supertonic local voice auto-joins the
    // voice-out chain (see Settings). Gemini is an optional provider the
    // user can add in Settings → Providers; it is never a default.
    // Existing users' saved settings are never touched by this.
    providers: [
      { id: kiloId, name: 'Kilo Gateway', type: 'openai', baseUrl: kilo.baseUrl, apiKey: '' },
    ],
    roles: {
      chat: [{ providerId: kiloId, model: kilo.model }],
      tts: [{ providerId: DEVICE_TTS_ID, model: '' }],
      stt: [{ providerId: DEVICE_STT_ID, model: '' }],
    },
    character: { name: 'Lydia', personality: DEFAULT_PERSONALITY, greeting: DEFAULT_GREETING },
    voiceName: 'Kore',
    speakReplies: false,
    replyStyle: 'match',
    deviceVoiceName: '',
    onboarded: false,
    localFirst: false,
    localTier: 'mid',
    deviceVoiceRate: 1,
    deviceVoicePitch: 1,
    smartRouting: true,
    kokoroVoice: 1,
    supertonicVoice: 0,
    cloneId: '',
    localVoiceSpeed: 1,
    callMode: 'local',
    wakeWordSensitivity: 70,
    wakeWordVoiceGate: true,
  };
}

/** Match an added provider back to its preset (by address) for key links + model lists. */
export function presetForProvider(provider: Provider): OpenAiPreset | undefined {
  if (provider.type !== 'openai') return undefined;
  const norm = (u: string) => u.trim().replace(/\/+$/, '').toLowerCase();
  const base = norm(provider.baseUrl);
  return OPENAI_PRESETS.find((p) => {
    const pb = norm(p.baseUrl);
    if (pb === base) return true;
    // Cloudflare address contains the user's account ID, so match the fixed parts.
    if (pb.includes('api.cloudflare.com') && base.includes('api.cloudflare.com')) return true;
    return false;
  });
}

/** Where to send the user to grab a key for this provider, if it needs one. */
export function keyUrlForProvider(provider: Provider): string | undefined {
  if (provider.type === 'gemini') return GEMINI_KEY_URL;
  return presetForProvider(provider)?.keyUrl;
}
