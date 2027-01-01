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
import { executeDeviceCommand, hasDeviceControl, matchLearnedSkill, parseDeviceCommands, recordSkillUse, stripToolMarkers } from './deviceControl';
import { nativeBrowseExecutor, stripBrowseMarkers } from './browserAgent';
import { hasPhoneControl, stopPhoneTask, stripPhoneMarkers } from './phone';
import { ControlEdgeGlow, isCancelPhrase, isControlModeLaunch } from './ControlMode';
import {
  hasDeviceRecognition,
  isEchoOfSpeech,
  onCallAudioFocusLost,
  onCallEndRequested,
  speakDevice,
  splitSentences,
  startCallService,
  startDeviceRecognition,
  stopCallService,
  stopDeviceSpeech,
  unlockSpeech,
  updateCallService,
  DeviceRecognition,
} from './deviceVoice';
import { speakLocalDetailed, stopLocalSpeech } from './localTts';
import { isNativeApp, localDownloaded, refreshLocalState } from './localModel';
import { CallControls } from './CallControls';

type CallStatus = 'listening' | 'thinking' | 'speaking' | 'error';

const CHECKPOINT_KEY = 'lydia-call-checkpoint';

/** Strip markers/markdown from streamed text before display + speech. */
function cleanStreamText(text: string): string {
  return stripPhoneMarkers(stripBrowseMarkers(stripToolMarkers(text)))
    .replace(/\[\[REMEMBER:[^\]]*\]\]/g, '')
    .replace(/\[\[REMEMBER:[^\]]*$/i, '')
    .replace(/[*_#>`~]/g, '');
}

/**
 * Local call (free, unlimited): voice loop with no Gemini quota.
 * Mic is live the moment the call opens (native streaming recognition
 * with Wispr-style partials on Android), the brain's reply is spoken
 * sentence-by-sentence as it streams — text and voice in sync, the
 * sentence being spoken highlighted — and talking over her barges in:
 * a recognition monitor runs while she thinks/speaks, ignores her own
 * voice echoing back, and hands your interruption straight into the
 * next turn without losing its first words. A foreground service
 * (CallService) keeps the call alive backgrounded / screen-off /
 * swiped from Recents, with End call on its notification.
 * The brain is Codex's shared runAgent loop (phone/browser/screen/
 * routine/notification tools, REMEMBER saving), spoken through the
 * sentence-sync voice chain above; routines and single confirm-first
 * commands run instantly, and an echo guard keeps her own voice from
 * re-triggering a turn after she stops speaking.
 */
export default function LocalCall({
  settings,
  systemInstruction,
  onClose,
  remember,
  controlMode = false,
}: {
  settings: Settings;
  systemInstruction: string;
  remember: (facts: string[]) => void;
  onClose: (turns: CallTurn[]) => void;
  /** Control mode: compact transparent voice layer over the app on screen. */
  controlMode?: boolean;
}) {
  const control = controlMode || isControlModeLaunch();
  const [status, setStatus] = useState<CallStatus>('listening');
  const [muted, setMuted] = useState(false);
  const [error, setError] = useState('');
  const [turns, setTurns] = useState<CallTurn[]>([]);
  const [partialUser, setPartialUser] = useState('');
  const [partialAssistant, setPartialAssistant] = useState('');
  const [speakingSentence, setSpeakingSentence] = useState('');
  const [loopToken, setLoopToken] = useState(0);

  const turnsRef = useRef<CallTurn[]>([]);
  const endedRef = useRef(false);
  const mutedRef = useRef(false);
  const generationRef = useRef(0); // bumped to interrupt speaking/thinking
  const recognitionRef = useRef<DeviceRecognition | null>(null); // listening turn
  const monitorRef = useRef<DeviceRecognition | null>(null); // barge-in monitor
  const pendingRef = useRef<DeviceRecognition | null>(null); // barged-in turn, already hearing
  const abortRef = useRef<AbortController | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const audioResolveRef = useRef<(() => void) | null>(null);
  const speechQueueRef = useRef<Promise<void>>(Promise.resolve());
  const spokenRef = useRef(''); // sentences of this reply already spoken/started
  const echoRef = useRef({ text: '', until: 0 }); // her last sentence (echo guard)
  const sentenceStartedAtRef = useRef(0);
  const transcriptRef = useRef<HTMLDivElement>(null);
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const statusRef = useRef<CallStatus>('listening');
  statusRef.current = status;

  useEffect(() => {
    transcriptRef.current?.scrollTo({ top: transcriptRef.current.scrollHeight });
  }, [turns, partialAssistant, partialUser]);

  const addTurn = (turn: CallTurn) => {
    turnsRef.current = [...turnsRef.current, turn];
    setTurns(turnsRef.current);
    // Checkpoint so a call killed with the WebView still leaves its
    // transcript behind instead of vanishing.
    try {
      localStorage.setItem(
        CHECKPOINT_KEY,
        JSON.stringify({ at: Date.now(), turns: turnsRef.current }),
      );
    } catch {
      /* storage full/blocked: checkpoint is best-effort */
    }
  };

  const stopAllSpeech = () => {
    generationRef.current++;
    stopLocalSpeech();
    stopDeviceSpeech();
    audioRef.current?.pause();
    audioResolveRef.current?.(); // pausing fires no ended/error event
    audioResolveRef.current = null;
    abortRef.current?.abort();
    setSpeakingSentence('');
    abortRef.current = null;
    echoRef.current.until = Math.min(echoRef.current.until, Date.now() + 1000);
  };

  /** Speak one sentence through the voice-out chain. */
  const speakSentence = async (text: string, generation: number) => {
    const clean = text.trim();
    if (!clean || generationRef.current !== generation || endedRef.current) return;
    const onStart = () => {
      if (generationRef.current !== generation) return;
      sentenceStartedAtRef.current = Date.now();
      spokenRef.current = spokenRef.current ? `${spokenRef.current} ${clean}` : clean;
      echoRef.current = { text: clean, until: Infinity };
      setSpeakingSentence(clean);
      setStatus('speaking');
    };
    const s = settingsRef.current;
    const result = await synthesizeSpeech(s, clean).catch(() => null);
    if (generationRef.current !== generation || endedRef.current) return;
    if (result?.kind === 'local') {
      // Highlight on actual playback, not generation (cloned voices
      // generate for a while before a sound comes out).
      let started = false;
      const { ok } = await speakLocalDetailed(result.engine, clean, {
        voice: result.voice,
        speed: s.localVoiceSpeed,
        onProgress: (p) => {
          if (p.phase === 'playing' && !started) {
            started = true;
            onStart();
          }
        },
      });
      if (ok) return;
      if (generationRef.current !== generation || endedRef.current) return;
    }
    if (result?.kind === 'audio') {
      const url = URL.createObjectURL(result.blob);
      const audio = new Audio(url);
      audioRef.current = audio;
      const played = await new Promise<boolean>((resolve) => {
        audioResolveRef.current = () => resolve(false);
        audio.onplay = onStart;
        audio.onended = () => resolve(true);
        audio.onerror = () => resolve(false);
        audio.play().catch(() => resolve(false));
      });
      audioResolveRef.current = null;
      URL.revokeObjectURL(url);
      if (played) return;
      if (generationRef.current !== generation || endedRef.current) return;
    }
    if (generation !== generationRef.current) return;
    const played = await speakDevice(clean, {
      voiceName: (result?.kind === 'device' && result.voiceName) || s.deviceVoiceName || undefined,
      rate: s.deviceVoiceRate,
      pitch: s.deviceVoicePitch,
      onStart,
    });
    if (!played && generation === generationRef.current) setError('Audio unavailable. Check your voice settings.');
  };

  /** Queue sentences back-to-back; stale generations are skipped. */
  const enqueueSentences = (sentences: string[], generation: number) => {
    for (const sentence of sentences) {
      speechQueueRef.current = speechQueueRef.current
        .then(() => speakSentence(sentence, generation))
        .catch(() => {});
    }
  };

  /**
   * Barge-in monitor: recognition running while she thinks/speaks.
   * Substantive speech that isn't her own voice echoing back interrupts
   * the turn, and this same session becomes the user's next turn — the
   * words that triggered the interrupt are already captured.
   */
  const startBargeInMonitor = (generation: number) => {
    if (mutedRef.current || endedRef.current) return;
    const rec = startDeviceRecognition({
      onPartial: (partial) => {
        if (endedRef.current || mutedRef.current) return;
        if (pendingRef.current === rec) {
          // Already barged in: this session is the user's turn now.
          setPartialUser(partial);
          return;
        }
        if (generationRef.current !== generation) return;
        const words = partial.toLowerCase().replace(/[^a-z0-9' ]/g, ' ').split(/\s+/).filter(Boolean);
        if (!words.length) return;
        const stopWord =
          words.length <= 2 &&
          ['stop', 'wait', 'pause', 'hold on', 'never mind', 'nevermind', 'cancel', 'forget it'].includes(
            words.join(' '),
          );
        const speaking = statusRef.current === 'speaking';
        const substantive = speaking
          ? words.length >= 3 || partial.length >= 14
          : words.length >= 2;
        if (!stopWord && !substantive) return;
        if (isEchoOfSpeech(partial, spokenRef.current)) return;
        // Echo onset right as a sentence starts: demand more evidence.
        if (
          speaking &&
          Date.now() - sentenceStartedAtRef.current < 350 &&
          words.length < 4
        )
          return;
        // Interrupt: keep this session hearing as the next user turn.
        pendingRef.current = rec;
        monitorRef.current = null;
        setPartialUser(partial);
        stopAllSpeech();
      },
    });
    monitorRef.current = rec;
    // Recognizers time out after a few seconds of silence; restart the
    // monitor so barge-in stays live through a long reply. A session
    // that died instantly is a real failure — don't spin on it.
    const startedAt = Date.now();
    rec?.result.then(() => {
      if (monitorRef.current !== rec) return;
      monitorRef.current = null;
      if (
        Date.now() - startedAt >= 900 &&
        generationRef.current === generation &&
        !endedRef.current &&
        !mutedRef.current &&
        (statusRef.current === 'thinking' || statusRef.current === 'speaking')
      ) {
        setTimeout(() => {
          if (generationRef.current === generation && !monitorRef.current)
            startBargeInMonitor(generation);
        }, 400);
      }
    });
  };

  const stopBargeInMonitor = () => {
    monitorRef.current?.cancel();
    monitorRef.current = null;
  };

  const runTurn = async (userText: string) => {
    const generation = ++generationRef.current;
    addTurn({ role: 'user', text: userText });
    setPartialUser('');
    setStatus('thinking');
    setPartialAssistant('');
    setSpeakingSentence('');
    spokenRef.current = '';
    startBargeInMonitor(generation);
    let committed = false;
    const commitReply = (text: string) => {
      if (committed) return;
      committed = true;
      setPartialAssistant('');
      setSpeakingSentence('');
      if (text.trim()) addTurn({ role: 'assistant', text: text.trim() });
    };
    /** Speak a finished reply sentence-by-sentence, then commit it. */
    const speakWholeReply = async (reply: string) => {
      setPartialAssistant(reply);
      enqueueSentences(splitSentences(reply), generation);
      await speechQueueRef.current;
      if (generationRef.current !== generation || endedRef.current) {
        // Barged in / tapped stop: transcript keeps what she actually said.
        commitReply(spokenRef.current);
        return;
      }
      commitReply(reply);
    };
    try {
      const s = settingsRef.current;
      // Codex: wake the phone for the turn, then a spoken routine
      // phrase runs instantly (confirm-first routines ask on screen;
      // backgrounded, they decline instead of running unseen).
      await unlockPhone().catch(() => {});
      if (endedRef.current || generationRef.current !== generation) return;
      const routine = isNativeApp()
        ? await tryRunRoutinePhrase(
            userText,
            async (prompt) =>
              generationRef.current === generation &&
              !endedRef.current &&
              !document.hidden &&
              window.confirm(prompt),
          ).catch(() => null)
        : null;
      if (endedRef.current || generationRef.current !== generation) return;
      if (routine?.length) {
        await speakWholeReply(routine.join(' '));
        return;
      }
      // Jarvis device commands run locally in calls too — no model, instant.
      // Confirm-first commands (call/text) only run with the on-screen
      // confirm below; otherwise they fall through to the brain.
      const learned = hasDeviceControl() ? matchLearnedSkill(userText) : null;
      if (learned) {
        recordSkillUse(learned.id);
        const results: string[] = [];
        for (const cmd of learned.commands) {
          try { results.push(await executeDeviceCommand(cmd)); }
          catch (e: any) { results.push(e?.message ?? 'That device command failed.'); }
        }
        if (endedRef.current || generationRef.current !== generation) return;
        await speakWholeReply(results.join(' '));
        return;
      }
      // Compound instant commands run in order; if any part needs
      // on-screen confirmation (call/text), none run instantly — the
      // brain explains instead of half-running the compound.
      const deviceCmds = hasDeviceControl() ? parseDeviceCommands(userText) : [];
      if (deviceCmds.length && !deviceCmds.some((c) => c.needsConfirm)) {
        const results: string[] = [];
        for (const part of deviceCmds) {
          if (part.command.kind === 'search' || part.command.kind === 'openBrowser') {
            results.push(
              part.command.kind === 'search'
                ? `Searching for "${part.command.query}" in my browser.`
                : 'Opening my browser.',
            );
            try {
              await nativeBrowseExecutor.execute(
                part.command.kind === 'search'
                  ? { action: 'search', query: part.command.query }
                  : { action: 'open' },
              );
            } catch (e: any) {
              results.push(e?.message ?? 'Browser action failed.');
            }
            continue;
          }
          try {
            results.push(await executeDeviceCommand(part.command));
          } catch (e: any) {
            results.push(e?.message ?? 'That device command failed.');
          }
        }
        if (endedRef.current || generationRef.current !== generation) return;
        await speakWholeReply(results.join(' '));
        return;
      }
      // Single confirm-first command (call/text): Codex's on-screen
      // confirm when the app is in front. Backgrounded, or a compound
      // with a confirm-first part, falls through to the brain instead
      // of half-running — it explains the on-screen step.
      if (deviceCmds.length === 1 && deviceCmds[0].needsConfirm && !document.hidden) {
        const only = deviceCmds[0];
        if (!window.confirm(only.confirmPrompt || 'Proceed?')) {
          await speakWholeReply('Cancelled.');
          return;
        }
        let result: string;
        try {
          result = await executeDeviceCommand(only.command);
        } catch (e: any) {
          result = e?.message ?? 'That device command failed.';
        }
        if (endedRef.current || generationRef.current !== generation) return;
        await speakWholeReply(result);
        return;
      }
      // On-device brain first when it's downloaded — that's the free path.
      let localFirst = s.localFirst;
      if (isNativeApp()) {
        await refreshLocalState().catch(() => {});
        if (localDownloaded(s.localTier)) localFirst = true;
      }
      if (endedRef.current || generationRef.current !== generation) return;
      const controller = new AbortController();
      abortRef.current = controller;
      // Codex's shared agent loop: the model can call phone, browser,
      // screen, routine and notification tools, see results, and call
      // more (up to 8 steps) before its final spoken answer — it
      // figures requests out itself instead of relying on hardcoded
      // phrasings, learns single-step solves, and returns REMEMBER
      // facts to save. Its sentence queue drives our voice chain, so
      // each sentence is spoken (and highlighted) as it is shown;
      // tool markers are stripped and never spoken.
      const result = await runAgent({
        settings: { ...s, localFirst },
        system: systemInstruction,
        turns: turnsRef.current.map((turn) => ({
          role: turn.role,
          content: turn.text,
        })),
        signal: controller.signal,
        // Smart routing in calls too: coding/hard asks go cloud-first,
        // everyday chat stays on-device; either side falls back.
        preferCloud:
          s.smartRouting !== false &&
          prefersCloud(classifyIntent(userText, true).intent),
        show: (text) => {
          if (generationRef.current === generation)
            setPartialAssistant(cleanStreamText(text));
        },
        speak: async (sentence) => {
          const clean = cleanStreamText(sentence).trim();
          if (!clean) return;
          echoRef.current = { text: clean, until: Infinity };
          try {
            await speakSentence(clean, generation);
          } finally {
            if (generationRef.current === generation)
              echoRef.current.until = Date.now() + 1500;
          }
        },
      });
      if (endedRef.current || generationRef.current !== generation) {
        commitReply(spokenRef.current);
        return;
      }
      if (result.saved.length) remember(result.saved);
      await speechQueueRef.current;
      if (endedRef.current || generationRef.current !== generation) {
        commitReply(spokenRef.current);
        return;
      }
      commitReply(cleanStreamText(result.text).trim() || spokenRef.current);
    } catch (e: any) {
      if (endedRef.current || generationRef.current !== generation) {
        commitReply(spokenRef.current);
        return;
      }
      const msg = e?.message ?? 'Something went wrong getting a reply.';
      await speakWholeReply(`Sorry — ${msg}`);
    } finally {
      // Normal finish: monitor off. Barge-in already moved it to
      // pendingRef, so this only cancels a still-idle monitor.
      stopBargeInMonitor();
      if (generationRef.current === generation) {
        abortRef.current = null;
        echoRef.current.until = Math.min(echoRef.current.until, Date.now() + 1500);
      }
    }
  };

  /** One listening turn with live partials; reuses a barged-in session. */
  const listenOnce = async (
    onFailure: (message: string, fast: boolean) => void,
  ): Promise<string | null> => {
    const startedAt = Date.now();
    let failure = '';
    const rec =
      pendingRef.current ??
      startDeviceRecognition({
        onPartial: (partial) => {
          if (!endedRef.current) setPartialUser(partial);
        },
        onError: (message) => {
          failure = message;
        },
      });
    pendingRef.current = null;
    if (!rec) {
      onFailure('Speech recognition is unavailable on this device.', true);
      return null;
    }
    recognitionRef.current = rec;
    const text = await rec.result;
    if (recognitionRef.current === rec) recognitionRef.current = null;
    if (!text) {
      setPartialUser('');
      if (failure) onFailure(failure, Date.now() - startedAt < 900);
    }
    return text;
  };

  const finishRef = useRef<() => void>(() => {});
  const finish = () => {
    if (endedRef.current) return;
    endedRef.current = true;
    stopAllSpeech();
    stopBargeInMonitor();
    recognitionRef.current?.cancel();
    pendingRef.current?.cancel();
    pendingRef.current = null;
    stopCallService();
    try {
      localStorage.removeItem(CHECKPOINT_KEY);
    } catch {
      /* best-effort */
    }
    onClose(turnsRef.current);
  };
  finishRef.current = finish;

  // Call foreground service + notification End + audio-focus loss,
  // for the whole life of the overlay.
  useEffect(() => {
    unlockSpeech();
    startCallService(`${settingsRef.current.character.name} call`, 'Listening…');
    const offEnd = onCallEndRequested(() => finishRef.current());
    const offFocus = onCallAudioFocusLost(() => {
      // A real call / alarm took audio: stop talking over it.
      if (statusRef.current === 'speaking') {
        stopAllSpeech();
        setStatus('listening');
      }
    });
    return () => {
      offEnd();
      offFocus();
      endedRef.current = true;
      stopCallService();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Keep the notification's status line honest.
  useEffect(() => {
    const name = settings.character.name;
    updateCallService(
      muted
        ? 'Muted'
        : status === 'speaking'
          ? `${name} is speaking`
          : status === 'thinking'
            ? `${name} is thinking…`
            : status === 'error'
              ? 'Call problem'
              : 'Listening…',
    );
  }, [status, muted, settings.character.name]);

  useEffect(() => {
    endedRef.current = false;
    let cancelled = false;
    // Codex echo guard: her own last sentence coming back through the
    // mic shortly after she spoke is not a user turn.
    const isOwnEcho = (text: string) =>
      Date.now() < echoRef.current.until && isEcho(text, echoRef.current.text);
    const loop = async () => {
      if (!hasDeviceRecognition()) {
        setError(
          "This device doesn't offer built-in speech recognition to the app, so the local call can't hear you. Gemini Live still works, or try voice messages in chat.",
        );
        setStatus('error');
        return;
      }
      // Mic live on invoke: first listen starts immediately, no tap.
      let fastFailures = 0;
      let lastFailure = '';
      while (!cancelled && !endedRef.current) {
        if (mutedRef.current) {
          await new Promise((r) => setTimeout(r, 400));
          continue;
        }
        setStatus('listening');
        const heard = await listenOnce((message, fast) => {
          lastFailure = message;
          fastFailures = fast ? fastFailures + 1 : 0;
        });
        if (cancelled || endedRef.current) return;
        if (!heard || isOwnEcho(heard)) {
          if (heard) setPartialUser('');
          if (fastFailures >= 3) {
            // Recognizer itself is failing (no permission/service) —
            // say so instead of spinning in a silent retry loop.
            setError(
              `${lastFailure} Tap the orb to try again, or hang up and check microphone permission in your phone settings.`,
            );
            setStatus('error');
            return;
          }
          // Nothing heard (silence/timeout/echo) — listen again,
          // backing off a little after fast recognizer failures.
          await new Promise((r) => setTimeout(r, 300 + 300 * fastFailures));
          continue;
        }
        fastFailures = 0;
        setError('');
        // Control mode / live call: a bare "nevermind" (or "cancel", "stop")
        // cancels any phone task in flight and hands the mic straight back
        // for the next instruction, with no wake word needed again.
        if (isCancelPhrase(heard)) {
          setPartialUser('');
          stopAllSpeech();
          if (hasPhoneControl()) void stopPhoneTask().catch(() => {});
          await speakSentence('Okay.', generationRef.current);
          continue;
        }
        await runTurn(heard);
      }
    };
    const timer = setTimeout(loop, 0);
    return () => {
      clearTimeout(timer);
      cancelled = true;
      stopAllSpeech();
      stopBargeInMonitor();
      recognitionRef.current?.cancel();
    };
    // Run per call overlay mount (loopToken restarts after an error).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loopToken]);

  const interrupt = () => {
    if (status === 'error') {
      setError('');
      setStatus('listening');
      setLoopToken((t) => t + 1);
      return;
    }
    if (status === 'speaking' || status === 'thinking') {
      // The barge-in monitor is already hearing: hand it to the next
      // listening turn so tap-to-talk loses no words either.
      if (monitorRef.current) {
        pendingRef.current = monitorRef.current;
        monitorRef.current = null;
      }
      stopAllSpeech();
      setStatus('listening');
    }
  };

  const toggleMute = () => {
    mutedRef.current = !mutedRef.current;
    setMuted(mutedRef.current);
    if (mutedRef.current) {
      recognitionRef.current?.cancel();
      pendingRef.current?.cancel();
      pendingRef.current = null;
      stopBargeInMonitor();
      setPartialUser('');
      if (statusRef.current === 'speaking' || statusRef.current === 'thinking') {
        stopAllSpeech();
        setStatus('listening');
      }
    }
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
          ? `${characterName} is speaking — talk over her or tap the orb to interrupt`
          : status === 'thinking'
            ? `${characterName} is thinking…`
            : 'Listening…';

  // Text/voice sync: dim what she has said / hasn't reached, highlight
  // the sentence currently being spoken.
  const renderPartialAssistant = () => {
    if (!speakingSentence) return partialAssistant;
    const idx = partialAssistant.indexOf(speakingSentence);
    if (idx < 0) return partialAssistant;
    return (
      <>
        <span className="opacity-55">{partialAssistant.slice(0, idx)}</span>
        <span className="bg-neutral-400/30 rounded px-0.5">{speakingSentence}</span>
        <span className="opacity-55">
          {partialAssistant.slice(idx + speakingSentence.length)}
        </span>
      </>
    );
  };

  if (control) {
    const recent = turns.slice(-3);
    return (
      <div className="voice-screen voice-control fixed inset-0 z-50 flex flex-col justify-end items-center px-4 pb-[max(1rem,env(safe-area-inset-bottom))] pt-[max(1rem,env(safe-area-inset-top))] bg-transparent">
        <ControlEdgeGlow />
        <div className="voice-control-sheet pointer-events-auto w-full max-w-md rounded-3xl px-4 pt-3 pb-1">
          <p className="text-[11px] uppercase tracking-[.2em] text-neutral-300 text-center">
            Control mode · {characterName}
          </p>
          <div className="mt-1 flex items-center gap-3">
            <button
              className="shrink-0 rounded-full outline-none focus-visible:ring-2 focus-visible:ring-neutral-400/70"
              onClick={interrupt}
              aria-label={status === 'speaking' ? 'Interrupt and talk' : `${characterName} orb`}
            >
              <Orb state={orbState} level={0} size={92} />
            </button>
            <div ref={transcriptRef} className="flex-1 min-w-0 max-h-32 overflow-y-auto space-y-1" aria-label="Call transcript">
              {recent.map((t, i) => (
                <p
                  key={i}
                  className={
                    'text-[13.5px] leading-snug ' +
                    (t.role === 'user' ? 'text-neutral-400 text-right' : 'text-neutral-100')
                  }
                >
                  {t.text}
                </p>
              ))}
              {!partialUser && !partialAssistant && !speakingSentence && recent.length === 0 && (
                <p className="text-neutral-400 text-[13.5px] leading-snug">
                  Listening. Say it like you're talking to a person — “nevermind” cancels, “instead…” changes the plan.
                </p>
              )}
              {partialAssistant && (
                <p className="text-[13.5px] leading-snug text-neutral-100 opacity-80">{renderPartialAssistant()}</p>
              )}
              {partialUser && (
                <p className="text-[13.5px] leading-snug text-neutral-400 text-right">{partialUser}</p>
              )}
            </div>
          </div>
          <p className="mt-1 text-[13px] text-neutral-300 text-center" aria-live="polite">
            {statusText}
          </p>
          {error && (
            <p className="mt-2 rounded-2xl bg-neutral-500/15 border border-neutral-400/30 text-neutral-100 text-xs px-3 py-2 leading-relaxed">
              {error}
            </p>
          )}
          <CallControls
            muted={muted}
            toggle={toggleMute}
            finish={finish}
            interrupt={status === 'speaking' || status === 'thinking' ? interrupt : undefined}
          />
        </div>
      </div>
    );
  }

  return (
    <div className="voice-screen fixed inset-0 z-50 overflow-y-auto bg-night-950/97 backdrop-blur flex flex-col items-center px-5 pb-[max(1.5rem,env(safe-area-inset-bottom))] pt-[max(1.5rem,env(safe-area-inset-top))]">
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
              {renderPartialAssistant()}
            </p>
          </div>
        )}
        {partialUser && (
          <div className="flex justify-end">
            <p className="max-w-[85%] rounded-2xl rounded-br-md px-3.5 py-2 text-[14.5px] leading-relaxed bg-neutral-600/60 text-white">
              {partialUser}
            </p>
          </div>
        )}
        {turns.length === 0 && !partialAssistant && !partialUser && status !== 'error' && (
          <p className="text-center text-neutral-500 text-sm pt-2">
            Say hi — this call runs on your phone and free lanes, so it never uses Gemini
            quota. You can interrupt me while I speak, and the transcript is saved to your
            chat when you hang up.
          </p>
        )}
      </div>

      <CallControls
        muted={muted}
        toggle={toggleMute}
        finish={finish}
        interrupt={status === 'speaking' || status === 'thinking' ? interrupt : undefined}
      />
      <p className="mt-3 text-xs text-neutral-500">
        Free and unlimited — talk over her to interrupt. Keeps going if you leave the app.
      </p>
    </div>
  );
}
