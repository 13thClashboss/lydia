import { useCallback, useEffect, useRef, useState } from 'react';
import {
  executeDeviceCommand,
  parseDeviceCommand,
  type DeviceCommand,
} from './deviceControl';
import { hasDeviceRecognition, speakDevice, startDeviceRecognition } from './deviceVoice';
import { setCarMode, tryRunRoutinePhrase, listNotifications } from './automation';
import { MicIcon, XIcon } from './icons';

/**
 * Phase 6: Car Mode — one huge talk button, huge quick actions, spoken
 * replies, nothing that needs reading small text or precise taps.
 *
 * Voice flow: tap the big button → speak → routines and device commands
 * run instantly on-device; anything else is handed to `onCommand` (the
 * chat brain) if the host app provided one. Call/text and Tier 2
 * routines get a big Yes/No confirmation instead of running silently.
 *
 * While mounted it sets the native car-mode flag (AutomationPlugin) and
 * holds a screen wake lock; both are released on exit/unmount.
 */
export interface CarModeProps {
  onExit: () => void;
  /**
   * Handles transcripts that matched no routine/device command (e.g.
   * route to the chat brain). Return text to display + speak, or void.
   */
  onCommand?: (transcript: string) => Promise<string | void> | string | void;
  characterName?: string;
}

type Phase = 'idle' | 'listening' | 'working' | 'confirm';

