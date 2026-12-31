import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import {
  DEVICE_STT_ID,
  DEVICE_TTS_ID,
  GEMINI_CHAT_MODELS,
  GEMINI_STT_MODELS,
  GEMINI_TTS_MODELS,
  GEMINI_VOICES,
  Lane,
  Memory,
  OPENAI_PRESETS,
  Provider,
  Role,
  keyUrlForProvider,
  presetForProvider,
  Settings,
  uid,
} from './types';
import { VOICE_PREVIEW_TEXT, onVoiceNotice, previewGeminiVoice, testProvider } from './api';
import {
  getDeviceVoices,
  hasDeviceRecognition,
  hasDeviceTts,
  isGoogleVoice,
  listCachedPreviewKeys,
  previewCacheKey,
  speakDevice,
  stopDeviceSpeech,
  whenVoicesReady,
} from './deviceVoice';
import { isIos, useInstallPrompt } from './pwa';
import {
  ArrowLeftIcon, ArrowUpRightIcon, BrainIcon, CheckIcon, CpuIcon, DatabaseIcon,
  DownloadIcon, EyeIcon, GripIcon, KeyIcon, MessageIcon, MicIcon, PlayIcon,
  PlugIcon, PlusIcon, SlidersIcon, SmartphoneIcon, SparklesIcon, StopIcon,
  UserIcon, VolumeIcon, XIcon,
} from './icons';
import {
  DeviceInfo,
  LOCAL_TIERS,
  LocalModelInfo,
  LocalTier,
  cancelLocalDownload,
  deleteLocalModel,
  downloadLocalModel,
  getDeviceInfo,
  isNativeApp,
  loadLocalModel,
  refreshLocalState,
  unloadLocalModel,
} from './localModel';

const inputCls =
  'w-full rounded-xl bg-night-900 border border-blue-500/25 px-3 py-2.5 text-[15px] text-slate-100 placeholder:text-slate-500 outline-none focus:border-sky-400/70';
const labelCls = 'block text-sm font-semibold text-slate-200 mb-1';
const hintCls = 'text-[13px] text-slate-400 leading-snug';
const btnPrimary =
  'rounded-xl bg-blue-600 hover:bg-blue-500 active:bg-blue-700 text-white font-semibold px-4 py-2.5 disabled:opacity-50';
const btnGhost =
  'rounded-xl border border-blue-500/30 text-slate-200 hover:bg-blue-500/10 px-4 py-2.5 font-medium disabled:opacity-50';

/* ---------------- Toast ("Added Kilo Gateway") ---------------- */

const ToastContext = createContext<(msg: string) => void>(() => {});
const useToast = () => useContext(ToastContext);

function ToastProvider({ children }: { children: React.ReactNode }) {
  const [toast, setToast] = useState<{ id: number; msg: string } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const show = useCallback((msg: string) => {
    if (timer.current) clearTimeout(timer.current);
    setToast({ id: Date.now(), msg });
    timer.current = setTimeout(() => setToast(null), 2500);
  }, []);
  return (
    <ToastContext.Provider value={show}>
      {children}
      {toast && (
        <div
          key={toast.id}
          role="status"
          className="fade-up fixed left-1/2 -translate-x-1/2 bottom-[max(1.25rem,env(safe-area-inset-bottom))] z-[70] max-w-[92vw] rounded-full bg-emerald-600 text-white font-semibold text-sm px-5 py-3 shadow-lg shadow-emerald-950/50 text-center inline-flex items-center gap-2"
        >
          <CheckIcon size={16} className="shrink-0" /> {toast.msg}
        </div>
      )}
    </ToastContext.Provider>
  );
}

/** "Get API key" link — opens the provider's exact key page in a new tab / external browser. */
function GetKeyLink({ url, label = 'Get API key' }: { url: string; label?: string }) {
  return (
    <a
      className="inline-flex items-center gap-1 rounded-full bg-sky-500/15 border border-sky-400/40 text-sky-200 text-sm font-semibold px-3.5 py-1.5 hover:bg-sky-500/25"
      href={url}
      target="_blank"
      rel="noreferrer"
    >
      <KeyIcon size={15} /> {label} <ArrowUpRightIcon size={14} />
    </a>
  );
}

function modelSuggestions(provider: Provider | undefined, role: Role): string[] {
  if (!provider) return [];
  if (provider.type === 'gemini') {
    if (role === 'chat') return GEMINI_CHAT_MODELS;
    if (role === 'tts') return GEMINI_TTS_MODELS;
    return GEMINI_STT_MODELS;
  }
  const preset = presetForProvider(provider);
  const models = preset?.models ?? [];
  const isGroq = (preset?.name ?? '').startsWith('Groq') || provider.baseUrl.includes('api.groq.com');
  if (role === 'stt') {
    // Voice-in models only — Groq's Whisper is the free one worth using.
    if (isGroq) return ['whisper-large-v3-turbo', 'whisper-large-v3'];
    return models.filter((m) => /whisper|transcri/i.test(m));
  }
  if (role === 'tts') return models.filter((m) => /tts|speech/i.test(m));
  return models.filter((m) => !/whisper/i.test(m));
}

/** Ask an OpenAI-style provider for its live model list (works keyless for Kilo/OpenRouter). */
async function fetchProviderModels(provider: Provider): Promise<string[]> {
  const base = provider.baseUrl.trim().replace(/\/+$/, '');
  if (!base || base.includes('YOUR_ACCOUNT_ID') || base.includes('your-pc')) return [];
  const res = await fetch(`${base}/models`, {
    headers: provider.apiKey.trim()
      ? { Authorization: `Bearer ${provider.apiKey.trim()}` }
      : undefined,
  });
  if (!res.ok) throw new Error(`models list failed (${res.status})`);
  const data = await res.json();
  const ids: string[] = (data?.data ?? [])
    .map((m: any) => m?.id)
    .filter((id: any) => typeof id === 'string');
  // Free models first so the dropdown leads with the $0 choices.
  return ids.sort((a, b) => {
    const fa = a.includes(':free') || a.endsWith('/free') || a === 'openrouter/free' ? 0 : 1;
    const fb = b.includes(':free') || b.endsWith('/free') || b === 'openrouter/free' ? 0 : 1;
    return fa - fb || a.localeCompare(b);
  });
}

/* ---------------- First-run wizard ---------------- */

type WizardStep = 'welcome' | 'gemini' | 'other';

