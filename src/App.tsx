import { AttachmentPicker } from './AttachmentPicker';
import type { Attachment } from './attachments';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { App as CapacitorApp } from '@capacitor/app';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import Orb from './Orb';
import LiveCall, { CallTurn } from './LiveCall';
import LocalCall from './LocalCall';
import { SettingsScreen, SettingsTab } from './Settings';
import {
  askGeminiAbout,
  hasGeminiKey,
  chatWithFallback,
  generateImage,
  hasUsableChatProvider,
  onVoiceNotice,
  shouldUseDeviceRecognition,
  synthesizeSpeech,
  transcribeAudio,
} from './api';
import { classifyIntent, prefersCloud } from './router';
import {
  DeviceCommand,
  executeDeviceCommand,
  getPendingSharedText,
  hasDeviceControl,
  onSharedText,
  parseDeviceCommand,
  deviceToolPrompt,
  extractToolCalls,
  stripToolMarkers,
  matchLearnedSkill,
  learnSkill,
  recordSkillUse,
} from './deviceControl';
import { BrowserPanel } from './BrowserPanel';
import { browseToolPrompt, extractBrowseCalls, stripBrowseMarkers, nativeBrowseExecutor, getDomSnapshot, formatSnapshotForModel, makeLog, AgentLogEntry, describeBrowseAction, waitForBrowserSettled } from './browserAgent';
import { getPendingAssist, onAssistLaunch, resumeWakeWord, wakeWordWanted, startWakeWord } from './assistant';
import { tryRunRoutinePhrase, onRoutineTriggered, handleRoutineTrigger } from './automation';
import CarMode from './CarMode';
import { speakDevice, startDeviceRecognition, stopDeviceSpeech, unlockSpeech, DeviceRecognition } from './deviceVoice';
import { useInstallPrompt } from './pwa';
import { ensureLocalReady, isNativeApp } from './localModel';
import { hasLocalVoices, refreshLocalVoiceState, speakLocalDetailed, stopLocalSpeech } from './localTts';
import {
  loadChats,
  loadMemories,
  loadSettings,
  normalizeSettings,
  saveChats,
  saveMemories,
  saveSettings,
  wipeAll,
} from './storage';
import { Chat, DEVICE_TTS_ID, LOCAL_TTS_ZIPVOICE_ID, Memory, Message, OrbState, Settings, uid } from './types';
import { ArrowUpRightIcon, BrainIcon, DownloadIcon, MenuIcon, MicIcon, PhoneIcon, PlusIcon, SendIcon, SettingsIcon, StopIcon, TrashIcon, VolumeIcon, XIcon } from './icons';

const MEMORY_MARKER = /\[\[REMEMBER:\s*([^\]]+)\]\]/g;

function buildSystemPrompt(settings: Settings, memories: Memory[]): string {
  const memoryBlock =
    memories.length > 0
      ? `\n\nThings you remember about the user (use naturally, don't recite):\n${memories
          .map((m) => `- ${m.text}`)
          .join('\n')}`
      : '';
  return `${settings.character.personality}

${deviceToolPrompt()}\n\n${browseToolPrompt()}

Memory: when the user asks you to remember something, or shares an important lasting fact about themselves, end your reply with a line like [[REMEMBER: the fact, in third person]]. Only save lasting facts, not small talk. Never mention this marker system.${memoryBlock}`;
}

function extractMemories(text: string): { clean: string; saved: string[] } {
  const saved: string[] = [];
  const clean = text
    .replace(MEMORY_MARKER, (_m, fact) => {
      const f = String(fact).trim();
      if (f) saved.push(f);
      return '';
    })
    .trim();
  return { clean, saved };
}

