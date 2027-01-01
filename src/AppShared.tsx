import { memo } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import Orb from './Orb';
import { SettingsTab } from './Settings';
import { toolsPrompt } from './agent';
import { hasPhoneControl, phoneToolPrompt, stripPhoneMarkers } from './phone';
import { stripBrowseMarkers } from './browserAgent';
import { stripToolMarkers } from './deviceControl';
import { isNativeApp } from './localModel';
import { Memory, Message, Settings } from './types';
import { BrainIcon, StopIcon, VolumeIcon } from './icons';

const MEMORY_MARKER = /\[\[REMEMBER:\s*([^\]]+)\]\]/g;

/** Strip [[REMEMBER: ...]] markers from model text; return clean + facts. */
export function extractMemories(text: string): { clean: string; saved: string[] } {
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

/** Panel/screen tools from the main branch's agent loop (see toolsPrompt). */
export const EXTRA_TOOL = /\[\[TOOL:(notifications|routines|routine|screen|tap|scroll)(?: (?:id|index|direction)=([^\]]+))?\]\]/g;

/**
 * Visible text from raw model output: every known tool/memory marker
 * stripped, plus any other [[…]] marker (complete or cut off at the
 * end of a stream). Final-content fallbacks must go through this —
 * raw result/streamed text can be nothing but a tool marker, and
 * showing that markup to the user is never right.
 */