export default function CarMode({ onExit, onCommand, characterName = 'Lydia' }: CarModeProps) {
  const [phase, setPhase] = useState<Phase>('idle');
  const [transcript, setTranscript] = useState('');
  const [reply, setReply] = useState('Tap the big button and talk.');
  const [confirmPrompt, setConfirmPrompt] = useState('');
  const recognitionRef = useRef<{ stop: () => void } | null>(null);
  const confirmResolveRef = useRef<((ok: boolean) => void) | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    setCarMode(true).catch(() => {});
    let wakeLock: { release: () => Promise<void> } | null = null;
    const nav = navigator as Navigator & {
      wakeLock?: { request: (type: 'screen') => Promise<{ release: () => Promise<void> }> };
    };
    nav.wakeLock
      ?.request('screen')
      .then((lock) => {
        if (mountedRef.current) wakeLock = lock;
        else lock.release().catch(() => {});
      })
      .catch(() => {});
    return () => {
      mountedRef.current = false;
      recognitionRef.current?.stop();
      confirmResolveRef.current?.(false);
      wakeLock?.release().catch(() => {});
      setCarMode(false).catch(() => {});
    };
  }, []);

  const say = useCallback(async (text: string) => {
    if (!mountedRef.current) return;
    setReply(text);
    await speakDevice(text).catch(() => false);
  }, []);

  const askConfirm = useCallback((prompt: string): Promise<boolean> => {
    return new Promise((resolve) => {
      confirmResolveRef.current = resolve;
      setConfirmPrompt(prompt);
      setPhase('confirm');
      speakDevice(prompt).catch(() => false);
    });
  }, []);

  const answerConfirm = useCallback((ok: boolean) => {
    const resolve = confirmResolveRef.current;
    confirmResolveRef.current = null;
    setConfirmPrompt('');
    setPhase('working');
    resolve?.(ok);
  }, []);

  const handleTranscript = useCallback(
    async (text: string) => {
      setTranscript(text);
      setPhase('working');
      try {
        // 1. Routine trigger phrase?
        const routineResults = await tryRunRoutinePhrase(text, askConfirm);
        if (routineResults) {
          await say(routineResults.join(' '));
          return;
        }
        // 2. Instant device command?
        const parsed = parseDeviceCommand(text);
        if (parsed) {
          if (parsed.needsConfirm) {
            const ok = await askConfirm(
              parsed.confirmPrompt ?? 'Should I do that?',
            );
            if (!ok) {
              await say('Okay, cancelled.');
              return;
            }
          }
          await say(await executeDeviceCommand(parsed.command));
          return;
        }
        // 3. Hand off to the chat brain if the host wired one up.
        if (onCommand) {
          const answer = await onCommand(text);
          await say(answer || 'Done.');
          return;
        }
        await say("I didn't catch a driving command. Try \"play music\" or a routine name.");
      } catch (e) {
        await say(e instanceof Error ? e.message : 'That did not work.');
      } finally {
        if (mountedRef.current) setPhase('idle');
      }
    },
    [askConfirm, onCommand, say],
  );

  const toggleListening = useCallback(async () => {
    if (phase === 'listening') {
      recognitionRef.current?.stop();
      return;
    }
    if (phase !== 'idle') return;
    if (!hasDeviceRecognition()) {
      await say('Voice input is not available on this device.');
      return;
    }
    const recognition = startDeviceRecognition();
    if (!recognition) {
      await say('Voice input is not available on this device.');
      return;
    }
    recognitionRef.current = recognition;
    setTranscript('');
    setReply('Listening…');
    setPhase('listening');
    const heard = await recognition.result;
    recognitionRef.current = null;
    if (!mountedRef.current) return;
    if (!heard) {
      setPhase('idle');
      await say("I didn't hear anything. Tap and try again.");
      return;
    }
    await handleTranscript(heard);
  }, [handleTranscript, phase, say]);

  const quickAction = useCallback(
    async (command: DeviceCommand) => {
      if (phase !== 'idle') return;
      setPhase('working');
      try {
        await say(await executeDeviceCommand(command));
      } catch (e) {
        await say(e instanceof Error ? e.message : 'That did not work.');
      } finally {
        if (mountedRef.current) setPhase('idle');
      }
    },
    [phase, say],
  );

  const readNotifications = useCallback(async () => {
    if (phase !== 'idle') return;
    setPhase('working');
    try {
      const notifications = (await listNotifications({ limit: 5, activeOnly: true }))
        .filter((n) => !n.ongoing);
      if (notifications.length === 0) {
        await say('No new notifications.');
      } else {
        const spoken = notifications
          .slice(0, 3)
          .map((n) => `${n.appLabel}: ${n.title}${n.text ? `. ${n.text}` : ''}`)
          .join(' Next: ');
        await say(
          `${notifications.length} notification${notifications.length === 1 ? '' : 's'}. ${spoken}`,
        );
      }
    } catch (e) {
      await say(e instanceof Error ? e.message : 'Could not read notifications.');
    } finally {
      if (mountedRef.current) setPhase('idle');
    }
  }, [phase, say]);

  const exit = useCallback(() => {
    recognitionRef.current?.stop();
    setCarMode(false).catch(() => {});
    onExit();
  }, [onExit]);

  const quickButton =
    'min-h-24 rounded-3xl bg-night-800 border border-night-700 text-2xl font-semibold text-neutral-100 active:bg-night-700 disabled:opacity-40 px-4 py-5';

  return (
    <div className="fixed inset-0 z-50 bg-night-950 flex flex-col px-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] pt-[max(1.25rem,env(safe-area-inset-top))]">
      <div className="flex items-center justify-between">
        <div>
          <p className="text-lg text-neutral-400">Car Mode</p>
          <h2 className="text-3xl font-bold text-neutral-50">{characterName}</h2>
        </div>
        <button
          type="button"
          onClick={exit}
          aria-label="Exit Car Mode"
          className="min-h-20 min-w-20 rounded-3xl bg-night-800 border border-night-700 text-neutral-100 flex items-center justify-center active:bg-night-700"
        >
          <XIcon size={36} />
        </button>
      </div>

      <div className="flex-1 flex flex-col items-center justify-center gap-5 py-6" aria-live="polite">
        {transcript && phase !== 'confirm' && (
          <p className="text-2xl text-neutral-300 text-center">“{transcript}”</p>
        )}
        <p className="text-3xl font-semibold text-neutral-50 text-center leading-snug">
          {phase === 'confirm' ? confirmPrompt : reply}
        </p>

        {phase === 'confirm' ? (
          <div className="grid grid-cols-2 gap-4 w-full mt-4">
            <button
              type="button"
              onClick={() => answerConfirm(true)}
              className="min-h-32 rounded-3xl bg-neutral-500 text-4xl font-bold text-white active:bg-neutral-400"
            >
              Yes
            </button>
            <button
              type="button"
              onClick={() => answerConfirm(false)}
              className="min-h-32 rounded-3xl bg-night-800 border border-night-700 text-4xl font-bold text-neutral-100 active:bg-night-700"
            >
              No
            </button>
          </div>
        ) : (
          <button
            type="button"
            onClick={toggleListening}
            disabled={phase === 'working'}
            aria-label={phase === 'listening' ? 'Stop listening' : 'Tap and talk'}
            className={`mt-4 h-56 w-56 rounded-full flex flex-col items-center justify-center gap-2 text-2xl font-bold text-white disabled:opacity-50 ${
              phase === 'listening'
                ? 'bg-neutral-500 animate-pulse'
                : 'bg-neutral-500 active:bg-neutral-400'
            }`}
          >
            <MicIcon size={72} />
            {phase === 'listening' ? 'Listening…' : phase === 'working' ? 'Working…' : 'Tap & talk'}
          </button>
        )}
      </div>

      <div className="grid grid-cols-2 gap-4">
        <button
          type="button"
          className={quickButton}
          disabled={phase !== 'idle'}
          onClick={() => quickAction({ kind: 'playMusic' })}
        >
          ▶ Play music
        </button>
        <button
          type="button"
          className={quickButton}
          disabled={phase !== 'idle'}
          onClick={() => quickAction({ kind: 'media', action: 'pause' })}
        >
          ❚❚ Pause
        </button>
        <button
          type="button"
          className={quickButton}
          disabled={phase !== 'idle'}
          onClick={() => quickAction({ kind: 'media', action: 'next' })}
        >
          Next track
        </button>
        <button
          type="button"
          className={quickButton}
          disabled={phase !== 'idle'}
          onClick={readNotifications}
        >
          Notifications
        </button>
      </div>
    </div>
  );
}