const panel = new URLSearchParams(location.search).get('panel') === '1';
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
  const [inCall, setInCall] = useState(false);
  const [pendingConfirm, setPendingConfirm] = useState<{ command: DeviceCommand; prompt: string } | null>(null);
  const [callEngine, setCallEngine] = useState<'gemini' | 'local'>('local');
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

  // Default-assistant / wake-word launch: open straight into local call.
  useEffect(() => {
    if (panel) return;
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
  useEffect(() => saveChats(chats), [chats]);
  useEffect(() => saveMemories(memories), [memories]);

  const activeChat = useMemo(
    () => chats.find((c) => c.id === activeChatId) ?? null,
    [chats, activeChatId],
  );

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: 'smooth' });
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

  const speak = useCallback(async (text: string) => {
    const clean = text.replace(/[*_#>`~]/g, '').trim();
    if (!clean) return;
    setOrbState('speaking');
    try {
      const result = await synthesizeSpeech(settingsRef.current, clean);
      if (result?.kind === 'local') {
        // Kokoro/Piper/Supertonic on the phone — free, unlimited, sentence-streamed.
        const local = await speakLocalDetailed(result.engine, clean, {
          voice: result.voice,
          speed: settingsRef.current.localVoiceSpeed,
        });
        if (local.ok) return;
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
          audio.onended = () => done(true);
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
      setOrbState('idle');
    }
  }, []);

  const stopSpeaking = useCallback(() => {
    audioRef.current?.pause();
    stopDeviceSpeech();
    stopLocalSpeech();
    setOrbState('idle');
  }, []);

  const send = useCallback(
    async (rawText: string, viaVoice = false, file?: Attachment) => {
      const text = rawText.trim();
      if (!text || busy) return;

      // Jarvis device commands run locally, instantly, no model/quota —
      // and work even with no chat provider set up.
      const appendExchange = (assistantText: string, lane = 'Device control') => {
        const userMsg: Message = { id: uid(), role: 'user', content: text, ts: Date.now(), lane: file ? lane : undefined };
        const assistantMsg: Message = {
          id: uid(), role: 'assistant', content: assistantText, ts: Date.now(), lane,
        };
        if (activeChatId && chats.some((c) => c.id === activeChatId)) {
          setChats((prev) =>
            prev.map((c) =>
              c.id === activeChatId
                ? { ...c, messages: [...c.messages, userMsg, assistantMsg], updatedAt: Date.now() }
                : c,
            ),
          );
        } else {
          const chat: Chat = {
            id: uid(), title: text.slice(0, 48),
            messages: [userMsg, assistantMsg], updatedAt: Date.now(),
          };
          setChats((prev) => [chat, ...prev]);
          setActiveChatId(chat.id);
        }
      };
      const runDeviceCommand = async (command: DeviceCommand) => {
        if (command.kind === 'search' || command.kind === 'openBrowser') {
          setBrowserTarget(command.kind === 'search' ? { query: command.query } : {});
          setBrowserOpen(true);
          setInput('');
          appendExchange(command.kind === 'search'
            ? `Searching for "${command.query}" in my browser — watch me, tap the page to take over.`
            : 'Opening my browser — tap the page anytime to take over.', 'Browser');
          return;
        }
        stopSpeaking();
        setInput('');
        let reply: string;
        try {
          reply = await executeDeviceCommand(command);
        } catch (e: any) {
          reply = e?.message ?? 'That device command failed.';
        }
        appendExchange(reply);
        const s = settingsRef.current;
        if (s.replyStyle === 'always' || (viaVoice && s.replyStyle !== 'never')) {
          await speak(reply);
        }
      };
      if (file) {
        if (pendingConfirm) {
          setNotice('Confirm or cancel the phone action first.');
          return;
        }
        const settings = settingsRef.current;
        if (!hasGeminiKey(settings)) {
          setNotice('Add a Gemini key in Settings → Providers. Nothing was uploaded.');
          return;
        }
        const controller = new AbortController();
        abortRef.current = controller;
        stopSpeaking();
        setBusy(true);
        setOrbState('thinking');
        let answer = '';
        try {
          const result = await askGeminiAbout(settings, file, text, chunk => {
            answer += chunk;
            setNotice(answer.slice(-180));
          }, controller.signal);
          if (!controller.signal.aborted) {
            appendExchange(result, 'Gemini · attachment');
            setNotice('');
            setInput(current => current === rawText ? '' : current);
            setAttachment(current => current === file ? undefined : current);
          }
        } catch (error: any) {
          setNotice(controller.signal.aborted ? 'Stopped.' : error.message || 'Could not read attachment.');
        } finally {
          abortRef.current = null;
          setBusy(false);
          setOrbState('idle');
        }
        return;
      }
      // A pending call/text confirmation: yes runs it, no cancels, anything
      // else replaces it and falls through as a fresh message.
      if (pendingConfirm) {
        if (/^(yes|yeah|yep|do it|confirm|ok|okay|sure)[.!]?$/i.test(text)) {
          const { command } = pendingConfirm;
          setPendingConfirm(null);
          await runDeviceCommand(command);
          return;
        }
        if (/^(no|nope|cancel|never ?mind|stop)[.!]?$/i.test(text)) {
          setPendingConfirm(null);
          setInput('');
          appendExchange('Cancelled — nothing sent.');
          return;
        }
        setPendingConfirm(null);
      }
      // Routines: exact trigger phrase runs its commands instantly.
      if (hasDeviceControl()) {
        const routineLines = await tryRunRoutinePhrase(text, async prompt => window.confirm(prompt))
          .catch((error: Error) => [error.message || 'Routine failed.']);
        if (routineLines) {
          stopSpeaking(); setInput('');
          appendExchange(routineLines.join(' '), 'Routine');
          const s2 = settingsRef.current;
          if (s2.replyStyle === 'always' || (viaVoice && s2.replyStyle !== 'never')) await speak(routineLines.join(' '));
          return;
        }
      }
      // Learned skill: a phrasing the model solved with tools before
      // now runs instantly, no model call.
      const learned = hasDeviceControl() ? matchLearnedSkill(text) : null;
      if (learned) {
        recordSkillUse(learned.id);
        stopSpeaking();
        setInput('');
        const results: string[] = [];
        for (const cmd of learned.commands) {
          try { results.push(await executeDeviceCommand(cmd)); }
          catch (e: any) { results.push(e?.message ?? 'That device command failed.'); }
        }
        appendExchange(results.join(' '), 'Learned skill');
        const s = settingsRef.current;
        if (s.replyStyle === 'always' || (viaVoice && s.replyStyle !== 'never')) {
          await speak(results.join(' '));
        }
        return;
      }
      const deviceCmd = hasDeviceControl() ? parseDeviceCommand(text) : null;
      if (deviceCmd) {
        if (deviceCmd.needsConfirm) {
          setPendingConfirm({ command: deviceCmd.command, prompt: deviceCmd.confirmPrompt ?? 'Do it?' });
          setInput('');
          appendExchange(deviceCmd.confirmPrompt ?? 'Do it?');
          const s = settingsRef.current;
          if (s.replyStyle === 'always' || (viaVoice && s.replyStyle !== 'never')) {
            await speak(deviceCmd.confirmPrompt ?? 'Do it?');
          }
          return;
        }
        await runDeviceCommand(deviceCmd.command);
        return;
      }

      const isImageAsk =
        settingsRef.current.smartRouting !== false &&
        classifyIntent(text, viaVoice).intent === 'image';
      if (!isImageAsk && !hasUsableChatProvider(settingsRef.current)) {
        setOrbState('idle');
        setNotice('Choose a chat provider in Settings → Providers.');
        return;
      }
      stopSpeaking();
      setBusy(true);
      setOrbState('thinking');
      setInput('');

      // Client-side "remember…" capture so it works even if the model forgets the marker.
      const rememberMatch = text.match(/^remember(?: that)?\s+(.+)$/i);

      const userMsg: Message = { id: uid(), role: 'user', content: text, ts: Date.now() };
      const assistantMsg: Message = { id: uid(), role: 'assistant', content: '', ts: Date.now() };

      let chatId = activeChatId;
      let history: Message[];
      if (chatId && chats.some((c) => c.id === chatId)) {
        history = [...(chats.find((c) => c.id === chatId)?.messages ?? []), userMsg];
        setChats((prev) =>
          prev.map((c) =>
            c.id === chatId
              ? { ...c, messages: [...c.messages, userMsg, assistantMsg], updatedAt: Date.now() }
              : c,
          ),
        );
      } else {
        chatId = uid();
        history = [userMsg];
        const chat: Chat = {
          id: chatId,
          title: text.slice(0, 48),
          messages: [userMsg, assistantMsg],
          updatedAt: Date.now(),
        };
        setChats((prev) => [chat, ...prev]);
        setActiveChatId(chatId);
      }

      const patchAssistant = (patch: Partial<Message>) =>
        setChats((prev) =>
          prev.map((c) =>
            c.id === chatId
              ? {
                  ...c,
                  messages: c.messages.map((m) =>
                    m.id === assistantMsg.id ? { ...m, ...patch } : m,
                  ),
                }
              : c,
          ),
        );

      const controller = new AbortController();
      abortRef.current = controller;
      let streamed = '';
      // Smart routing: judge the task, pick the right brain for it.
      const s = settingsRef.current;
      const smart = s.smartRouting !== false;
      const route = classifyIntent(text, viaVoice);
      const localWouldAnswer = s.localFirst && isNativeApp();
      const shouldSpeak =
        s.replyStyle === 'always' || (viaVoice && s.replyStyle !== 'never');
      try {
        if (smart && route.intent === 'image') {
          let spokenLine = 'I made that image for you — it is in the chat.';
          try {
            const img = await generateImage(s, text, controller.signal);
            patchAssistant({
              content: img.caption || "Here's what I made:",
              image: img.image,
              lane: img.laneLabel,
              routed: `Routed: image → ${img.laneLabel.split(' · ')[0]}`,
            });
          } catch (e: any) {
            if (controller.signal.aborted) throw e;
            if (e?.code === 'NO_GEMINI_KEY') {
              spokenLine =
                'I can make pictures, but I need a free Gemini key first. There is a button in the chat to add one.';
              patchAssistant({
                content:
                  "I can make pictures, but image generation runs on Gemini and there's no Gemini key saved yet. Add a free one and ask again — it takes about a minute.",
                routed: 'Routed: image → needs a Gemini key',
                needsGeminiKey: true,
              });
            } else {
              spokenLine = "I couldn't make that image. The details are in the chat.";
              patchAssistant({
                content: `I couldn't make that image. ${e?.message ?? ''}`.trim(),
                routed: 'Routed: image → Gemini',
              });
            }
          }
          setBusy(false);
          if (shouldSpeak) {
            await speak(spokenLine);
          } else {
            setOrbState('idle');
          }
          return;
        }
        const preferCloud = smart && prefersCloud(route.intent) && localWouldAnswer;
        // Agent loop: the model can call phone tools, see the results,
        // and call more tools (up to 4 steps) before its final answer.
        // It figures requests out itself (e.g. list_apps -> pick one ->
        // open_app) instead of relying on hardcoded phrasings.
        const loopHistory = history.filter(m => m.lane !== 'Gemini · attachment').map((m) => ({ role: m.role, content: m.content }));
        let result: Awaited<ReturnType<typeof chatWithFallback>> | null = null;
        let clean = '';
        let saved: string[] = [];
        const allToolResults: string[] = [];
        for (let step = 0; step < 8; step++) {
          streamed = '';
          result = await chatWithFallback(
            s,
            buildSystemPrompt(s, memoriesRef.current),
            loopHistory,
            (piece) => {
              streamed += piece;
              patchAssistant({ content: stripBrowseMarkers(stripToolMarkers(extractMemories(streamed).clean)) });
            },
            (label) => setNotice(`First choice hit a limit — switched to ${label}.`),
            controller.signal,
            { preferCloud },
          );
          const mem = extractMemories(result.text);
          saved = [...saved, ...mem.saved];
          const toolRes = hasDeviceControl() ? extractToolCalls(mem.clean) : { clean: mem.clean, calls: [] };
          clean = toolRes.clean;
          const browse = extractBrowseCalls(clean);
          clean = browse.clean;
          if (toolRes.calls.length === 0 && browse.calls.length === 0) break;
          const confirmCall = toolRes.calls.find((c) => c.needsConfirm);
          const runCalls = toolRes.calls.filter((c) => !c.needsConfirm);
          const results: string[] = [];
          for (const c of runCalls) {
            try { results.push(await executeDeviceCommand(c.command)); }
            catch (e: any) { results.push(e?.message ?? 'That device command failed.'); }
          }
          for (const action of browse.calls) {
            setBrowserOpen(true);
            pushBrowserLog(makeLog('action', describeBrowseAction(action)));
            try {
              await nativeBrowseExecutor.execute(action);
              await waitForBrowserSettled().catch(() => {});
              const snap = await getDomSnapshot().catch(() => null);
              results.push(snap ? `Browser snapshot:\n${formatSnapshotForModel(snap)}` : 'Browser action done; page not readable yet.');
            } catch (e: any) { results.push(e?.message ?? 'Browser action failed.'); }
          }
          allToolResults.push(...results);
          if (confirmCall) {
            setPendingConfirm({
              command: confirmCall.command,
              prompt: confirmCall.confirmPrompt ?? 'Do it?',
            });
            allToolResults.push(confirmCall.confirmPrompt ?? 'Do it?');
            clean = [clean, ...allToolResults].filter(Boolean).join('\n\n');
            break;
          }
          // Only learn single-step, deterministic skills — a multi-step
          // solve (list apps, pick random) must re-run the loop next time.
          if (step === 0 && runCalls.length > 0 && !runCalls.some((c) => c.command.kind === 'listApps')) {
            learnSkill(text, runCalls.map((c) => c.command));
          }
          if (step === 7) {
            clean = [clean, ...allToolResults].filter(Boolean).join('\n\n');
            break;
          }
          // Feed results back; model continues or answers finally.
          loopHistory.push({ role: 'assistant', content: clean || '(used phone tools)' });
          loopHistory.push({
            role: 'user',
            content: `Tool results:\n${results.join('\n')}\n\nContinue the original request. Call another tool if needed, otherwise give your final answer in one or two short sentences without tool markers. Do not repeat tool results verbatim unless the user asked for them.`,
          });
          patchAssistant({ content: [clean, ...results].filter(Boolean).join('\n\n') });
        }
        if (!result) throw new Error('No reply.');
        if (allToolResults.length > 0 && !clean.includes(allToolResults[0])) {
          // Final answer already summarizes; keep action confirmations visible
          // only when the model gave no real answer.
          if (!clean) clean = allToolResults.join('\n\n');
        }
        const toSave = [...saved];
        if (rememberMatch && toSave.length === 0) {
          toSave.push(`User asked to remember: ${rememberMatch[1].trim()}`);
        }
        if (toSave.length > 0) {
          setMemories((prev) => [
            ...toSave.map((t) => ({ id: uid(), text: t, ts: Date.now() })),
            ...prev,
          ]);
        }
        patchAssistant({
          content: clean || result.text,
          lane: result.laneLabel,
          // Only label it when routing actually changed which brain answered.
          routed: !smart
            ? undefined
            : preferCloud
              ? result.answeredBy === 'cloud'
                ? `Routed: ${route.intent === 'coding' ? 'coding' : 'hard question'} → ${result.laneLabel.split(' · ')[0]}`
                : `Routed: ${route.intent === 'coding' ? 'coding' : 'hard question'} → on-device (cloud unavailable)`
              : result.usedFallback && localWouldAnswer && result.answeredBy === 'cloud'
                ? `Routed: chat → ${result.laneLabel.split(' · ')[0]} (on-device unavailable)`
                : undefined,
          savedMemories: toSave.length ? toSave : undefined,
        });
        setBusy(false);
        // Voice in = voice out, guaranteed (device voice fallback in speak()).
        // Only an explicit "Never speak" reply style overrides it.
        if (shouldSpeak) {
          await speak(clean || stripToolMarkers(result.text));
        } else {
          setOrbState('idle');
        }
      } catch (e: any) {
        setBusy(false);
        setOrbState('idle');
        if (controller.signal.aborted) {
          patchAssistant({ content: streamed ? extractMemories(streamed).clean : 'Stopped.' });
        } else {
          patchAssistant({
            content:
              streamed ||
              `${e?.message ?? 'Something went wrong.'}\n\nYou can check your key and models in Settings (the gear icon).`,
          });
        }
      }
    },
    [activeChatId, busy, chats, pendingConfirm, speak, stopSpeaking],
  );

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
      let failure = '';
      const rec = startDeviceRecognition((message) => { failure = message; });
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
          send(transcript, true);
        } else {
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
      ) : <>
      <header className="flex items-center gap-2 px-3 pb-2 pt-[max(0.6rem,env(safe-area-inset-top))]">
        <button
          className="w-10 h-10 grid place-items-center rounded-full border border-blue-500/25 text-slate-200 hover:bg-blue-500/10 active:bg-blue-500/20 transition-colors"
          onClick={() => setShowChats(true)}
          aria-label="Your chats"
        >
          <MenuIcon size={20} />
        </button>
        <div className="flex-1 min-w-0">
          <h1 className="font-bold text-[17px] leading-tight truncate">{settings.character.name}</h1>
          <p className="text-xs text-slate-400 leading-tight">
            {orbState === 'listening'
              ? 'Listening… tap the mic again to send'
              : orbState === 'thinking'
                ? 'Thinking…'
                : orbState === 'speaking'
                  ? 'Speaking… tap the orb to stop'
                  : hasProvider
                    ? 'Ready'
                    : 'Setup'}
          </p>
        </div>
        <button
          className="w-10 h-10 grid place-items-center rounded-full border border-emerald-400/40 bg-emerald-500/10 text-emerald-300 hover:bg-emerald-500/20 active:bg-emerald-500/30 transition-colors"
          onClick={startCall}
          aria-label={`Live voice call with ${settings.character.name}`}
          title="Live voice call"
        >
          <PhoneIcon size={19} />
        </button>
        <button
          className="h-10 px-3.5 rounded-full border border-blue-500/25 text-sm font-semibold inline-flex items-center gap-1.5 hover:bg-blue-500/10 active:bg-blue-500/20 transition-colors"
          onClick={newChat}
          aria-label="New chat"
        >
          <PlusIcon size={21} />
        </button>
        <button
          className="w-10 h-10 grid place-items-center rounded-full border border-blue-500/25 text-slate-200 hover:bg-blue-500/10 active:bg-blue-500/20 transition-colors"
          onClick={() => setShowSettings(true)}
          aria-label="Settings"
        >
          <SettingsIcon size={20} />
        </button>
      </header>

      {/* Orb */}
      {(showGreeting || orbState !== 'idle') && <div className="flex justify-center pt-1 pb-1">
        <button
          onClick={() => orbState === 'speaking' && stopSpeaking()}
          aria-label={orbState === 'speaking' ? 'Stop speaking' : `${settings.character.name} orb`}
          className="rounded-full"
        >
          <Orb state={orbState} level={micLevel} size={showGreeting ? 112 : 48} />
        </button>
      </div>}
      </>}

      {/* Messages */}
      <div ref={scrollRef} className="conversation flex-1 overflow-y-auto px-4 pb-4">
        {showGreeting && panel ? (
          <p className="text-slate-300 text-sm">{hasProvider ? 'How can I help?' : 'Try a phone command or choose a provider in Settings.'}</p>
        ) : showGreeting ? (
          <div className="fade-up text-center pt-4 px-2">
            <p className="text-xl font-semibold leading-snug">{settings.character.greeting}</p>
            {!hasProvider && (
              <div className="mt-5 mx-auto max-w-md rounded-3xl border border-blue-500/25 bg-night-850/80 px-5 py-5 text-left fade-up">
                <p className="font-semibold text-[16px]">Set up a provider to start chatting</p>
                <p className="mt-1.5 text-slate-300 text-sm leading-relaxed">
                  Choose a free service or use your own API key. Keys stay on this device.
                </p>
                <div className="mt-4 flex flex-col gap-2">
                  <button
                    className="rounded-2xl bg-blue-600 hover:bg-blue-500 active:bg-blue-700 text-white font-semibold px-5 py-3 transition-colors"
                    onClick={() => openSettings('providers')}
                  >
                    Add a free provider
                  </button>
                  {isNativeApp() && (
                    <button
                      className="rounded-2xl border border-blue-400/40 text-sky-200 font-semibold px-5 py-3 hover:bg-blue-500/10 active:bg-blue-500/20 transition-colors"
                      onClick={() => openSettings('local')}
                    >
                      Download on-device model
                    </button>
                  )}
                </div>
              </div>
            )}
            {canInstall && (
              <div className="mt-4">
                <button
                  className="rounded-2xl border border-blue-400/40 text-sky-200 font-semibold px-5 py-3 inline-flex items-center gap-2 hover:bg-blue-500/10 transition-colors"
                  onClick={install}
                >
                  <DownloadIcon size={18} /> Install app
                </button>
                <p className="mt-2 text-xs text-slate-500">
                  Adds Lydia to your home screen like a real app.
                </p>
              </div>
            )}
            {hasProvider && <div className="mt-6 mx-auto grid max-w-sm gap-2">
              {[
                'What can you do?',
                'Give me a quick idea for dinner',
                'Help me plan tomorrow',
              ].map((suggestion) => (
                <button
                  key={suggestion}
                  className="rounded-2xl border border-white/10 bg-white/5 px-4 py-3 text-left text-sm text-slate-200 hover:bg-white/10"
                  onClick={() => send(suggestion)}
                >
                  <ArrowUpRightIcon size={17} className="float-right text-sky-300" />{suggestion}
                </button>
              ))}
            </div>}
          </div>
        ) : (
          <div className="space-y-4 pt-2">
            {activeChat!.messages.map((m) => (
              <div key={m.id} className={m.role === 'user' ? 'flex justify-end' : 'flex justify-start'}>
                <div
                  className={
                    'max-w-[88%] sm:max-w-[78%] rounded-3xl px-4 py-3 text-[15.5px] leading-relaxed fade-up ' +
                    (m.role === 'user'
                      ? 'bg-blue-600 text-white rounded-br-lg'
                      : 'bg-night-850 border border-blue-500/20 rounded-bl-lg')
                  }
                >
                  {m.role === 'assistant' && m.content === '' ? (
                    <span className="flex gap-1.5 py-1" aria-label="Thinking">
                      <span className="typing-dot w-2 h-2 rounded-full bg-sky-300 inline-block" />
                      <span className="typing-dot w-2 h-2 rounded-full bg-sky-300 inline-block" />
                      <span className="typing-dot w-2 h-2 rounded-full bg-sky-300 inline-block" />
                    </span>
                  ) : m.role === 'assistant' ? (
                    <div className="md">
                      <ReactMarkdown remarkPlugins={[remarkGfm]}>{m.content}</ReactMarkdown>
                    </div>
                  ) : (
                    <p className="whitespace-pre-wrap">{m.content}</p>
                  )}
                  {m.image && (
                    <img
                      src={m.image}
                      alt="Generated image"
                      className="mt-2 w-full max-w-sm rounded-2xl border border-blue-500/25"
                    />
                  )}
                  {m.needsGeminiKey && (
                    <button
                      className="mt-2.5 rounded-xl bg-blue-600 hover:bg-blue-500 active:bg-blue-700 text-white text-sm font-semibold px-4 py-2 transition-colors"
                      onClick={() => openSettings('providers')}
                    >
                      Add a free Gemini key
                    </button>
                  )}
                  {m.savedMemories && m.savedMemories.length > 0 && (
                    <p className="mt-2 text-xs text-sky-200 bg-blue-500/15 rounded-lg px-2.5 py-1.5 flex items-center gap-1.5">
                      <BrainIcon size={14} className="shrink-0" /> Remembered: {m.savedMemories.join(' · ')}
                    </p>
                  )}
                  {m.role === 'assistant' && m.content && (
                    <div className="mt-2 flex items-center gap-3">
                      <button
                        className="text-xs text-sky-300 font-medium inline-flex items-center gap-1.5 rounded-full border border-sky-400/25 px-2.5 py-1 hover:bg-sky-500/10 active:bg-sky-500/20 transition-colors"
                        onClick={() => (orbState === 'speaking' ? stopSpeaking() : speak(m.content))}
                        aria-label={orbState === 'speaking' ? 'Stop speaking' : 'Listen to this message'}
                      >
                        {orbState === 'speaking' ? <StopIcon size={13} /> : <VolumeIcon size={14} />}
                        {orbState === 'speaking' ? 'Stop' : 'Listen'}
                      </button>
                      {!panel && m.lane && <span className="text-[11px] text-slate-500">{m.lane}</span>}
                    </div>
                  )}
                  {m.routed && (
                    <p className="mt-1.5 text-[11px] text-sky-300/80">{m.routed}</p>
                  )}
                </div>
              </div>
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
        <div className="mx-4 mb-2 rounded-2xl bg-amber-500/15 border border-amber-400/40 text-amber-100 text-sm px-4 py-3 fade-up flex items-center gap-3">
          <span className="flex-1">{pendingConfirm.prompt}</span>
          <button
            className="shrink-0 rounded-full bg-blue-600 hover:bg-blue-500 text-white font-semibold px-4 py-2"
            onClick={() => send('yes')}
          >
            Yes
          </button>
          <button
            className="shrink-0 rounded-full border border-amber-300/50 px-4 py-2 font-semibold"
            onClick={() => send('no')}
          >
            No
          </button>
        </div>
      )}

      {notice && (
        <div className="mx-4 mb-2 rounded-2xl bg-blue-500/15 border border-blue-400/30 text-sky-100 text-sm px-4 py-2.5 fade-up">
          {notice}
        </div>
      )}

      {attachment && <div className="mx-4 mb-2 flex items-center gap-2 rounded-2xl bg-night-700 px-3 py-2 text-sm">
        <div className="min-w-0 flex-1">
          <p className="truncate">{attachment.name}</p>
          <p className="text-xs text-sky-200">Send shares this with Gemini for one question.</p>
        </div>
        <button disabled={busy} className="p-2" aria-label="Remove attachment" onClick={() => setAttachment(undefined)}><XIcon size={18}/></button>
      </div>}
      {/* Composer */}
      <div className="px-2 pb-[max(0.8rem,env(safe-area-inset-bottom))] pt-1">
        <div className="flex items-end gap-1 rounded-3xl bg-night-850 border border-blue-500/25 p-2">
          <AttachmentPicker screen={panel && isNativeApp()} disabled={busy || recording || !!pendingConfirm}
            notice={setNotice} attach={setAttachment} />
          <button
            disabled={busy || !!attachment}
            className={
              'disabled:opacity-40 w-11 h-11 shrink-0 grid place-items-center rounded-full transition-colors ' +
              (recording ? 'bg-red-500 text-white animate-pulse' : 'border border-blue-500/30 text-slate-200 hover:bg-blue-500/10 active:bg-blue-500/20')
            }
            onClick={() => (recording ? stopRecording() : startRecording())}
            aria-label={recording ? 'Stop and send voice message' : 'Talk to Lydia'}
          >
            <MicIcon size={21} />
          </button>
          <textarea
            aria-label="Message"
            className="min-w-0 flex-1 bg-transparent outline-none resize-none max-h-32 py-2.5 px-1 text-[16px] placeholder:text-slate-500"
            rows={1}
            value={input}
            placeholder={attachment ? 'Ask about this…' : recording ? 'Listening…' : hasProvider || panel ? `Message ${settings.character.name}…` : 'Message or command…'}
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
              className="w-11 h-11 shrink-0 grid place-items-center rounded-full bg-red-500/85 hover:bg-red-500 text-white transition-colors"
              onClick={() => abortRef.current?.abort()}
              aria-label="Stop generating"
            >
              <StopIcon size={18} />
            </button>
          ) : (
            <button
              className="w-11 h-11 shrink-0 grid place-items-center rounded-full bg-blue-600 hover:bg-blue-500 active:bg-blue-700 disabled:opacity-40 text-white transition-colors"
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
        <div className="fixed inset-0 z-40 bg-black/60" onClick={() => setShowChats(false)}>
          <aside
            className="fade-up h-full w-[84%] max-w-xs bg-night-900 border-r border-blue-500/25 p-4 overflow-y-auto"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h2 className="font-bold text-lg">Your chats</h2>
              <button className="w-9 h-9 grid place-items-center rounded-full text-slate-300 hover:bg-blue-500/10 transition-colors" onClick={() => setShowChats(false)} aria-label="Close">
                <XIcon size={19} />
              </button>
            </div>
            <button
              className="mt-4 w-full rounded-2xl bg-blue-600 hover:bg-blue-500 text-white font-semibold py-3 inline-flex items-center justify-center gap-2 transition-colors"
              onClick={newChat}
            >
              <PlusIcon size={18} /> New chat
            </button>
            <ul className="mt-4 space-y-1.5">
              {sortedChats.map((c) => (
                <li
                  key={c.id}
                  className={
                    'flex items-center gap-2 rounded-2xl px-3 py-2.5 border ' +
                    (c.id === activeChatId
                      ? 'bg-blue-600/20 border-blue-400/40'
                      : 'border-transparent hover:bg-night-800')
                  }
                >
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
                    <span className="block text-xs text-slate-500">
                      {new Date(c.updatedAt).toLocaleDateString(undefined, {
                        month: 'short',
                        day: 'numeric',
                      })}{' '}
                      · {c.messages.length} messages
                    </span>
                  </button>
                  <button
                    className="text-red-300/80 hover:text-red-200 p-2 rounded-full hover:bg-red-500/10 transition-colors"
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
                <li className="text-slate-400 text-sm px-1 pt-2">
                  No chats yet — say hi and your first one will show up here.
                </li>
              )}
            </ul>
          </aside>
        </div>
      )}

      {inCall && callEngine === 'local' && (
        <LocalCall
          settings={settings}
          systemInstruction={`${buildSystemPrompt(settings, memories)}\n\nYou are on a voice call. Talk like a real conversation: short, natural replies (1-3 sentences), no markdown, no lists read aloud. If the user asks you to remember something, say you will — it gets saved from the transcript.`}
          onClose={endCall}
        />
      )}
      {inCall && callEngine === 'gemini' && (
        <LiveCall
          apiKey={geminiKey}
          voiceName={settings.voiceName}
          characterName={settings.character.name}
          systemInstruction={`${buildSystemPrompt(settings, memories)}\n\nYou are on a live voice call. Talk like a real conversation: short, natural replies, no markdown, no lists read aloud. If the user asks you to remember something, say you will — it gets saved from the transcript.`}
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
