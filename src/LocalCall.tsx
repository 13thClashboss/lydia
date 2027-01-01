import { useEffect, useRef, useState } from 'react';
import Orb from './Orb';
import { OrbState, Settings } from './types';
import { CallTurn } from './LiveCall';
import { chatWithFallback, synthesizeSpeech } from './api';
import { classifyIntent, prefersCloud } from './router';
import { executeDeviceCommand, extractToolCalls, hasDeviceControl, learnSkill, matchLearnedSkill, parseDeviceCommand, recordSkillUse, stripToolMarkers } from './deviceControl';
import {
  hasDeviceRecognition,
  speakDevice,
  startDeviceRecognition,
  stopDeviceSpeech,
  DeviceRecognition,
} from './deviceVoice';
import { speakLocal, stopLocalSpeech } from './localTts';
import { isNativeApp, localDownloaded, refreshLocalState } from './localModel';
import { MicIcon, MicOffIcon, PhoneOffIcon, StopIcon } from './icons';

type CallStatus = 'listening' | 'thinking' | 'speaking' | 'error';

/**
 * Local call (free, unlimited): turn-based voice loop with no Gemini quota.
 * Device speech recognition hears you, the chat brain answers (on-device
 * model first when downloaded, else your free cloud lanes), and she speaks
 * back through your voice-out chain — Kokoro/Piper/Supertonic local voice if you have
 * one in the chain, else the device voice. Tap the orb (or Stop) while she
 * talks to interrupt and take your turn.
 */
