import { runAgent, toolsPrompt } from './agent';
import { AttachmentPicker } from './AttachmentPicker';
import type { Attachment } from './attachments';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { App as CapacitorApp } from '@capacitor/app';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import Orb from './Orb';
import LiveCall, { CallTurn } from './LiveCall';
import LocalCall from './LocalCall';
import { SettingsScreen, SettingsTab } from './Settings';
import {
  askGeminiAbout,
  chatWithFallback,
  hasGeminiKey,
  generateImage,
  hasUsableChatProvider,
  onVoiceNotice,
  shouldUseDeviceRecognition,
  synthesizeSpeech,
  transcribeAudio,
} from './api';
import { classifyIntent, isCompoundPhoneTask, prefersCloud } from './router';
import {
  DeviceCommand,
  executeDeviceCommand,
  getPendingSharedText,
  hasDeviceControl,
  onSharedText,
  parseDeviceCommands,
  ParsedCommand,
  extractToolCalls,
  stripToolMarkers,
  learnSkill,
  matchLearnedSkill,
  recordSkillUse,
} from './deviceControl';
import { BrowserPanel } from './BrowserPanel';
import { extractBrowseCalls, stripBrowseMarkers, nativeBrowseExecutor, getDomSnapshot, formatSnapshotForModel, makeLog, AgentLogEntry, describeBrowseAction, waitForBrowserSettled, isPasswordField, isSensitiveAction } from './browserAgent';
import { getPendingAssist, onAssistLaunch, resumeWakeWord, wakeWordWanted, syncWakeWordSettings, launchCall } from './assistant';
import {
  phoneToolPrompt,
  stripPhoneMarkers,
  extractPhoneCalls,
  runPhoneAgentLoop,
  hasPhoneControl,
  getPhoneControlStatus,
  openPhoneAccessibilitySettings,
  ContactCandidate,
} from './phone';
import { actOnScreen, describeRoutine, listNotifications, listRoutines, runRoutine, snapshotUnderPanel, snapshotToPrompt, ScreenSnapshot, tryRunRoutinePhrase, onRoutineTriggered, handleRoutineTrigger } from './automation';
import { speechQueue } from './voiceFlow';
import CarMode from './CarMode';
import { hasDeviceRecognition, speakDevice, startDeviceRecognition, stopDeviceSpeech, unlockSpeech, DeviceRecognition } from './deviceVoice';
import { useInstallPrompt } from './pwa';
import { ensureLocalReady, isNativeApp, localDownloaded, refreshLocalState } from './localModel';
import { hasLocalVoices, refreshLocalVoiceState, speakLocalDetailed, stopLocalSpeech } from './localTts';
import {
  flushChatsSave,
  loadChats,
  loadMemories,
  loadSettings,
  normalizeSettings,
  saveChats,
  saveChatsDebounced,
  saveMemories,
  saveSettings,
  wipeAll,
} from './storage';
import { createFrameCoalescer } from './perf';
import { PHONE_LOOP_SYSTEM } from './phone/prompt';
import { Chat, DEVICE_TTS_ID, LOCAL_TTS_ZIPVOICE_ID, Memory, Message, OrbState, Settings, uid } from './types';
import { BulbIcon, MenuIcon, PlusIcon, CompassIcon, EditIcon, LinesIcon, ChevronRightIcon, DatabaseIcon, SlidersIcon, SmartphoneIcon, UserIcon, MessageIcon, BrainIcon, DownloadIcon, MicIcon, PhoneIcon, SendIcon, SettingsIcon, StopIcon, TrashIcon, VolumeIcon, XIcon } from './icons';

import { buildSystemPrompt, MessageRow } from './AppShared';
import { useSend, type PendingConfirm } from './useSend';

const query = new URLSearchParams(location.search);
const panel = query.get('panel') === '1';
const callTask = isNativeApp() && query.has('call');
document.documentElement.classList.toggle('assistant-panel', panel);

