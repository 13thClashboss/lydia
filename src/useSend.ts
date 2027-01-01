import { useCallback, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import type { Attachment } from './attachments';
import {
  askGeminiAbout,
  chatWithFallback,
  generateImage,
  hasGeminiKey,
  hasUsableChatProvider,
} from './api';
import { classifyIntent, isCompoundPhoneTask, prefersCloud } from './router';
import {
  DeviceCommand,
  ParsedCommand,
  executeDeviceCommand,
  extractToolCalls,
  hasDeviceControl,
  learnSkill,
  matchLearnedSkill,
  parseDeviceCommands,
  recordSkillUse,
} from './deviceControl';
import {
  AgentLogEntry,
  describeBrowseAction,
  extractBrowseCalls,
  formatSnapshotForModel,
  getDomSnapshot,
  isPasswordField,
  isSensitiveAction,
  makeLog,
  nativeBrowseExecutor,
  waitForBrowserSettled,
} from './browserAgent';
import {
  ContactCandidate,
  extractPhoneCalls,
  getPhoneControlStatus,
  hasPhoneControl,
  openPhoneAccessibilitySettings,
  runPhoneAgentLoop,
} from './phone';
import {
  ScreenSnapshot,
  actOnScreen,
  describeRoutine,
  listNotifications,
  listRoutines,
  runRoutine,
  snapshotToPrompt,
  snapshotUnderPanel,
  tryRunRoutinePhrase,
} from './automation';
import { speechQueue } from './voiceFlow';
import { hasDeviceRecognition, startDeviceRecognition } from './deviceVoice';
import { isNativeApp, localDownloaded, refreshLocalState } from './localModel';
import { createFrameCoalescer } from './perf';
import { makeLocalTools } from './sendLocal';
import { runChatTurn } from './sendAgent';
import { Chat, Memory, Message, OrbState, Settings, uid } from './types';
import {
  EXTRA_TOOL,
  buildSystemPrompt,
  extractMemories,
  routedLabel,
  stripToolMarkup,
  toolResultFailed,
} from './AppShared';

export type PendingConfirm = {
  command: DeviceCommand;
  prompt: string;
  /** Rest of a compound command, run after this one is confirmed. */
  rest?: ParsedCommand[];
};

export type SendDeps = {
  busy: boolean;
  activeChatId: string | null;
  chats: Chat[];
  pendingConfirm: PendingConfirm | null;
  settingsRef: MutableRefObject<Settings>;
  memoriesRef: MutableRefObject<Memory[]>;
  abortRef: MutableRefObject<AbortController | null>;
  phoneConfirmRef: MutableRefObject<((ok: boolean) => void) | null>;
  phoneChoiceRef: MutableRefObject<((c: ContactCandidate | null) => void) | null>;
  speak: (text: string) => Promise<void>;
  stopSpeaking: () => void;
  pushBrowserLog: (e: AgentLogEntry) => void;
  setChats: Dispatch<SetStateAction<Chat[]>>;
  setActiveChatId: Dispatch<SetStateAction<string | null>>;
  setAttachment: Dispatch<SetStateAction<Attachment | undefined>>;
  setInput: Dispatch<SetStateAction<string>>;
  setBusy: Dispatch<SetStateAction<boolean>>;
  setOrbState: Dispatch<SetStateAction<OrbState>>;
  setNotice: Dispatch<SetStateAction<string>>;
  setMemories: Dispatch<SetStateAction<Memory[]>>;
  setPendingConfirm: Dispatch<SetStateAction<PendingConfirm | null>>;
  setPendingPhoneConfirm: Dispatch<SetStateAction<string | null>>;
  setPendingPhoneChoice: Dispatch<SetStateAction<ContactCandidate[] | null>>;
  setBrowserOpen: Dispatch<SetStateAction<boolean>>;
  setBrowserTarget: Dispatch<SetStateAction<{ url?: string; query?: string }>>;
};

/**
 * Chat send pipeline, kept out of App.tsx so the screen file stays small:
 * instant device/routine/skill paths, the compound phone-task route, the
 * streaming agent loop (frame-coalesced patches, memo rows), and the
 * phone loop planner with its phone-only system prompt.
 */
export function useSend(deps: SendDeps) {
  const {
    busy,
    activeChatId,
    chats,
    pendingConfirm,
    settingsRef,
    memoriesRef,
    abortRef,
    phoneConfirmRef,
    phoneChoiceRef,
    speak,
    stopSpeaking,
    pushBrowserLog,
    setChats,
    setActiveChatId,
    setAttachment,
    setInput,
    setBusy,
    setOrbState,
    setNotice,
    setMemories,
    setPendingConfirm,
    setPendingPhoneConfirm,
    setPendingPhoneChoice,
    setBrowserOpen,
    setBrowserTarget,
  } = deps;
  return useCallback(
    async (rawText: string, viaVoice = false, file?: Attachment) => {
      const text = rawText.trim();
      if (!text || busy) return;

      // Jarvis device commands run locally, instantly, no model/quota —
      // and work even with no chat provider set up.
      const { appendExchange, runDeviceCommand, runDeviceCommands, runPhoneLoop } = makeLocalTools({
        text, viaVoice, file, activeChatId, chats, settingsRef,
        phoneConfirmRef, phoneChoiceRef, speak, stopSpeaking, pushBrowserLog,
        setChats, setActiveChatId, setInput, setNotice, setPendingConfirm,
        setPendingPhoneConfirm, setPendingPhoneChoice, setBrowserOpen, setBrowserTarget,
      });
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
    stopSpeaking();
    abortRef.current = controller;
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
      const { command, rest } = pendingConfirm;
      setPendingConfirm(null);
      if (rest && rest.length) {
        await runDeviceCommands([
          { command, needsConfirm: false },
          ...rest,
        ]);
      } else {
        await runDeviceCommand(command);
      }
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
  // Multi-step task inside another app ("open facebook navigate
  // marketplace tab search cars"): straight to the accessibility
  // phone loop. Not chat (the model tends to emit one openApp and
  // stop), not the instant parser (it can only open the app), and
  // not a learned single-step skill replay.
  if (hasPhoneControl() && isCompoundPhoneTask(text)) {
    stopSpeaking();
    setInput('');
    setBusy(true);
    setOrbState('thinking');
    const controller = new AbortController();
    abortRef.current = controller;
    const speakIfWanted = async (line: string) => {
      const s = settingsRef.current;
      if (s.replyStyle === 'always' || (viaVoice && s.replyStyle !== 'never')) {
        await speak(line).catch(() => {});
      }
    };
    try {
      // The loop cannot see or tap anything without the
      // accessibility service — check before starting it, and if
      // it's off, open the settings page with the exact steps
      // instead of failing mid-task.
      const status = await getPhoneControlStatus().catch(() => null);
      if (!status?.accessibility.enabled || !status.accessibility.running) {
        let opened = true;
        try {
          await openPhoneAccessibilitySettings();
        } catch {
          opened = false;
        }
        const steps = [
          status?.accessibility.enabled
            ? "Lydia's accessibility service is switched on but not running yet, and I need it running to tap and search inside other apps."
            : "I need Lydia's accessibility service turned on first — without it I can't see or tap inside other apps, so I can't do that multi-step task yet.",
          '',
          opened
            ? 'I opened Android Accessibility settings for you. Then:'
            : 'Open Android Settings → Accessibility, then:',
          '1. Tap **Installed apps** (on some phones it says **Installed services**).',
          '2. Tap **Lydia**.',
          status?.accessibility.enabled
            ? '3. Turn **Use Lydia** off, then back on (it may say **Use service**).'
            : '3. Turn on **Use Lydia** (it may say **Use service**).',
          '4. Tap **Allow** / **OK** on the confirmation.',
          `5. Come back here and ask me again: “${text}”`,
        ].join('\n');
        appendExchange(steps, 'Phone control');
        await speakIfWanted(
          "I need Lydia's accessibility service turned on first. I opened Accessibility settings — the exact steps are in the chat.",
        );
        return;
      }
      if (!hasUsableChatProvider(settingsRef.current)) {
        await refreshLocalState().catch(() => {});
      }
      if (!hasUsableChatProvider(settingsRef.current)) {
        appendExchange(
          'I can do that on your phone, but the phone loop needs a model to plan each step and no chat provider is set up yet. Choose one in Settings → Providers, then ask me again.',
          'Phone control',
        );
        return;
      }
      const phoneResult = await runPhoneLoop(text, controller);
      const reply =
        stripToolMarkup(phoneResult.text) ||
        (phoneResult.status === 'done'
          ? 'Done.'
          : `Phone control stopped (${phoneResult.status}) after ${phoneResult.steps} steps.`);
      appendExchange(reply, 'Phone control');
      await speakIfWanted(reply);
    } catch (e: any) {
      appendExchange(
        controller.signal.aborted
          ? 'Stopped.'
          : stripToolMarkup(e?.message ?? '') || 'Phone control failed.',
        'Phone control',
      );
    } finally {
      abortRef.current = null;
      setBusy(false);
      setOrbState('idle');
    }
    return;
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
  // Compound-aware instant parser: every part must parse, otherwise
  // the whole ask goes to the model/agent loop (never half-run).
  const deviceCmds = hasDeviceControl() ? parseDeviceCommands(text) : [];
  if (deviceCmds.length) {
    await runDeviceCommands(deviceCmds);
    return;
  }

      await runChatTurn({
        text, viaVoice, activeChatId, chats, settingsRef, memoriesRef, abortRef,
        speak, stopSpeaking, pushBrowserLog, setChats, setActiveChatId, setAttachment,
        setInput, setBusy, setOrbState, setNotice, setMemories, setPendingConfirm,
        setBrowserOpen, runPhoneLoop,
      });
    },
    [busy, activeChatId, chats, pendingConfirm, speak, stopSpeaking, pushBrowserLog],
  );
}
