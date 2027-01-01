import { Component, createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import {
  DEVICE_STT_ID,
  DEVICE_TTS_ID,
  LOCAL_TTS_KOKORO_ID,
  LOCAL_TTS_PIPER_ID,
  LOCAL_TTS_SUPERTONIC_ID,
  LOCAL_TTS_ZIPVOICE_ID,
  GEMINI_CHAT_MODELS,
  GEMINI_STT_MODELS,
  GEMINI_TTS_MODELS,
  GEMINI_VOICES,
  GEMINI_KEY_URL,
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
  DownloadIcon, GripIcon, KeyIcon, MessageIcon, MicIcon, PlayIcon,
  PlugIcon, PlusIcon, SlidersIcon, SmartphoneIcon, StopIcon,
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
import {
  CLONE_PROMPT_TEXT,
  ClonedVoice,
  KOKORO_VOICES,
  SUPERTONIC_VOICES,
  LOCAL_VOICE_ENGINES,
  LocalVoiceEngine,
  LocalVoiceModelInfo,
  cancelLocalVoiceDownload,
  deleteLocalVoice,
  deleteClonedVoice,
  downloadLocalVoice,
  hasLocalVoices,
  importCloneAudioFile,
  listClonedVoices,
  saveClonedVoice,
  startCloneRecording,
  refreshLocalVoiceState,
  speakLocalDetailed,
  stopLocalSpeech,
} from './localTts';
import {
  DEVICE_COMMAND_EXAMPLES,
  DeviceCapabilities,
  InstalledApp,
  executeDeviceCommand,
  getDeviceCapabilities,
  hasDeviceControl,
  listInstalledApps,
  LearnedSkill,
  loadLearnedSkills,
  deleteLearnedSkill,
  describeCommand,
  getDefaultMusicApp,
  setDefaultMusicApp,
} from './deviceControl';
import {
  isDefaultAssistant, requestAssistantRole, wakeWordStatus, startWakeWord, stopWakeWord,
  speakerStatus, enrollSpeaker, verifySpeaker, deleteSpeakerEnrollment,
  setWakeWordWanted, setSensitivity, WakeWordStatus, SpeakerStatus,
  syncWakeWordSettings, wakeSensitivityLabel, clampWakeSensitivity,
} from './assistant';
import { PhoneControlSettings } from './phone';
import {
  getAutomationStatus, openAccessibilitySettings, openNotificationSettings, setKillSwitch,
  listRoutines, saveRoutine, deleteRoutine, describeRoutine, Routine, AutomationStatus,
  listGeofences, saveGeofence, deleteGeofence, requestLocationPermission, checkGeofences, Geofence,
  listNotifications, PhoneNotification,
} from './automation';
import { parseDeviceCommand } from './deviceControl';

const inputCls =
  'w-full min-w-0 glass-inset rounded-2xl px-4 py-3 text-[15px] text-neutral-50 placeholder:text-neutral-500 outline-none focus:border-white/50 transition-colors';
const labelCls = 'block text-sm font-semibold text-neutral-200 mb-1.5';
const hintCls = 'text-[13px] text-neutral-400 leading-relaxed';
const btnPrimary =
  'rounded-full bg-white hover:bg-neutral-200 active:bg-neutral-300 text-black shadow-[inset_0_1px_0_rgba(255,255,255,0.9),0_10px_28px_rgba(255,255,255,0.12)] font-semibold px-5 py-2.5 disabled:opacity-40 transition-colors';
const btnGhost =
  'glass-chip rounded-full text-neutral-100 px-5 py-2.5 font-medium disabled:opacity-40';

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
          className="fade-up fixed left-1/2 -translate-x-1/2 bottom-[max(1.25rem,env(safe-area-inset-bottom))] z-[70] max-w-[92vw] rounded-full bg-white text-black font-semibold text-sm px-5 py-3 shadow-[0_18px_44px_rgba(0,0,0,0.65)] text-center inline-flex items-center gap-2"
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
      className="glass-chip inline-flex items-center gap-1 rounded-full text-neutral-100 text-sm font-semibold px-4 py-2"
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


/** Per-tab safety net: a crash in one settings tab shows a message, not a blank page. */
class TabErrorBoundary extends Component<
  { label: string; children: React.ReactNode },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  componentDidCatch(error: Error) {
    console.error(`Settings tab "${this.props.label}" crashed:`, error);
  }
  render() {
    if (this.state.error) {
      return (
        <div className="glass-card rounded-[1.75rem] border-red-500/30 p-5">
          <h3 className="font-bold text-red-200">{this.props.label} hit a snag</h3>
          <p className={hintCls + ' mt-1'}>
            This page failed to load, but your chats and other settings are fine. Try another
            tab, or close and reopen Settings. If it keeps happening, screenshot this message.
          </p>
          <p className="mt-2 text-xs text-neutral-300/80 break-words">
            {String(this.state.error?.message ?? this.state.error)}
          </p>
          <button
            className={btnGhost + ' mt-3'}
            onClick={() => this.setState({ error: null })}
          >
            Try again
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

/* ---------------- Settings ---------------- */

export type SettingsTab = 'providers' | 'local' | 'roles' | 'device' | 'character' | 'memory' | 'data';
type Tab = SettingsTab;

export function SettingsScreen({
  settings,
  onChange,
  memories,
  onMemories,
  onClose,
  onWipe,
  onImport,
  initialTab = 'providers',
  onOpenCarMode,
}: {
  settings: Settings;
  onChange: (s: Settings) => void;
  memories: Memory[];
  onMemories: (m: Memory[]) => void;
  onClose: () => void;
  onWipe: () => void;
  onImport: (data: any) => boolean;
  initialTab?: SettingsTab;
  onOpenCarMode?: () => void;
}) {
  const [tab, setTab] = useState<Tab>(initialTab);
  const tabs: { id: Tab; label: string; icon: React.ReactNode }[] = [
    { id: 'providers', label: 'Providers', icon: <PlugIcon size={15} /> },
    { id: 'local', label: 'On-device model', icon: <CpuIcon size={15} /> },
    { id: 'roles', label: 'Models & Voice', icon: <SlidersIcon size={15} /> },
    { id: 'device', label: 'Device control', icon: <SmartphoneIcon size={15} /> },
    { id: 'character', label: 'Character', icon: <UserIcon size={15} /> },
    { id: 'memory', label: 'Memory', icon: <BrainIcon size={15} /> },
    { id: 'data', label: 'Your Data', icon: <DatabaseIcon size={15} /> },
  ];
  return (
    <ToastProvider>
    <div className="settings-sheet fixed inset-0 z-40 bg-black/95 backdrop-blur-xl flex flex-col">
      <div className="flex items-center gap-2 px-4 py-3 pt-[max(0.75rem,env(safe-area-inset-top))] max-w-2xl w-full mx-auto">
        <button
          onClick={onClose}
          className="rounded-full w-11 h-11 -ml-2 grid place-items-center text-neutral-200 hover:bg-white/10 active:bg-white/15 transition-colors"
          aria-label="Back to chat"
        >
          <ArrowLeftIcon size={18} />
        </button>
        <h2 className="text-xl font-semibold tracking-tight">Settings</h2>
      </div>
      <select
        aria-label="Settings section"
        className="sm:hidden mx-4 my-3 rounded-xl bg-night-800 px-3 py-3 text-base"
        value={tab}
        onChange={(event) => setTab(event.target.value as Tab)}
      >
        {tabs.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
      </select>
      <div className="no-scrollbar hidden sm:flex gap-2 px-4 pb-4 pt-1 overflow-x-auto max-w-2xl w-full mx-auto">
        {tabs.map((t) => (
          <button
            key={t.id}
            onClick={() => setTab(t.id)}
            className={
              'whitespace-nowrap rounded-full px-4 py-2.5 text-sm font-semibold border inline-flex items-center gap-1.5 transition-colors ' +
              (tab === t.id
                ? 'bg-white border-white text-black shadow-[0_8px_24px_rgba(255,255,255,0.14)]'
                : 'glass-chip text-neutral-300')
            }
          >
            {t.icon} {t.label}
          </button>
        ))}
      </div>
      <div className="flex-1 overflow-y-auto px-4 pb-12">
        <div className="max-w-2xl mx-auto min-w-0">
          <TabErrorBoundary key={tab} label={tabs.find((t) => t.id === tab)?.label ?? 'Settings'}>
            {tab === 'providers' && <ProvidersTab settings={settings} onChange={onChange} />}
            {tab === 'local' && <LocalModelTab settings={settings} onChange={onChange} />}
            {tab === 'roles' && <RolesTab settings={settings} onChange={onChange} />}
            {tab === 'device' && (
              <DeviceControlTab settings={settings} onChange={onChange} onOpenCarMode={onOpenCarMode} />
            )}
            {tab === 'character' && <CharacterTab settings={settings} onChange={onChange} />}
            {tab === 'memory' && <MemoryTab memories={memories} onMemories={onMemories} />}
            {tab === 'data' && (
              <DataTab settings={settings} memories={memories} onWipe={onWipe} onImport={onImport} />
            )}
          </TabErrorBoundary>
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
      <section className="glass-card rounded-[1.75rem] p-4">
        <h3 className="font-bold">Add a free provider (one tap)</h3>
        <p className={hintCls + ' mt-1'}>
          Adds it as a backup brain. Then paste its key below if it needs one
          (Kilo doesn't), and reorder anytime in Models &amp; Voice.
        </p>
        <div className="mt-3 grid gap-2">
          {(() => {
            const added = settings.providers.some((p) => p.type === 'gemini');
            return (
              <div className="flex flex-wrap items-center gap-2 glass-inset rounded-2xl px-3 py-2.5 min-w-0">
                <span className="flex-1 min-w-[140px] font-medium text-[15px] break-words">
                  Gemini (free tier)
                  {added && <span className="text-neutral-300 text-sm font-semibold inline-flex items-center gap-1"> · Added <CheckIcon size={14} /></span>}
                </span>
                <GetKeyLink url={GEMINI_KEY_URL} />
                <button
                  className={btnPrimary + ' shrink-0 !px-3.5 !py-1.5 text-sm'}
                  onClick={() => add('gemini')}
                >
                  {added ? 'Add again' : <span className="inline-flex items-center gap-1"><PlusIcon size={14} /> Add</span>}
                </button>
              </div>
            );
          })()}
          {OPENAI_PRESETS.slice(0, 6).map((preset) => {
            const added = settings.providers.some(
              (p) => p.type === 'openai' && p.baseUrl.trim().replace(/\/+$/, '') === preset.baseUrl,
            );
            return (
              <div
                key={preset.name}
                className="flex flex-wrap items-center gap-2 glass-inset rounded-2xl px-3 py-2.5 min-w-0"
              >
                <span className="flex-1 min-w-[140px] font-medium text-[15px] break-words">
                  {preset.name}
                  {added && <span className="text-neutral-300 text-sm font-semibold inline-flex items-center gap-1"> · Added <CheckIcon size={14} /></span>}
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
      <button className={btnGhost + ' w-full'} onClick={() => add('openai')}>
        + Add other provider
      </button>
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
    <section className="glass-card rounded-[1.75rem] p-4 space-y-3 min-w-0 overflow-hidden">
      <div className="flex items-center gap-2 min-w-0">
        <span className="shrink-0 text-xs font-bold uppercase tracking-wide rounded-full bg-white/10 text-neutral-200 px-2.5 py-1">
          {provider.type === 'gemini' ? 'Gemini' : 'OpenAI-style'}
        </span>
        <input
          className="flex-1 min-w-0 bg-transparent font-bold text-[16px] outline-none border-b border-transparent focus:border-white/60 px-1 py-0.5"
          value={provider.name}
          onChange={(e) => onUpdate({ name: e.target.value })}
          aria-label="Provider name"
        />
        {canRemove && (
          <button
            className="shrink-0 text-red-300 text-sm font-medium px-2 py-1 rounded-full border border-red-500/30"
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
          <span className={'text-sm break-words min-w-0 ' + (testState === 'ok' ? 'text-neutral-300' : testState === 'error' ? 'text-red-300' : 'text-neutral-300')}>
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
    <section className="glass-card rounded-[1.75rem] p-4 min-w-0">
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
                'glass-inset rounded-[1.25rem] p-2.5 min-w-0 ' +
                (isDragged
                  ? 'border-white/70 shadow-lg shadow-black/50 relative z-10'
                  : 'border-white/15')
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
                  className="shrink-0 cursor-grab active:cursor-grabbing text-neutral-500 hover:text-neutral-300 px-1 py-2 select-none transition-colors"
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
                <span className="shrink-0 text-xs font-bold text-neutral-300">
                  {i === 0 ? '1st try' : `Backup ${i}`}
                </span>
                <span className="flex-1" />
                <button
                  className="shrink-0 p-1.5 rounded-full border border-red-500/30 text-red-300 hover:bg-red-500/10 transition-colors"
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
                onChange={onChange}
                onLane={(next) => setLanes(lanes.map((l, j) => (j === i ? next : l)))}
              />
            </div>
          );
        })}
        {lanes.length === 0 && (
          <p className="text-sm text-neutral-200 glass-inset rounded-2xl px-4 py-3">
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
  onChange,
  onLane,
}: {
  lane: Lane;
  role: Role;
  settings: Settings;
  onChange: (s: Settings) => void;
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
  const [clones, setClones] = useState<ClonedVoice[]>([]);
  useEffect(() => {
    if (lane.providerId !== LOCAL_TTS_ZIPVOICE_ID) return;
    let cancelled = false;
    listClonedVoices()
      .then((c) => { if (!cancelled) setClones(c); })
      .catch(() => {});
    return () => { cancelled = true; };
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
    if (providerId === LOCAL_TTS_KOKORO_ID) {
      onLane({ providerId, model: String(settings.kokoroVoice ?? 1) });
      return;
    }
    if (providerId === LOCAL_TTS_PIPER_ID) {
      onLane({ providerId, model: '' });
      return;
    }
    if (providerId === LOCAL_TTS_SUPERTONIC_ID) {
      onLane({ providerId, model: String(settings.supertonicVoice ?? 0) });
      return;
    }
    if (providerId === LOCAL_TTS_ZIPVOICE_ID) {
      onLane({ providerId, model: settings.cloneId ?? '' });
      return;
    }
    const next = settings.providers.find((p) => p.id === providerId);
    const firstModel = modelSuggestions(next, role)[0] ?? '';
    onLane({ providerId, model: firstModel });
  };

  const selectCls =
    'w-full min-w-0 glass-inset rounded-2xl px-2.5 py-2.5 text-sm outline-none focus:border-white/50';

  return (
    <div className="mt-2 space-y-2 min-w-0">
      <div>
        <label className="block text-xs font-semibold text-neutral-400 mb-1">Provider</label>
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
          {role === 'tts' && hasLocalVoices() && (
            <option value={LOCAL_TTS_PIPER_ID}>Piper voice (local, free, unlimited)</option>
          )}
          {role === 'tts' && hasLocalVoices() && (
            <option value={LOCAL_TTS_KOKORO_ID}>Kokoro voice (local, free, unlimited)</option>
          )}
          {role === 'tts' && hasLocalVoices() && (
            <option value={LOCAL_TTS_SUPERTONIC_ID}>Supertonic voice (local, free, unlimited)</option>
          )}
          {role === 'tts' && hasLocalVoices() && (
            <option value={LOCAL_TTS_ZIPVOICE_ID}>Cloned voice — ZipVoice (local, free, unlimited)</option>
          )}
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
          <label className="block text-xs font-semibold text-neutral-400 mb-1">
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
            Speed and pitch sliders are under “Device voice” in the dropdown at the top.
          </p>
        </div>
      ) : lane.providerId === LOCAL_TTS_KOKORO_ID ? (
        <div>
          <label className="block text-xs font-semibold text-neutral-400 mb-1">
            Kokoro voice — runs on your phone, free and unlimited (download it under “Local voices” in the dropdown at the top)
          </label>
          <select
            className={selectCls}
            value={lane.model || String(settings.kokoroVoice ?? 1)}
            onChange={(e) => onLane({ ...lane, model: e.target.value })}
            aria-label="Kokoro voice"
          >
            {KOKORO_VOICES.map((v) => (
              <option key={v.id} value={String(v.id)}>
                {v.name}
              </option>
            ))}
          </select>
        </div>
      ) : lane.providerId === LOCAL_TTS_SUPERTONIC_ID ? (
        <div>
          <label className="block text-xs font-semibold text-neutral-400 mb-1">
            Supertonic voice — clean and fast, runs on your phone, free and unlimited (download it under “Local voices” in the dropdown at the top)
          </label>
          <select
            className={selectCls}
            value={lane.model || String(settings.supertonicVoice ?? 0)}
            onChange={(e) => onLane({ ...lane, model: e.target.value })}
            aria-label="Supertonic voice"
          >
            {SUPERTONIC_VOICES.map((v) => (
              <option key={v.id} value={String(v.id)}>
                {v.name}
              </option>
            ))}
          </select>
        </div>
      ) : lane.providerId === LOCAL_TTS_ZIPVOICE_ID ? (
        <div>
          <label className="block text-xs font-semibold text-neutral-400 mb-1">
            Cloned voice — record/import/manage clones under “Local voices” in the dropdown at the top
          </label>
          {clones.length > 0 ? (
            <select
              className={selectCls}
              value={lane.model || settings.cloneId || clones[0].id}
              onChange={(e) => onLane({ ...lane, model: e.target.value })}
              aria-label="Cloned voice"
            >
              {clones.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name} (cloned, {Math.round(c.durationSec)}s recording)
                </option>
              ))}
            </select>
          ) : (
            <p className={hintCls}>
              No cloned voices yet — download ZipVoice and record or import one under “Local voices” first.
              Only clone a voice you have permission to use.
            </p>
          )}
        </div>
      ) : lane.providerId === LOCAL_TTS_PIPER_ID ? (
        <p className={hintCls}>
          Piper's Lessac voice — fast and natural, runs on your phone, free and unlimited.
          Download it under “Local voices” in the dropdown at the top if you haven't yet.
        </p>
      ) : lane.providerId === DEVICE_STT_ID ? (
        <p className={hintCls}>
          Uses your phone's built-in speech recognition — free, no key, no limit. When this is
          the 1st try (or the lanes above it can't run), tapping the mic listens with the device.
        </p>
      ) : (
      <div>
        <label className="block text-xs font-semibold text-neutral-400 mb-1">
          Model{' '}
          {fetchState === 'loading' && <span className="text-neutral-500">(loading list…)</span>}
          {fetchState === 'error' && models.length > 0 && (
            <span className="text-neutral-500">(showing known models)</span>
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
            className="mt-2 w-full min-w-0 glass-inset rounded-2xl px-2.5 py-2.5 text-sm outline-none focus:border-white/50"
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
      {role === 'tts' && provider?.type === 'gemini' && (
        <GeminiVoicePicker settings={settings} onChange={onChange} />
      )}
    </div>
  );
}


/**
 * Gemini voice picker — lives INSIDE the Voice-out lane editor, shown only
 * when that lane's provider is Gemini (pick provider, then its voices show).
 * Previews are cached on-device after first play, so replays cost no quota.
 */
function GeminiVoicePicker({
  settings,
  onChange,
}: {
  settings: Settings;
  onChange: (s: Settings) => void;
}) {
  const [state, setState] = useState<'idle' | 'loading' | 'playing' | 'error'>('idle');
  const [msg, setMsg] = useState('');
  const [cachedVoices, setCachedVoices] = useState<Set<string>>(new Set());
  const refreshCached = () =>
    listCachedPreviewKeys()
      .then((keys) =>
        setCachedVoices(
          new Set(
            GEMINI_VOICES.filter((v) => keys.has(previewCacheKey(v.name, VOICE_PREVIEW_TEXT))).map(
              (v) => v.name,
            ),
          ),
        ),
      )
      .catch(() => {});
  useEffect(() => {
    refreshCached();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const selectedCached = cachedVoices.has(settings.voiceName);
  const test = async () => {
    setState('loading');
    setMsg(selectedCached ? 'Playing saved preview…' : 'Asking Gemini to speak…');
    try {
      const { blob, cached } = await previewGeminiVoice(settings, settings.voiceName);
      refreshCached();
      const url = URL.createObjectURL(blob);
      const audio = new Audio(url);
      audio.onended = () => {
        setState('idle');
        setMsg(
          cached
            ? 'Saved preview — replaying it costs no quota.'
            : 'Saved on this device — hearing it again costs no quota.',
        );
        URL.revokeObjectURL(url);
      };
      audio.onerror = () => {
        setState('error');
        setMsg('That preview would not play.');
        URL.revokeObjectURL(url);
      };
      setState('playing');
      setMsg(cached ? 'Playing saved preview (free)…' : 'Playing…');
      await audio.play();
    } catch (e: any) {
      setState('error');
      setMsg(e?.message ?? 'No voice came back. The device/local voice always works.');
    }
  };
  return (
    <div className="mt-2">
      <label className="block text-xs font-semibold text-neutral-400 mb-1">
        Gemini voice — Kore is closest to Lydia. Previews save on this device, so replays are free.
      </label>
      <div className="flex flex-wrap gap-2">
        <select
          className="flex-1 min-w-[180px] glass-inset rounded-2xl px-2.5 py-2.5 text-sm outline-none focus:border-white/50"
          value={settings.voiceName}
          onChange={(e) => onChange({ ...settings, voiceName: e.target.value })}
          aria-label="Gemini voice"
        >
          {GEMINI_VOICES.map((v) => (
            <option key={v.name} value={v.name}>
              {v.name} — {v.desc}
              {cachedVoices.has(v.name) ? ' · saved' : ''}
            </option>
          ))}
        </select>
        <button
          className={btnPrimary + ' inline-flex items-center gap-2 shrink-0'}
          disabled={state === 'loading'}
          onClick={test}
        >
          {state === 'loading' ? (
            'Loading…'
          ) : (
            <>
              <PlayIcon size={16} /> {selectedCached ? 'Hear it (saved, free)' : 'Hear it'}
            </>
          )}
        </button>
      </div>
      {msg && (
        <p className={'mt-2 text-sm ' + (state === 'error' ? 'text-red-300' : 'text-neutral-300')}>
          {msg}
        </p>
      )}
    </div>
  );
}

/** Local neural voices (Piper + Kokoro + Supertonic): download once, free + unlimited after. */
/**
 * ZipVoice voice-clone manager: record or import 5–30s of a voice, save
 * it named on the phone, pick/test/delete clones. Audio never leaves.
 */
function CloneManager({
  settings,
  onChange,
  toast,
  onUseAsVoice,
}: {
  settings: Settings;
  onChange: (s: Settings) => void;
  toast: (msg: string) => void;
  onUseAsVoice: (cloneId: string) => void;
}) {
  const [clones, setClones] = useState<ClonedVoice[]>([]);
  const [name, setName] = useState('');
  const [transcript, setTranscript] = useState(CLONE_PROMPT_TEXT);
  const [inputMode, setInputMode] = useState<'record' | 'import'>('record');
  const [recording, setRecording] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [take, setTake] = useState<{
    wavBase64: string;
    durationSec: number;
    source: 'recorded' | 'imported';
    fileName?: string;
    originalDurationSec?: number;
    trimmed?: boolean;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [importing, setImporting] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null); // clone id being tested
  const [testPhase, setTestPhase] = useState<'generating' | 'playing'>('generating');
  const [testElapsedSec, setTestElapsedSec] = useState(0);
  const testTokenRef = useRef(0); // bumped on stop so a late settle can't toast
  const [error, setError] = useState('');
  const recorderRef = useRef<Awaited<ReturnType<typeof startCloneRecording>> | null>(null);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const previewRef = useRef<HTMLAudioElement | null>(null);

  const refreshClones = () => {
    listClonedVoices().then(setClones).catch(() => {});
  };
  useEffect(refreshClones, []);
  useEffect(
    () => () => {
      // Leaving mid-recording must release the mic; leaving mid-preview
      // must stop the audio.
      recorderRef.current?.cancel();
      if (timerRef.current) clearInterval(timerRef.current);
      previewRef.current?.pause();
      previewRef.current = null;
    },
    [],
  );

  const stopPreview = () => {
    previewRef.current?.pause();
    previewRef.current = null;
    setPreviewing(false);
  };

  const togglePreview = () => {
    if (!take) return;
    if (previewing) {
      stopPreview();
      return;
    }
    stopLocalSpeech();
    const audio = new Audio(`data:audio/wav;base64,${take.wavBase64}`);
    previewRef.current = audio;
    audio.onended = () => {
      if (previewRef.current === audio) previewRef.current = null;
      setPreviewing(false);
    };
    audio.onerror = () => {
      if (previewRef.current === audio) previewRef.current = null;
      setPreviewing(false);
      setError('That preview could not play — the audio may be damaged. Try again.');
    };
    setPreviewing(true);
    audio.play().catch(() => {
      if (previewRef.current === audio) previewRef.current = null;
      setPreviewing(false);
      setError('That preview could not play — tap Preview again.');
    });
  };

  const stopTimer = () => {
    if (timerRef.current) clearInterval(timerRef.current);
    timerRef.current = null;
  };

  const startRecording = async () => {
    setError('');
    stopPreview();
    setTake(null);
    setInputMode('record');
    // Coming back from an import (empty transcript): restore the read-aloud
    // prompt so the recording and its transcript match again.
    if (!transcript.trim()) setTranscript(CLONE_PROMPT_TEXT);
    try {
      recorderRef.current = await startCloneRecording(30);
    } catch {
      setError('Microphone access was blocked — allow the mic for Lydia and try again.');
      return;
    }
    setRecording(true);
    setElapsed(0);
    const started = Date.now();
    timerRef.current = setInterval(() => {
      const sec = (Date.now() - started) / 1000;
      setElapsed(sec);
      if (sec >= 30) void stopRecording();
    }, 200);
  };

  const stopRecording = async () => {
    const recorder = recorderRef.current;
    if (!recorder) return;
    recorderRef.current = null;
    stopTimer();
    setRecording(false);
    try {
      const result = await recorder.stop();
      if (result.durationSec < 5) {
        setError(
          `That take was ${result.durationSec.toFixed(1)}s — record at least 5 seconds of clear speech (10–20s works best).`,
        );
        return;
      }
      setTake({ ...result, source: 'recorded' });
    } catch (e: any) {
      setError(e?.message ?? 'Recording failed — try again.');
    }
  };

  const pickImportFile = () => {
    setError('');
    setInputMode('import');
    // The read-aloud prompt is not what an imported file says — clear it so
    // the exact words get typed in. A transcript the user already typed
    // (anything that isn't the prompt) is kept.
    if (transcript === CLONE_PROMPT_TEXT) setTranscript('');
    fileInputRef.current?.click();
  };

  const onImportFile = async (file: File | undefined) => {
    if (!file) return;
    setError('');
    stopPreview();
    setTake(null);
    setImporting(true);
    try {
      const imported = await importCloneAudioFile(file);
      setTake({ ...imported, source: 'imported', fileName: file.name });
      if (!name.trim()) {
        // Suggest a name from the file ("lydia-voice.mp3" -> "lydia voice").
        const suggested = file.name
          .replace(/\.[^.]+$/, '')
          .replace(/[-_]+/g, ' ')
          .trim()
          .slice(0, 60);
        if (suggested) setName(suggested);
      }
    } catch (e: any) {
      setError(e?.message ?? 'That file could not be imported — try another audio file.');
    } finally {
      setImporting(false);
    }
  };

  const saveTake = async () => {
    if (!take) return;
    if (!name.trim()) {
      setError('Give the cloned voice a name first (e.g. “My voice”).');
      return;
    }
    if (!transcript.trim()) {
      setError(
        take.source === 'imported'
          ? 'Type exactly what was said in the recording first — the clone learns from matching the words to the voice.'
          : 'The transcript is empty — type exactly what you said in the recording first.',
      );
      return;
    }
    setBusy(true);
    setError('');
    stopPreview();
    try {
      const clone = await saveClonedVoice(name.trim(), transcript.trim(), take.wavBase64);
      setTake(null);
      setName('');
      setInputMode('record');
      setTranscript(CLONE_PROMPT_TEXT);
      refreshClones();
      onChange({ ...settings, cloneId: clone.id });
      toast(`Cloned voice “${clone.name}” saved on this phone`);
    } catch (e: any) {
      setError(e?.message ?? 'Could not save that clone.');
    } finally {
      setBusy(false);
    }
  };

  const testClone = async (clone: ClonedVoice) => {
    if (testingId === clone.id) {
      // Cancel: stop native speech and settle the UI immediately. The
      // token bump makes the still-pending speak promise a no-op when
      // it settles, so no late error toast appears after stopping.
      testTokenRef.current++;
      stopLocalSpeech();
      setTestingId(null);
      return;
    }
    const token = ++testTokenRef.current;
    setTestingId(clone.id);
    setTestPhase('generating');
    setTestElapsedSec(0);
    setError('');
    // ZipVoice generates a whole chunk before any sound plays, and on a
    // phone that takes seconds — show a live elapsed timer and phase
    // instead of silent dead air that looks stuck. A generation that
    // wedges times out (native + JS) with a friendly error.
    toast('Generating the cloned voice… first sound can take a few seconds');
    const startedAt = Date.now();
    const ticker = setInterval(() => {
      if (testTokenRef.current === token)
        setTestElapsedSec(Math.floor((Date.now() - startedAt) / 1000));
    }, 500);
    try {
      const { ok, error: speakError } = await speakLocalDetailed(
        'zipvoice',
        `Hi, I'm Lydia, speaking in the cloned voice called ${clone.name}. How does it sound?`,
        {
          voice: clone.id,
          speed: settings.localVoiceSpeed,
          onProgress: (p) => {
            if (testTokenRef.current === token) setTestPhase(p.phase);
          },
        },
      );
      if (testTokenRef.current !== token) return; // stopped by the user
      if (!ok) {
        const msg = speakError ?? 'That clone could not speak.';
        setError(msg);
        toast(msg);
      }
    } finally {
      clearInterval(ticker);
      if (testTokenRef.current === token) setTestingId(null);
    }
  };

  return (
    <div className="mt-3 glass-inset rounded-2xl p-3">
      <p className="font-semibold text-sm">Your cloned voices</p>
      <p className={hintCls + ' mt-1'}>
        Record or import 5–30 seconds of a voice and ZipVoice learns to speak in it. Only clone
        your own voice, or someone who said yes — never use a clone to pretend to be somebody.
        The audio stays on this phone. Shorter, clean recordings (about 8 seconds) clone best
        and start speaking sooner.
      </p>

      {clones.length > 0 && (
        <div className="mt-2 space-y-2">
          {clones.map((clone) => {
            const picked = settings.cloneId === clone.id;
            return (
              <div
                key={clone.id}
                className="flex items-center gap-2 flex-wrap glass-inset rounded-2xl px-3 py-2"
              >
                <span className="font-semibold text-sm min-w-0">
                  {clone.name}
                  <span className="ml-2 text-xs font-normal text-neutral-400">
                    {Math.round(clone.durationSec)}s recording
                  </span>
                  {picked && (
                    <span className="ml-2 text-xs font-bold text-neutral-300">PICKED</span>
                  )}
                </span>
                <span className="flex gap-2 ml-auto flex-wrap">
                  <button
                    className={btnGhost + ' inline-flex items-center gap-2'}
                    disabled={testingId !== null && testingId !== clone.id}
                    onClick={() => testClone(clone)}
                  >
                    {testingId === clone.id ? (
                      <><StopIcon size={15} /> {testPhase === 'playing' ? 'Speaking' : 'Generating'}… {testElapsedSec}s · stop</>
                    ) : (
                      <><PlayIcon size={16} /> Hear clone</>
                    )}
                  </button>
                  {!picked && (
                    <button
                      className={btnGhost}
                      onClick={() => onChange({ ...settings, cloneId: clone.id })}
                    >
                      Pick
                    </button>
                  )}
                  <button className={btnPrimary} onClick={() => onUseAsVoice(clone.id)}>
                    Use as my voice
                  </button>
                  <button
                    className={btnGhost}
                    onClick={async () => {
                      await deleteClonedVoice(clone.id).catch(() => {});
                      if (picked) onChange({ ...settings, cloneId: '' });
                      refreshClones();
                      toast(`Cloned voice “${clone.name}” deleted`);
                    }}
                  >
                    Delete
                  </button>
                </span>
              </div>
            );
          })}
        </div>
      )}

      <div className="mt-3 space-y-2">
        <p className="text-sm font-semibold text-neutral-200">Add a new clone</p>
        <label className="block">
          <span className="text-xs font-semibold text-neutral-400">Name</span>
          <input
            className={inputCls + ' mt-1'}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. My voice"
            maxLength={60}
            aria-label="Cloned voice name"
          />
        </label>
        <label className="block">
          <span className="text-xs font-semibold text-neutral-400">
            {inputMode === 'import'
              ? 'Type exactly what was said in the recording (word for word)'
              : 'Read this out loud while recording (edit it if you say something else)'}
          </span>
          <textarea
            className={inputCls + ' mt-1'}
            value={transcript}
            onChange={(e) => setTranscript(e.target.value)}
            rows={3}
            placeholder="Type exactly what was said in the recording"
            aria-label={
              inputMode === 'import'
                ? 'Exactly what was said in the recording'
                : 'What you will read aloud'
            }
          />
        </label>
        <input
          ref={fileInputRef}
          type="file"
          accept="audio/*"
          className="hidden"
          aria-label="Import an audio file for the clone"
          onChange={(e) => {
            const file = e.target.files?.[0];
            // Reset so picking the same file again still fires onChange.
            e.target.value = '';
            void onImportFile(file);
          }}
        />
        <div className="flex flex-wrap items-center gap-2">
          {!recording ? (
            <>
              <button
                className={btnPrimary + ' inline-flex items-center gap-2'}
                disabled={busy || importing}
                onClick={startRecording}
              >
                <MicIcon size={16} /> {take?.source === 'recorded' ? 'Record again' : 'Record voice'}
              </button>
              <button
                className={btnGhost + ' inline-flex items-center gap-2'}
                disabled={busy || importing}
                onClick={pickImportFile}
              >
                <DownloadIcon size={16} />{' '}
                {importing
                  ? 'Importing…'
                  : take?.source === 'imported'
                    ? 'Import a different file'
                    : 'Import audio file'}
              </button>
            </>
          ) : (
            <button className={btnPrimary + ' inline-flex items-center gap-2'} onClick={stopRecording}>
              <StopIcon size={15} /> Stop — {elapsed.toFixed(0)}s / 30s
            </button>
          )}
          {recording && (
            <span className="text-sm text-neutral-300 font-semibold">● Recording… read the text above</span>
          )}
          {take && !recording && (
            <>
              <span className="text-sm text-neutral-300 font-semibold">
                {take.source === 'imported'
                  ? `${take.fileName ?? 'Audio file'} — ${take.durationSec.toFixed(1)}s` +
                    (take.trimmed
                      ? ` kept (file was ${take.originalDurationSec?.toFixed(1)}s, first 30s kept — make sure the transcript matches only that part)`
                      : '')
                  : `Got ${take.durationSec.toFixed(0)}s — sounds good?`}
              </span>
              <button
                className={btnGhost + ' inline-flex items-center gap-2'}
                disabled={busy}
                onClick={togglePreview}
              >
                {previewing ? (
                  <><StopIcon size={15} /> Stop preview</>
                ) : (
                  <><PlayIcon size={16} /> Preview</>
                )}
              </button>
              <button className={btnPrimary} disabled={busy} onClick={saveTake}>
                {busy ? 'Saving…' : 'Save cloned voice'}
              </button>
              <button
                className={btnGhost}
                disabled={busy}
                onClick={() => {
                  stopPreview();
                  setTake(null);
                }}
              >
                Throw away
              </button>
            </>
          )}
        </div>
        <p className={hintCls}>
          10–20 seconds, one clear voice, quiet room. Transcript must match exactly — ZipVoice needs it word for word.
        </p>
        {error && <p className="text-sm text-neutral-300">{error}</p>}
      </div>
    </div>
  );
}

function LocalVoicesSection({
  settings,
  onChange,
}: {
  settings: Settings;
  onChange: (s: Settings) => void;
}) {
  const toast = useToast();
  const [models, setModels] = useState<LocalVoiceModelInfo[]>([]);
  const [downloading, setDownloading] = useState<LocalVoiceEngine | null>(null);
  const [progress, setProgress] = useState<{ percent: number; phase: string }>({ percent: 0, phase: '' });
  const [testing, setTesting] = useState<LocalVoiceEngine | null>(null);
  const sawBackgroundDownload = useRef(false);
  const [error, setError] = useState('');

  // Re-sync with native state on mount and while a download runs: downloads
  // continue in the background (foreground service) when this page or the
  // whole app is left, so the truth lives in the plugin, not this component.
  const refresh = async () => {
    try {
      const list = await refreshLocalVoiceState();
      setModels(list);
      const active = list.find((m) => m.downloading);
      if (active) {
        sawBackgroundDownload.current = true;
        setDownloading(active.engine);
        setProgress({ percent: active.downloadPercent ?? 0, phase: active.downloadPhase ?? 'downloading' });
      } else if (sawBackgroundDownload.current) {
        // A download we re-attached to has finished (or failed) natively.
        sawBackgroundDownload.current = false;
        setDownloading(null);
      }
    } catch {
      /* native bridge unavailable */
    }
  };
  useEffect(() => {
    refresh();
    const onVisible = () => {
      if (document.visibilityState === 'visible') refresh();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    if (!downloading) return;
    const t = setInterval(refresh, 1000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [downloading]);

  const infoFor = (engine: LocalVoiceEngine) => models.find((m) => m.engine === engine);
  const laneIdFor = (engine: LocalVoiceEngine) =>
    engine === 'kokoro'
      ? LOCAL_TTS_KOKORO_ID
      : engine === 'supertonic'
        ? LOCAL_TTS_SUPERTONIC_ID
        : engine === 'zipvoice'
          ? LOCAL_TTS_ZIPVOICE_ID
          : LOCAL_TTS_PIPER_ID;
  const engineName = (engine: LocalVoiceEngine) =>
    engine === 'kokoro'
      ? 'Kokoro'
      : engine === 'supertonic'
        ? 'Supertonic'
        : engine === 'zipvoice'
          ? 'ZipVoice'
          : 'Piper';
  const defaultVoiceModel = (engine: LocalVoiceEngine) =>
    engine === 'kokoro'
      ? String(settings.kokoroVoice ?? 1)
      : engine === 'supertonic'
        ? String(settings.supertonicVoice ?? 0)
        : engine === 'zipvoice'
          ? (settings.cloneId ?? '')
          : '';
  const inChain = (engine: LocalVoiceEngine) =>
    settings.roles.tts.some((l) => l.providerId === laneIdFor(engine));

  const download = async (engine: LocalVoiceEngine) => {
    setError('');
    setDownloading(engine);
    setProgress({ percent: 0, phase: 'downloading' });
    try {
      await downloadLocalVoice(engine, (percent, phase) => setProgress({ percent, phase }));
      // Auto-add the freshly downloaded voice to the voice-out chain as the
      // 1st try (ahead of the device voice) so it just works — no extra
      // tap needed. If it's already in the chain, leave the user's order.
      if (!inChain(engine)) {
        const lane = { providerId: laneIdFor(engine), model: defaultVoiceModel(engine) };
        onChange({
          ...settings,
          roles: { ...settings.roles, tts: [lane, ...settings.roles.tts] },
        });
        toast(`${engineName(engine)} voice ready and set as your voice — free and unlimited`);
      } else {
        toast(`${engineName(engine)} voice ready — free and unlimited`);
      }
    } catch (e: any) {
      setError(e?.message ?? 'Download failed. Check your connection and try again.');
    } finally {
      setDownloading(null);
      refresh();
    }
  };

  const test = async (engine: LocalVoiceEngine) => {
    if (testing === engine) {
      stopLocalSpeech();
      setTesting(null);
      return;
    }
    setTesting(engine);
    setError('');
    try {
    const { ok, error: speakError } = await speakLocalDetailed(
      engine,
      `Hi, I'm Lydia. This is my ${engineName(engine)} voice, running right on your phone.`,
      {
        voice: defaultVoiceModel(engine),
        speed: settings.localVoiceSpeed,
      },
    );
    if (!ok) {
      const msg = speakError ?? 'That voice could not speak — try deleting and re-downloading it.';
      setError(msg);
      toast(msg);
    }
    } catch (e: any) {
      const msg = e?.message ?? 'That voice could not speak.';
      setError(msg);
      toast(msg);
    } finally {
      setTesting((cur) => (cur === engine ? null : cur));
    }
  };

  const useInChain = (engine: LocalVoiceEngine, first: boolean) => {
    const lane = { providerId: laneIdFor(engine), model: defaultVoiceModel(engine) };
    const rest = settings.roles.tts.filter(
      (l) => l.providerId !== lane.providerId && l.providerId !== 'local-tts-pocket',
    );
    onChange({
      ...settings,
      roles: { ...settings.roles, tts: first ? [lane, ...rest] : [...rest, lane] },
    });
    toast(
      first
        ? `${engineName(engine)} is now the 1st voice try — free, unlimited`
        : `${engineName(engine)} added as a backup voice`,
    );
  };

  if (!hasLocalVoices()) {
    return (
      <section className="glass-card rounded-[1.75rem] p-4">
        <h3 className="font-bold flex items-center gap-2">
          <VolumeIcon size={18} className="text-neutral-300" /> Local voices (free, unlimited)
        </h3>
        <p className={hintCls + ' mt-1'}>
          In the Android app you can download Piper (~64 MB, fast), Supertonic (~129 MB,
          clean), Kokoro (~320 MB, best quality) or ZipVoice (~163 MB, voice cloning) neural voices that run on the phone —
          free, unlimited, offline, no quota
          ever. They need the installed app, so they don't show up in the browser version.
        </p>
      </section>
    );
  }

  return (
    <section className="glass-card rounded-[1.75rem] p-4">
      <h3 className="font-bold flex items-center gap-2">
        <VolumeIcon size={18} className="text-neutral-300" /> Local voices (free, unlimited)
      </h3>
      <p className={hintCls + ' mt-1'}>
        Neural voices that run right on your phone — download once, then they speak free and
        unlimited, offline, with no quota. New here? Get <strong>Piper first</strong> (small
        and fast); Supertonic and Kokoro are the quality upgrades. Downloads keep going in the background if you leave.
      </p>
      <div className="mt-3 space-y-3">
        {LOCAL_VOICE_ENGINES.map((spec) => {
          const info = infoFor(spec.engine);
          const downloaded = info?.downloaded ?? false;
          const isDownloading = downloading === spec.engine;
          return (
            <div key={spec.engine} className="glass-inset rounded-2xl p-3">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <p className="font-semibold">
                  {spec.label}
                  {spec.recommended && (
                    <span className="ml-2 text-xs font-bold text-neutral-300">START HERE</span>
                  )}
                  {info?.outdated && (
                    <span className="ml-2 text-xs font-bold text-neutral-300">
                      UPDATE — old scratchy version, re-download for full quality
                    </span>
                  )}
                  {downloaded && (
                    <span className="ml-2 inline-flex items-center gap-1 text-xs font-semibold text-neutral-300">
                      <CheckIcon size={13} /> Downloaded
                    </span>
                  )}
                </p>
                <span className="text-sm text-neutral-400">{spec.size}</span>
              </div>
              <p className={hintCls + ' mt-1'}>{spec.blurb}</p>
              {spec.engine === 'kokoro' && (
                <div className="mt-2">
                  <label className="block text-xs font-semibold text-neutral-400 mb-1">Kokoro voice</label>
                  <select
                    className="w-full min-w-0 glass-inset rounded-2xl px-2.5 py-2.5 text-sm outline-none focus:border-white/50"
                    value={settings.kokoroVoice ?? 1}
                    onChange={(e) => onChange({ ...settings, kokoroVoice: parseInt(e.target.value, 10) })}
                    aria-label="Kokoro voice"
                  >
                    {KOKORO_VOICES.map((v) => (
                      <option key={v.id} value={v.id}>
                        {v.name}
                      </option>
                    ))}
                  </select>
                </div>
              )}
              {spec.engine === 'supertonic' && (
                <div className="mt-2">
                  <label className="block text-xs font-semibold text-neutral-400 mb-1">Supertonic voice</label>
                  <select
                    className="w-full min-w-0 glass-inset rounded-2xl px-2.5 py-2.5 text-sm outline-none focus:border-white/50"
                    value={settings.supertonicVoice ?? 0}
                    onChange={(e) => onChange({ ...settings, supertonicVoice: parseInt(e.target.value, 10) })}
                    aria-label="Supertonic voice"
                  >
                    {SUPERTONIC_VOICES.map((v) => (
                      <option key={v.id} value={v.id}>
                        {v.name}
                      </option>
                    ))}
                  </select>
                </div>
              )}
              {isDownloading && (
                <div className="mt-2">
                  <div className="h-2.5 rounded-full bg-neutral-800 overflow-hidden">
                    <div
                      className="h-full bg-white transition-all"
                      style={{ width: `${progress.percent}%` }}
                    />
                  </div>
                  <p className={hintCls + ' mt-1'}>
                    {progress.phase === 'extracting'
                      ? 'Unpacking voice files…'
                      : `Downloading… ${progress.percent}%`}
                  </p>
                </div>
              )}
              <div className="mt-2.5 flex flex-wrap gap-2">
                {!downloaded && !isDownloading && (
                  <button
                    className={btnPrimary + ' inline-flex items-center gap-2'}
                    disabled={downloading !== null}
                    onClick={() => download(spec.engine)}
                  >
                    <DownloadIcon size={16} /> {info?.outdated ? 'Update' : 'Download'} {engineName(spec.engine)} ({spec.size})
                  </button>
                )}
                {isDownloading && (
                  <button className={btnGhost} onClick={() => cancelLocalVoiceDownload()}>
                    Cancel (resumes later)
                  </button>
                )}
                {downloaded && (
                  <>
                    <button
                      className={btnGhost + ' inline-flex items-center gap-2'}
                      disabled={testing !== null && testing !== spec.engine}
                      onClick={() => test(spec.engine)}
                    >
                      {testing === spec.engine ? (
                        <><StopIcon size={15} /> Stop</>
                      ) : (
                        <><PlayIcon size={16} /> Hear it</>
                      )}
                    </button>
                    {!inChain(spec.engine) ? (
                      <button className={btnPrimary} onClick={() => useInChain(spec.engine, true)}>
                        Use as my voice (1st try)
                      </button>
                    ) : (
                      <button className={btnGhost} onClick={() => useInChain(spec.engine, true)}>
                        Make it the 1st try
                      </button>
                    )}
                    <button
                      className={btnGhost}
                      onClick={async () => {
                        await deleteLocalVoice(spec.engine).catch(() => {});
                        refresh();
                        toast('Voice deleted — download it again any time');
                      }}
                    >
                      Delete
                    </button>
                  </>
                )}
              </div>
            </div>
          );
        })}
      </div>
      {infoFor('zipvoice')?.downloaded && (
        <CloneManager
          settings={settings}
          onChange={onChange}
          toast={toast}
          onUseAsVoice={(cloneId) => {
            const lane = { providerId: LOCAL_TTS_ZIPVOICE_ID, model: cloneId };
            const rest = settings.roles.tts.filter(
              (l) => l.providerId !== LOCAL_TTS_ZIPVOICE_ID && l.providerId !== 'local-tts-pocket',
            );
            onChange({
              ...settings,
              cloneId: cloneId,
              roles: { ...settings.roles, tts: [lane, ...rest] },
            });
            toast(
              'Cloned voice (ZipVoice) is now the 1st voice try — free, unlimited',
            );
          }}
        />
      )}
      <label className="block mt-3">
        <span className="text-sm font-semibold text-neutral-200">
          Local voice speed — {(Number(settings.localVoiceSpeed) || 1).toFixed(2)}×
        </span>
        <input
          type="range"
          min={0.6}
          max={1.6}
          step={0.05}
          className="w-full accent-white"
          value={settings.localVoiceSpeed ?? 1}
          onChange={(e) => onChange({ ...settings, localVoiceSpeed: parseFloat(e.target.value) })}
          aria-label="Local voice speed"
        />
      </label>
      {error && <p className="mt-2 text-sm text-neutral-300">{error}</p>}
    </section>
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
  const [section, setSection] = useState<
    'chat' | 'voice-out' | 'voice-in' | 'local-voices' | 'device-voice' | 'routing'
  >('chat');
  const [deviceVoices, setDeviceVoices] = useState<SpeechSynthesisVoice[]>(() => getDeviceVoices());
  const [deviceTest, setDeviceTest] = useState<'idle' | 'playing'>('idle');

  useEffect(() => {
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

  const hasGeminiKey = settings.providers.some((p) => p.type === 'gemini' && p.apiKey.trim());
  const ttsLanes = settings.roles.tts;
  const sttLanes = settings.roles.stt;
  const groqProvider = settings.providers.find(
    (p) => p.type === 'openai' && p.baseUrl.includes('api.groq.com'),
  );
  const setRoleLanes = (role: Role, lanes: Lane[]) =>
    onChange({ ...settings, roles: { ...settings.roles, [role]: lanes } });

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
      <div>
        <label className="block text-sm font-semibold text-neutral-200 mb-1" htmlFor="roles-section">
          What do you want to set up?
        </label>
        <select
          id="roles-section"
          className="w-full min-w-0 glass-inset rounded-2xl px-3 py-3 font-semibold outline-none focus:border-white/50"
          value={section}
          onChange={(e) => setSection(e.target.value as typeof section)}
          aria-label="Models and voice section"
        >
          <option value="chat">Chat brain</option>
          <option value="voice-out">Voice out (speaking)</option>
          <option value="voice-in">Voice in (listening)</option>
          <option value="local-voices">Local voices (free, unlimited)</option>
          <option value="device-voice">Device voice (free, offline)</option>
          <option value="routing">Routing &amp; calls</option>
        </select>
        <p className={hintCls + ' mt-2'}>
          “1st try” is the main one; if it hits a limit or fails, Lydia automatically switches
          to the backup — you never switch by hand. Pick a provider, then pick its model or
          voice from the dropdown underneath it.
        </p>
      </div>
      {section === 'chat' && (
      <LaneChain
        title={<span className="inline-flex items-center gap-2"><MessageIcon size={18} className="text-neutral-300" /> Chat brain</span>}
        explain="The model that writes replies. Kilo (free, no key) is the default; your on-device model or another free provider can carry this too. Gemini is optional — add it under Providers if you want it."
        role="chat"
        settings={settings}
        onChange={onChange}
      />
      )}
      {section === 'voice-out' && (
      <LaneChain
        title={<span className="inline-flex items-center gap-2"><VolumeIcon size={18} className="text-neutral-300" /> Voice out (speaking)</span>}
        explain="Turns Lydia's replies into speech. The free device voice is the default, and a downloaded Piper/Kokoro/Supertonic local voice joins this chain automatically. Gemini voice is optional (its free tier runs out fast)."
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
      )}
      {section === 'voice-in' && (
      <LaneChain
        title={<span className="inline-flex items-center gap-2"><MicIcon size={18} className="text-neutral-300" /> Voice in (listening)</span>}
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
      )}

      {section === 'device-voice' && hasDeviceTts() && (
        <section className="glass-card rounded-[1.75rem] p-4">
          <h3 className="font-bold flex items-center gap-2"><SmartphoneIcon size={18} className="text-neutral-300" /> Device voice (free, offline)</h3>
          <p className={hintCls + ' mt-1'}>
            These are Google's own voices from your phone's Google Speech Services — the nice
            ones, built in and free. They run on the phone — no key, no quota, no limit,
            works offline. This is Lydia's default voice; a downloaded Piper/Kokoro/Supertonic voice
            under “Local voices” can take over for a more natural sound.
          </p>
          <div className="mt-3 space-y-3">
            <div>
              <label className="block text-sm font-semibold text-neutral-200 mb-1">
                Google voice
              </label>
              <select
                className="w-full min-w-0 glass-inset rounded-2xl px-3 py-2.5"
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
              <span className="text-sm font-semibold text-neutral-200">
                Speed — {(Number(settings.deviceVoiceRate) || 1).toFixed(2)}×
              </span>
              <input
                type="range"
                min={0.6}
                max={1.6}
                step={0.05}
                className="w-full accent-white"
                value={settings.deviceVoiceRate}
                onChange={(e) =>
                  onChange({ ...settings, deviceVoiceRate: parseFloat(e.target.value) })
                }
                aria-label="Device voice speed"
              />
            </label>
            <label className="block">
              <span className="text-sm font-semibold text-neutral-200">
                Pitch — {(Number(settings.deviceVoicePitch) || 1).toFixed(2)}×
              </span>
              <input
                type="range"
                min={0.6}
                max={1.6}
                step={0.05}
                className="w-full accent-white"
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

      {section === 'device-voice' && !hasDeviceTts() && (
        <section className="glass-card rounded-[1.75rem] p-4">
          <h3 className="font-bold">Device voice</h3>
          <p className={hintCls + ' mt-1'}>
            This browser doesn't offer a built-in voice. In the Android app, Google's
            on-device voices show up here — free and offline.
          </p>
        </section>
      )}

      {section === 'local-voices' && (
        <LocalVoicesSection settings={settings} onChange={onChange} />
      )}

      {section === 'routing' && (
      <>
      <section className="glass-card rounded-[1.75rem] p-4">
        <h3 className="font-bold">Live call mode</h3>
        <p className={hintCls + ' mt-1'}>
          <strong>Local call</strong> listens while Lydia speaks. Talk to interrupt or tap the orb.
          Your chat and voice providers may have usage limits.{' '}
          <strong>Gemini Live</strong> streams audio to Google and needs a Gemini key.
        </p>
        <select
          className="mt-3 w-full min-w-0 glass-inset rounded-2xl px-3 py-2.5"
          value={settings.callMode ?? 'local'}
          onChange={(e) => onChange({ ...settings, callMode: e.target.value as Settings['callMode'] })}
          aria-label="Live call mode"
        >
          <option value="local">Local call (free, unlimited) — default</option>
          <option value="auto">Automatic — Gemini Live if I have a key, else local call</option>
          <option value="gemini">Gemini Live (about 20 free sessions a day)</option>
        </select>
      </section>

      <section className="glass-card rounded-[1.75rem] p-4">
        <div className="flex items-center justify-between gap-3">
          <h3 className="font-bold">Smart routing</h3>
          <button
            role="switch"
            aria-checked={settings.smartRouting !== false}
            aria-label="Smart routing"
            className={
              'relative w-12 h-7 shrink-0 rounded-full transition-colors ' +
              (settings.smartRouting !== false ? 'bg-white' : 'bg-neutral-700')
            }
            onClick={() =>
              onChange({ ...settings, smartRouting: !(settings.smartRouting !== false) })
            }
          >
            <span
              className={
                'absolute top-1 w-5 h-5 rounded-full shadow transition-all ' +
                (settings.smartRouting !== false ? 'left-6 bg-black' : 'left-1 bg-white')
              }
            />
          </button>
        </div>
        <p className={hintCls + ' mt-1'}>
          Lydia picks the right brain for each message: everyday chat stays on your
          on-device model (fast, private, unlimited), coding and hard questions go to a
          cloud model, “draw me…” requests make a picture (needs an optional free Gemini key), and voice messages
          always get a spoken reply. Turn it off to always use your 1st-try order above.
        </p>
      </section>

      <section className="glass-card rounded-[1.75rem] p-4">
        <h3 className="font-bold">Reply style</h3>
        <p className={hintCls + ' mt-1'}>
          Match how I sent it: type a message, get a text reply; talk to Lydia, she talks back
          (and you still get the text). Always speak reads every reply out loud. Never speak
          keeps replies text-only.
        </p>
        <select
          className="mt-3 w-full min-w-0 glass-inset rounded-2xl px-3 py-2.5"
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
      </>
      )}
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
      <section className="glass-card rounded-[1.75rem] p-4 space-y-4">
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
        <p className="glass-card rounded-[1.75rem] text-neutral-400 text-sm p-5">
          No memories yet. Try telling Lydia in chat: “Remember that I like my coffee black.”
        </p>
      )}
      <ul className="space-y-2">
        {memories.map((m) => (
          <li key={m.id} className="glass-card rounded-[1.75rem] p-3.5">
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
                  className="text-neutral-300 text-sm font-medium"
                  onClick={() => {
                    setEditing(m.id);
                    setEditText(m.text);
                  }}
                >
                  Edit
                </button>
                <button
                  className="text-neutral-300 text-sm font-medium"
                  onClick={() => onMemories(memories.filter((x) => x.id !== m.id))}
                >
                  Delete
                </button>
              </div>
            )}
            <p className="text-xs text-neutral-500 mt-1.5">
              Saved {new Date(m.ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}
            </p>
          </li>
        ))}
      </ul>
      {memories.length > 0 && (
        <button
          className="w-full rounded-full border border-red-500/40 text-red-200 py-2.5 font-medium"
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
      <section className="glass-card rounded-[1.75rem] p-4 space-y-3">
        <h3 className="font-bold flex items-center gap-2"><DownloadIcon size={18} className="text-neutral-300" /> Install app</h3>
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
      <section className="glass-card rounded-[1.75rem] p-4 space-y-3">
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
      <section className="glass-card rounded-[1.75rem] p-4 space-y-3">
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
        {msg && <p className="text-sm text-neutral-300">{msg}</p>}
      </section>
      <section className="glass-card rounded-[1.75rem] border-red-500/30 p-4 space-y-3">
        <h3 className="font-bold text-red-200">Start over</h3>
        <p className={hintCls}>
          Deletes every chat, memory, setting, and API key from this device. There's no undo.
        </p>
        <button
          className="rounded-full border border-red-500/50 text-red-200 px-4 py-2.5 font-semibold"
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
  const sawBackgroundDownload = useRef(false);

  // Re-sync with native state: downloads run in a foreground service and
  // continue when this page/app is left, so the plugin holds the truth.
  const refresh = async () => {
    try {
      const list = await refreshLocalState();
      setModels(list);
      const active = list.find((m) => m.downloading);
      if (active) {
        sawBackgroundDownload.current = true;
        setBusyTier(active.tier);
        setProgress({ tier: active.tier, percent: active.downloadPercent ?? 0 });
      } else if (sawBackgroundDownload.current) {
        sawBackgroundDownload.current = false;
        setBusyTier(null);
        setProgress(null);
      }
    } catch {
      /* native bridge unavailable */
    }
  };

  useEffect(() => {
    if (!native) return;
    getDeviceInfo().then(setDevice);
    refresh();
    const onVisible = () => {
      if (document.visibilityState === 'visible') refresh();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [native]);
  useEffect(() => {
    if (!progress) return;
    const t = setInterval(refresh, 1000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [progress?.tier]);

  if (!native) {
    return (
      <div className="space-y-4">
        <section className="glass-card rounded-[1.75rem] p-4 space-y-3">
          <h3 className="font-bold flex items-center gap-2"><BrainIcon size={18} className="text-neutral-300" /> A brain that lives on your phone</h3>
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
              <li key={t.tier} className="glass-inset rounded-2xl p-3">
                <span className="font-semibold">
                  {t.label} — {t.modelName}
                </span>{' '}
                <span className="text-neutral-400 text-sm">({t.size} download)</span>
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

      <label className="flex items-center justify-between gap-3 cursor-pointer glass-card rounded-[1.75rem] p-4">
        <span>
          <span className="font-semibold block">Use on-device model first</span>
          <span className={hintCls}>
            Chat and voice chat run on the phone. If the model can't answer, she
            automatically falls back to your cloud providers.
          </span>
        </span>
        <input
          type="checkbox"
          className="w-6 h-6 accent-white shrink-0"
          checked={settings.localFirst}
          onChange={(e) => onChange({ ...settings, localFirst: e.target.checked })}
        />
      </label>

      {msg && <p className="text-sm text-neutral-300 glass-inset rounded-2xl px-4 py-3">{msg}</p>}
      {error && <p className="text-sm text-red-300 rounded-2xl border border-red-500/25 bg-red-500/10 px-4 py-3">{error}</p>}

      {LOCAL_TIERS.map((t) => {
        const info = models.find((m) => m.tier === t.tier);
        const recommended = device?.recommendedTier === t.tier;
        const downloading = progress?.tier === t.tier;
        return (
          <section key={t.tier} className="glass-card rounded-[1.75rem] p-4 space-y-2.5">
            <div className="flex items-center gap-2 flex-wrap">
              <h3 className="font-bold">
                {t.label} — {t.modelName}
              </h3>
              {recommended && (
                <span className="text-xs font-bold rounded-full bg-white/20 text-neutral-200 px-2.5 py-1">
                  Best for this phone
                </span>
              )}
              {info?.loaded && (
                <span className="text-xs font-bold rounded-full bg-white/15 text-neutral-200 px-2.5 py-1">
                  Loaded · {info.backend === 'gpu' ? 'GPU' : 'CPU'}
                </span>
              )}
              {settings.localTier === t.tier && info?.downloaded && (
                <span className="text-xs font-bold rounded-full bg-white/10 text-neutral-200 px-2.5 py-1">
                  Selected
                </span>
              )}
            </div>
            <p className={hintCls}>
              {t.blurb} Download size {info ? fmtGB(info.sizeBytes) : t.size} — Wi-Fi recommended.
            </p>
            {downloading && (
              <div>
                <div className="h-2.5 rounded-full bg-black overflow-hidden">
                  <div
                    className="h-full bg-white transition-all"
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
                  className="rounded-full border border-red-500/40 text-red-200 px-4 py-2.5 font-medium disabled:opacity-50"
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

/* ---------------- Device control (Jarvis tools) ---------------- */


function AssistantAutomationSection({
  settings,
  onChange,
  onOpenCarMode,
}: {
  settings: Settings;
  onChange: (s: Settings) => void;
  onOpenCarMode?: () => void;
}) {
  const toast = useToast();
  const [isDefault, setIsDefault] = useState<boolean | null>(null);
  const [wake, setWake] = useState<WakeWordStatus | null>(null);
  const [speaker, setSpeaker] = useState<SpeakerStatus | null>(null);
  const [auto, setAuto] = useState<AutomationStatus | null>(null);
  const [routines, setRoutines] = useState<Routine[]>([]);
  const [fences, setFences] = useState<Geofence[]>([]);
  const [notifs, setNotifs] = useState<PhoneNotification[]>([]);
  const [routineName, setRoutineName] = useState('');
  const [routineCmds, setRoutineCmds] = useState('');
  const [busy, setBusy] = useState('');
  const wakeSyncTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Slider: update Settings immediately, push to native debounced so
  // dragging doesn't recreate the spotter on every pixel.
  const onSensitivity = (value: number) => {
    const sensitivity = clampWakeSensitivity(value);
    onChange({ ...settings, wakeWordSensitivity: sensitivity });
    if (wakeSyncTimer.current) clearTimeout(wakeSyncTimer.current);
    wakeSyncTimer.current = setTimeout(() => {
      syncWakeWordSettings({ sensitivity }).then((st) => { if (st) setWake(st); }).catch(() => {});
    }, 300);
  };
  const onVoiceGate = (enabled: boolean) => {
    onChange({ ...settings, wakeWordVoiceGate: enabled });
    syncWakeWordSettings({ voiceGateEnabled: enabled })
      .then((st) => { if (st) setWake(st); })
      .catch(() => {});
  };

  const refresh = useCallback(async () => {
    const [d, w, sp, a, r, f] = await Promise.all([
      isDefaultAssistant().catch(() => null), wakeWordStatus().catch(() => null),
      speakerStatus().catch(() => null), getAutomationStatus().catch(() => null),
      listRoutines().catch(() => []), listGeofences().catch(() => []),
    ]);
    if (d) setIsDefault(d.isDefault);
    setWake(w); setSpeaker(sp); setAuto(a); setRoutines(r); setFences(f);
  }, []);
  useEffect(() => { refresh(); }, [refresh]);
  useEffect(() => {
    const onVis = () => { if (!document.hidden) refresh(); };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, [refresh]);

  const act = async (label: string, fn: () => Promise<string>) => {
    setBusy(label);
    try { toast(await fn()); } catch (e: any) { toast(e?.message ?? `${label} failed.`); }
    setBusy(''); refresh();
  };

  return (
    <>
      <section className="glass-card rounded-[1.75rem] p-4 space-y-3">
        <h3 className="font-bold">Default assistant &amp; wake word</h3>
        <p className={hintCls}>
          Set Lydia as your default assistant to open a compact panel. In Android gesture settings, assign a long press of the power button to the digital assistant if supported. Enroll your voice first. Both “Lydia” and “Hey Lydia” are checked on your phone. Detection resumes automatically after each call.
        </p>
        <div className="flex flex-wrap gap-2">
          <button className={btnGhost} disabled={!!busy} onClick={() => act('Assistant role', async () => {
            const r = await requestAssistantRole();
            return r.granted ? 'Lydia is your default assistant.' : 'Pick Lydia in the system dialog / settings.';
          })}>
            {isDefault ? 'Lydia is default assistant' : 'Make Lydia default assistant'}
          </button>
          <button className={btnGhost} disabled={!!busy} onClick={() => act('Wake word', async () => {
            if (wake?.running) { setWakeWordWanted(false); await stopWakeWord(); return 'Wake word off.'; }
            if (settings.wakeWordVoiceGate && !speaker?.enrolled) return 'Enroll your voice below first.';
            setWakeWordWanted(true);
            const st = await startWakeWord({
              sensitivity: settings.wakeWordSensitivity,
              voiceGateEnabled: settings.wakeWordVoiceGate,
            });
            return st.lastError ? `Wake word: ${st.lastError}` : 'Listening for “Lydia” or “Hey Lydia”.';
          })}>
            Wake word {wake?.running ? 'on — tap to stop' : 'off — tap to start'}
          </button>
        </div>
        {wake && (
          <p className={hintCls}>
            Wake word: {wake.state}
            {wake.downloading ? ` · downloading ${wake.downloadPercent}%` : ''}
            {wake.sensitivity != null ? ` · sensitivity ${wake.sensitivity}` : ''}
            {wake.voiceGateEnabled != null ? ` · voice gate ${wake.voiceGateEnabled ? 'on' : 'off'}` : ''}
            {wake.paused && wake.pauseReason && wake.pauseReason !== 'none'
              ? ` · paused (${wake.pauseReason}${wake.autoRearmAtMs ? `, auto-rearms ${new Date(wake.autoRearmAtMs).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}` : ''})`
              : ''}
            {wake.lastGateResult ? ` · last voice check: ${wake.lastGateResult}${wake.lastGateScore != null && wake.lastGateScore >= 0 ? ` (${wake.lastGateScore.toFixed(2)})` : ''}` : ''}
            {wake.lastGateError ? ` · voice gate error: ${wake.lastGateError}` : ''}
            {wake.lastError ? ` · ${wake.lastError}` : ''}
          </p>
        )}
        <div className="space-y-1.5">
          <label className={labelCls} htmlFor="wake-sensitivity">
            Wake-word sensitivity: {settings.wakeWordSensitivity}
          </label>
          <input
            id="wake-sensitivity"
            type="range"
            min={0}
            max={100}
            step={1}
            value={settings.wakeWordSensitivity}
            onChange={(e) => onSensitivity(Number(e.target.value))}
            onPointerUp={(e) => setSensitivity(Number(e.currentTarget.value)).catch(() => refresh())}
            onKeyUp={(e) => setSensitivity(Number(e.currentTarget.value)).catch(() => refresh())}
            onBlur={(e) => setSensitivity(Number(e.target.value)).catch(() => refresh())}
            className="w-full accent-white"
            aria-describedby="wake-sensitivity-hint"
          />
          <p id="wake-sensitivity-hint" className={hintCls}>
            {wakeSensitivityLabel(settings.wakeWordSensitivity)}. 70 hears a normal
            speaking voice; lower needs a louder, clearer voice. Applies live while
            listening and is saved on the phone. Higher detects quieter speech.
          </p>
        </div>
        <label className="flex items-start gap-3 glass-inset rounded-2xl px-3.5 py-3 cursor-pointer">
          <input
            type="checkbox"
            checked={settings.wakeWordVoiceGate}
            onChange={(e) => onVoiceGate(e.target.checked)}
            className="mt-1 h-4 w-4 accent-white shrink-0"
          />
          <span className="min-w-0">
            <span className="block text-sm font-semibold text-neutral-100">
              Only my enrolled voice can wake Lydia
            </span>
            <span className={hintCls}>
              When a voiceprint is enrolled below, other voices and the TV won't wake
              her. With no voiceprint enrolled, any voice can — enroll first for this
              to mean anything.
            </span>
          </span>
        </label>
        <h4 className="font-semibold text-sm">Your voiceprint (only your voice)</h4>
        <p className={hintCls}>
          Enroll so Lydia can tell your voice from other people/TV. Model downloads once
          (~40 MB), everything stays on the phone. Convenience gate, not bank security.
        </p>
        <div className="flex flex-wrap gap-2">
          <button className={btnGhost} disabled={!!busy} onClick={() => act('Enroll', async () => {
            toast('Speak naturally for 5 seconds…');
            const r = await enrollSpeaker();
            return r.enrolled ? 'Voiceprint saved.' : (r.error ?? 'Enrollment needs another try.');
          })}>{speaker?.enrolled ? 'Re-enroll my voice' : 'Enroll my voice'}</button>
          {speaker?.enrolled && <>
            <button className={btnGhost} disabled={!!busy} onClick={() => act('Verify', async () => {
              toast('Say something for 3 seconds…');
              const r = await verifySpeaker();
              return r.quiet ? 'Too quiet — try again closer.' : r.match ? `That\'s you (score ${r.score.toFixed(2)}).` : `Not a match (score ${r.score.toFixed(2)}).`;
            })}>Test voiceprint</button>
            <button className={btnGhost} disabled={!!busy} onClick={() => act('Delete', async () => {
              await deleteSpeakerEnrollment(); return 'Voiceprint deleted.';
            })}>Delete voiceprint</button>
          </>}
        </div>
      </section>

      <section className="glass-card rounded-[1.75rem] p-4 space-y-3">
        <h3 className="font-bold">Screen control, notifications, routines</h3>
        <p className={hintCls}>
          On Galaxy phones, go to Settings → Advanced features → Side button → Long press → Digital assistant.
          For screen controls, enable Lydia under Accessibility → Installed apps. Hold the side button over
          another app, tap +, then choose View screen text and controls.
        </p>
        {auto?.disclosure && <p className={hintCls}>{auto.disclosure}</p>}
        <div className="flex flex-wrap gap-2">
          <button className={btnGhost} onClick={() => openAccessibilitySettings().catch((e:any)=>toast(e?.message??'Failed'))}>
            Accessibility {auto?.accessibility.enabled ? 'on' : 'off — enable'}
          </button>
          <button className={btnGhost} onClick={() => openNotificationSettings().catch((e:any)=>toast(e?.message??'Failed'))}>
            Notification access {auto?.notifications.granted ? 'on' : 'off — enable'}
          </button>
          <button className={btnGhost} onClick={() => act('Kill switch', async () => {
            await setKillSwitch(!auto?.killSwitch);
            return !auto?.killSwitch ? 'Kill switch ON — screen control paused.' : 'Kill switch off.';
          })}>Kill switch {auto?.killSwitch ? 'ON' : 'off'}</button>
          {onOpenCarMode && <button className={btnGhost} onClick={onOpenCarMode}>Open car mode</button>}
          <button className={btnGhost} onClick={() => act('Notifications', async () => {
            const n = await listNotifications({ limit: 10 }); setNotifs(n);
            return n.length ? `${n.length} recent notifications below.` : 'No notifications captured yet.';
          })}>Recent notifications</button>
        </div>
        {notifs.length > 0 && (
          <ul className="space-y-1.5">{notifs.map((n) => (
            <li key={n.key} className="glass-inset rounded-2xl px-3 py-2 text-sm text-neutral-200">
              <span className="font-semibold">{n.appLabel}</span> — {n.title}{n.text ? `: ${n.text}` : ''}
            </li>))}</ul>
        )}
        <h4 className="font-semibold text-sm">Routines</h4>
        <p className={hintCls}>Name a routine, then one command per line (e.g. "flashlight on", "set a timer for 5 minutes"). Say the name in chat to run it.</p>
        <input className={inputCls} placeholder="Routine name, e.g. goodnight" value={routineName} onChange={(e)=>setRoutineName(e.target.value)} />
        <textarea className={inputCls} rows={3} placeholder={'flashlight off\nset an alarm for 7:30 am'} value={routineCmds} onChange={(e)=>setRoutineCmds(e.target.value)} />
        <button className={btnGhost} disabled={!!busy} onClick={() => act('Routine', async () => {
          const lines = routineCmds.split('\n').map((l)=>l.trim()).filter(Boolean);
          const commands = lines.map((l) => parseDeviceCommand(l)?.command);
          if (!routineName.trim() || commands.some((c)=>!c)) return 'Give it a name and only commands Lydia recognizes.';
          await saveRoutine({ name: routineName.trim(), trigger: routineName.trim(), commands: commands as any, enabled: true });
          setRoutineName(''); setRoutineCmds('');
          return 'Routine saved — say its name in chat.';
        })}>Save routine</button>
        {routines.map((r) => (
          <div key={r.id} className="flex items-center gap-2 glass-inset rounded-2xl px-3 py-2">
            <div className="flex-1 min-w-0 text-sm text-neutral-200">{describeRoutine(r)}</div>
            <button className="shrink-0 rounded-full border border-red-500/40 text-red-300 px-3 py-1.5 text-sm"
              onClick={() => act('Delete routine', async () => { await deleteRoutine(r.id); return 'Routine deleted.'; })}>Delete</button>
          </div>
        ))}
        <h4 className="font-semibold text-sm">Location triggers</h4>
        <p className={hintCls}>Run a routine when you arrive somewhere. Works while the app is alive; first fix never fires.</p>
        <div className="flex flex-wrap gap-2">
          <button className={btnGhost} disabled={!!busy || routines.length===0} onClick={() => act('Geofence', async () => {
            if (!(await requestLocationPermission())) return 'Location permission needed.';
            const here: any = await checkGeofences();
            if (here?.latitude == null) return 'No location fix yet — try again outside.';
            await saveGeofence({ name: 'Here', latitude: here.latitude, longitude: here.longitude, radiusMeters: 150, triggerOn: 'enter', routineId: routines[0].id, enabled: true });
            return `Arrival trigger set here for routine "${routines[0].name}".`;
          })}>Trigger first routine when I arrive here</button>
        </div>
        {fences.map((f) => (
          <div key={f.id} className="flex items-center gap-2 glass-inset rounded-2xl px-3 py-2">
            <div className="flex-1 text-sm text-neutral-200">{f.name} · {Math.round(f.radiusMeters)} m · {f.triggerOn}</div>
            <button className="shrink-0 rounded-full border border-red-500/40 text-red-300 px-3 py-1.5 text-sm"
              onClick={() => act('Delete trigger', async () => { await deleteGeofence(f.id); return 'Trigger deleted.'; })}>Delete</button>
          </div>
        ))}
      </section>
    </>
  );
}

function DeviceControlTab({
  settings,
  onChange,
  onOpenCarMode,
}: {
  settings: Settings;
  onChange: (s: Settings) => void;
  onOpenCarMode?: () => void;
}) {
  const toast = useToast();
  const native = hasDeviceControl();
  const [caps, setCaps] = useState<DeviceCapabilities | null>(null);
  const [apps, setApps] = useState<InstalledApp[]>([]);
  const [showApps, setShowApps] = useState(false);
  const [appFilter, setAppFilter] = useState('');
  const [skills, setSkills] = useState<LearnedSkill[]>(() => loadLearnedSkills());
  const [defaultMusic, setDefaultMusic] = useState<string>(() => getDefaultMusicApp());

  const refresh = useCallback(async () => {
    setCaps(await getDeviceCapabilities());
  }, []);

  useEffect(() => {
    if (!native) return;
    refresh();
    listInstalledApps().then(setApps);
  }, [native, refresh]);

  const run = async (label: string, fn: () => Promise<string>) => {
    try {
      toast(await fn());
    } catch (e: any) {
      toast(e?.message ?? `${label} failed.`);
    }
    refresh();
  };

  if (!native) {
    return (
      <div className="space-y-4">
        <section className="glass-card rounded-[1.75rem] p-4 space-y-3">
          <h3 className="font-bold flex items-center gap-2">
            <SmartphoneIcon size={18} className="text-neutral-300" /> Control your phone by asking
          </h3>
          <p className={hintCls}>
            In the Android app, Lydia can open apps, control music and volume, toggle the
            flashlight, set timers and alarms, and open Settings panels — instantly, on
            the phone, with no model call and no quota. Calls and texts ask first and open
            your dialer/messages app for you to confirm.
          </p>
          <p className={hintCls}>
            You're using the web version right now, and browsers can't control the phone.
            Install the Android app to unlock this.
          </p>
          <ul className="space-y-1.5">
            {DEVICE_COMMAND_EXAMPLES.map((ex) => (
              <li key={ex} className="glass-inset rounded-2xl px-3 py-2 text-sm text-neutral-200">
                "{ex}"
              </li>
            ))}
          </ul>
        </section>
      </div>
    );
  }

  const filteredApps = apps.filter((a) =>
    a.label.toLowerCase().includes(appFilter.trim().toLowerCase()),
  );

  return (
    <div className="space-y-4">
      <section className="glass-card rounded-[1.75rem] p-4 space-y-3">
        <h3 className="font-bold flex items-center gap-2">
          <SmartphoneIcon size={18} className="text-neutral-300" /> Control your phone by asking
        </h3>
        <p className={hintCls}>
          Say or type these in chat or a local call — they run instantly on the phone, no
          model call, no quota, works offline. Anything that isn't a clear command still
          goes to the brain as normal chat.
        </p>
        <ul className="space-y-1.5">
          {DEVICE_COMMAND_EXAMPLES.map((ex) => (
            <li key={ex} className="glass-inset rounded-2xl px-3 py-2 text-sm text-neutral-200">
              "{ex}"
            </li>
          ))}
        </ul>
        <p className={hintCls}>
          Calls and texts always ask first, then open your dialer or messages app
          pre-filled — you tap call/send yourself. Lydia never calls or sends on her own.
          You can also share text or links to Lydia from other apps; they land in the
          chat composer, never auto-sent.
        </p>
      </section>

      <section className="glass-card rounded-[1.75rem] p-4 space-y-3">
        <h3 className="font-bold">Try it now</h3>
        <div className="flex flex-wrap gap-2">
          <button
            className={btnGhost}
            onClick={() => run('Flashlight', () => executeDeviceCommand({ kind: 'flashlight', mode: 'toggle' }))}
          >
            Flashlight {caps?.flashlightOn ? 'off' : 'on'}
          </button>
          <button
            className={btnGhost}
            onClick={() => run('Play/pause', () => executeDeviceCommand({ kind: 'media', action: 'playPause' }))}
          >
            Play / pause music
          </button>
          <button
            className={btnGhost}
            onClick={() => run('Next track', () => executeDeviceCommand({ kind: 'media', action: 'next' }))}
          >
            Next song
          </button>
          <button
            className={btnGhost}
            onClick={() => run('Volume up', () => executeDeviceCommand({ kind: 'media', action: 'volumeUp' }))}
          >
            Volume up
          </button>
          <button
            className={btnGhost}
            onClick={() => run('Volume down', () => executeDeviceCommand({ kind: 'media', action: 'volumeDown' }))}
          >
            Volume down
          </button>
        </div>
        {caps && (
          <p className={hintCls}>
            {caps.appCount} launchable apps found · volume {caps.volumePercent}% ·
            flashlight {caps.hasFlashlight ? (caps.flashlightOn ? 'on' : 'off') : 'not available'}
          </p>
        )}
      </section>

      <section className="glass-card rounded-[1.75rem] p-4 space-y-3">
        <h3 className="font-bold">Default music app</h3>
        <p className={hintCls}>
          "Play music" opens this app and presses play. Lydia never assumes Spotify —
          she uses what you pick here, or you can just tell her "my default music app is
          Metrolist" in chat.
        </p>
        <select
          className={inputCls}
          value={defaultMusic}
          onChange={(e) => {
            setDefaultMusic(e.target.value);
            setDefaultMusicApp(e.target.value);
            toast(e.target.value ? `Default music app: ${e.target.value}` : 'Default music app cleared.');
          }}
        >
          <option value="">None — just press play</option>
          {apps.map((a) => (
            <option key={a.packageName} value={a.label}>{a.label}</option>
          ))}
        </select>
      </section>

      <section className="glass-card rounded-[1.75rem] p-4 space-y-3">
        <h3 className="font-bold">Learned skills</h3>
        <p className={hintCls}>
          When you ask for a phone action in a way Lydia doesn't recognize instantly, the
          brain figures it out with phone tools — and she remembers that exact phrasing as
          a skill, so next time it runs instantly with no model call. Delete any skill she
          learned wrong.
        </p>
        {skills.length === 0 ? (
          <p className={hintCls}>No learned skills yet. Try asking for a phone action in your own words.</p>
        ) : (
          <ul className="space-y-2">
            {skills.map((sk) => (
              <li key={sk.id} className="flex items-center gap-2 glass-inset rounded-2xl px-3 py-2">
                <div className="flex-1 min-w-0">
                  <div className="text-sm text-neutral-200 break-words">"{sk.phrase}"</div>
                  <div className={hintCls}>
                    {sk.commands.map(describeCommand).join(' + ')} · used {sk.uses}×
                  </div>
                </div>
                <button
                  className="shrink-0 rounded-full border border-red-500/40 text-red-300 hover:bg-red-500/10 px-3 py-1.5 text-sm font-medium"
                  onClick={() => { deleteLearnedSkill(sk.id); setSkills(loadLearnedSkills()); toast('Skill deleted.'); }}
                >
                  Delete
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <AssistantAutomationSection settings={settings} onChange={onChange} onOpenCarMode={onOpenCarMode} />

      <PhoneControlSettings />

      <section className="glass-card rounded-[1.75rem] p-4 space-y-3">
        <h3 className="font-bold">Permissions</h3>
        <p className={hintCls}>
          Device control needs no scary permissions. Timers and alarms go through your
          clock app for review. Opening apps uses the normal app list. The only
          permission involved is the standard one that lets Lydia ask the clock app to
          set a timer or alarm.
        </p>
        <button className={btnGhost} onClick={() => setShowApps((v) => !v)}>
          {showApps ? 'Hide apps Lydia can open' : `Show apps Lydia can open (${apps.length})`}
        </button>
        {showApps && (
          <div className="space-y-2">
            <input
              className={inputCls}
              placeholder="Filter apps…"
              value={appFilter}
              onChange={(e) => setAppFilter(e.target.value)}
            />
            <ul className="max-h-80 overflow-y-auto space-y-1">
              {filteredApps.map((a) => (
                <li key={a.packageName}>
                  <button
                    className="w-full text-left glass-inset rounded-2xl px-3 py-2 text-sm text-neutral-200 hover:bg-white/10"
                    onClick={() =>
                      run(`Open ${a.label}`, () =>
                        executeDeviceCommand({ kind: 'openApp', name: a.label }),
                      )
                    }
                  >
                    {a.label}
                  </button>
                </li>
              ))}
              {filteredApps.length === 0 && (
                <li className={hintCls}>No apps match that filter.</li>
              )}
            </ul>
          </div>
        )}
      </section>
    </div>
  );
}
