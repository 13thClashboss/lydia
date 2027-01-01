import { runAgent } from './agent';
import { unlockPhone } from './assistant';
import { isEcho } from './voiceFlow';
import { tryRunRoutinePhrase } from './automation';
import { useEffect, useRef, useState } from 'react';
import Orb from './Orb';
import { OrbState, Settings } from './types';
import { CallTurn } from './LiveCall';
import { synthesizeSpeech } from './api';
import { classifyIntent, prefersCloud } from './router';
import { executeDeviceCommand, hasDeviceControl, matchLearnedSkill, parseDeviceCommand, recordSkillUse } from './deviceControl';
import {
  hasDeviceRecognition,
  speakDevice,
  startDeviceRecognition,
  stopDeviceSpeech,
  DeviceRecognition,
} from './deviceVoice';
import { speakLocal, stopLocalSpeech } from './localTts';
import { isNativeApp } from './localModel';
import { CallControls } from './CallControls';

type CallStatus = 'listening' | 'thinking' | 'speaking' | 'error';

export default function LocalCall({
  settings,
  systemInstruction,
  onClose,
  remember,
}: {
  settings: Settings;
  systemInstruction: string;
  remember: (facts: string[]) => void;
  onClose: (turns: CallTurn[]) => void;
}) {
  const [status, setStatus] = useState<CallStatus>('listening');
  const [muted, setMuted] = useState(false);
  const [error, setError] = useState('');
  const [turns, setTurns] = useState<CallTurn[]>([]);
  const [draft, setDraft] = useState('');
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
  }, [turns, partialAssistant, draft]);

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
    abortRef.current = null;
    echo.current.until = Math.min(echo.current.until, Date.now() + 1000);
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
        audio.onpause = audio.onended = () => resolve(true);
        audio.onerror = () => resolve(false);
        audio.play().catch(() => resolve(false));
      });
      URL.revokeObjectURL(url);
      if (played) return;
    }
    if (generation !== generationRef.current) return;
    const played = await speakDevice(clean, {
      voiceName: (result?.kind === 'device' && result.voiceName) || s.deviceVoiceName || undefined,
      rate: s.deviceVoiceRate,
      pitch: s.deviceVoicePitch,
    });
    if (!played && generation === generationRef.current) setError('Audio unavailable. Check your voice settings.');
  };

  const echo = useRef({ text: '', until: 0 });

  const runTurn = async (userText: string) => {
    stopAllSpeech();
    const generation = generationRef.current;
    const controller = new AbortController();
    abortRef.current = controller;
    const active = () => generationRef.current === generation && !endedRef.current;
    const speak = async (sentence: string) => {
      if (!active()) return;
      echo.current = { text: sentence, until: Infinity };
      setStatus('speaking');
      try { await speakReply(sentence, generation); }
      finally { if (active()) echo.current.until = Date.now() + 1500; }
    };
    setStatus('thinking');
    setPartialAssistant('');
    addTurn({ role: 'user', text: userText });
    const s = settingsRef.current;
    try {
      await unlockPhone();
      if (!active()) return;
      const routine = isNativeApp() ? await tryRunRoutinePhrase(userText, async prompt => active() && window.confirm(prompt)) : null;
      if (!active()) return;
      const learned = hasDeviceControl() ? matchLearnedSkill(userText) : null;
      const direct = hasDeviceControl() ? parseDeviceCommand(userText) : null;
      let reply = routine?.join(' ');
      if (!reply && learned) {
        const results = [];
        for (const cmd of learned.commands) {
          if (!active()) return;
          results.push(await executeDeviceCommand(cmd));
        }
        recordSkillUse(learned.id);
        reply = results.join(' ');
      } else if (!reply && direct) {
        reply = direct.needsConfirm && (document.hidden || !window.confirm(direct.confirmPrompt || 'Proceed?'))
          ? 'Cancelled.' : await executeDeviceCommand(direct.command);
      }
      if (!active()) return;
      if (reply) {
        setPartialAssistant(reply);
        await speak(reply);
      } else {
        const result = await runAgent({
          settings: s, system: systemInstruction,
          turns: turnsRef.current.map(t => ({ role: t.role, content: t.text })),
          signal: controller.signal,
          preferCloud: s.smartRouting !== false && prefersCloud(classifyIntent(userText, true).intent),
          show: text => { if (active()) setPartialAssistant(text); }, speak,
        });
        if (active() && result.saved.length) remember(result.saved);
        reply = result.text;
      }
      if (active()) addTurn({role: 'assistant', text: reply});
    } catch (err) {
      if (active()) addTurn({role: 'assistant', text: err instanceof Error ? err.message : 'Call interrupted.'});
    } finally {
      if (active()) {
        setPartialAssistant('');
        setStatus('listening');
        abortRef.current = null;
      }
    }
  };

  useEffect(() => {
    endedRef.current = false;
    let cancelled = false;
    const accept = (text: string) => !cancelled && !endedRef.current && !mutedRef.current &&
      !(Date.now() < echo.current.until && isEcho(text, echo.current.text));
    let retries = 0;
    const fail = (message: string) => {
      if (/recognition failed \((?:1|2|3|4|5|8|10|11)\)/i.test(message) && retries++ < 3) return;
      if (cancelled || mutedRef.current || endedRef.current) return;
      cancelled = true;
      stopAllSpeech();
      setStatus('error');
      setError(message);
    };
    const loop = async () => {
      if (!hasDeviceRecognition()) return fail('Speech recognition is unavailable on this device.');
      while (!cancelled && !endedRef.current) {
        if (!mutedRef.current) {
          const rec = startDeviceRecognition(fail, text => {
            if (!text.trim() || !accept(text)) return;
            if (abortRef.current) {
              stopAllSpeech();
              setPartialAssistant('');
              setStatus('listening');
            }
            setDraft(text);
          });
          if (!rec) return fail('Could not start speech recognition.');
          recognitionRef.current = rec;
          const heard = await rec.result;
          recognitionRef.current = null;
          setDraft('');
          if (heard) retries = 0;
          if (heard && accept(heard)) void runTurn(heard);
        }
        await new Promise(resolve => setTimeout(resolve, 150 + 300 * retries));
      }
    };
    const timer = setTimeout(loop, 0);
    return () => {
      clearTimeout(timer);
      cancelled = true;
      endedRef.current = true;
      stopAllSpeech();
      recognitionRef.current?.stop();
    };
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
    if (endedRef.current) return;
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
          ? 'Speaking…'
          : status === 'thinking'
            ? `${characterName} is thinking…`
            : 'Listening…';

  return (
    <div className="voice-screen fixed inset-0 z-50 bg-night-950/97 backdrop-blur flex flex-col items-center px-5 pb-[max(1.5rem,env(safe-area-inset-bottom))] pt-[max(1.5rem,env(safe-area-inset-top))]">
      <p className="text-sm text-neutral-400">Voice call</p>
      <h2 className="text-2xl font-bold mt-1">{characterName}</h2>
      <button
        className="mt-4 rounded-full outline-none focus-visible:ring-2 focus-visible:ring-neutral-400/70"
        onClick={interrupt}
        aria-label={status === 'speaking' ? 'Interrupt and talk' : `${characterName} orb`}
      >
        <Orb state={orbState} level={0} size={320} />
      </button>
      <p className="mt-2 text-neutral-300 text-center" aria-live="polite">
        {statusText}
      </p>

      {error && (
        <p className="mt-4 max-w-md rounded-2xl bg-neutral-500/15 border border-neutral-400/30 text-neutral-100 text-sm px-4 py-3 leading-relaxed">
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
                  ? 'bg-neutral-600 text-white rounded-br-md'
                  : 'bg-night-850 border border-neutral-500/20 rounded-bl-md')
              }
            >
              {t.text}
            </p>
          </div>
        ))}
        {partialAssistant && (
          <div className="flex justify-start">
            <p className="max-w-[85%] rounded-2xl rounded-bl-md px-3.5 py-2 text-[14.5px] leading-relaxed bg-night-850/70 border border-neutral-500/20">
              {partialAssistant}
            </p>
          </div>
        )}
        {draft && <p className="text-right text-neutral-300">{draft}</p>}
        {turns.length === 0 && !draft && !partialAssistant && status !== 'error' && (
          <p className="text-center text-neutral-500 text-sm pt-2">
            You can interrupt me while I speak.
          </p>
        )}
      </div>

      <CallControls muted={muted} toggle={toggleMute} finish={finish} interrupt={status === 'speaking' || status === 'thinking' ? interrupt : undefined}/>
    </div>
  );
}