export default function LocalCall({
  settings,
  systemInstruction,
  onClose,
}: {
  settings: Settings;
  systemInstruction: string;
  onClose: (turns: CallTurn[]) => void;
}) {
  const [status, setStatus] = useState<CallStatus>('listening');
  const [muted, setMuted] = useState(false);
  const [error, setError] = useState('');
  const [turns, setTurns] = useState<CallTurn[]>([]);
  const [partialAssistant, setPartialAssistant] = useState('');

  const turnsRef = useRef<CallTurn[]>([]);
  const endedRef = useRef(false);
  const mutedRef = useRef(false);
  const generationRef = useRef(0); // bumped to interrupt speaking/thinking
  const recognitionRef = useRef<DeviceRecognition | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const transcriptRef = useRef<HTMLDivElement>(null);
  const settingsRef = useRef(settings);
  settingsRef.current = settings;

  useEffect(() => {
    transcriptRef.current?.scrollTo({ top: transcriptRef.current.scrollHeight });
  }, [turns, partialAssistant]);

  const addTurn = (turn: CallTurn) => {
    turnsRef.current = [...turnsRef.current, turn];
    setTurns(turnsRef.current);
  };

  const stopAllSpeech = () => {
    generationRef.current++;
    stopLocalSpeech();
    stopDeviceSpeech();
    audioRef.current?.pause();
    abortRef.current?.abort();
  };

  const speakReply = async (text: string, generation: number) => {
    const clean = text.replace(/\[\[REMEMBER:[^\]]*\]\]/g, '').replace(/[*_#>`~]/g, '').trim();
    if (!clean) return;
    const s = settingsRef.current;
    const result = await synthesizeSpeech(s, clean).catch(() => null);
    if (generationRef.current !== generation || endedRef.current) return;
    if (result?.kind === 'local') {
      const ok = await speakLocal(result.engine, clean, {
        voice: result.voice,
        speed: s.localVoiceSpeed,
      });
      if (ok) return;
    }
    if (result?.kind === 'audio') {
      const url = URL.createObjectURL(result.blob);
      const audio = new Audio(url);
      audioRef.current = audio;
      const played = await new Promise<boolean>((resolve) => {
        audio.onended = () => resolve(true);
        audio.onerror = () => resolve(false);
        audio.play().catch(() => resolve(false));
      });
      URL.revokeObjectURL(url);
      if (played) return;
    }
    await speakDevice(clean, {
      voiceName: (result?.kind === 'device' && result.voiceName) || s.deviceVoiceName || undefined,
      rate: s.deviceVoiceRate,
      pitch: s.deviceVoicePitch,
    });
  };

  const runTurn = async (userText: string) => {
    const generation = ++generationRef.current;
    addTurn({ role: 'user', text: userText });
    setStatus('thinking');
    setPartialAssistant('');
    const s = settingsRef.current;
    // Jarvis device commands run locally in calls too — no model, instant.
    // Call/text commands are not run from a call (they need on-screen
    // confirmation), so those fall through to the brain.
    const learned = hasDeviceControl() ? matchLearnedSkill(userText) : null;
    if (learned) {
      recordSkillUse(learned.id);
      const results: string[] = [];
      for (const cmd of learned.commands) {
        try { results.push(await executeDeviceCommand(cmd)); }
        catch (e: any) { results.push(e?.message ?? 'That device command failed.'); }
      }
      if (endedRef.current || generationRef.current !== generation) return;
      const reply = results.join(' ');
      addTurn({ role: 'assistant', text: reply });
      setStatus('speaking');
      await speakReply(reply, generation);
      return;
    }
    const deviceCmd = hasDeviceControl() ? parseDeviceCommand(userText) : null;
    if (deviceCmd && !deviceCmd.needsConfirm) {
      let reply: string;
      try {
        reply = await executeDeviceCommand(deviceCmd.command);
      } catch (e: any) {
        reply = e?.message ?? 'That device command failed.';
      }
      if (endedRef.current || generationRef.current !== generation) return;
      addTurn({ role: 'assistant', text: reply });
      setStatus('speaking');
      await speakReply(reply, generation);
      return;
    }
    // On-device brain first when it's downloaded — that's the free path.
    let localFirst = s.localFirst;
    if (isNativeApp()) {
      await refreshLocalState().catch(() => {});
      if (localDownloaded(s.localTier)) localFirst = true;
    }
    const controller = new AbortController();
    abortRef.current = controller;
    let streamed = '';
    try {
      const result = await chatWithFallback(
        { ...s, localFirst },
        systemInstruction,
        turnsRef.current.map((t) => ({ role: t.role, content: t.text })),
        (chunk) => {
          streamed += chunk;
          if (generationRef.current === generation) setPartialAssistant(stripToolMarkers(streamed));
        },
        () => {},
        controller.signal,
        // Smart routing in calls too: coding/hard asks go cloud-first,
        // everyday chat stays on-device; either side falls back to the other.
        {
          preferCloud:
            s.smartRouting !== false &&
            localFirst &&
            prefersCloud(classifyIntent(userText, true).intent),
        },
      );
      if (endedRef.current || generationRef.current !== generation) return;
      let reply = result.text.replace(/\[\[REMEMBER:[^\]]*\]\]/g, '').trim();
      if (hasDeviceControl()) {
        const toolRes = extractToolCalls(reply);
        // Call/text tools need on-screen confirmation — not run in calls.
        const runCalls = toolRes.calls.filter((c) => !c.needsConfirm);
        const results: string[] = [];
        for (const c of runCalls) {
          try { results.push(await executeDeviceCommand(c.command)); }
          catch (e: any) { results.push(e?.message ?? 'That device command failed.'); }
        }
        if (runCalls.length > 0) learnSkill(userText, runCalls.map((c) => c.command));
        reply = [toolRes.clean, ...results].filter(Boolean).join(' ');
      }
      setPartialAssistant('');
      addTurn({ role: 'assistant', text: reply });
      setStatus('speaking');
      await speakReply(reply, generation);
    } catch (e: any) {
      if (endedRef.current || generationRef.current !== generation) return;
      setPartialAssistant('');
      const msg = e?.message ?? 'Something went wrong getting a reply.';
      addTurn({ role: 'assistant', text: `Sorry — ${msg}` });
      setStatus('speaking');
      await speakReply('Sorry, something went wrong getting a reply.', generation).catch(() => {});
    }
  };

  const listenOnce = async (): Promise<string | null> => {
    const rec = startDeviceRecognition((message) => {
      endedRef.current = true;
      setError(message);
      setStatus('error');
    });
    if (!rec) return null;
    recognitionRef.current = rec;
    const text = await rec.result;
    recognitionRef.current = null;
    return text;
  };

  useEffect(() => {
    endedRef.current = false;
    let cancelled = false;
    const loop = async () => {
      if (!hasDeviceRecognition()) {
        setError(
          "This device doesn't offer built-in speech recognition to the app, so the local call can't hear you. Gemini Live still works, or try voice messages in chat.",
        );
        setStatus('error');
        return;
      }
      while (!cancelled && !endedRef.current) {
        if (mutedRef.current) {
          await new Promise((r) => setTimeout(r, 400));
          continue;
        }
        setStatus('listening');
        const heard = await listenOnce();
        if (cancelled || endedRef.current) return;
        if (mutedRef.current || !heard) {
          // Nothing heard (silence/timeout) — just listen again.
          await new Promise((r) => setTimeout(r, 300));
          continue;
        }
        await runTurn(heard);
      }
    };
    loop();
    return () => {
      cancelled = true;
      endedRef.current = true;
      stopAllSpeech();
      recognitionRef.current?.stop();
    };
    // Run once per call overlay mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const interrupt = () => {
    if (status === 'speaking' || status === 'thinking') {
      stopAllSpeech();
      setPartialAssistant('');
      setStatus('listening');
    }
  };

  const toggleMute = () => {
    mutedRef.current = !mutedRef.current;
    setMuted(mutedRef.current);
    if (mutedRef.current) {
      recognitionRef.current?.stop();
      interrupt();
    }
  };

  const finish = () => {
    endedRef.current = true;
    stopAllSpeech();
    recognitionRef.current?.stop();
    onClose(turnsRef.current);
  };


  const orbState: OrbState =
    status === 'speaking' ? 'speaking' : status === 'listening' ? 'listening' : 'thinking';
  const characterName = settings.character.name;
  const statusText =
    status === 'error'
      ? 'Call problem'
      : muted
        ? 'Muted — tap the mic to unmute'
        : status === 'speaking'
          ? `${characterName} is speaking — tap the orb to interrupt`
          : status === 'thinking'
            ? `${characterName} is thinking…`
            : 'Listening — go ahead and talk';

  return (
    <div className="fixed inset-0 z-50 bg-night-950/97 backdrop-blur flex flex-col items-center px-5 pb-[max(1.5rem,env(safe-area-inset-bottom))] pt-[max(1.5rem,env(safe-area-inset-top))]">
      <p className="text-sm text-slate-400">Local call · free &amp; unlimited</p>
      <h2 className="text-2xl font-bold mt-1">{characterName}</h2>
      <button
        className="mt-4 rounded-full outline-none focus-visible:ring-2 focus-visible:ring-sky-400/70"
        onClick={interrupt}
        aria-label={status === 'speaking' ? 'Interrupt and talk' : `${characterName} orb`}
      >
        <Orb state={orbState} level={0} size={180} />
      </button>
      <p className="mt-2 text-slate-300 text-center" aria-live="polite">
        {statusText}
      </p>

      {error && (
        <p className="mt-4 max-w-md rounded-2xl bg-red-500/15 border border-red-400/30 text-red-100 text-sm px-4 py-3 leading-relaxed">
          {error}
        </p>
      )}

      <div
        ref={transcriptRef}
        className="mt-4 flex-1 w-full max-w-md overflow-y-auto space-y-2.5 pr-1"
        aria-label="Call transcript"
      >
        {turns.map((t, i) => (
          <div key={i} className={t.role === 'user' ? 'flex justify-end' : 'flex justify-start'}>
            <p
              className={
                'max-w-[85%] rounded-2xl px-3.5 py-2 text-[14.5px] leading-relaxed ' +
                (t.role === 'user'
                  ? 'bg-blue-600 text-white rounded-br-md'
                  : 'bg-night-850 border border-blue-500/20 rounded-bl-md')
              }
            >
              {t.text}
            </p>
          </div>
        ))}
        {partialAssistant && (
          <div className="flex justify-start">
            <p className="max-w-[85%] rounded-2xl rounded-bl-md px-3.5 py-2 text-[14.5px] leading-relaxed bg-night-850/70 border border-blue-500/20">
              {partialAssistant}
            </p>
          </div>
        )}
        {turns.length === 0 && !partialAssistant && status !== 'error' && (
          <p className="text-center text-slate-500 text-sm pt-2">
            Say hi — this call runs on your phone and free lanes, so it never uses Gemini
            quota. The transcript is saved to your chat when you hang up.
          </p>
        )}
      </div>

      <div className="mt-5 flex items-center gap-5">
        <button
          className={
            'w-14 h-14 grid place-items-center rounded-full border transition-colors ' +
            (muted ? 'bg-amber-500/20 border-amber-400/50 text-amber-200' : 'border-blue-500/35 text-slate-200 hover:bg-blue-500/10')
          }
          onClick={toggleMute}
          aria-label={muted ? 'Unmute microphone' : 'Mute microphone'}
        >
          {muted ? <MicOffIcon size={24} /> : <MicIcon size={24} />}
        </button>
        {(status === 'speaking' || status === 'thinking') && (
          <button
            className="w-14 h-14 grid place-items-center rounded-full border border-blue-500/35 text-slate-200 hover:bg-blue-500/10 transition-colors"
            onClick={interrupt}
            aria-label="Stop speaking and listen"
          >
            <StopIcon size={22} />
          </button>
        )}
        <button
          className="w-16 h-16 grid place-items-center rounded-full bg-red-500 hover:bg-red-400 active:bg-red-600 text-white shadow-lg shadow-red-500/30 transition-colors"
          onClick={finish}
          aria-label="End call"
        >
          <PhoneOffIcon size={27} />
        </button>
      </div>
      <p className="mt-3 text-xs text-slate-500">Turn-based and free — no daily limit.</p>
    </div>
  );
}
