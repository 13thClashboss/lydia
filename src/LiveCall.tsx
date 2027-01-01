import { LiveVision } from './LiveVision';
import { ControlEdgeGlow, isControlModeLaunch } from './ControlMode';
import { useEffect, useRef, useState } from 'react';
import Orb from './Orb';
import { OrbState } from './types';
import { CallControls } from './CallControls';
import { XIcon } from './icons';
import {
  cleanupTranscript,
  onCallAudioFocusLost,
  onCallEndRequested,
  startCallService,
  stopCallService,
  updateCallService,
} from './deviceVoice';

export interface CallTurn {
  role: 'user' | 'assistant';
  text: string;
}

type CallStatus = 'connecting' | 'listening' | 'speaking' | 'error';

/** Float32 samples (any rate) -> 16 kHz mono PCM16 little-endian bytes. */
function downsampleToPcm16(input: Float32Array, inputRate: number): Int16Array {
  const ratio = inputRate / 16000;
  const outLength = Math.floor(input.length / ratio);
  const out = new Int16Array(outLength);
  for (let i = 0; i < outLength; i++) {
    // Average the source samples that fall into this output sample (simple
    // anti-aliasing; good enough for speech).
    const start = Math.floor(i * ratio);
    const end = Math.max(start + 1, Math.floor((i + 1) * ratio));
    let sum = 0;
    for (let j = start; j < end && j < input.length; j++) sum += input[j];
    const sample = Math.max(-1, Math.min(1, sum / (end - start)));
    out[i] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
  }
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

/**
 * Live voice call with Gemini Live (gemini-4-live: the free-tier Live
 * model on BidiGenerateContent) over a raw WebSocket.
 * Streams mic audio up as 16 kHz PCM, plays reply audio (24 kHz PCM) back
 * through a scheduled queue so chunks join seamlessly, and supports
 * barge-in: talking over her flushes queued playback locally at once
 * (and the server's interrupted signal does the same). The mic is live
 * from the moment the call opens — audio captured while connecting is
 * buffered and sent on setup, so the first words aren't lost. A
 * foreground service (CallService) keeps the call alive backgrounded /
 * screen-off / swiped from Recents.
 */
export default function LiveCall({
  apiKey,
  onPhoneTask,
  voiceName,
  characterName,
  systemInstruction,
  onClose,
  controlMode = false,
}: {
  apiKey: string;
  onPhoneTask?: (text: string, signal: AbortSignal) => Promise<string>;
  voiceName: string;
  characterName: string;
  systemInstruction: string;
  /** Called with the finished transcript turns when the call ends. */
  onClose: (turns: CallTurn[]) => void;
  /** Control mode: compact transparent voice layer over the app on screen. */
  controlMode?: boolean;
}) {
  const control = controlMode || isControlModeLaunch();
  const [status, setStatus] = useState<CallStatus>('connecting');
  const [muted, setMuted] = useState(false);
  const [error, setError] = useState('');
  const [turns, setTurns] = useState<CallTurn[]>([]);
  const [partialUser, setPartialUser] = useState('');
  const [partialAssistant, setPartialAssistant] = useState('');
  const [micLevel, setMicLevel] = useState(0);
  const [spokenFraction, setSpokenFraction] = useState(0);

  const wsRef = useRef<WebSocket | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const ctxRef = useRef<AudioContext | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const sourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const readyRef = useRef(false); // setupComplete received
  const mutedRef = useRef(false);
  const endedRef = useRef(false); // user pressed end (vs. error/close)
  const pendingPcmRef = useRef<Int16Array>(new Int16Array(0));
  const playSourcesRef = useRef<Set<AudioBufferSourceNode>>(new Set());
  const nextPlayTimeRef = useRef(0);
  const turnsRef = useRef<CallTurn[]>([]);
  const partialUserRef = useRef('');
  const partialAssistantRef = useRef('');
  const transcriptRef = useRef<HTMLDivElement>(null);
  const statusRef = useRef<CallStatus>('connecting');
  statusRef.current = status;
  const receivedAudioSecRef = useRef(0); // reply audio received this turn
  const loudBuffersRef = useRef(0); // consecutive loud mic buffers (barge-in)
  const speakingSinceRef = useRef(0);
  const micLevelRef = useRef({ at: 0, value: 0 });

  useEffect(() => {
    transcriptRef.current?.scrollTo({ top: transcriptRef.current.scrollHeight });
  }, [turns, partialUser, partialAssistant]);

  const commitTurn = (role: 'user' | 'assistant') => {
    const ref = role === 'user' ? partialUserRef : partialAssistantRef;
    const text =
      role === 'user' ? cleanupTranscript(ref.current, true) : ref.current.trim();
    ref.current = '';
    if (role === 'user') setPartialUser('');
    else setPartialAssistant('');
    if (!text) return;
    turnsRef.current = [...turnsRef.current, { role, text }];
    setTurns(turnsRef.current);
  };

  const flushPlayback = () => {
    playSourcesRef.current.forEach((s) => {
      try {
        s.stop();
      } catch {
        /* already stopped */
      }
    });
    playSourcesRef.current.clear();
    if (ctxRef.current) nextPlayTimeRef.current = ctxRef.current.currentTime;
    if (readyRef.current) setStatus('listening');
  };

  const playPcmChunk = (b64: string) => {
    const ctx = ctxRef.current;
    if (!ctx) return;
    const bytes = base64ToBytes(b64);
    const samples = new Int16Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.length / 2));
    const buffer = ctx.createBuffer(1, samples.length, 24000);
    const channel = buffer.getChannelData(0);
    for (let i = 0; i < samples.length; i++) channel[i] = samples[i] / 0x8000;
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(ctx.destination);
    const startAt = Math.max(ctx.currentTime, nextPlayTimeRef.current);
    if (playSourcesRef.current.size === 0) speakingSinceRef.current = Date.now();
    receivedAudioSecRef.current += buffer.duration;
    source.start(startAt);
    nextPlayTimeRef.current = startAt + buffer.duration;
    playSourcesRef.current.add(source);
    setStatus('speaking');
    source.onended = () => {
      playSourcesRef.current.delete(source);
      if (playSourcesRef.current.size === 0 && readyRef.current && !endedRef.current) {
        receivedAudioSecRef.current = 0;
        setSpokenFraction(0);
        setStatus('listening');
      }
    };
  };

  const tasks = useRef(new Map<string, AbortController>());
  const teardown = () => {
    stopCallService();
    tasks.current.forEach(c => c.abort());
    tasks.current.clear();
    readyRef.current = false;
    processorRef.current?.disconnect();
    processorRef.current = null;
    sourceRef.current?.disconnect();
    sourceRef.current = null;
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    playSourcesRef.current.forEach((s) => {
      try {
        s.stop();
      } catch {
        /* already stopped */
      }
    });
    playSourcesRef.current.clear();
    if (wsRef.current && wsRef.current.readyState <= WebSocket.OPEN) {
      try {
        wsRef.current.close();
      } catch {
        /* already closed */
      }
    }
    wsRef.current = null;
    ctxRef.current?.close().catch(() => {});
    ctxRef.current = null;
  };

  const finish = () => {
    if (endedRef.current) return;
    endedRef.current = true;
    commitTurn('user');
    commitTurn('assistant');
    teardown();
    onClose(turnsRef.current);
  };


  const finishRef = useRef<() => void>(() => {});
  finishRef.current = finish;

  useEffect(() => {
    startCallService(`${characterName} call`, 'Connecting…');
    const offEnd = onCallEndRequested(() => finishRef.current());
    const offFocus = onCallAudioFocusLost(() => {
      if (statusRef.current === 'speaking') flushPlayback();
    });
    return () => {
      offEnd();
      offFocus();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    updateCallService(
      muted
        ? 'Muted'
        : status === 'speaking'
          ? `${characterName} is speaking`
          : status === 'connecting'
            ? 'Connecting…'
            : status === 'error'
              ? 'Call problem'
              : 'Listening…',
    );
  }, [status, muted, characterName]);

  // Text/voice sync: how much of the received reply audio has played.
  useEffect(() => {
    if (status !== 'speaking') return;
    const tick = () => {
      const ctx = ctxRef.current;
      const received = receivedAudioSecRef.current;
      if (!ctx || received <= 0) return;
      const remaining = Math.max(0, nextPlayTimeRef.current - ctx.currentTime);
      setSpokenFraction(Math.min(1, Math.max(0, (received - remaining) / received)));
    };
    tick();
    const id = setInterval(tick, 200);
    return () => clearInterval(id);
  }, [status]);

  useEffect(() => {
    let cancelled = false;

    const fail = (message: string) => {
      if (cancelled || endedRef.current) return;
      setError(message);
      setStatus('error');
      teardown();
    };

    const start = async () => {
      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        });
      } catch {
        fail(
          'Microphone access was blocked, so the call can’t start. Allow microphone permission for this site in your browser settings, then try again.',
        );
        return;
      }
      if (cancelled) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      streamRef.current = stream;

      const ctx = new AudioContext();
      ctxRef.current = ctx;
      await ctx.resume().catch(() => {});

      if (cancelled || endedRef.current) return;
      const ws = new WebSocket(
        `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=${encodeURIComponent(apiKey.trim())}`,
      );
      ws.binaryType = 'arraybuffer';
      wsRef.current = ws;

      ws.onopen = () => {
        ws.send(
          JSON.stringify({
            setup: {
              // gemini-live-1 is paid-tier only; gemini-4-live is the Live
              // model that works with a free Gemini API key.
              model: 'models/gemini-4-live',
              generationConfig: {
                responseModalities: ['AUDIO'],
                // UPPERCASE on BidiGenerateContent (lowercase closes with 1007).
                thinkingConfig: { thinkingLevel: 'MINIMAL' },
                speechConfig: {
                  voiceConfig: {
                    prebuiltVoiceConfig: { voiceName: voiceName || 'Kore' },
                  },
                },
              },
              systemInstruction: { parts: [{ text: systemInstruction }] },
              tools: onPhoneTask ? [{functionDeclarations: [{
                name: 'phone_task', description: 'Perform one explicitly requested Android task with Lydia.',
                parameters: {type:'OBJECT', properties:{request:{type:'STRING',description:'Exact user request'}},required:['request']},
              }]}] : undefined,
              inputAudioTranscription: {},
              outputAudioTranscription: {},
            },
          }),
        );
      };

      ws.onmessage = (event) => {
        let text: string;
        if (typeof event.data === 'string') text = event.data;
        else if (event.data instanceof ArrayBuffer) text = new TextDecoder().decode(event.data);
        else return;
        let msg: any;
        try {
          msg = JSON.parse(text);
        } catch {
          return;
        }

        if (msg.setupComplete) {
          readyRef.current = true;
          setStatus('listening');
          // Mic was live while connecting: send what was said already.
          flushPendingPcm();
          return;
        }

        if (cancelled || endedRef.current || ws !== wsRef.current) return;
        for (const id of msg.toolCallCancellation?.ids ?? []) tasks.current.get(id)?.abort();
        if (onPhoneTask && msg.toolCall?.functionCalls) {
          for (const {id,name,args} of msg.toolCall.functionCalls) {
            if (name !== 'phone_task' || !id || tasks.current.has(id) || typeof args?.request !== 'string') continue;
            const task = new AbortController();
            tasks.current.set(id, task);
            void onPhoneTask(args.request, task.signal)
              .catch(() => 'Could not complete the requested task.')
              .then(result => {
                if (!task.signal.aborted && ws.readyState === WebSocket.OPEN)
                  ws.send(JSON.stringify({toolResponse:{functionResponses:[{id,name,response:{result}}]}}));
              }).finally(() => tasks.current.delete(id));
          }
          return;
        }
        const content = msg.serverContent;
        if (!content) return;

        if (content.interrupted) {
          flushPlayback();
          commitTurn('assistant');
        }
        const inputText = content.inputTranscription?.text;
        if (typeof inputText === 'string' && inputText) {
          partialUserRef.current += inputText;
          setPartialUser(partialUserRef.current);
        }
        const outputText = content.outputTranscription?.text;
        if (typeof outputText === 'string' && outputText) {
          // She started answering, so your turn is done being transcribed.
          commitTurn('user');
          partialAssistantRef.current += outputText;
          setPartialAssistant(partialAssistantRef.current);
        }
        for (const part of content.modelTurn?.parts ?? []) {
          if (part?.inlineData?.data) playPcmChunk(part.inlineData.data);
        }
        if (content.turnComplete) {
          commitTurn('user');
          commitTurn('assistant');
        }
      };

      ws.onerror = () => {
        fail(
          'The live call connection hit a problem. Check your Gemini key in Settings → Providers, that the free live-call quota for today is not used up, and your connection — then try again. Local call (free, offline) always works in Settings → Models & voice.',
        );
      };
      ws.onclose = (event) => {
        if (endedRef.current || cancelled || ws !== wsRef.current) return;
        if (readyRef.current && event.code === 1000) {
          finish();
          return;
        }
        if (!readyRef.current || event.code !== 1000) {
          fail(
            'The live call ended unexpectedly. On the free tier this is often the daily live-session limit — or the Gemini key needs checking in Settings → Providers. Regular chat, voice messages and the free local call still work.',
          );
        }
      };

      const sendPcmChunk = (chunk: Int16Array) => {
        if (ws.readyState !== WebSocket.OPEN) return;
        ws.send(
          JSON.stringify({
            realtimeInput: {
              audio: {
                mimeType: 'audio/pcm;rate=16000',
                data: bytesToBase64(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)),
              },
            },
          }),
        );
      };
      const flushPendingPcm = () => {
        while (pendingPcmRef.current.length >= 1600) {
          const chunk = pendingPcmRef.current.slice(0, 1600);
          pendingPcmRef.current = pendingPcmRef.current.slice(1600);
          sendPcmChunk(chunk);
        }
      };

      // Mic capture -> 16 kHz PCM16, sent in ~100 ms chunks.
      const source = ctx.createMediaStreamSource(stream);
      sourceRef.current = source;
      const processor = ctx.createScriptProcessor(4096, 1, 1);
      processorRef.current = processor;
      processor.onaudioprocess = (e) => {
        const input = e.inputBuffer.getChannelData(0);
        let sum = 0;
        for (const v of input) sum += v * v;
        const rms = Math.sqrt(sum / input.length);
        // Throttle the orb level updates to ~10/s; per-buffer state updates
        // re-rendered the whole call screen every 90 ms.
        const level = Math.min(1, rms * 4);
        const nowMs = Date.now();
        if (nowMs - micLevelRef.current.at >= 100 && Math.abs(level - micLevelRef.current.value) >= 0.03) {
          micLevelRef.current.at = nowMs;
          micLevelRef.current.value = level;
          setMicLevel(level);
        }

        // Local barge-in: sustained loud speech over her playback
        // (echo cancellation is on, so this is the user, not the
        // speaker) flushes her audio immediately instead of waiting
        // for the server's interrupted signal.
        if (
          playSourcesRef.current.size > 0 &&
          !mutedRef.current &&
          Date.now() - speakingSinceRef.current > 400 &&
          rms > 0.12
        ) {
          loudBuffersRef.current++;
          if (loudBuffersRef.current >= 3) {
            loudBuffersRef.current = 0;
            flushPlayback();
            commitTurn('assistant');
          }
        } else {
          loudBuffersRef.current = 0;
        }

        if (mutedRef.current) return;
        const pcm = downsampleToPcm16(input, ctx.sampleRate);
        const merged = new Int16Array(pendingPcmRef.current.length + pcm.length);
        merged.set(pendingPcmRef.current);
        merged.set(pcm, pendingPcmRef.current.length);
        // While connecting, buffer up to ~5 s so opening words survive;
        // drop the oldest audio beyond that.
        pendingPcmRef.current =
          merged.length > 80000 ? merged.slice(merged.length - 80000) : merged;
        // 1600 samples = 100 ms at 16 kHz.
        if (readyRef.current) flushPendingPcm();
      };
      source.connect(processor);
      // ScriptProcessor only runs when connected to the destination; route it
      // through a silent gain so we don't hear our own mic.
      const silent = ctx.createGain();
      silent.gain.value = 0;
      processor.connect(silent);
      silent.connect(ctx.destination);
    };

    start().catch(() => fail("Audio setup failed. Check the microphone and retry."));
    return () => {
      cancelled = true;
      teardown();
    };
    // Run once per call overlay mount; props are captured at call start.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const toggleMute = () => {
    mutedRef.current = !mutedRef.current;
    setMuted(mutedRef.current);
    if (mutedRef.current) {
      setMicLevel(0);
      pendingPcmRef.current = new Int16Array(0);
    }
  };

  const orbState: OrbState =
    status === 'speaking' ? 'speaking' : status === 'listening' ? 'listening' : 'thinking';
  const statusText =
    status === 'connecting'
      ? `Connecting to ${characterName}…`
      : status === 'error'
        ? 'Call problem'
        : muted
          ? 'Muted — tap the mic to unmute'
          : status === 'speaking'
            ? `${characterName} is speaking — just talk to interrupt`
            : 'Listening — go ahead and talk';

  const interrupt = () => {
    if (status === 'speaking') {
      flushPlayback();
      commitTurn('assistant');
    }
  };

  if (control) {
    return (
      <div className="voice-screen voice-control fixed inset-0 z-50 flex flex-col">
        <ControlEdgeGlow />
        <header className="voice-live-head">
          <span className="voice-live-dot" aria-hidden="true" />
          <h2 className="voice-live-title">Live with {characterName}</h2>
          <button className="voice-live-x" onClick={finish} aria-label="End call">
            <XIcon size={18} />
          </button>
        </header>
        <div ref={transcriptRef} className="voice-live-scroll space-y-3" aria-label="Call transcript">
          {turns.map((t, i) => (
            <p key={i} className={t.role === 'user' ? 'voice-live-user' : 'voice-live-reply'}>
              {t.text}
            </p>
          ))}
          {partialAssistant && (
            <p className="voice-live-reply opacity-80">
              {spokenFraction > 0 && spokenFraction < 1 ? (
                <>
                  <span>{partialAssistant.slice(0, Math.floor(partialAssistant.length * spokenFraction))}</span>
                  <span className="opacity-55">
                    {partialAssistant.slice(Math.floor(partialAssistant.length * spokenFraction))}
                  </span>
                </>
              ) : (
                partialAssistant
              )}
            </p>
          )}
          {partialUser && <p className="voice-live-user opacity-70">{partialUser}</p>}
          {!partialUser && !partialAssistant && turns.length === 0 && status !== 'error' && (
            <p className="voice-live-hint">
              Listening. Talk freely — “nevermind” cancels, “instead…” changes the plan.
            </p>
          )}
          {status === 'connecting' && turns.length === 0 && (
            <p className="voice-live-hint">Connecting…</p>
          )}
          {error && <p className="voice-live-error">{error}</p>}
        </div>
        <div className="voice-live-bottom">
          <p className="voice-live-status" aria-live="polite">
            {statusText}
          </p>
          <div className="voice-live-bar">
            {readyRef.current && wsRef.current ? (
              <LiveVision socket={wsRef.current}>
                <button className="shrink-0 rounded-full" onClick={interrupt} aria-label="Interrupt">
                  <Orb state={orbState} level={muted ? 0 : micLevel} size={64} />
                </button>
              </LiveVision>
            ) : (
              <button className="shrink-0 rounded-full" onClick={interrupt} aria-label="Interrupt">
                <Orb state={orbState} level={0} size={64} />
              </button>
            )}
            <CallControls
              muted={muted}
              toggle={toggleMute}
              finish={finish}
              interrupt={status === 'speaking' ? interrupt : undefined}
            />
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="voice-screen fixed inset-0 z-50 overflow-y-auto bg-night-950/97 backdrop-blur flex flex-col items-center px-5 pb-[max(1.5rem,env(safe-area-inset-bottom))] pt-[max(1.5rem,env(safe-area-inset-top))]">
      <p className="text-sm text-neutral-400">Live call</p>
      <h2 className="text-2xl font-bold mt-1">{characterName}</h2>
      {readyRef.current && wsRef.current ? (
        <LiveVision socket={wsRef.current}>
          <Orb state={orbState} level={muted ? 0 : micLevel} size={320} />
        </LiveVision>
      ) : <Orb state={orbState} level={0} size={320} />}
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
        {partialUser && (
          <div className="flex justify-end">
            <p className="max-w-[85%] rounded-2xl rounded-br-md px-3.5 py-2 text-[14.5px] leading-relaxed bg-neutral-600/60 text-white">
              {cleanupTranscript(partialUser, false)}
            </p>
          </div>
        )}
        {partialAssistant && (
          <div className="flex justify-start">
            <p className="max-w-[85%] rounded-2xl rounded-bl-md px-3.5 py-2 text-[14.5px] leading-relaxed bg-night-850/70 border border-neutral-500/20">
              {spokenFraction > 0 && spokenFraction < 1 ? (
                <>
                  <span>
                    {partialAssistant.slice(
                      0,
                      Math.floor(partialAssistant.length * spokenFraction),
                    )}
                  </span>
                  <span className="opacity-55">
                    {partialAssistant.slice(
                      Math.floor(partialAssistant.length * spokenFraction),
                    )}
                  </span>
                </>
              ) : (
                partialAssistant
              )}
            </p>
          </div>
        )}
        {turns.length === 0 && !partialUser && !partialAssistant && status !== 'error' && (
          <p className="text-center text-neutral-500 text-sm pt-2">
            Say hi — what you both say will show up here, and the transcript is saved
            to your chat when you hang up.
          </p>
        )}
      </div>

      <CallControls muted={muted} toggle={toggleMute} finish={finish} />
      <p className="mt-3 text-xs text-neutral-500">
        Talk over her to interrupt — keeps going if you leave the app. Muting the mic
        leaves video sharing on. Free tier: about 20 live sessions a day.
      </p>
    </div>
  );
}