export function stripToolMarkup(text: string): string {
  return stripPhoneMarkers(stripBrowseMarkers(stripToolMarkers(extractMemories(text).clean)))
    .replace(EXTRA_TOOL, '')
    .replace(/\[\[[^\]]*\]\]/g, '')
    .replace(/\[\[[^\]]*$/s, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function buildSystemPrompt(settings: Settings, memories: Memory[], live = false): string {
  const memoryBlock =
    memories.length > 0
      ? `\n\nThings you remember about the user (use naturally, don't recite):\n${memories
          .map((m) => `- ${m.text}`)
          .join('\n')}`
      : '';
  return `${settings.character.personality}

${live ? (isNativeApp() ? 'Use the phone_task function for Android actions the user explicitly requests. Wait for its result before claiming success.' : '') : `${toolsPrompt()}${hasPhoneControl() ? `\n\n${phoneToolPrompt()}` : ''}`}

Memory: when the user asks you to remember something, or shares an important lasting fact about themselves, end your reply with a line like [[REMEMBER: the fact, in third person]]. Only save lasting facts, not small talk. Never mention this marker system.${memoryBlock}`;
}

const INTENT_LABEL: Record<string, string> = {
  chat: 'chat',
  voice: 'voice',
  coding: 'coding',
  reasoning: 'hard question',
  device: 'phone action',
  browser: 'browser',
  screen: 'screen',
  image: 'image',
};

/**
 * "Routed:" label for a chat reply. Shown when smart routing actually
 * changed which brain answered: a cloud-preferred intent (coding, hard
 * question, phone/browser/screen action) that skipped the on-device
 * model — or fell back to it — and any fallback-lane answer. Plain chat
 * answered first-try gets no label.
 */
export function routedLabel(opts: {
  smart: boolean;
  intent: string;
  preferCloud: boolean;
  localWouldAnswer: boolean;
  answeredBy: 'local' | 'cloud';
  usedFallback: boolean;
  laneLabel: string;
  cloudFailures?: { laneLabel: string; reason: string }[];
}): string | undefined {
  if (!opts.smart) return undefined;
  const lane = opts.laneLabel.split(' · ')[0];
  const what = INTENT_LABEL[opts.intent] ?? opts.intent;
  if (opts.preferCloud) {
    if (opts.answeredBy === 'cloud') return `Routed: ${what} → ${lane}`;
    // Say why cloud didn't answer, not just that it didn't.
    const failures = opts.cloudFailures ?? [];
    const why = failures.length
      ? `cloud failed: ${failures[0].laneLabel.split(' · ')[0]}: ${failures[0].reason}` +
        (failures.length > 1 ? ` (+${failures.length - 1} more lane${failures.length > 2 ? 's' : ''})` : '')
      : 'cloud unavailable';
    return `Routed: ${what} → on-device (${why})`;
  }
  if (opts.usedFallback) {
    return opts.localWouldAnswer && opts.answeredBy === 'cloud'
      ? `Routed: ${what} → ${lane} (on-device unavailable)`
      : `Routed: ${what} → ${lane} (backup lane)`;
  }
  // Cloud-preferred intents with no on-device model in play still had
  // their lane order chosen by intent — say so.
  if (['coding', 'reasoning', 'device', 'browser', 'screen'].includes(opts.intent)) {
    return `Routed: ${what} → ${lane}`;
  }
  return undefined;
}

/**
 * One chat message row. Memoised so streamed tokens only re-render the
 * message being written, never the whole history's markdown again.
 */
export const MessageRow = memo(function MessageRow({
  m,
  panel,
  speaking,
  onStopSpeaking,
  onSpeak,
  onOpenSettings,
}: {
  m: Message;
  panel: boolean;
  speaking: boolean;
  onStopSpeaking: () => void;
  onSpeak: (text: string) => void;
  onOpenSettings: (tab?: SettingsTab) => void;
}) {
  return (
    <div className={m.role === 'user' ? 'flex justify-end' : 'flex justify-start'}>
      {m.role === 'assistant' && !panel && <Orb state="idle" size={32} still />}
      <div
        className={
          'text-[15.5px] leading-relaxed fade-up ' +
          (m.role === 'user'
            ? 'user-bubble max-w-[85%] sm:max-w-[75%] px-4 py-2.5'
            : 'reply-bubble w-full max-w-full')
        }
      >
        {m.role === 'assistant' && m.content === '' ? (
          <span className="flex gap-1.5 py-1" aria-label="Thinking">
            <span className="typing-dot w-2 h-2 rounded-full bg-white inline-block" />
            <span className="typing-dot w-2 h-2 rounded-full bg-white inline-block" />
            <span className="typing-dot w-2 h-2 rounded-full bg-white inline-block" />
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
            className="mt-3 w-full max-w-sm rounded-[1.75rem] border border-white/10 shadow-[0_18px_44px_rgba(0,0,0,0.55)]"
          />
        )}
        {m.needsGeminiKey && (
          <button
            className="mt-3 rounded-full bg-white hover:bg-neutral-200 active:bg-neutral-300 text-black shadow-[inset_0_1px_0_rgba(255,255,255,0.9),0_10px_28px_rgba(255,255,255,0.12)] text-sm font-semibold px-4 py-2 transition-colors"
            onClick={() => onOpenSettings('providers')}
          >
            Add a free Gemini key
          </button>
        )}
        {m.savedMemories && m.savedMemories.length > 0 && (
          <p className="glass-chip mt-3 w-fit text-xs text-neutral-200 rounded-full px-3 py-1.5 flex items-center gap-1.5">
            <BrainIcon size={14} className="shrink-0" /> Remembered: {m.savedMemories.join(' · ')}
          </p>
        )}
        {m.role === 'assistant' && m.content && (
          <div className="mt-2.5 flex items-center gap-3">
            <button
              className="text-xs text-neutral-400 font-medium inline-flex items-center gap-1.5 rounded-full px-2.5 py-1.5 -ml-2.5 hover:bg-white/10 hover:text-neutral-100 active:bg-white/15 transition-colors"
              onClick={() => (speaking ? onStopSpeaking() : onSpeak(m.content))}
              aria-label={speaking ? 'Stop speaking' : 'Listen to this message'}
            >
              {speaking ? <StopIcon size={13} /> : <VolumeIcon size={14} />}
              {speaking ? 'Stop' : 'Listen'}
            </button>
            {!panel && m.lane && <span className="text-[11px] text-neutral-500">{m.lane}</span>}
          </div>
        )}
        {m.routed && (
          <p className="mt-1.5 text-[11px] text-neutral-500">{m.routed}</p>
        )}
      </div>
    </div>
  );
});

export function toolResultFailed(text: string): boolean {
  return /^(i could not|could not|no default|no .* app is set|device controls need|that device command failed|browser action failed|screen control|.*\bfailed\b)/i.test(
    text.trim(),
  );
}