export function Wizard({
  settings,
  onChange,
  onDone,
}: {
  settings: Settings;
  onChange: (s: Settings) => void;
  onDone: () => void;
}) {
  const [step, setStep] = useState<WizardStep>('welcome');
  const [key, setKey] = useState('');
  const [preset, setPreset] = useState(0);
  const [baseUrl, setBaseUrl] = useState(OPENAI_PRESETS[0].baseUrl);
  const [model, setModel] = useState(OPENAI_PRESETS[0].model);
  const [otherKey, setOtherKey] = useState('');
  const [status, setStatus] = useState<'idle' | 'testing' | 'ok' | 'error'>('idle');
  const [message, setMessage] = useState('');

  const statusBox = message && (
    <p
      className={
        'mt-3 text-sm rounded-xl px-3 py-2 leading-relaxed ' +
        (status === 'ok'
          ? 'bg-emerald-500/15 text-emerald-200'
          : status === 'error'
            ? 'bg-red-500/15 text-red-200'
            : 'bg-blue-500/15 text-sky-200')
      }
    >
      {message}
    </p>
  );

  const saveGeminiAndTest = async () => {
    const trimmed = key.trim();
    if (!trimmed) {
      setStatus('error');
      setMessage('Paste your key in the box first.');
      return;
    }
    setStatus('testing');
    setMessage('Checking your key with Google…');
    // Reuse an existing Gemini provider if there is one; otherwise add it.
    const existing = settings.providers.find((p) => p.type === 'gemini');
    const gemini: Provider = existing
      ? { ...existing, apiKey: trimmed }
      : { id: uid(), name: 'Gemini', type: 'gemini', baseUrl: '', apiKey: trimmed };
    const providers = existing
      ? settings.providers.map((p) => (p.id === gemini.id ? gemini : p))
      : [...settings.providers, gemini];
    const chatLane = settings.roles.chat.find((l) => l.providerId === gemini.id);
    const roles = chatLane
      ? settings.roles
      : {
          chat: [
            { providerId: gemini.id, model: 'gemini-4-hydrogen' },
            { providerId: gemini.id, model: 'gemini-3.8-flash' },
          ],
          tts: [
            { providerId: gemini.id, model: 'gemini-3.8-flash-tts' },
            { providerId: DEVICE_TTS_ID, model: '' },
          ],
          stt: [{ providerId: gemini.id, model: 'gemini-transcribe-1' }],
        };
    // Save first so the paste is never lost, even if the test fails.
    onChange({ ...settings, providers, roles });
    try {
      const ok = await testProvider(gemini, chatLane?.model);
      setStatus('ok');
      setMessage(ok + ' You are all set.');
    } catch (e: any) {
      setStatus('error');
      setMessage(
        (e?.message ?? 'That key did not work.') +
          ' I saved it anyway — you can fix it later in Settings → Providers, or go back and pick a different provider.',
      );
    }
  };

  const saveOtherAndTest = async () => {
    const base = baseUrl.trim().replace(/\/+$/, '');
    const trimmedModel = model.trim();
    if (!base) {
      setStatus('error');
      setMessage('Enter the provider address (base URL) first.');
      return;
    }
    if (!trimmedModel) {
      setStatus('error');
      setMessage('Enter a model name — the provider’s docs list the exact names it accepts.');
      return;
    }
    setStatus('testing');
    setMessage('Checking the connection…');
    const name = OPENAI_PRESETS[preset].name.replace(/\s*\(.*\)\s*$/, '').replace(' / local', '');
    const existing = settings.providers.find(
      (p) => p.type === 'openai' && p.baseUrl.trim().replace(/\/+$/, '') === base,
    );
    const provider: Provider = existing
      ? { ...existing, apiKey: otherKey.trim() }
      : { id: uid(), name, type: 'openai', baseUrl: base, apiKey: otherKey.trim() };
    const providers = existing
      ? settings.providers.map((p) => (p.id === provider.id ? provider : p))
      : [...settings.providers, provider];
    // Make this the chat brain, keeping any existing lanes as backups after it.
    const rest = settings.roles.chat.filter(
      (l) => !(l.providerId === provider.id && l.model === trimmedModel),
    );
    const roles = {
      ...settings.roles,
      chat: [{ providerId: provider.id, model: trimmedModel }, ...rest],
    };
    onChange({ ...settings, providers, roles });
    try {
      const ok = await testProvider(provider, trimmedModel);
      setStatus('ok');
      setMessage(ok + ' You are all set.');
    } catch (e: any) {
      setStatus('error');
      setMessage(
        (e?.message ?? 'That connection did not work.') +
          ' I saved it anyway — you can fix it later in Settings → Providers, or go back and pick a different provider.',
      );
    }
  };

  const pickPreset = (i: number) => {
    setPreset(i);
    setBaseUrl(OPENAI_PRESETS[i].baseUrl);
    setModel(OPENAI_PRESETS[i].model);
    setStatus('idle');
    setMessage('');
  };

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/70 backdrop-blur-sm p-0 sm:p-6">
      <div className="fade-up w-full max-w-lg rounded-t-3xl sm:rounded-3xl bg-night-850 border border-blue-500/25 p-6 max-h-[92dvh] overflow-y-auto">
        {step === 'welcome' && (
          <div>
            <h2 className="text-2xl font-bold">Hey, I'm Lydia</h2>
            <p className="mt-3 text-slate-300 leading-relaxed">
              This is your own AI app. No subscription, no ads — it runs on an API key
              <em> you</em> own, so nobody can paywall me. You pick the provider:
            </p>
            <div className="mt-5 space-y-3">
              <button
                className="w-full text-left rounded-2xl border border-blue-400/40 bg-blue-600/15 hover:bg-blue-600/25 px-4 py-3.5"
                onClick={() => setStep('gemini')}
              >
                <span className="font-bold flex items-center gap-2"><SparklesIcon size={18} className="text-sky-300" /> Google Gemini — free</span>
                <span className="text-sm text-slate-300">
                  Easiest start. Free key, no credit card, includes voice.
                </span>
              </button>
              <button
                className="w-full text-left rounded-2xl border border-blue-500/30 hover:bg-blue-500/10 px-4 py-3.5"
                onClick={() => setStep('other')}
              >
                <span className="font-bold flex items-center gap-2"><PlugIcon size={18} className="text-sky-300" /> Another provider</span>
                <span className="text-sm text-slate-300">
                  Free options like Kilo (no key at all), OpenRouter, Groq and more —
                  or any OpenAI-style API you already have a key for.
                </span>
              </button>
              <button
                className="w-full text-left rounded-2xl border border-slate-500/30 hover:bg-slate-500/10 px-4 py-3.5"
                onClick={onDone}
              >
                <span className="font-bold flex items-center gap-2"><EyeIcon size={18} className="text-slate-300" /> Skip — look around first</span>
                <span className="text-sm text-slate-300">
                  Explore the app now, add a provider whenever you're ready in Settings.
                </span>
              </button>
            </div>
            <p className={hintCls + ' mt-4'}>
              Keys are stored only on this device and sent only to the provider you pick.
              You can add more providers later and Lydia will auto-switch if one hits a limit.
            </p>
          </div>
        )}

        {step === 'gemini' && (
          <div>
            <h2 className="text-2xl font-bold">Get your free Gemini key</h2>
            <ol className="mt-4 space-y-3 text-slate-300 leading-relaxed list-decimal pl-5">
              <li>
                Open{' '}
                <a
                  className="text-sky-300 underline"
                  href="https://aistudio.google.com/apikey"
                  target="_blank"
                  rel="noreferrer"
                >
                  aistudio.google.com/apikey
                </a>{' '}
                and sign in with your Google account.
              </li>
              <li>
                Tap <strong className="text-white">Create API key</strong>. If it asks about a
                project, pick the default one it offers.
              </li>
              <li>Copy the whole key it shows you.</li>
              <li>Come back here and paste it below.</li>
            </ol>
            <p className={hintCls + ' mt-3'}>
              It's free and doesn't need a credit card. Heads up: on Google's free tier, what
              you send may be used to improve their products — so keep truly private stuff out
              until you add another provider.
            </p>
            <label className={labelCls + ' mt-5'}>Paste your Gemini API key</label>
            <input
              className={inputCls}
              value={key}
              onChange={(e) => setKey(e.target.value)}
              placeholder="Paste key here"
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
            />
            {statusBox}
            <div className="mt-6 flex gap-3">
              {status === 'ok' ? (
                <button className={btnPrimary + ' flex-1'} onClick={onDone}>
                  Start chatting
                </button>
              ) : (
                <button
                  className={btnPrimary + ' flex-1'}
                  disabled={status === 'testing'}
                  onClick={saveGeminiAndTest}
                >
                  {status === 'testing' ? 'Testing…' : 'Save & test my key'}
                </button>
              )}
              <button
                className={btnGhost}
                onClick={() => {
                  setStatus('idle');
                  setMessage('');
                  setStep('welcome');
                }}
              >
                Back
              </button>
            </div>
            <button className="mt-3 w-full text-sm text-slate-400 underline" onClick={onDone}>
              Skip for now — I'll add a provider later
            </button>
          </div>
        )}

        {step === 'other' && (
          <div>
            <h2 className="text-2xl font-bold">Connect your provider</h2>
            <p className="mt-3 text-slate-300 leading-relaxed">
              Pick a preset or type your own address. Anything with an OpenAI-style API works.
            </p>
            <div className="mt-4 flex flex-wrap gap-2">
              {OPENAI_PRESETS.map((p, i) => (
                <button
                  key={p.name}
                  className={
                    'rounded-full px-4 py-2 text-sm font-semibold border ' +
                    (preset === i
                      ? 'bg-blue-600 border-blue-500 text-white'
                      : 'border-blue-500/30 text-slate-300')
                  }
                  onClick={() => pickPreset(i)}
                >
                  {p.name}
                </button>
              ))}
            </div>
            <p className={hintCls + ' mt-3'}>{OPENAI_PRESETS[preset].hint}</p>
            {OPENAI_PRESETS[preset].keyUrl && (
              <div className="mt-2">
                <GetKeyLink url={OPENAI_PRESETS[preset].keyUrl!} />
              </div>
            )}
            <label className={labelCls + ' mt-4'}>Provider address (base URL)</label>
            <input
              className={inputCls}
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              placeholder="https://openrouter.ai/api/v1"
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
            />
            <label className={labelCls + ' mt-4'}>API key</label>
            <input
              className={inputCls}
              value={otherKey}
              onChange={(e) => setOtherKey(e.target.value)}
              placeholder="Paste key here (blank is OK for Kilo and local setups)"
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
            />
            <label className={labelCls + ' mt-4'}>Model name</label>
            <input
              className={inputCls}
              value={model}
              onChange={(e) => setModel(e.target.value)}
              placeholder="Exact model name from the provider"
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
            />
            <p className={hintCls + ' mt-2'}>
              Voice in/out uses Gemini if you add it later; until then the app uses your
              device's built-in voice for speaking.
            </p>
            {statusBox}
            <div className="mt-6 flex gap-3">
              {status === 'ok' ? (
                <button className={btnPrimary + ' flex-1'} onClick={onDone}>
                  Start chatting
                </button>
              ) : (
                <button
                  className={btnPrimary + ' flex-1'}
                  disabled={status === 'testing'}
                  onClick={saveOtherAndTest}
                >
                  {status === 'testing' ? 'Testing…' : 'Save & test connection'}
                </button>
              )}
              <button
                className={btnGhost}
                onClick={() => {
                  setStatus('idle');
                  setMessage('');
                  setStep('welcome');
                }}
              >
                Back
              </button>
            </div>
            <button className="mt-3 w-full text-sm text-slate-400 underline" onClick={onDone}>
              Skip for now — I'll add a provider later
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

/* ---------------- Settings ---------------- */

type Tab = 'providers' | 'local' | 'roles' | 'character' | 'memory' | 'data';

export function SettingsScreen({
  settings,
  onChange,
  memories,
  onMemories,
  onClose,
  onWipe,
  onImport,
}: {
  settings: Settings;
  onChange: (s: Settings) => void;
  memories: Memory[];
  onMemories: (m: Memory[]) => void;
  onClose: () => void;
  onWipe: () => void;
  onImport: (data: any) => boolean;
}) {
  const [tab, setTab] = useState<Tab>('providers');
  const tabs: { id: Tab; label: string; icon: React.ReactNode }[] = [
    { id: 'providers', label: 'Providers', icon: <PlugIcon size={15} /> },
    { id: 'local', label: 'On-device model', icon: <CpuIcon size={15} /> },
    { id: 'roles', label: 'Models & Voice', icon: <SlidersIcon size={15} /> },
    { id: 'character', label: 'Character', icon: <UserIcon size={15} /> },
    { id: 'memory', label: 'Memory', icon: <BrainIcon size={15} /> },
    { id: 'data', label: 'Your Data', icon: <DatabaseIcon size={15} /> },
  ];
  return (
    <ToastProvider>
    <div className="fixed inset-0 z-40 bg-night-950/95 backdrop-blur flex flex-col">
      <div className="flex items-center gap-3 px-4 py-3 border-b border-blue-500/20 pt-[max(0.75rem,env(safe-area-inset-top))]">
        <button
          onClick={onClose}
          className="rounded-full border border-blue-500/30 w-9 h-9 grid place-items-center text-slate-200 hover:bg-blue-500/10 transition-colors"
          aria-label="Back to chat"
        >
          <ArrowLeftIcon size={18} />
        </button>
        <h2 className="text-lg font-bold">Settings</h2>
      </div>
      <div className="flex gap-2 px-4 py-3 overflow-x-auto">
        {tabs.map((t) => (
          <button
            key={t.id}
            onClick={() => setTab(t.id)}
            className={
              'whitespace-nowrap rounded-full px-4 py-2 text-sm font-semibold border inline-flex items-center gap-1.5 transition-colors ' +
              (tab === t.id
                ? 'bg-blue-600 border-blue-500 text-white'
                : 'border-blue-500/30 text-slate-300')
            }
          >
            {t.icon} {t.label}
          </button>
        ))}
      </div>
      <div className="flex-1 overflow-y-auto px-4 pb-10">
        <div className="max-w-2xl mx-auto min-w-0">
          {tab === 'providers' && <ProvidersTab settings={settings} onChange={onChange} />}
          {tab === 'local' && <LocalModelTab settings={settings} onChange={onChange} />}
          {tab === 'roles' && <RolesTab settings={settings} onChange={onChange} />}
          {tab === 'character' && <CharacterTab settings={settings} onChange={onChange} />}
          {tab === 'memory' && <MemoryTab memories={memories} onMemories={onMemories} />}
          {tab === 'data' && (
            <DataTab settings={settings} memories={memories} onWipe={onWipe} onImport={onImport} />
          )}
        </div>
      </div>
    </div>
    </ToastProvider>
  );
}

function ProvidersTab({
  settings,
  onChange,
}: {
  settings: Settings;
  onChange: (s: Settings) => void;
}) {
  const toast = useToast();
  const update = (id: string, patch: Partial<Provider>) =>
    onChange({
      ...settings,
      providers: settings.providers.map((p) => (p.id === id ? { ...p, ...patch } : p)),
    });

  const remove = (id: string) => {
    const providers = settings.providers.filter((p) => p.id !== id);
    const roles = { ...settings.roles };
    (Object.keys(roles) as Role[]).forEach((r) => {
      roles[r] = roles[r].filter((l) => l.providerId !== id);
    });
    onChange({ ...settings, providers, roles });
    toast('Provider removed');
  };

  const add = (type: 'gemini' | 'openai') => {
    const p: Provider = {
      id: uid(),
      name: type === 'gemini' ? 'Gemini' : 'New provider',
      type,
      baseUrl: type === 'openai' ? 'https://openrouter.ai/api/v1' : '',
      apiKey: '',
    };
    onChange({ ...settings, providers: [...settings.providers, p] });
    toast(`Added ${p.name}`);
  };

  // One-tap free providers: adds the provider and puts it in the chat
  // fallback chain as a backup, so it actually gets used when the main
  // brain hits a limit. Kilo needs no key; the others just need a key pasted.
  const addPreset = (preset: (typeof OPENAI_PRESETS)[number]) => {
    const existing = settings.providers.find(
      (p) => p.type === 'openai' && p.baseUrl.trim().replace(/\/+$/, '') === preset.baseUrl,
    );
    const provider: Provider = existing ?? {
      id: uid(),
      name: preset.name.replace(/\s*\(.*\)\s*$/, ''),
      type: 'openai',
      baseUrl: preset.baseUrl,
      apiKey: '',
    };
    const providers = existing ? settings.providers : [...settings.providers, provider];
    const alreadyLane = settings.roles.chat.some(
      (l) => l.providerId === provider.id && l.model === preset.model,
    );
    const roles = alreadyLane
      ? settings.roles
      : {
          ...settings.roles,
          chat: [...settings.roles.chat, { providerId: provider.id, model: preset.model }],
        };
    onChange({ ...settings, providers, roles });
    toast(
      existing && alreadyLane
        ? `${provider.name} is already added`
        : `Added ${provider.name} as a backup brain`,
    );
  };

  return (
    <div className="space-y-4 min-w-0">
      <p className={hintCls}>
        A provider is a service that runs the AI brain. There are lots of free ones —
        Kilo needs no key at all, and OpenRouter, Requesty, NVIDIA NIM, Groq and
        Cloudflare all have free tiers. Add a few and Lydia will automatically switch
        to a backup if one hits its limit, so you never have to switch by hand.
        Keys are stored only on this device.
      </p>
      <section className="rounded-2xl bg-night-850 border border-blue-500/20 p-4">
        <h3 className="font-bold">Add a free provider (one tap)</h3>
        <p className={hintCls + ' mt-1'}>
          Adds it as a backup brain. Then paste its key below if it needs one
          (Kilo doesn't), and reorder anytime in Models &amp; Voice.
        </p>
        <div className="mt-3 grid gap-2">
          {OPENAI_PRESETS.slice(0, 6).map((preset) => {
            const added = settings.providers.some(
              (p) => p.type === 'openai' && p.baseUrl.trim().replace(/\/+$/, '') === preset.baseUrl,
            );
            return (
              <div
                key={preset.name}
                className="flex flex-wrap items-center gap-2 rounded-xl bg-night-900 border border-blue-500/15 px-3 py-2.5 min-w-0"
              >
                <span className="flex-1 min-w-[140px] font-medium text-[15px] break-words">
                  {preset.name}
                  {added && <span className="text-emerald-300 text-sm font-semibold inline-flex items-center gap-1"> · Added <CheckIcon size={14} /></span>}
                </span>
                {preset.keyUrl && <GetKeyLink url={preset.keyUrl} />}
                <button
                  className={btnPrimary + ' shrink-0 !px-3.5 !py-1.5 text-sm'}
                  onClick={() => addPreset(preset)}
                >
                  {added ? 'Add again' : <span className="inline-flex items-center gap-1"><PlusIcon size={14} /> Add</span>}
                </button>
              </div>
            );
          })}
        </div>
      </section>
      {settings.providers.map((p) => (
        <ProviderCard
          key={p.id}
          provider={p}
          testModel={settings.roles.chat.find((l) => l.providerId === p.id)?.model}
          onUpdate={(patch) => update(p.id, patch)}
          onRemove={() => remove(p.id)}
          canRemove={settings.providers.length > 1}
        />
      ))}
      <div className="flex gap-3">
        <button className={btnGhost + ' flex-1'} onClick={() => add('gemini')}>
          + Add Gemini
        </button>
        <button className={btnGhost + ' flex-1'} onClick={() => add('openai')}>
          + Add other provider
        </button>
      </div>
      <p className={hintCls}>
        “Other provider” means any service with an OpenAI-style address — the free ones
        above, or a local setup running on your own computer. You'll paste its address
        and key (Kilo and local setups can leave the key blank).
      </p>
    </div>
  );
}

function ProviderCard({
  provider,
  testModel,
  onUpdate,
  onRemove,
  canRemove,
}: {
  provider: Provider;
  testModel?: string;
  onUpdate: (patch: Partial<Provider>) => void;
  onRemove: () => void;
  canRemove: boolean;
}) {
  const [showKey, setShowKey] = useState(false);
  const [testState, setTestState] = useState<'idle' | 'testing' | 'ok' | 'error'>('idle');
  const [testMsg, setTestMsg] = useState('');

  const runTest = async () => {
    setTestState('testing');
    setTestMsg('Checking…');
    try {
      setTestMsg(await testProvider({ ...provider, apiKey: provider.apiKey.trim(), baseUrl: provider.baseUrl.trim() }, testModel));
      setTestState('ok');
    } catch (e: any) {
      setTestMsg(e?.message ?? 'Test failed.');
      setTestState('error');
    }
  };

  const keyUrl = keyUrlForProvider(provider);
  return (
    <section className="rounded-2xl bg-night-850 border border-blue-500/20 p-4 space-y-3 min-w-0 overflow-hidden">
      <div className="flex items-center gap-2 min-w-0">
        <span className="shrink-0 text-xs font-bold uppercase tracking-wide rounded-full bg-blue-600/25 text-sky-200 px-2.5 py-1">
          {provider.type === 'gemini' ? 'Gemini' : 'OpenAI-style'}
        </span>
        <input
          className="flex-1 min-w-0 bg-transparent font-bold text-[16px] outline-none border-b border-transparent focus:border-sky-400/60 px-1 py-0.5"
          value={provider.name}
          onChange={(e) => onUpdate({ name: e.target.value })}
          aria-label="Provider name"
        />
        {canRemove && (
          <button
            className="shrink-0 text-red-300 text-sm font-medium px-2 py-1 rounded-lg border border-red-500/30"
            onClick={() => {
              if (confirm(`Remove ${provider.name}? Its key will be deleted from this device.`)) onRemove();
            }}
          >
            Remove
          </button>
        )}
      </div>

      {provider.type === 'openai' && (
        <div>
          <label className={labelCls}>Provider address (base URL)</label>
          <input
            className={inputCls}
            value={provider.baseUrl}
            onChange={(e) => onUpdate({ baseUrl: e.target.value })}
            onBlur={(e) => onUpdate({ baseUrl: e.target.value.trim() })}
            placeholder="https://openrouter.ai/api/v1"
            autoCapitalize="off"
            spellCheck={false}
          />
          <p className={hintCls + ' mt-1'}>
            The address the provider gives you for API access. It usually ends in /v1.
          </p>
        </div>
      )}

      <div>
        <label className={labelCls}>API key</label>
        <div className="flex gap-2 min-w-0">
          <input
            className={inputCls + ' flex-1 min-w-0'}
            type={showKey ? 'text' : 'password'}
            value={provider.apiKey}
            onChange={(e) => onUpdate({ apiKey: e.target.value.trim() })}
            placeholder="Paste key here"
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
          />
          <button className={btnGhost + ' shrink-0'} onClick={() => setShowKey(!showKey)}>
            {showKey ? 'Hide' : 'Show'}
          </button>
        </div>
        {keyUrl && !provider.apiKey.trim() && (
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <GetKeyLink url={keyUrl} />
            <span className={hintCls}>
              Opens the exact key page — sign in if it asks, create/copy the key, come back and paste it here.
            </span>
          </div>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-3 min-w-0">
        <button className={btnPrimary + ' shrink-0'} disabled={testState === 'testing'} onClick={runTest}>
          {testState === 'testing' ? 'Testing…' : 'Test connection'}
        </button>
        {testMsg && (
          <span className={'text-sm break-words min-w-0 ' + (testState === 'ok' ? 'text-emerald-300' : testState === 'error' ? 'text-red-300' : 'text-slate-300')}>
            {testMsg}
          </span>
        )}
      </div>
    </section>
  );
}

function LaneChain({
  title,
  explain,
  role,
  settings,
  onChange,
  children,
}: {
  title: React.ReactNode;
  explain: string;
  role: Role;
  settings: Settings;
  onChange: (s: Settings) => void;
  children?: React.ReactNode;
}) {
  const toast = useToast();
  const lanes = settings.roles[role];
  const setLanes = (next: Lane[]) =>
    onChange({ ...settings, roles: { ...settings.roles, [role]: next } });

  // Drag-to-reorder: hold the grip handle (or long-press the row label) and drag.
  const [drag, setDrag] = useState<{ from: number; over: number; dy: number } | null>(null);
  const rowRefs = useRef<(HTMLDivElement | null)[]>([]);
  const dragState = useRef<{ from: number; startY: number; heights: number[] } | null>(null);

  const onHandleDown = (i: number) => (e: React.PointerEvent) => {
    e.preventDefault();
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
    const heights = rowRefs.current.map((r) => (r ? r.offsetHeight + 8 : 64));
    dragState.current = { from: i, startY: e.clientY, heights };
    setDrag({ from: i, over: i, dy: 0 });
  };
  const onHandleMove = (e: React.PointerEvent) => {
    const d = dragState.current;
    if (!d) return;
    const dy = e.clientY - d.startY;
    // Work out which slot the dragged row's center is over.
    let acc = 0;
    const tops = d.heights.map((h) => {
      const t = acc;
      acc += h;
      return t;
    });
    const center = tops[d.from] + d.heights[d.from] / 2 + dy;
    let over = d.from;
    tops.forEach((t, j) => {
      if (center > t) over = j;
    });
    setDrag({ from: d.from, over, dy });
  };
  const onHandleUp = () => {
    const d = dragState.current;
    dragState.current = null;
    if (!d || !drag) return setDrag(null);
    if (drag.over !== d.from) {
      const next = [...lanes];
      const [moved] = next.splice(d.from, 1);
      next.splice(drag.over, 0, moved);
      setLanes(next);
      toast(drag.over === 0 ? 'Now the 1st try' : `Moved to backup ${drag.over}`);
    }
    setDrag(null);
  };

  return (
    <section className="rounded-2xl bg-night-850 border border-blue-500/20 p-4 min-w-0">
      <h3 className="font-bold">{title}</h3>
      <p className={hintCls + ' mt-1'}>{explain}</p>
      <p className={hintCls + ' mt-1 flex items-center gap-1.5'}>Hold the <GripIcon size={14} className="inline shrink-0" /> handle and drag to reorder — top is tried first.</p>
      <div className="mt-3 space-y-2">
        {lanes.map((lane, i) => {
          const isDragged = drag?.from === i;
          const shift =
            drag && !isDragged
              ? i > drag.from && i <= drag.over
                ? -(rowRefs.current[drag.from]?.offsetHeight ?? 64) - 8
                : i < drag.from && i >= drag.over
                  ? (rowRefs.current[drag.from]?.offsetHeight ?? 64) + 8
                  : 0
              : 0;
          return (
            <div
              key={i}
              ref={(el) => {
                rowRefs.current[i] = el;
              }}
              className={
                'rounded-xl bg-night-900 border p-2.5 min-w-0 ' +
                (isDragged
                  ? 'border-sky-400/70 shadow-lg shadow-black/50 relative z-10'
                  : 'border-blue-500/15')
              }
              style={{
                transform: isDragged
                  ? `translateY(${drag.dy}px) scale(1.02)`
                  : shift
                    ? `translateY(${shift}px)`
                    : undefined,
                transition: isDragged ? 'none' : 'transform 150ms ease',
                touchAction: isDragged ? 'none' : undefined,
              }}
            >
              <div className="flex items-center gap-2 min-w-0">
                <button
                  className="shrink-0 cursor-grab active:cursor-grabbing text-slate-500 hover:text-slate-300 px-1 py-2 select-none transition-colors"
                  style={{ touchAction: 'none' }}
                  onPointerDown={onHandleDown(i)}
                  onPointerMove={onHandleMove}
                  onPointerUp={onHandleUp}
                  onPointerCancel={onHandleUp}
                  aria-label="Drag to reorder"
                  title="Hold and drag to reorder"
                >
                  <GripIcon size={18} />
                </button>
                <span className="shrink-0 text-xs font-bold text-sky-300">
                  {i === 0 ? '1st try' : `Backup ${i}`}
                </span>
                <span className="flex-1" />
                <button
                  className="shrink-0 p-1.5 rounded-lg border border-red-500/30 text-red-300 hover:bg-red-500/10 transition-colors"
                  onClick={() => {
                    setLanes(lanes.filter((_, j) => j !== i));
                    toast('Backup removed');
                  }}
                  aria-label="Remove backup"
                >
                  <XIcon size={15} />
                </button>
              </div>
              <LaneEditor
                lane={lane}
                role={role}
                settings={settings}
                onLane={(next) => setLanes(lanes.map((l, j) => (j === i ? next : l)))}
              />
            </div>
          );
        })}
        {lanes.length === 0 && (
          <p className="text-sm text-amber-200 bg-amber-500/10 rounded-xl px-3 py-2">
            Nothing set here yet — add one below so this feature works.
          </p>
        )}
      </div>
      <button
        className={btnGhost + ' mt-3 w-full'}
        onClick={() => {
          const first = settings.providers[0];
          setLanes([
            ...lanes,
            {
              providerId: first?.id ?? '',
              model: modelSuggestions(first, role)[0] ?? '',
            },
          ]);
          toast('Backup added — pick its provider and model');
        }}
      >
        + Add a backup
      </button>
      {children}
    </section>
  );
}

/** Provider picker with a model dropdown underneath — no typing model names by hand. */
function LaneEditor({
  lane,
  role,
  settings,
  onLane,
}: {
  lane: Lane;
  role: Role;
  settings: Settings;
  onLane: (lane: Lane) => void;
}) {
  const provider = settings.providers.find((p) => p.id === lane.providerId);
  const [deviceVoices, setDeviceVoices] = useState<SpeechSynthesisVoice[]>(() => getDeviceVoices());
  useEffect(() => {
    if (lane.providerId !== DEVICE_TTS_ID) return;
    let cancelled = false;
    whenVoicesReady().then((v) => {
      if (!cancelled) setDeviceVoices(v);
    });
    return () => {
      cancelled = true;
    };
  }, [lane.providerId]);
  const curated = modelSuggestions(provider, role);
  const [fetched, setFetched] = useState<string[]>([]);
  const [fetchState, setFetchState] = useState<'idle' | 'loading' | 'error'>('idle');
  const [custom, setCustom] = useState(false);

  // For OpenAI-style providers, pull the live model list (free ones first).
  useEffect(() => {
    setFetched([]);
    setFetchState('idle');
    setCustom(false);
    if (!provider || provider.type !== 'openai') return;
    let cancelled = false;
    setFetchState('loading');
    fetchProviderModels(provider)
      .then((ids) => {
        if (cancelled) return;
        const relevant =
          role === 'stt'
            ? ids.filter((m) => /whisper|transcri/i.test(m))
            : role === 'tts'
              ? ids.filter((m) => /tts|speech/i.test(m))
              : ids.filter((m) => !/whisper/i.test(m));
        setFetched(relevant.slice(0, 300));
        setFetchState('idle');
      })
      .catch(() => {
        if (!cancelled) setFetchState('error');
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [provider?.id, provider?.baseUrl]);

  const models = [...new Set([...curated, ...fetched])];
  const inList = models.includes(lane.model);
  const showCustom = custom || (lane.model !== '' && !inList && fetchState !== 'loading');

  const pickProvider = (providerId: string) => {
    if (providerId === DEVICE_TTS_ID || providerId === DEVICE_STT_ID) {
      onLane({ providerId, model: '' });
      return;
    }
    const next = settings.providers.find((p) => p.id === providerId);
    const firstModel = modelSuggestions(next, role)[0] ?? '';
    onLane({ providerId, model: firstModel });
  };

  const selectCls =
    'w-full min-w-0 rounded-lg bg-night-800 border border-blue-500/25 px-2.5 py-2.5 text-sm outline-none focus:border-sky-400/70';

  return (
    <div className="mt-2 space-y-2 min-w-0">
      <div>
        <label className="block text-xs font-semibold text-slate-400 mb-1">Provider</label>
        <select
          className={selectCls}
          value={lane.providerId}
          onChange={(e) => pickProvider(e.target.value)}
          aria-label="Provider"
        >
          {settings.providers.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
          {role === 'tts' && hasDeviceTts() && (
            <option value={DEVICE_TTS_ID}>Device voice (free, offline)</option>
          )}
          {role === 'stt' && hasDeviceRecognition() && (
            <option value={DEVICE_STT_ID}>Device listening (free)</option>
          )}
        </select>
      </div>
      {lane.providerId === DEVICE_TTS_ID ? (
        <div>
          <label className="block text-xs font-semibold text-slate-400 mb-1">
            Device voice — Google's built-in phone voices are free, no key, no quota
          </label>
          <select
            className={selectCls}
            value={lane.model}
            onChange={(e) => onLane({ ...lane, model: e.target.value })}
            aria-label="Device voice"
          >
            <option value="">Automatic (best Google voice)</option>
            {deviceVoices.some(isGoogleVoice) && (
              <optgroup label="Google voices — free, on-device, no quota">
                {deviceVoices.filter(isGoogleVoice).map((v) => (
                  <option key={v.name} value={v.name}>
                    {v.name} ({v.lang})
                  </option>
                ))}
              </optgroup>
            )}
            <optgroup label="Other device voices">
              {deviceVoices.filter((v) => !isGoogleVoice(v)).map((v) => (
                <option key={v.name} value={v.name}>
                  {v.name} ({v.lang})
                </option>
              ))}
            </optgroup>
          </select>
          <p className={hintCls + ' mt-1'}>
            Speed and pitch sliders are in “Device voice” below.
          </p>
        </div>
      ) : lane.providerId === DEVICE_STT_ID ? (
        <p className={hintCls}>
          Uses your phone's built-in speech recognition — free, no key, no limit. When this is
          the 1st try (or the lanes above it can't run), tapping the mic listens with the device.
        </p>
      ) : (
      <div>
        <label className="block text-xs font-semibold text-slate-400 mb-1">
          Model{' '}
          {fetchState === 'loading' && <span className="text-slate-500">(loading list…)</span>}
          {fetchState === 'error' && models.length > 0 && (
            <span className="text-slate-500">(showing known models)</span>
          )}
        </label>
        <select
          className={selectCls}
          value={showCustom ? '__custom__' : lane.model}
          onChange={(e) => {
            if (e.target.value === '__custom__') setCustom(true);
            else {
              setCustom(false);
              onLane({ ...lane, model: e.target.value });
            }
          }}
          aria-label="Model"
        >
          {lane.model === '' && <option value="">Pick a model…</option>}
          {models.map((m) => (
            <option key={m} value={m}>
              {m}
            </option>
          ))}
          <option value="__custom__">Custom… (type it myself)</option>
        </select>
        {showCustom && (
          <input
            className="mt-2 w-full min-w-0 rounded-lg bg-night-800 border border-blue-500/25 px-2.5 py-2.5 text-sm outline-none focus:border-sky-400/70"
            value={lane.model}
            onChange={(e) => onLane({ ...lane, model: e.target.value })}
            placeholder="Exact model name from the provider"
            autoCapitalize="off"
            spellCheck={false}
            aria-label="Custom model name"
          />
        )}
        {models.length === 0 && fetchState !== 'loading' && (
          <p className={hintCls + ' mt-1'}>
            No model list for this provider yet — type the exact model name above.
          </p>
        )}
      </div>
      )}
    </div>
  );
}

function RolesTab({
  settings,
  onChange,
}: {
  settings: Settings;
  onChange: (s: Settings) => void;
}) {
  const toast = useToast();
  const [voiceTest, setVoiceTest] = useState<'idle' | 'loading' | 'playing' | 'error'>('idle');
  const [voiceMsg, setVoiceMsg] = useState('');
  const [cachedVoices, setCachedVoices] = useState<Set<string>>(new Set());
  const [deviceVoices, setDeviceVoices] = useState<SpeechSynthesisVoice[]>(() => getDeviceVoices());
  const [deviceTest, setDeviceTest] = useState<'idle' | 'playing'>('idle');

  const refreshCached = () =>
    listCachedPreviewKeys().then((keys) =>
      setCachedVoices(
        new Set(
          GEMINI_VOICES.filter((v) => keys.has(previewCacheKey(v.name, VOICE_PREVIEW_TEXT))).map(
            (v) => v.name,
          ),
        ),
      ),
    );
  useEffect(() => {
    refreshCached();
    let cancelled = false;
    whenVoicesReady().then((v) => {
      if (!cancelled) setDeviceVoices(v);
    });
    const off = onVoiceNotice((msg) => toast(msg));
    return () => {
      cancelled = true;
      off();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const selectedCached = cachedVoices.has(settings.voiceName);
  const hasGeminiKey = settings.providers.some((p) => p.type === 'gemini' && p.apiKey.trim());
  const ttsLanes = settings.roles.tts;
  const sttLanes = settings.roles.stt;
  const groqProvider = settings.providers.find(
    (p) => p.type === 'openai' && p.baseUrl.includes('api.groq.com'),
  );
  const setRoleLanes = (role: Role, lanes: Lane[]) =>
    onChange({ ...settings, roles: { ...settings.roles, [role]: lanes } });

  const testVoice = async () => {
    setVoiceTest('loading');
    setVoiceMsg(selectedCached ? 'Playing saved preview…' : 'Asking Gemini to speak…');
    try {
      const { blob, cached } = await previewGeminiVoice(settings, settings.voiceName);
      refreshCached();
      const url = URL.createObjectURL(blob);
      const audio = new Audio(url);
      audio.onended = () => {
        setVoiceTest('idle');
        setVoiceMsg(
          cached
            ? 'Saved preview — replaying it costs no quota.'
            : 'Saved on this device — hearing it again costs no quota.',
        );
        URL.revokeObjectURL(url);
      };
      setVoiceTest('playing');
      setVoiceMsg(cached ? 'Playing saved preview (free)…' : 'Playing…');
      await audio.play();
    } catch (e: any) {
      setVoiceTest('error');
      setVoiceMsg(e?.message ?? 'No voice came back. The device voice below always works.');
    }
  };

  const testDeviceVoice = async () => {
    if (deviceTest === 'playing') {
      stopDeviceSpeech();
      setDeviceTest('idle');
      return;
    }
    setDeviceTest('playing');
    const lane = ttsLanes.find((l) => l.providerId === DEVICE_TTS_ID);
    await speakDevice("Hi, I'm Lydia. This is my device voice — free and offline.", {
      voiceName: lane?.model || settings.deviceVoiceName || undefined,
      rate: settings.deviceVoiceRate,
      pitch: settings.deviceVoicePitch,
    });
    setDeviceTest('idle');
  };

  return (
    <div className="space-y-4">
      <p className={hintCls}>
        These are the brains Lydia uses. “1st try” is the main one; if it hits a limit or fails,
        she automatically switches to the backup — you never have to switch by hand. Pick a provider, then pick its model from the dropdown — no typing needed.
      </p>
      <LaneChain
        title={<span className="inline-flex items-center gap-2"><MessageIcon size={18} className="text-sky-300" /> Chat brain</span>}
        explain="The model that writes replies. Your on-device model or a free provider can carry this — Gemini's free tier runs out fast, so save it for voice."
        role="chat"
        settings={settings}
        onChange={onChange}
      />
      <LaneChain
        title={<span className="inline-flex items-center gap-2"><VolumeIcon size={18} className="text-sky-300" /> Voice out (speaking)</span>}
        explain="Turns Lydia's replies into speech. Gemini sounds best but its free tier runs out — when it does, she switches to the free device voice automatically instead of going silent."
        role="tts"
        settings={settings}
        onChange={onChange}
      >
        {hasDeviceTts() && !ttsLanes.some((l) => l.providerId === DEVICE_TTS_ID) && (
          <button
            className={btnGhost + ' mt-2 w-full inline-flex items-center justify-center gap-2'}
            onClick={() => {
              const deviceLane = { providerId: DEVICE_TTS_ID, model: '' };
              setRoleLanes('tts', hasGeminiKey ? [...ttsLanes, deviceLane] : [deviceLane, ...ttsLanes]);
              toast(
                hasGeminiKey
                  ? 'Device voice added as backup — free, offline, no limit'
                  : 'Device voice is now the 1st try — free, offline, no key needed',
              );
            }}
          >
            <SmartphoneIcon size={17} /> {hasGeminiKey ? 'Add device voice (free, offline) as backup' : 'Use device voice first (free, offline)'}
          </button>
        )}
      </LaneChain>
      <LaneChain
        title={<span className="inline-flex items-center gap-2"><MicIcon size={18} className="text-sky-300" /> Voice in (listening)</span>}
        explain="Turns your speech into text when you tap the microphone. Groq Whisper is free and accurate; device listening is free with no key at all."
        role="stt"
        settings={settings}
        onChange={onChange}
      >
        <div className="mt-2 space-y-2">
          {groqProvider &&
            !sttLanes.some((l) => l.providerId === groqProvider.id) && (
              <button
                className={btnGhost + ' w-full inline-flex items-center justify-center gap-2'}
                onClick={() => {
                  setRoleLanes('stt', [
                    ...sttLanes,
                    { providerId: groqProvider.id, model: 'whisper-large-v3-turbo' },
                  ]);
                  toast('Groq Whisper added for voice-in — free');
                }}
              >
                <MicIcon size={17} /> Add Groq Whisper (free) as voice-in backup
              </button>
            )}
          {hasDeviceRecognition() &&
            !sttLanes.some((l) => l.providerId === DEVICE_STT_ID) && (
              <button
                className={btnGhost + ' w-full inline-flex items-center justify-center gap-2'}
                onClick={() => {
                  setRoleLanes('stt', [...sttLanes, { providerId: DEVICE_STT_ID, model: '' }]);
                  toast('Device listening added — free, no key');
                }}
              >
                <SmartphoneIcon size={17} /> Add device listening (free) as backup
              </button>
            )}
        </div>
      </LaneChain>

      <section className="rounded-2xl bg-night-850 border border-blue-500/20 p-4">
        <h3 className="font-bold">Lydia's Gemini voice</h3>
        <p className={hintCls + ' mt-1'}>
          Pick the voice that sounds best to you. Kore is the closest match to Lydia's usual
          voice. Each preview is saved on this device after the first play, so hearing a voice
          again costs no free quota. Voices marked “saved” replay for free.
        </p>
        <div className="mt-3 flex flex-wrap gap-2">
          <select
            className="flex-1 min-w-[200px] rounded-xl bg-night-900 border border-blue-500/25 px-3 py-2.5"
            value={settings.voiceName}
            onChange={(e) => onChange({ ...settings, voiceName: e.target.value })}
            aria-label="Voice"
          >
            {GEMINI_VOICES.map((v) => (
              <option key={v.name} value={v.name}>
                {v.name} — {v.desc}
                {cachedVoices.has(v.name) ? ' · saved' : ''}
              </option>
            ))}
          </select>
          <button className={btnPrimary + ' inline-flex items-center gap-2'} disabled={voiceTest === 'loading'} onClick={testVoice}>
            {voiceTest === 'loading' ? (
              'Loading…'
            ) : (
              <>
                <PlayIcon size={16} /> {selectedCached ? 'Test voice (saved, free)' : 'Test voice'}
              </>
            )}
          </button>
        </div>
        {voiceMsg && (
          <p className={'mt-2 text-sm ' + (voiceTest === 'error' ? 'text-red-300' : 'text-slate-300')}>
            {voiceMsg}
          </p>
        )}
      </section>

      {hasDeviceTts() && (
        <section className="rounded-2xl bg-night-850 border border-blue-500/20 p-4">
          <h3 className="font-bold flex items-center gap-2"><SmartphoneIcon size={18} className="text-sky-300" /> Device voice (free, offline)</h3>
          <p className={hintCls + ' mt-1'}>
            These are Google's own voices from your phone's Google Speech Services — the nice
            ones, built in and free. They run on the phone, so they never touch your Gemini
            quota (different from the Gemini cloud voices above). No key, no limit, works
            offline — this is what Lydia falls back to when Gemini's free tier runs out.
          </p>
          <div className="mt-3 space-y-3">
            <div>
              <label className="block text-sm font-semibold text-slate-200 mb-1">
                Google voice
              </label>
              <select
                className="w-full min-w-0 rounded-xl bg-night-900 border border-blue-500/25 px-3 py-2.5"
                value={settings.deviceVoiceName}
                onChange={(e) => onChange({ ...settings, deviceVoiceName: e.target.value })}
                aria-label="Google device voice"
              >
                <option value="">Automatic (best Google voice)</option>
                {deviceVoices.some(isGoogleVoice) && (
                  <optgroup label="Google voices — free, on-device, no quota">
                    {deviceVoices.filter(isGoogleVoice).map((v) => (
                      <option key={v.name} value={v.name}>
                        {v.name} ({v.lang})
                      </option>
                    ))}
                  </optgroup>
                )}
                <optgroup label="Other device voices">
                  {deviceVoices.filter((v) => !isGoogleVoice(v)).map((v) => (
                    <option key={v.name} value={v.name}>
                      {v.name} ({v.lang})
                    </option>
                  ))}
                </optgroup>
              </select>
            </div>
            <label className="block">
              <span className="text-sm font-semibold text-slate-200">
                Speed — {settings.deviceVoiceRate.toFixed(2)}×
              </span>
              <input
                type="range"
                min={0.6}
                max={1.6}
                step={0.05}
                className="w-full accent-blue-600"
                value={settings.deviceVoiceRate}
                onChange={(e) =>
                  onChange({ ...settings, deviceVoiceRate: parseFloat(e.target.value) })
                }
                aria-label="Device voice speed"
              />
            </label>
            <label className="block">
              <span className="text-sm font-semibold text-slate-200">
                Pitch — {settings.deviceVoicePitch.toFixed(2)}×
              </span>
              <input
                type="range"
                min={0.6}
                max={1.6}
                step={0.05}
                className="w-full accent-blue-600"
                value={settings.deviceVoicePitch}
                onChange={(e) =>
                  onChange({ ...settings, deviceVoicePitch: parseFloat(e.target.value) })
                }
                aria-label="Device voice pitch"
              />
            </label>
            <button className={btnGhost + ' inline-flex items-center gap-2'} onClick={testDeviceVoice}>
              {deviceTest === 'playing' ? (
                <><StopIcon size={15} /> Stop</>
              ) : (
                <><PlayIcon size={16} /> Hear the device voice (free)</>
              )}
            </button>
            {deviceVoices.length === 0 && (
              <p className={hintCls}>
                No device voices reported yet — they usually appear after a moment, or after
                installing a voice in your phone's text-to-speech settings.
              </p>
            )}
          </div>
        </section>
      )}

      <section className="rounded-2xl bg-night-850 border border-blue-500/20 p-4">
        <h3 className="font-bold">Reply style</h3>
        <p className={hintCls + ' mt-1'}>
          Match how I sent it: type a message, get a text reply; talk to Lydia, she talks back
          (and you still get the text). Always speak reads every reply out loud. Never speak
          keeps replies text-only.
        </p>
        <select
          className="mt-3 w-full min-w-0 rounded-xl bg-night-900 border border-blue-500/25 px-3 py-2.5"
          value={settings.replyStyle ?? 'match'}
          onChange={(e) =>
            onChange({ ...settings, replyStyle: e.target.value as Settings['replyStyle'] })
          }
          aria-label="Reply style"
        >
          <option value="match">Match how I sent it (recommended)</option>
          <option value="always">Always speak</option>
          <option value="never">Never speak</option>
        </select>
      </section>
    </div>
  );
}

function CharacterTab({
  settings,
  onChange,
}: {
  settings: Settings;
  onChange: (s: Settings) => void;
}) {
  const c = settings.character;
  const set = (patch: Partial<typeof c>) =>
    onChange({ ...settings, character: { ...c, ...patch } });
  return (
    <div className="space-y-4">
      <p className={hintCls}>Who Lydia is. Changes apply to your next message.</p>
      <section className="rounded-2xl bg-night-850 border border-blue-500/20 p-4 space-y-4">
        <div>
          <label className={labelCls}>Name</label>
          <input className={inputCls} value={c.name} onChange={(e) => set({ name: e.target.value })} />
        </div>
        <div>
          <label className={labelCls}>Greeting</label>
          <input className={inputCls} value={c.greeting} onChange={(e) => set({ greeting: e.target.value })} />
          <p className={hintCls + ' mt-1'}>Shown when you start a fresh chat.</p>
        </div>
        <div>
          <label className={labelCls}>Personality</label>
          <textarea
            className={inputCls + ' min-h-[160px] leading-relaxed'}
            value={c.personality}
            onChange={(e) => set({ personality: e.target.value })}
          />
          <p className={hintCls + ' mt-1'}>
            Plain English is fine — describe how she should talk and act. This is sent to the AI
            at the start of every chat.
          </p>
        </div>
      </section>
    </div>
  );
}

function MemoryTab({
  memories,
  onMemories,
}: {
  memories: Memory[];
  onMemories: (m: Memory[]) => void;
}) {
  const toast = useToast();
  const [draft, setDraft] = useState('');
  const [editing, setEditing] = useState<string | null>(null);
  const [editText, setEditText] = useState('');

  const add = () => {
    const text = draft.trim();
    if (!text) return;
    onMemories([{ id: uid(), text, ts: Date.now() }, ...memories]);
    setDraft('');
    toast('Memory saved');
  };

  return (
    <div className="space-y-4">
      <p className={hintCls}>
        Things Lydia remembers about you between chats. She saves these when you say
        “remember…” in chat, and you can add, edit, or delete them here anytime. Nothing is
        hidden from you.
      </p>
      <div className="flex gap-2">
        <input
          className={inputCls}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && add()}
          placeholder="e.g. My favorite color is blue"
        />
        <button className={btnPrimary} onClick={add}>
          Add
        </button>
      </div>
      {memories.length === 0 && (
        <p className="text-slate-400 text-sm rounded-2xl border border-blue-500/20 bg-night-850 p-4">
          No memories yet. Try telling Lydia in chat: “Remember that I like my coffee black.”
        </p>
      )}
      <ul className="space-y-2">
        {memories.map((m) => (
          <li key={m.id} className="rounded-2xl bg-night-850 border border-blue-500/20 p-3.5">
            {editing === m.id ? (
              <div className="space-y-2">
                <textarea
                  className={inputCls}
                  value={editText}
                  onChange={(e) => setEditText(e.target.value)}
                  autoFocus
                />
                <div className="flex gap-2">
                  <button
                    className={btnPrimary}
                    onClick={() => {
                      onMemories(memories.map((x) => (x.id === m.id ? { ...x, text: editText.trim() } : x)));
                      setEditing(null);
                    }}
                  >
                    Save
                  </button>
                  <button className={btnGhost} onClick={() => setEditing(null)}>
                    Cancel
                  </button>
                </div>
              </div>
            ) : (
              <div className="flex items-start gap-3">
                <p className="flex-1 text-[15px] leading-relaxed">{m.text}</p>
                <button
                  className="text-sky-300 text-sm font-medium"
                  onClick={() => {
                    setEditing(m.id);
                    setEditText(m.text);
                  }}
                >
                  Edit
                </button>
                <button
                  className="text-red-300 text-sm font-medium"
                  onClick={() => onMemories(memories.filter((x) => x.id !== m.id))}
                >
                  Delete
                </button>
              </div>
            )}
            <p className="text-xs text-slate-500 mt-1.5">
              Saved {new Date(m.ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}
            </p>
          </li>
        ))}
      </ul>
      {memories.length > 0 && (
        <button
          className="w-full rounded-xl border border-red-500/40 text-red-200 py-2.5 font-medium"
          onClick={() => {
            if (confirm('Delete ALL memories? Lydia will forget everything saved here.')) onMemories([]);
          }}
        >
          Forget everything
        </button>
      )}
    </div>
  );
}

function DataTab({
  settings,
  memories,
  onWipe,
  onImport,
}: {
  settings: Settings;
  memories: Memory[];
  onWipe: () => void;
  onImport: (data: any) => boolean;
}) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [msg, setMsg] = useState('');
  const { canInstall, installed, install } = useInstallPrompt();

  const exportData = () => {
    const blob = new Blob(
      [JSON.stringify({ app: 'lydia', version: 1, settings, memories }, null, 2)],
      { type: 'application/json' },
    );
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'lydia-backup.json';
    a.click();
    URL.revokeObjectURL(url);
    setMsg('Backup downloaded. Keep it somewhere safe — it contains your API keys.');
  };

  const importData = async (file: File) => {
    try {
      const data = JSON.parse(await file.text());
      if (onImport(data)) setMsg('Backup restored. Welcome back.');
      else setMsg('That file does not look like a Lydia backup.');
    } catch {
      setMsg('Could not read that file. Make sure it is a Lydia backup (.json).');
    }
  };

  return (
    <div className="space-y-4">
      <section className="rounded-2xl bg-night-850 border border-blue-500/20 p-4 space-y-3">
        <h3 className="font-bold flex items-center gap-2"><DownloadIcon size={18} className="text-sky-300" /> Install app</h3>
        {installed ? (
          <p className={hintCls}>You're using the installed app. Nice.</p>
        ) : canInstall ? (
          <>
            <p className={hintCls}>
              Install Lydia on this device — home-screen icon, full-screen, works offline
              for opening and reading your chats.
            </p>
            <button className={btnPrimary + ' inline-flex items-center gap-2'} onClick={install}>
              <DownloadIcon size={16} /> Install app
            </button>
          </>
        ) : (
          <p className={hintCls}>
            {isIos()
              ? 'On iPhone/iPad: open this page in Safari, tap the Share button, then “Add to Home Screen”.'
              : 'On Android: open this page in Chrome, tap the three-dot menu, then “Install app” or “Add to Home screen”. On a computer: look for the install icon in Chrome’s address bar.'}{' '}
            Installing needs the app to be hosted over HTTPS — if you opened it as a
            downloaded file, host it first (or ask whoever shared it for the link).
          </p>
        )}
      </section>
      <section className="rounded-2xl bg-night-850 border border-blue-500/20 p-4 space-y-3">
        <h3 className="font-bold">Where your stuff lives</h3>
        <p className={hintCls}>
          Everything — chats, memories, settings, and API keys — is stored only on this device,
          in the browser's local storage. There's no account and nothing is uploaded anywhere
          except your messages going to the provider you picked. When this becomes a real
          Android app, keys move into the phone's secure key storage.
        </p>
        <p className={hintCls}>
          Clearing your browser data would erase it, so grab a backup now and then.
        </p>
      </section>
      <section className="rounded-2xl bg-night-850 border border-blue-500/20 p-4 space-y-3">
        <h3 className="font-bold">Backup</h3>
        <div className="flex flex-wrap gap-3">
          <button className={btnPrimary + ' inline-flex items-center gap-2'} onClick={exportData}>
            <DownloadIcon size={16} /> Download backup
          </button>
          <button className={btnGhost} onClick={() => fileRef.current?.click()}>
            Restore from backup
          </button>
          <input
            ref={fileRef}
            type="file"
            accept="application/json,.json"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) importData(f);
              e.target.value = '';
            }}
          />
        </div>
        {msg && <p className="text-sm text-slate-300">{msg}</p>}
      </section>
      <section className="rounded-2xl bg-night-850 border border-red-500/25 p-4 space-y-3">
        <h3 className="font-bold text-red-200">Start over</h3>
        <p className={hintCls}>
          Deletes every chat, memory, setting, and API key from this device. There's no undo.
        </p>
        <button
          className="rounded-xl border border-red-500/50 text-red-200 px-4 py-2.5 font-semibold"
          onClick={() => {
            if (confirm('Really delete everything and start over?')) onWipe();
          }}
        >
          Delete everything
        </button>
      </section>
    </div>
  );
}

/* ---------------- On-device model (Android app) ---------------- */

const fmtGB = (bytes: number) =>
  bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.round(bytes / 1e6)} MB`;

function LocalModelTab({
  settings,
  onChange,
}: {
  settings: Settings;
  onChange: (s: Settings) => void;
}) {
  const native = isNativeApp();
  const [device, setDevice] = useState<DeviceInfo | null>(null);
  const [models, setModels] = useState<LocalModelInfo[]>([]);
  const [busyTier, setBusyTier] = useState<LocalTier | null>(null);
  const [progress, setProgress] = useState<{ tier: LocalTier; percent: number } | null>(null);
  const [msg, setMsg] = useState('');
  const [error, setError] = useState('');

  const refresh = async () => {
    try {
      setModels(await refreshLocalState());
    } catch {
      /* native bridge unavailable */
    }
  };

  useEffect(() => {
    if (!native) return;
    getDeviceInfo().then(setDevice);
    refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [native]);

  if (!native) {
    return (
      <div className="space-y-4">
        <section className="rounded-2xl bg-night-850 border border-blue-500/20 p-4 space-y-3">
          <h3 className="font-bold flex items-center gap-2"><BrainIcon size={18} className="text-sky-300" /> A brain that lives on your phone</h3>
          <p className={hintCls}>
            The Android app can download an AI model that runs entirely on your phone —
            free forever, private, and it works with no internet and no API key. Chat and
            voice chat use it first, and your cloud providers become the backup for hard
            questions and live calls.
          </p>
          <p className={hintCls}>
            You're using the web version right now, and browsers can't run these models.
            Install the Android app to unlock this. The three sizes:
          </p>
          <ul className="space-y-2">
            {LOCAL_TIERS.map((t) => (
              <li key={t.tier} className="rounded-xl bg-night-900 border border-blue-500/15 p-3">
                <span className="font-semibold">
                  {t.label} — {t.modelName}
                </span>{' '}
                <span className="text-slate-400 text-sm">({t.size} download)</span>
                <p className={hintCls + ' mt-0.5'}>{t.blurb}</p>
              </li>
            ))}
          </ul>
        </section>
      </div>
    );
  }

  const download = async (tier: LocalTier) => {
    setError('');
    setMsg('');
    setBusyTier(tier);
    setProgress({ tier, percent: 0 });
    try {
      await downloadLocalModel(tier, (percent) => setProgress({ tier, percent }));
      setMsg('Downloaded. Loading it into memory…');
      const backend = await loadLocalModel(tier);
      onChange({ ...settings, localTier: tier, localFirst: true });
      setMsg(
        `Ready — running on your phone's ${backend === 'gpu' ? 'GPU' : 'CPU'}. ` +
          'She now thinks on-device first and only uses the cloud as backup.',
      );
    } catch (e: any) {
      setError(e?.message ?? 'Download failed. Check your connection and try again.');
    } finally {
      setBusyTier(null);
      setProgress(null);
      refresh();
    }
  };

  const load = async (tier: LocalTier) => {
    setError('');
    setBusyTier(tier);
    try {
      const backend = await loadLocalModel(tier);
      onChange({ ...settings, localTier: tier });
      setMsg(`Loaded — running on the ${backend === 'gpu' ? 'GPU' : 'CPU'}.`);
    } catch (e: any) {
      setError(e?.message ?? 'Could not load the model.');
    } finally {
      setBusyTier(null);
      refresh();
    }
  };

  const unload = async () => {
    await unloadLocalModel();
    setMsg('Unloaded — that frees up memory. It reloads automatically when needed.');
    refresh();
  };

  const remove = async (tier: LocalTier, modelName: string) => {
    if (!confirm(`Delete ${modelName} from this phone? You can download it again anytime.`)) return;
    setBusyTier(tier);
    try {
      await deleteLocalModel(tier);
      setMsg(`${modelName} deleted.`);
    } catch (e: any) {
      setError(e?.message ?? 'Could not delete the model.');
    } finally {
      setBusyTier(null);
      refresh();
    }
  };

  return (
    <div className="space-y-4">
      <p className={hintCls}>
        Download an AI brain that runs entirely on this phone — free forever, private,
        works offline, no API key. When it's on, Lydia thinks on-device first and your
        cloud providers become the backup for hard questions and live calls.
        {device &&
          ` This phone (${device.model}, ${device.totalRamGB} GB RAM) is best matched to the ${
            LOCAL_TIERS.find((t) => t.tier === device.recommendedTier)?.label
          } size.`}
      </p>

      <label className="flex items-center justify-between gap-3 cursor-pointer rounded-2xl bg-night-850 border border-blue-500/20 p-4">
        <span>
          <span className="font-semibold block">Use on-device model first</span>
          <span className={hintCls}>
            Chat and voice chat run on the phone. If the model can't answer, she
            automatically falls back to your cloud providers.
          </span>
        </span>
        <input
          type="checkbox"
          className="w-6 h-6 accent-blue-600 shrink-0"
          checked={settings.localFirst}
          onChange={(e) => onChange({ ...settings, localFirst: e.target.checked })}
        />
      </label>

      {msg && <p className="text-sm text-emerald-300 bg-emerald-500/10 rounded-xl px-3 py-2">{msg}</p>}
      {error && <p className="text-sm text-red-300 bg-red-500/10 rounded-xl px-3 py-2">{error}</p>}

      {LOCAL_TIERS.map((t) => {
        const info = models.find((m) => m.tier === t.tier);
        const recommended = device?.recommendedTier === t.tier;
        const downloading = progress?.tier === t.tier;
        return (
          <section key={t.tier} className="rounded-2xl bg-night-850 border border-blue-500/20 p-4 space-y-2.5">
            <div className="flex items-center gap-2 flex-wrap">
              <h3 className="font-bold">
                {t.label} — {t.modelName}
              </h3>
              {recommended && (
                <span className="text-xs font-bold rounded-full bg-emerald-500/20 text-emerald-200 px-2.5 py-1">
                  Best for this phone
                </span>
              )}
              {info?.loaded && (
                <span className="text-xs font-bold rounded-full bg-blue-600/30 text-sky-200 px-2.5 py-1">
                  Loaded · {info.backend === 'gpu' ? 'GPU' : 'CPU'}
                </span>
              )}
              {settings.localTier === t.tier && info?.downloaded && (
                <span className="text-xs font-bold rounded-full bg-slate-500/25 text-slate-200 px-2.5 py-1">
                  Selected
                </span>
              )}
            </div>
            <p className={hintCls}>
              {t.blurb} Download size {info ? fmtGB(info.sizeBytes) : t.size} — Wi-Fi recommended.
            </p>
            {downloading && (
              <div>
                <div className="h-2.5 rounded-full bg-night-900 overflow-hidden">
                  <div
                    className="h-full bg-blue-500 transition-all"
                    style={{ width: `${progress?.percent ?? 0}%` }}
                  />
                </div>
                <p className={hintCls + ' mt-1'}>
                  Downloading… {progress?.percent ?? 0}% — you can leave this screen; it
                  keeps going while the app is open, and resumes if interrupted.
                </p>
              </div>
            )}
            <div className="flex flex-wrap gap-2.5">
              {!info?.downloaded && !downloading && (
                <button className={btnPrimary + ' inline-flex items-center gap-2'} disabled={busyTier !== null} onClick={() => download(t.tier)}>
                  <DownloadIcon size={16} /> Download {t.size}
                </button>
              )}
              {downloading && (
                <button className={btnGhost} onClick={() => cancelLocalDownload()}>
                  Cancel download
                </button>
              )}
              {info?.downloaded && !info.loaded && (
                <button className={btnPrimary} disabled={busyTier !== null} onClick={() => load(t.tier)}>
                  {busyTier === t.tier ? 'Loading…' : 'Load & use this one'}
                </button>
              )}
              {info?.loaded && (
                <button className={btnGhost} onClick={unload}>
                  Unload
                </button>
              )}
              {info?.downloaded && (
                <button
                  className="rounded-xl border border-red-500/40 text-red-200 px-4 py-2.5 font-medium disabled:opacity-50"
                  disabled={busyTier !== null}
                  onClick={() => remove(t.tier, t.modelName)}
                >
                  Delete
                </button>
              )}
            </div>
          </section>
        );
      })}
      <p className={hintCls}>
        Honest expectations: on-device models are great at chat, commands, and everyday
        questions, and okay at small code snippets. For heavy coding or deep reasoning,
        the cloud backup lanes still win — that's why both exist.
      </p>
    </div>
  );
}