export default function App() {
  const [settings, setSettings] = useState<Settings>(loadSettings);
  const [chats, setChats] = useState<Chat[]>(loadChats);
  const [memories, setMemories] = useState<Memory[]>(loadMemories);
  const [activeChatId, setActiveChatId] = useState<string | null>(null);
  const [attachment, setAttachment] = useState<Attachment>();
  const [input, setInput] = useState('');
  const [orbState, setOrbState] = useState<OrbState>('idle');
  const [micLevel, setMicLevel] = useState(0);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [showSettings, setShowSettings] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>('providers');
  const openSettings = useCallback((tab: SettingsTab = 'providers') => {
    setSettingsTab(tab);
    setShowSettings(true);
  }, []);
  const [showChats, setShowChats] = useState(false);
  const [recording, setRecording] = useState(false);
  const [inCall, setInCall] = useState(callTask);
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirm | null>(null);
  const [pendingPhoneConfirm, setPendingPhoneConfirm] = useState<string | null>(null);
  const phoneConfirmRef = useRef<((ok: boolean) => void) | null>(null);
  const [pendingPhoneChoice, setPendingPhoneChoice] = useState<ContactCandidate[] | null>(null);
  const phoneChoiceRef = useRef<((c: ContactCandidate | null) => void) | null>(null);
  const [callEngine, setCallEngine] = useState<'gemini' | 'local'>(query.get('call') === 'gemini' ? 'gemini' : 'local');
  const [browserOpen, setBrowserOpen] = useState(false);
  const [browserTarget, setBrowserTarget] = useState<{ url?: string; query?: string }>({});
  const [browserLog, setBrowserLog] = useState<AgentLogEntry[]>([]);
  const [carModeOpen, setCarModeOpen] = useState(false);
  const pushBrowserLog = useCallback((e: AgentLogEntry) => setBrowserLog((prev) => [...prev.slice(-99), e]), []);

  const abortRef = useRef<AbortController | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const levelRafRef = useRef(0);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const recognitionRef = useRef<DeviceRecognition | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const memoriesRef = useRef(memories);
  memoriesRef.current = memories;
  // Latest navigation state for the Android back-button handler, which is
  // registered once and must never act on stale closures.
  const navRef = useRef({ showSettings, showChats, inCall, browserOpen, carModeOpen });
  navRef.current = { showSettings, showChats, inCall, browserOpen, carModeOpen };

  const dismiss = useCallback(() => {
    abortRef.current?.abort();
    recognitionRef.current?.stop();
    streamRef.current?.getTracks().forEach((track) => track.stop());
    audioRef.current?.pause();
    stopDeviceSpeech();
    stopLocalSpeech();
    if (isNativeApp()) void CapacitorApp.exitApp();
    else history.back();
  }, []);

  // The panel and launcher share the WebView origin but have separate React trees.
  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key === 'lydia.chats.v1') setChats(loadChats());
      if (event.key === 'lydia.memories.v1') setMemories(loadMemories());
      if (event.key === 'lydia.settings.v1') setSettings(loadSettings());
    };
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, []);

  // Android back button: go back INSIDE the app first — close the chat
  // drawer, close Settings — and only exit from the root chat screen with
  // nothing open. During a call the back button does nothing: it must
  // never end the call. (Without this listener Capacitor exits the app
  // on every back press.)
  useEffect(() => {
    if (!isNativeApp()) return;
    let handle: { remove: () => Promise<void> } | undefined;
    let disposed = false;
    CapacitorApp.addListener('backButton', () => {
      const dialog = document.querySelector<HTMLDialogElement>('dialog[open]');
      if (dialog) {
        if (dialog.dispatchEvent(new Event('cancel', { cancelable: true }))) dialog.close();
        return;
      }
      const nav = navRef.current;
      if (nav.inCall) {
        return; // ignore — call continues
      } else if (nav.carModeOpen) {
        setCarModeOpen(false);
      } else if (nav.showChats) {
        setShowChats(false);
      } else if (nav.showSettings) {
        setShowSettings(false);
      } else if (nav.browserOpen) {
        setBrowserOpen(false);
      } else {
        dismiss();
      }
    }).then((h) => {
      if (disposed) void h.remove();
      else handle = h;
    });
    return () => {
      disposed = true;
      handle?.remove().catch(() => {});
    };
  }, []);

  useEffect(() => saveSettings(settings), [settings]);

  // Push saved wake-word sensitivity / voice gate to native once on
  // launch so the mirror + service prefs match Settings even if the
  // slider was last moved in a previous install/session.
  useEffect(() => {
    const s = settingsRef.current;
    syncWakeWordSettings({
      sensitivity: s.wakeWordSensitivity,
      voiceGateEnabled: s.wakeWordVoiceGate,
    }).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Call checkpoint restore: a local call killed with the WebView
  // (memory pressure, swipe) checkpoints its turns to localStorage.
  // On next launch, recover them into a chat instead of losing them.
  const checkpointRestoredRef = useRef(false);
  useEffect(() => {
    if (checkpointRestoredRef.current) return;
    checkpointRestoredRef.current = true;
    try {
      const raw = localStorage.getItem('lydia-call-checkpoint');
      if (!raw) return;
      localStorage.removeItem('lydia-call-checkpoint');
      const data = JSON.parse(raw) as { at?: number; turns?: unknown };
      const turns = Array.isArray(data?.turns)
        ? data.turns.filter(
            (x: any) =>
              x && (x.role === 'user' || x.role === 'assistant') &&
              typeof x.text === 'string' && x.text.trim(),
          )
        : [];
      if (!turns.length) return;
      if (typeof data.at === 'number' && Date.now() - data.at > 7 * 24 * 3600_000) return;
      const messages: Message[] = turns.map((x: any) => ({
        id: uid(),
        role: x.role,
        content: x.text.trim(),
        ts: typeof data.at === 'number' ? data.at : Date.now(),
        lane: x.role === 'assistant' ? 'Local call (recovered)' : undefined,
      }));
      const chat: Chat = {
        id: uid(),
        title: `Recovered call · ${messages[0].content.slice(0, 40)}`,
        messages,
        updatedAt: Date.now(),
      };
      setChats((prev) => [chat, ...prev]);
      setActiveChatId(chat.id);
      setNotice('Recovered the transcript from a call that ended unexpectedly.');
    } catch {
      /* corrupt checkpoint: drop it, never block launch */
      try { localStorage.removeItem('lydia-call-checkpoint'); } catch { /* ignore */ }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Pocket was removed as a cloning engine. Rewrite any saved Pocket
  // voice-out lane once, on launch: ZipVoice if it's downloaded (the same
  // saved clones work there), otherwise the device voice. Dedupe so the
  // chain never ends up with the replacement twice.
  useEffect(() => {
    if (!settingsRef.current.roles.tts.some((l) => l.providerId === 'local-tts-pocket')) return;
    let cancelled = false;
    (async () => {
      let zipvoiceReady = false;
      if (hasLocalVoices()) {
        const models = await refreshLocalVoiceState().catch(() => []);
        zipvoiceReady = models.some((m) => m.engine === 'zipvoice' && m.downloaded);
      }
      if (cancelled) return;
      setSettings((s) => {
        if (!s.roles.tts.some((l) => l.providerId === 'local-tts-pocket')) return s;
        const seen = new Set<string>();
        const tts = s.roles.tts
          .map((l) =>
            l.providerId === 'local-tts-pocket'
              ? zipvoiceReady
                ? { providerId: LOCAL_TTS_ZIPVOICE_ID, model: l.model || s.cloneId }
                : { providerId: DEVICE_TTS_ID, model: '' }
              : l,
          )
          .filter((l) => {
            if (seen.has(l.providerId)) return false;
            seen.add(l.providerId);
            return true;
          });
        return { ...s, roles: { ...s.roles, tts } };
      });
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Voice fallback heads-ups ("Gemini free limit hit — switched to device voice").
  useEffect(() => onVoiceNotice((msg) => setNotice(msg)), []);

  // Share target: text/links shared to Lydia from other apps land in the
  // composer, ready to send or edit. Never auto-sent.
  useEffect(() => {
    if (!hasDeviceControl()) return;
    const receive = (text: string) => {
      if (!text.trim()) return;
      setShowSettings(false);
      setInput((prev) => (prev.trim() ? `${prev}\n${text}` : text));
      setNotice('Shared text added below — send it when ready.');
    };
    getPendingSharedText().then(receive).catch(() => {});
    return onSharedText(receive);
  }, []);

  useEffect(() => {
    if (panel || callTask) return;
    // Default-assistant / wake-word launch: open straight into local call.
    // (In panel/callTask surfaces the assist UI is already showing.)
    let lastAt = 0;
    const launch = (d: { startLocalCall: boolean; atMs: number } | null) => {
      if (!d?.startLocalCall || Math.abs(d.atMs - lastAt) < 2000) return;
      lastAt = d.atMs;
      setShowSettings(false);
      setCallEngine('local');
      setInCall(true);
    };
    getPendingAssist().then(launch).catch(() => {});
    const off = onAssistLaunch(launch);
    // Geofence-triggered routines run with results as a notice.
    const offRoutine = onRoutineTriggered((e) => {
      handleRoutineTrigger(e).then((lines) => { if (lines.length) setNotice(lines.join(' ')); }).catch(() => {});
    });
    return () => { off(); offRoutine(); };
  }, []);

  // Android app: warm up the on-device brain so the first reply is instant.
  useEffect(() => {
    const s = settingsRef.current;
    if (isNativeApp() && s.localFirst) {
      ensureLocalReady(s.localTier).catch(() => {
        /* not downloaded yet — Settings → On-device model explains */
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // Debounced chat save: streaming patches happen many times a second.
  useEffect(() => saveChatsDebounced(chats), [chats]);
  useEffect(() => {
    const flush = () => flushChatsSave();
    const onHide = () => { if (document.hidden) flush(); };
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', onHide);
    return () => {
      window.removeEventListener('pagehide', flush);
      document.removeEventListener('visibilitychange', onHide);
      flush();
    };
  }, []);
  useEffect(() => saveMemories(memories), [memories]);

  const activeChat = useMemo(
    () => chats.find((c) => c.id === activeChatId) ?? null,
    [chats, activeChatId],
  );

  useEffect(() => {
    // Instant follow: smooth scrolling on every streamed token was costly.
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight });
  }, [activeChat?.messages.length, activeChat?.messages[activeChat.messages.length - 1]?.content]);

  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(''), 4500);
    return () => clearTimeout(t);
  }, [notice]);

  const hasProvider = hasUsableChatProvider(settings);
  const { canInstall, install } = useInstallPrompt();

  const newChat = useCallback(() => {
    setPendingConfirm(null);
    setAttachment(undefined);
    setInput('');
    setActiveChatId(null);
    setShowChats(false);
  }, []);

  const speechEpoch = useRef(0);
  const speak = useCallback(async (text: string) => {
    const clean = text.replace(/[*_#>`~]/g, '').trim();
    if (!clean) return;
    const epoch = ++speechEpoch.current;
    setOrbState('speaking');
    try {
      const result = await synthesizeSpeech(settingsRef.current, clean);
      if (epoch !== speechEpoch.current) return;
      if (result?.kind === 'local') {
        // Kokoro/Piper/Supertonic on the phone — free, unlimited, sentence-streamed.
        const local = await speakLocalDetailed(result.engine, clean, {
          voice: result.voice,
          speed: settingsRef.current.localVoiceSpeed,
        });
        if (local.ok || epoch !== speechEpoch.current) return;
        // Local voice failed/timed out — say why, then fall through to
        // the device voice below so the reply is never silent.
        if (local.error) setNotice(local.error);
      }
      if (result?.kind === 'audio') {
        const url = URL.createObjectURL(result.blob);
        const audio = new Audio(url);
        audioRef.current = audio;
        const played = await new Promise<boolean>((resolve) => {
          let settled = false;
          const done = (ok: boolean) => {
            if (!settled) {
              settled = true;
              resolve(ok);
            }
          };
          audio.onended = audio.onpause = () => done(true);
          // Playback can be blocked when it starts long after the tap that
          // sent the message (e.g. local model generating) — that used to
          // fail silently. Now it falls through to the device voice.
          audio.onerror = () => done(false);
          audio.play().catch(() => done(false));
        });
        URL.revokeObjectURL(url);
        if (played) return;
      }
      // Device voice lane, or the free last resort when cloud voice is out
      // of quota / blocked. Native Google TTS in the Android app.
      const s = settingsRef.current;
      const spoke = await speakDevice(clean, {
        voiceName: (result?.kind === 'device' && result.voiceName) || s.deviceVoiceName || undefined,
        rate: s.deviceVoiceRate,
        pitch: s.deviceVoicePitch,
      });
      if (!spoke) {
        setNotice(
          "I couldn't play that out loud — no working voice on this device. Check Settings → Models & Voice, or tap Listen on the message to retry.",
        );
      }
    } finally {
      if (speechEpoch.current === epoch) setOrbState('idle');
    }
  }, []);

  const stopSpeaking = useCallback(() => {
    speechEpoch.current++;
    abortRef.current?.abort();
    audioRef.current?.pause();
    stopDeviceSpeech();
    stopLocalSpeech();
    setOrbState('idle');
  }, []);

  const send = useSend({
    busy, activeChatId, chats, pendingConfirm,
    settingsRef, memoriesRef, abortRef, phoneConfirmRef, phoneChoiceRef,
    speak, stopSpeaking, pushBrowserLog,
    setChats, setActiveChatId, setAttachment, setInput, setBusy, setOrbState,
    setNotice, setMemories, setPendingConfirm, setPendingPhoneConfirm,
    setPendingPhoneChoice, setBrowserOpen, setBrowserTarget,
  });

  /* ---------- Voice input ---------- */

  const stopLevelMeter = () => {
    cancelAnimationFrame(levelRafRef.current);
    setMicLevel(0);
    audioCtxRef.current?.close().catch(() => {});
    audioCtxRef.current = null;
  };

  const startRecording = async () => {
    if (recording || busy) return;
    unlockSpeech(); // prime audio now, inside the tap, so the spoken reply isn't blocked later
    stopSpeaking();
    // Free device listening when it's the chosen lane (or cloud voice-in is
    // out of quota / not set up) — no recording upload, no key, no limit.
    if (shouldUseDeviceRecognition(settingsRef.current)) {
      // Wispr-style live partials: words land in the composer as you
      // talk, then the final transcript sends on tap/silence.
      let failure = '';
      const rec = startDeviceRecognition({
        onPartial: (partial) => setInput(partial),
        onError: (message) => { failure = message; },
      });
      if (rec) {
        recognitionRef.current = rec;
        setRecording(true);
        setOrbState('listening');
        setNotice('Listening with your device (free)… tap the mic again when done.');
        const transcript = await rec.result;
        recognitionRef.current = null;
        setRecording(false);
        setNotice('');
        if (transcript) {
          setInput('');
          send(transcript, true);
        } else {
          setInput('');
          setOrbState('idle');
          setNotice(failure || "I didn't catch that. Tap the mic and try again, a little closer.");
        }
        return;
      }
    }
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      setNotice(
        'Microphone access was blocked. Allow microphone permission for this site in your browser settings, then tap the mic again.',
      );
      return;
    }
    streamRef.current = stream;

    // Live level meter for the orb.
    try {
      const ctx = new AudioContext();
      audioCtxRef.current = ctx;
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      source.connect(analyser);
      const data = new Uint8Array(analyser.frequencyBinCount);
      const tick = () => {
        analyser.getByteTimeDomainData(data);
        let sum = 0;
        for (const v of data) sum += (v - 128) * (v - 128);
        setMicLevel(Math.min(1, Math.sqrt(sum / data.length) / 40));
        levelRafRef.current = requestAnimationFrame(tick);
      };
      tick();
    } catch {
      /* level meter is a nicety, not required */
    }

    const chunks: Blob[] = [];
    const recorder = new MediaRecorder(stream);
    recorderRef.current = recorder;
    recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    recorder.onstop = async () => {
      stopLevelMeter();
      streamRef.current?.getTracks().forEach((t) => t.stop());
      setRecording(false);
      const blob = new Blob(chunks, { type: recorder.mimeType || 'audio/webm' });
      if (blob.size < 800) {
        setOrbState('idle');
        setNotice("That was too short to hear. Tap the mic, say your piece, then tap again to send.");
        return;
      }
      setOrbState('thinking');
      setNotice('Turning your voice into text…');
      const transcript = await transcribeAudio(settingsRef.current, blob);
      setNotice('');
      if (transcript) {
        send(transcript, true);
      } else {
        setOrbState('idle');
        setNotice(
          "I couldn't transcribe that. Check your provider in Settings, or just type it instead.",
        );
      }
    };
    recorder.start();
    setRecording(true);
    setOrbState('listening');
  };

  const stopRecording = () => {
    if (recognitionRef.current) {
      recognitionRef.current.stop();
      return;
    }
    if (recorderRef.current?.state === 'recording') recorderRef.current.stop();
  };

  const listenRef = useRef(startRecording);
  listenRef.current = startRecording;
  useEffect(() => {
    if (!panel || !isNativeApp() || query.get('listen') !== '1') return;
    let requested = true;
    const start = () => {
      if (requested && !document.hidden) {
        requested = false;
        void listenRef.current();
      }
    };
    const listen = () => { requested = true; start(); };
    document.addEventListener('visibilitychange', start);
    const timer = window.setTimeout(start, 0);
    window.addEventListener('lydia-listen', listen);
    return () => { clearTimeout(timer); document.removeEventListener('visibilitychange', start); window.removeEventListener('lydia-listen', listen); };
  }, []);

  /* ---------- Live call (Gemini Live) ---------- */

  const geminiKey = settings.providers.find((p) => p.type === 'gemini' && p.apiKey.trim())?.apiKey ?? '';

  const startCall = () => {
    // Call engine: settings.callMode — 'local' is the free unlimited call
    // (device listening -> chat brain -> local/device voice), 'gemini' is
    // Gemini Live, 'auto' picks Gemini when a key exists, else local.
    const mode = settings.callMode ?? 'local';
    const useLocal = mode === 'local' || (mode === 'auto' && !geminiKey);
    if (!useLocal && !geminiKey) {
      setNotice(
        'Gemini Live calls need a free Gemini key (about 20 live sessions a day). Add one in Settings → Providers — or switch Call mode to Local call (free) in Models & Voice.',
      );
      setShowSettings(true);
      return;
    }
    stopSpeaking();
    if (recording) stopRecording();
    if (isNativeApp()) {
      void launchCall(useLocal ? 'local' : 'gemini').catch(e => setNotice(e.message));
      return;
    }
    setCallEngine(useLocal ? 'local' : 'gemini');
    setInCall(true);
  };

  const endCall = (turns: CallTurn[]) => {
    setInCall(false);
    setOrbState('idle');
    const messages: Message[] = turns
      .filter((t) => t.text.trim())
      .map((t) => ({
        id: uid(),
        role: t.role,
        content: t.text.trim(),
        ts: Date.now(),
        lane: t.role === 'assistant' ? (callEngine === 'local' ? 'Local call (free)' : 'Live call · gemini-live-1') : undefined,
      }));
    if (callTask) {
      if (messages.length) {
        const chat = { id: uid(), title: 'Call · ' + messages[0].content.slice(0, 44), messages, updatedAt: Date.now() };
        saveChats([chat, ...loadChats()]);
      }
      if (wakeWordWanted()) resumeWakeWord();
      void CapacitorApp.exitApp();
      return;
    }
    if (messages.length === 0) return;
    if (activeChatId && chats.some((c) => c.id === activeChatId)) {
      setChats((prev) =>
        prev.map((c) =>
          c.id === activeChatId
            ? { ...c, messages: [...c.messages, ...messages], updatedAt: Date.now() }
            : c,
        ),
      );
    } else {
      const chat: Chat = {
        id: uid(),
        title: `Call · ${messages[0].content.slice(0, 44)}`,
        messages,
        updatedAt: Date.now(),
      };
      setChats((prev) => [chat, ...prev]);
      setActiveChatId(chat.id);
    }
    setNotice('Call ended — transcript saved to this chat.');
    if (wakeWordWanted()) resumeWakeWord();

  };

  const deleteChat = (id: string) => {
    setChats((prev) => prev.filter((c) => c.id !== id));
    if (activeChatId === id) newChat();
  };

  const wipe = () => {
    wipeAll();
    setPendingConfirm(null);
    setAttachment(undefined);
    setInput('');
    setSettings(loadSettings());
    setChats([]);
    setMemories([]);
    setActiveChatId(null);
    setShowSettings(false);
  };

  const importBackup = (data: any): boolean => {
    if (!data || data.app !== 'lydia' || !data.settings) return false;
    setAttachment(undefined);
    setPendingConfirm(null);
    setSettings({ ...normalizeSettings(data.settings), onboarded: true });
    if (Array.isArray(data.memories)) setMemories(data.memories);
    return true;
  };

  const sortedChats = [...chats].sort((a, b) => b.updatedAt - a.updatedAt);
  const showGreeting = !activeChat || activeChat.messages.length === 0;

  if (callTask && !inCall) return null;
  return (
    <>
    {panel && <button className="panel-scrim" aria-label="Dismiss assistant" onClick={dismiss} />}
    <div className="chat-shell h-dvh flex flex-col max-w-3xl mx-auto w-full relative">
      {panel ? (
        <header className="flex items-center gap-3 px-4 py-3">
          <Orb state={orbState} level={micLevel} size={38} />
          <h1 className="flex-1 truncate font-semibold">{settings.character.name}</h1>
          <button aria-label="Settings" onClick={() => openSettings()}><SettingsIcon size={20} /></button>
          <button aria-label="Close assistant" onClick={dismiss}><XIcon size={20} /></button>
        </header>
      ) : (
      <header className="flex items-center gap-1 px-3 pb-1 pt-[max(0.6rem,env(safe-area-inset-top))]">
        <button
          className="w-11 h-11 grid place-items-center rounded-full text-neutral-200 hover:bg-white/10 active:bg-white/15 transition-colors"
          onClick={() => setShowChats(true)}
          aria-label="Your chats"
        >
          <MenuIcon size={20} />
        </button>
        <div className="flex-1 min-w-0">
          <h1 className="font-semibold text-[17px] tracking-tight leading-tight truncate pl-1">{settings.character.name}</h1>
          <p className="text-xs text-neutral-500 leading-tight pl-1">
            {orbState === 'listening'
              ? 'Listening… tap the mic again to send'
              : orbState === 'thinking'
                ? 'Thinking…'
                : orbState === 'speaking'
                  ? 'Speaking… tap the orb to stop'
                  : hasProvider
                    ? 'Your app, your rules'
                    : 'Add a provider to start chatting'}
          </p>
        </div>
        <button
          className="w-11 h-11 grid place-items-center rounded-full bg-white text-black hover:bg-neutral-200 active:bg-neutral-300 transition-colors shadow-[0_8px_24px_rgba(255,255,255,0.14)]"
          onClick={startCall}
          aria-label={`Live voice call with ${settings.character.name}`}
          title="Live voice call"
        >
          <PhoneIcon size={19} />
        </button>
        <button
          className="h-11 px-3.5 rounded-full text-sm font-semibold inline-flex items-center gap-1.5 text-neutral-200 hover:bg-white/10 active:bg-white/15 transition-colors"
          onClick={newChat}
        >
          <PlusIcon size={16} /> New
        </button>
        <button
          className="w-11 h-11 grid place-items-center rounded-full text-neutral-200 hover:bg-white/10 active:bg-white/15 transition-colors"
          onClick={() => setShowSettings(true)}
          aria-label="Settings"
        >
          <SettingsIcon size={20} />
        </button>
      </header>
      )}

      {/* Orb (full app; the panel header carries its own) */}
      {!panel && (
      <div className="flex justify-center pt-1 pb-0">
        <button
          onClick={() => orbState === 'speaking' && stopSpeaking()}
          aria-label={orbState === 'speaking' ? 'Stop speaking' : `${settings.character.name} orb`}
          className="orb-mono rounded-full"
        >
          <Orb state={orbState} level={micLevel} size={showGreeting ? 148 : 72} />
        </button>
      </div>
      )}
      {panel && orbState === 'speaking' && (
        <button className="self-center glass rounded-full py-2 px-4 text-sm" onClick={stopSpeaking}>Stop speaking</button>
      )}

      {/* Messages */}
      <div ref={scrollRef} className="conversation flex-1 overflow-y-auto px-5 pb-4">
        {showGreeting && panel ? (
          <p className="text-neutral-300 text-sm">{hasProvider ? 'How can I help?' : 'Try a phone command or choose a provider in Settings.'}</p>
        ) : showGreeting ? (
          <div className="welcome fade-up text-center pt-3 px-1">
            <div className="salutation">
              <h2>Hello,<br/>I’m {settings.character.name}.</h2>
              <p>{settings.character.greeting}</p>
            </div>
            {!hasProvider && (
              <div className="glass-card mt-6 mx-auto max-w-md rounded-[2rem] px-6 py-6 text-left fade-up">
                <p className="font-semibold text-[16px]">Set up a provider to start chatting</p>
                <p className="mt-1.5 text-neutral-300 text-sm leading-relaxed">
                  I need a brain to think with. Free options take about a minute — no
                  card, and your keys stay on this device.
                </p>
                <div className="mt-4 flex flex-col gap-2">
                  <button
                    className="rounded-2xl bg-white hover:bg-neutral-200 active:bg-neutral-300 text-black shadow-[inset_0_1px_0_rgba(255,255,255,0.9),0_10px_28px_rgba(255,255,255,0.12)] font-semibold px-5 py-3 transition-colors"
                    onClick={() => openSettings('providers')}
                  >
                    Add a free provider
                  </button>
                  {isNativeApp() && (
                    <button
                      className="glass-chip rounded-full text-neutral-100 font-semibold px-5 py-3"
                      onClick={() => openSettings('local')}
                    >
                      Download on-device model
                    </button>
                  )}
                  <button
                    className="glass-chip rounded-full text-neutral-100 font-semibold px-5 py-3"
                    onClick={() => openSettings('providers')}
                  >
                    Add a Gemini key
                  </button>
                </div>
              </div>
            )}
            {canInstall && (
              <div className="mt-4">
                <button
                  className="glass-chip rounded-full text-neutral-100 font-semibold px-5 py-3 inline-flex items-center gap-2"
                  onClick={install}
                >
                  <DownloadIcon size={18} /> Install app
                </button>
                <p className="mt-2 text-xs text-neutral-500">
                  Adds Lydia to your home screen like a real app.
                </p>
              </div>
            )}
            {hasProvider && (
              <div className="ideas mt-8 text-left">
                {([
                  [BulbIcon, 'Ideas', 'Brainstorm something new', 'Brainstorm ideas for '],
                  [LinesIcon, 'Explain', 'Make a complex topic simple', 'Explain in simple terms: '],
                  [EditIcon, 'Write', 'Draft an email or post', 'Write a draft of '],
                  [CompassIcon, 'Plan', 'Organize your day', 'Help me plan '],
                ] as const).map(([Icon, label, hint, prompt]) => (
                  <button key={label} className="glass" onClick={() => {
                    setInput(prompt);
                    document.querySelector<HTMLTextAreaElement>('.composer textarea')?.focus();
                  }}>
                    <span className="glass"><Icon size={21}/></span>
                    <strong>{label}</strong><small>{hint}</small>
                  </button>
                ))}
              </div>
            )}
            <div className="mt-6 flex flex-wrap justify-center gap-2">
              {[
                'What can you do?',
                'Remember that I like my coffee black',
                'Give me a quick idea for dinner',
                'Explain something complicated like I\'m 15',
              ].map((suggestion) => (
                <button
                  key={suggestion}
                  className="glass-chip rounded-full px-4 py-2.5 text-sm text-neutral-200"
                  onClick={() => send(suggestion)}
                >
                  {suggestion}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="space-y-6 pt-3">
            {activeChat!.messages.map((m) => (
              <MessageRow
                key={m.id}
                m={m}
                panel={panel}
                speaking={orbState === 'speaking'}
                onStopSpeaking={stopSpeaking}
                onSpeak={speak}
                onOpenSettings={openSettings}
              />
            ))}
          </div>
        )}
      </div>

      {browserOpen && (
        <BrowserPanel
          initialUrl={browserTarget.url}
          initialQuery={browserTarget.query}
          log={browserLog}
          onLog={pushBrowserLog}
          onClose={() => setBrowserOpen(false)}
          className="mx-3 mb-2"
        />
      )}
      {pendingConfirm && (
        <div className="glass-strong mx-4 mb-2 rounded-[1.75rem] text-neutral-100 text-sm px-5 py-3.5 fade-up flex items-center gap-3">
          <span className="flex-1">{pendingConfirm.prompt}</span>
          <button
            className="shrink-0 rounded-full bg-white hover:bg-neutral-200 text-black font-semibold px-4 py-2"
            onClick={() => send('yes')}
          >
            Yes
          </button>
          <button
            className="glass-chip shrink-0 rounded-full px-4 py-2 font-semibold text-neutral-100"
            onClick={() => send('no')}
          >
            No
          </button>
        </div>
      )}

      {pendingPhoneConfirm && (
        <div className="glass-strong mx-4 mb-2 rounded-[1.75rem] text-neutral-100 text-sm px-5 py-3.5 fade-up flex items-center gap-3">
          <span className="flex-1">{pendingPhoneConfirm}</span>
          <button
            className="shrink-0 rounded-full bg-white hover:bg-neutral-200 text-black font-semibold px-4 py-2"
            onClick={() => {
              const resolve = phoneConfirmRef.current;
              phoneConfirmRef.current = null;
              setPendingPhoneConfirm(null);
              resolve?.(true);
            }}
          >
            Yes, do it
          </button>
          <button
            className="glass-chip shrink-0 rounded-full px-4 py-2 font-semibold text-neutral-100"
            onClick={() => {
              const resolve = phoneConfirmRef.current;
              phoneConfirmRef.current = null;
              setPendingPhoneConfirm(null);
              resolve?.(false);
            }}
          >
            No
          </button>
        </div>
      )}
      {pendingPhoneChoice && (
        <div className="glass-strong mx-4 mb-2 rounded-[1.75rem] text-neutral-100 text-sm px-5 py-3.5 fade-up">
          <p className="mb-2.5">Which person did you mean?</p>
          <div className="flex flex-wrap gap-2">
            {pendingPhoneChoice.map((c) => (
              <button
                key={c.contactId + c.number}
                className="glass-chip shrink-0 rounded-full px-4 py-2 font-semibold text-neutral-100"
                onClick={() => {
                  const resolve = phoneChoiceRef.current;
                  phoneChoiceRef.current = null;
                  setPendingPhoneChoice(null);
                  resolve?.(c);
                }}
              >
                {c.name}{c.number ? ` · ${c.number}` : ''}{c.label ? ` (${c.label})` : ''}
              </button>
            ))}
            <button
              className="shrink-0 rounded-full bg-white hover:bg-neutral-200 text-black font-semibold px-4 py-2"
              onClick={() => {
                const resolve = phoneChoiceRef.current;
                phoneChoiceRef.current = null;
                setPendingPhoneChoice(null);
                resolve?.(null);
              }}
            >
              Cancel
            </button>
          </div>
        </div>
      )}
      {notice && (
        <div className="glass-strong mx-4 mb-2 rounded-full text-neutral-100 text-sm px-5 py-3 fade-up text-center">
          {notice}
        </div>
      )}

      {attachment && <div className="mx-4 mb-2 flex items-center gap-2 rounded-2xl bg-night-700 px-3 py-2 text-sm">
        <div className="min-w-0 flex-1">
          <p className="truncate">{attachment.name}</p>
          <p className="text-xs text-neutral-200">Send shares this with Gemini for one question.</p>
        </div>
        <button disabled={busy} className="p-2" aria-label="Remove attachment" onClick={() => setAttachment(undefined)}><XIcon size={18}/></button>
      </div>}
      {/* Composer */}
      <div className="px-3 pb-[max(0.8rem,env(safe-area-inset-bottom))] pt-1">
        <div className="composer glass-strong flex items-end gap-1.5 rounded-[2rem] p-2">
          <AttachmentPicker screen={panel && isNativeApp()} disabled={busy || recording || !!pendingConfirm}
            notice={setNotice} attach={setAttachment} />
          <button
            disabled={busy || !!attachment}
            className={
              'disabled:opacity-40 w-11 h-11 shrink-0 grid place-items-center rounded-full transition-colors ' +
              (recording ? 'bg-red-500 text-white animate-pulse' : 'text-neutral-200 hover:bg-white/10 active:bg-white/15')
            }
            onClick={() => (recording ? stopRecording() : startRecording())}
            aria-label={recording ? 'Stop and send voice message' : 'Talk to Lydia'}
          >
            <MicIcon size={21} />
          </button>
          <textarea
            aria-label="Message"
            className="flex-1 min-w-0 bg-transparent outline-none resize-none max-h-32 py-2.5 px-2 text-[16px] text-neutral-50 placeholder:text-neutral-500"
            rows={1}
            value={input}
            placeholder={attachment ? 'Ask about this…' : recording ? 'Listening…' : hasProvider || panel ? `Ask ${settings.character.name} anything…` : 'Message or command…'}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && !recording) {
                e.preventDefault();
                send(input, false, attachment);
              }
            }}
          />
          {busy ? (
            <button
              className="w-11 h-11 shrink-0 grid place-items-center rounded-full bg-white text-black hover:bg-neutral-200 active:bg-neutral-300 transition-colors"
              onClick={stopSpeaking}
              aria-label="Stop generating"
            >
              <StopIcon size={18} />
            </button>
          ) : (
            <button
              className="w-11 h-11 shrink-0 grid place-items-center rounded-full bg-white hover:bg-neutral-200 active:bg-neutral-300 disabled:bg-white/15 disabled:text-neutral-500 text-black transition-colors"
              disabled={recording || !input.trim()}
              onClick={() => send(input, false, attachment)}
              aria-label="Send message"
            >
              <SendIcon size={20} />
            </button>
          )}
        </div>
      </div>

      {/* Chat list drawer */}
      {showChats && (
        <div className="fixed inset-0 z-40 bg-black/70 backdrop-blur-sm" onClick={() => setShowChats(false)}>
          <aside
            className="drawer drawer-in glass-strong h-full w-[84%] max-w-xs rounded-r-[2rem] border-y-0 border-l-0 p-5 overflow-y-auto"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2"><Orb state="idle" size={56}/><div><h2 className="text-2xl font-semibold tracking-tight">{settings.character.name}</h2><p className="text-sm text-neutral-400">AI assistant · your chats</p></div></div>
              <button className="w-9 h-9 grid place-items-center rounded-full text-neutral-300 hover:bg-white/10 transition-colors" onClick={() => setShowChats(false)} aria-label="Close">
                <XIcon size={19} />
              </button>
            </div>
            <button
              className="mt-5 w-full rounded-full bg-white hover:bg-neutral-200 active:bg-neutral-300 text-black font-semibold py-3 inline-flex items-center justify-center gap-2 transition-colors"
              onClick={newChat}
            >
              <EditIcon size={18} /> New chat
            </button>
            <h3>Recent</h3><ul>
              {sortedChats.map((c) => (
                <li
                  key={c.id}
                  className={
                    'flex items-center gap-2 rounded-[1.25rem] px-3.5 py-3 border transition-colors ' +
                    (c.id === activeChatId
                      ? 'bg-white/10 border-white/15 shadow-[inset_0_1px_0_rgba(255,255,255,0.07)]'
                      : 'border-transparent hover:bg-white/5')
                  }
                >
                  <MessageIcon size={17}/>
                  <button
                    className="flex-1 text-left min-w-0"
                    onClick={() => {
                      setPendingConfirm(null);
                      setAttachment(undefined);
                      setInput('');
                      setActiveChatId(c.id);
                      setShowChats(false);
                    }}
                  >
                    <span className="block truncate text-[15px] font-medium">{c.title || 'Chat'}</span>
                    <span className="block text-xs text-neutral-500">
                      {new Date(c.updatedAt).toLocaleDateString(undefined, {
                        month: 'short',
                        day: 'numeric',
                      })}{' '}
                      · {c.messages.length} messages
                    </span>
                  </button>
                  <button
                    className="text-neutral-500 hover:text-red-300 p-2 rounded-full hover:bg-red-500/10 transition-colors"
                    aria-label="Delete chat"
                    onClick={() => {
                      if (confirm('Delete this chat?')) deleteChat(c.id);
                    }}
                  >
                    <TrashIcon size={17} />
                  </button>
                </li>
              ))}
              {sortedChats.length === 0 && (
                <li className="text-neutral-400 text-sm px-1 pt-2">
                  No chats yet — say hi and your first one will show up here.
                </li>
              )}
            </ul>
            <h3>Settings</h3>
            {([[DatabaseIcon,'Providers','providers'],[SlidersIcon,'Models & voice','roles'],[SmartphoneIcon,'Device control','device'],[UserIcon,'Character','character']] as const)
              .map(([Icon,label,tab]) => <button className="drawer-link" key={tab} onClick={() => { setShowChats(false); openSettings(tab); }}>
                <Icon size={19}/>{label}<ChevronRightIcon size={16}/>
              </button>)}
          </aside>
        </div>
      )}

      {inCall && callEngine === 'local' && (
        <LocalCall
          remember={facts => setMemories(prev => [...facts.map(text => ({id:uid(), text, ts:Date.now()})), ...prev])}
          settings={settings}
          systemInstruction={`${buildSystemPrompt(settings, memories)}\n\nYou are on a voice call. Talk like a real conversation: short, natural replies (1-3 sentences), no markdown, no lists read aloud. If the user asks you to remember something, say you will — it gets saved from the transcript.`}
          onClose={endCall}
        />
      )}
      {inCall && callEngine === 'gemini' && (
        <LiveCall
          onPhoneTask={isNativeApp() ? async (request, signal) => {
            if (document.hidden || !window.confirm('Let Lydia handle this phone request?\n' + request)) return 'Cancelled.';
            const answer = await runAgent({
              settings, system: buildSystemPrompt(settings, memories),
              turns: [{role:'user',content:request}], signal,
              preferCloud: settings.smartRouting && prefersCloud(classifyIntent(request, true).intent),
              show: () => {},
            });
            return answer.text;
          } : undefined}
          apiKey={geminiKey}
          voiceName={settings.voiceName}
          characterName={settings.character.name}
          systemInstruction={`${buildSystemPrompt(settings, memories, true)}\n\nYou are on a live voice call. Talk like a real conversation: short, natural replies, no markdown, no lists read aloud. If the user asks you to remember something, say you will — it gets saved from the transcript.`}
          onClose={endCall}
        />
      )}

      {showSettings && (
        <SettingsScreen
          settings={settings}
          onChange={setSettings}
          memories={memories}
          onMemories={setMemories}
          onClose={() => setShowSettings(false)}
          onWipe={wipe}
          onImport={importBackup}
          initialTab={settingsTab}
          onOpenCarMode={() => { setShowSettings(false); setCarModeOpen(true); }}
        />
      )}

      {carModeOpen && <CarMode onExit={() => setCarModeOpen(false)} characterName={settings.character.name} />}
    </div>
    </>
  );
}