import type { Attachment } from './attachments';
import type { Dispatch, MutableRefObject, SetStateAction } from 'react';
import {
  DeviceCommand,
  ParsedCommand,
  executeDeviceCommand,
} from './deviceControl';
import { AgentLogEntry, makeLog } from './browserAgent';
import { ContactCandidate, runPhoneAgentLoop } from './phone';
import { chatWithFallback } from './api';
import { hasDeviceRecognition, startDeviceRecognition } from './deviceVoice';
import { PHONE_LOOP_SYSTEM } from './phone/prompt';
import { debugLog } from './debugLog';
import { Chat, Message, Settings, uid } from './types';

export type LocalToolsDeps = {
  text: string;
  viaVoice: boolean;
  file?: Attachment;
  activeChatId: string | null;
  chats: Chat[];
  settingsRef: MutableRefObject<Settings>;
  phoneConfirmRef: MutableRefObject<((ok: boolean) => void) | null>;
  phoneChoiceRef: MutableRefObject<((c: ContactCandidate | null) => void) | null>;
  speak: (text: string) => Promise<void>;
  stopSpeaking: () => void;
  pushBrowserLog: (e: AgentLogEntry) => void;
  setChats: Dispatch<SetStateAction<Chat[]>>;
  setActiveChatId: Dispatch<SetStateAction<string | null>>;
  setInput: Dispatch<SetStateAction<string>>;
  setNotice: Dispatch<SetStateAction<string>>;
  setPendingConfirm: Dispatch<SetStateAction<{ command: DeviceCommand; prompt: string; rest?: ParsedCommand[] } | null>>;
  setPendingPhoneConfirm: Dispatch<SetStateAction<string | null>>;
  setPendingPhoneChoice: Dispatch<SetStateAction<ContactCandidate[] | null>>;
  setBrowserOpen: Dispatch<SetStateAction<boolean>>;
  setBrowserTarget: Dispatch<SetStateAction<{ url?: string; query?: string }>>;
};

/**
 * Local tools for one send: the instant device/browser command helpers and
 * the visible accessibility phone loop (with its phone-only planner prompt).
 */
export function makeLocalTools(ctx: LocalToolsDeps) {
  const {
    text,
    viaVoice,
    file,
    activeChatId,
    chats,
    settingsRef,
    phoneConfirmRef,
    phoneChoiceRef,
    speak,
    stopSpeaking,
    pushBrowserLog,
    setChats,
    setActiveChatId,
    setInput,
    setNotice,
    setPendingConfirm,
    setPendingPhoneConfirm,
    setPendingPhoneChoice,
    setBrowserOpen,
    setBrowserTarget,
  } = ctx;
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
  /**
   * Compound commands ("flashlight on then set a timer…"): run each
   * part in order, one combined reply. A part that needs confirmation
   * (call/text) pauses the queue — yes runs it and the rest, no
   * cancels the rest. Nothing after a confirm runs unconfirmed.
   */
  const runDeviceCommands = async (list: ParsedCommand[]): Promise<void> => {
    const results: string[] = [];
    let browserNote = '';
    for (let i = 0; i < list.length; i++) {
      const part = list[i];
      if (part.needsConfirm) {
        const prompt = part.confirmPrompt ?? 'Do it?';
        setPendingConfirm({
          command: part.command,
          prompt,
          rest: list.slice(i + 1),
        });
        setInput('');
        appendExchange([...results, prompt].filter(Boolean).join(' '));
        const s = settingsRef.current;
        if (s.replyStyle === 'always' || (viaVoice && s.replyStyle !== 'never')) {
          await speak(prompt);
        }
        return;
      }
      const command = part.command;
      if (command.kind === 'search' || command.kind === 'openBrowser') {
        setBrowserTarget(command.kind === 'search' ? { query: command.query } : {});
        setBrowserOpen(true);
        browserNote = command.kind === 'search'
          ? `Searching for "${command.query}" in my browser — watch me, tap the page to take over.`
          : 'Opening my browser — tap the page anytime to take over.';
        continue;
      }
      try {
        results.push(await executeDeviceCommand(command));
      } catch (e: any) {
        results.push(e?.message ?? 'That device command failed.');
      }
    }
    stopSpeaking();
    setInput('');
    const reply = [...results, browserNote].filter(Boolean).join(' ');
    appendExchange(reply, browserNote && results.length === 0 ? 'Browser' : 'Device control');
    const s = settingsRef.current;
    if (reply && (s.replyStyle === 'always' || (viaVoice && s.replyStyle !== 'never'))) {
      await speak(reply);
    }
  };
  /**
   * The visible accessibility phone loop, shared by the direct
   * compound-task route below and the chat agent loop's phone
   * tool: the model plans each step from a fresh screen snapshot;
   * native enforces pause/takeover/kill switch, hard-manual
   * payment/password/code blocks, and the approved-draft gate
   * before any Send tap.
   */
  const runPhoneLoop = (goal: string, controller: AbortController) =>
    runPhoneAgentLoop({
      goal,
      askModel: async (prompt) => {
        // Minimal phone-only system prompt: generic tool instructions
        // made small models emit open_app/tap instead of phone markers.
        const r = await chatWithFallback(
          settingsRef.current,
          PHONE_LOOP_SYSTEM,
          [{ role: 'user', content: prompt }],
          () => {},
          (label) => setNotice(`First choice hit a limit — switched to ${label}.`),
          controller.signal,
          { preferCloud: true },
        );
        return r.text;
      },
      onLog: (entry) => {
        debugLog('phone', `${entry.kind}: ${entry.text}`);
        pushBrowserLog(
          makeLog(
            entry.kind === 'error'
              ? 'error'
              : entry.kind === 'done'
                ? 'done'
                : entry.kind === 'pause'
                  ? 'takeover'
                  : entry.kind === 'act'
                    ? 'action'
                    : 'info',
            entry.text,
          ),
        );
      },
      confirm: (prompt) =>
        new Promise<boolean>((resolve) => {
          phoneConfirmRef.current = resolve;
          setPendingPhoneConfirm(prompt);
          controller.signal.addEventListener(
            'abort',
            () => {
              if (phoneConfirmRef.current === resolve) {
                phoneConfirmRef.current = null;
                setPendingPhoneConfirm(null);
                resolve(false);
              }
            },
            { once: true },
          );
        }),
      // Voice draft approval only when this request came in by
      // voice: speak the exact readback, approve only on an
      // explicit spoken yes. Overlay / in-app approval races in
      // parallel either way. Returning false discards, so never
      // pass this without a real listen.
      ...(viaVoice && hasDeviceRecognition()
        ? {
            approveDraft: async (_draft: unknown, readback: string) => {
              await speak(readback);
              const rec = startDeviceRecognition();
              if (!rec) return false;
              const heard = await rec.result;
              return !!heard && /^(yes|yeah|yep|approve|send it|do it)[.!]?$/i.test(heard.trim());
            },
            approvalSource: 'voice' as const,
          }
        : {}),
      chooseCandidate: (candidates) =>
        new Promise<ContactCandidate | null>((resolve) => {
          phoneChoiceRef.current = resolve;
          setPendingPhoneChoice(candidates);
          controller.signal.addEventListener(
            'abort',
            () => {
              if (phoneChoiceRef.current === resolve) {
                phoneChoiceRef.current = null;
                setPendingPhoneChoice(null);
                resolve(null);
              }
            },
            { once: true },
          );
        }),
      signal: controller.signal,
    });
  return { appendExchange, runDeviceCommand, runDeviceCommands, runPhoneLoop };
}
