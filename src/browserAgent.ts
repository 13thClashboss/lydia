import { Capacitor, registerPlugin } from '@capacitor/core';
import { removeToolMarkup, scanToolMarkup, stripToolMarkup } from './deviceControl';
import { REFUSAL_RECOVERY_PROMPT, looksLikeRefusal } from './router';

/**
 * Phase 4 — in-chat visible browser (agent layer).
 *
 * Android: a native WebView lives in BrowserActivity (see
 * android/.../BrowserActivity.kt + BrowserPlugin.kt). It is fully visible,
 * keeps its own persistent cookies/logins (default WebView storage, separate
 * from Chrome), and any user touch flips it into "takeover" — the agent
 * pauses until the user taps "Resume agent" in the native banner or panel.
 * Web/PWA: BrowserPanel falls back to a sandboxed <iframe>; cross-origin
 * pages there cannot be snapshotted or clicked by the agent (browser rule),
 * so agent actions on web degrade to navigate/search only.
 *
 * The model drives it with markers, same convention as deviceControl.ts:
 *   [[TOOL:browse action=search query=best budget gpu 2026]]
 *   [[TOOL:browse action=navigate url=https://example.com]]
 *   [[TOOL:browse action=click index=3]]
 *   [[TOOL:browse action=type index=1 text=hello world submit=true]]
 *   [[TOOL:browse action=scroll direction=down]]
 *   [[TOOL:browse action=back]] / forward / reload / snapshot
 *   [[TOOL:browse action=done text=what I found]]
 * Put free-text args (query/text/url) LAST — values may contain spaces.
 */

/* ---------------- Types ---------------- */

export interface DomElement {
  /** Stable within one snapshot; pass back to click/type. Re-snapshot after navigation. */
  index: number;
  tag: string;
  /** input type (text/password/search/…), '' for non-inputs. */
  type: string;
  role: string;
  /** Visible text / aria-label / alt, trimmed. */
  text: string;
  label: string;
  href: string;
  placeholder: string;
  /** Current value for inputs (never populated for password fields). */
  value: string;
  disabled: boolean;
  rect: { x: number; y: number; w: number; h: number };
}

export interface DomSnapshot {
  url: string;
  title: string;
  /** Visible page text, whitespace-collapsed, truncated natively (~6000 chars). */
  text: string;
  elements: DomElement[];
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  /** True while the user has taken over; agent must not act. */
  takeover: boolean;
  ts: number;
}

export interface BrowserState {
  open: boolean;
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  takeover: boolean;
  agentPaused: boolean;
}

export const EMPTY_BROWSER_STATE: BrowserState = {
  open: false, url: '', title: '', loading: false,
  canGoBack: false, canGoForward: false, takeover: false, agentPaused: false,
};

export type BrowserEventType =
  | 'opened' | 'closed' | 'navigation' | 'loading' | 'takeover' | 'resumed' | 'error';

export interface BrowserEvent extends BrowserState {
  type: BrowserEventType;
  message?: string;
}

export type BrowseAction =
  | { action: 'open'; url?: string; query?: string }
  | { action: 'navigate'; url: string }
  | { action: 'search'; query: string }
  | { action: 'click'; index: number }
  | { action: 'type'; index: number; text: string; submit: boolean }
  | { action: 'scroll'; direction: 'down' | 'up' }
  | { action: 'back' }
  | { action: 'forward' }
  | { action: 'reload' }
  | { action: 'snapshot' }
  | { action: 'wait'; ms: number }
  | { action: 'close' }
  | { action: 'done'; text: string };

export interface AgentLogEntry {
  id: string;
  ts: number;
  kind: 'action' | 'result' | 'error' | 'info' | 'takeover' | 'done';
  text: string;
}

export function makeLog(kind: AgentLogEntry['kind'], text: string): AgentLogEntry {
  return {
    id: Math.random().toString(36).slice(2, 10) + Date.now().toString(36),
    ts: Date.now(), kind, text,
  };
}

/* ---------------- URL helpers ---------------- */

export function searchUrl(query: string): string {
  return `https://duckduckgo.com/?q=${encodeURIComponent(query.trim())}`;
}

/** "example.com/x" -> https URL; anything with spaces / no dot -> search. */
export function normalizeBrowserInput(input: string): string {
  const t = input.trim();
  if (!t) return 'about:blank';
  if (/^https?:\/\//i.test(t)) return t;
  if (/^about:blank$/i.test(t)) return 'about:blank';
  const looksLikeHost = /^[^\s]+\.[a-z]{2,}([/?#:].*)?$/i.test(t) && !t.includes(' ');
  return looksLikeHost ? `https://${t}` : searchUrl(t);
}

export function isSafeBrowserUrl(url: string): boolean {
  return /^https?:\/\//i.test(url) || url === 'about:blank';
}

/* ---------------- Native plugin bridge ---------------- */

interface LydiaBrowserPlugin {
  open(opts: { url?: string; query?: string }): Promise<BrowserState>;
  close(): Promise<BrowserState>;
  navigate(opts: { url: string }): Promise<BrowserState>;
  search(opts: { query: string }): Promise<BrowserState>;
  back(): Promise<BrowserState>;
  forward(): Promise<BrowserState>;
  reload(): Promise<BrowserState>;
  getState(): Promise<BrowserState>;
  getDomSnapshot(): Promise<DomSnapshot>;
  clickIndex(opts: { index: number }): Promise<BrowserState>;
  typeInto(opts: { index: number; text: string; submit?: boolean }): Promise<BrowserState>;
  scroll(opts: { direction: 'down' | 'up' }): Promise<BrowserState>;
  screenshot(): Promise<{ dataUrl: string; width: number; height: number }>;
  setAgentPaused(opts: { paused: boolean }): Promise<BrowserState>;
  addListener(
    event: 'browserEvent',
    cb: (data: BrowserEvent) => void,
  ): Promise<{ remove: () => Promise<void> }>;
}

const Native = registerPlugin<LydiaBrowserPlugin>('LydiaBrowser');

export const hasNativeBrowser = (): boolean => Capacitor.isNativePlatform();

function requireNative(): LydiaBrowserPlugin {
  if (!hasNativeBrowser()) {
    throw new Error('Native browser is only available in the Android app. On web, use the panel iframe (navigate/search only).');
  }
  return Native;
}

export const openNativeBrowser = (opts: { url?: string; query?: string } = {}) =>
  requireNative().open(opts.url ? { url: normalizeBrowserInput(opts.url) } : opts);
export const closeNativeBrowser = () => requireNative().close();
export const navigateNativeBrowser = (url: string) =>
  requireNative().navigate({ url: normalizeBrowserInput(url) });
export const searchNativeBrowser = (query: string) => requireNative().search({ query });
export const browserBack = () => requireNative().back();
export const browserForward = () => requireNative().forward();
export const browserReload = () => requireNative().reload();
export const getBrowserState = async (): Promise<BrowserState> =>
  hasNativeBrowser() ? Native.getState() : { ...EMPTY_BROWSER_STATE };
export const getDomSnapshot = () => requireNative().getDomSnapshot();
export const clickBrowserIndex = (index: number) => requireNative().clickIndex({ index });
export const typeIntoBrowser = (index: number, text: string, submit = false) =>
  requireNative().typeInto({ index, text, submit });
export const scrollBrowser = (direction: 'down' | 'up') => requireNative().scroll({ direction });
export const screenshotBrowser = () => requireNative().screenshot();
export const setBrowserAgentPaused = (paused: boolean) =>
  requireNative().setAgentPaused({ paused });

export function onBrowserEvent(cb: (e: BrowserEvent) => void): () => void {
  if (!hasNativeBrowser()) return () => {};
  let handle: { remove: () => Promise<void> } | null = null;
  Native.addListener('browserEvent', cb)
    .then((h) => { handle = h; })
    .catch(() => {});
  return () => { handle?.remove().catch(() => {}); };
}

/* ---------------- Model tool markers ---------------- */

export function browseToolPrompt(): string {
  return `Visible browser tools: you can browse the web yourself in a browser the user can see and take over at any time (touching it pauses you). Put ONE marker in your reply per step:
[[TOOL:browse action=search query=your search terms]]
[[TOOL:browse action=navigate url=https://example.com/page]]
[[TOOL:browse action=click index=3]] (index from the latest page snapshot)
[[TOOL:browse action=type index=1 text=what to type submit=true]]
[[TOOL:browse action=scroll direction=down]] (or up)
[[TOOL:browse action=back]] [[TOOL:browse action=forward]] [[TOOL:browse action=reload]] [[TOOL:browse action=snapshot]]
[[TOOL:browse action=done text=your final answer based on the pages]]
Rules: use the exact [[TOOL:browse …]] marker form only — never <tool_call> wrappers, JSON, or a name prefix. You CAN browse — never claim you cannot access the web or open pages. After each action you get a fresh snapshot (URL, title, page text, numbered clickable elements). Only click/type indexes from the LATEST snapshot. Put query/text/url last in the marker. Never type passwords or payment details — if a page needs login/payment, stop and tell the user to take over. Ask before buying, sending, deleting, or submitting anything irreversible. If you can answer from the snapshot, finish with action=done instead of clicking more.`;
}
export const BROWSE_TOOL_PROMPT = browseToolPrompt();

// Marker parsing is shared with deviceControl.ts: canonical
// [[TOOL:browse …]], single brackets, bare TOOL:browse, wrapper tokens
// (<|tool_call:start|>, <tool_call>, call:tool_call, name prefixes), and
// JSON tool calls all parse and strip the same way on every surface.
function argsToAction(a: Record<string, string>): BrowseAction | null {
  const index = parseInt(a.index ?? '', 10);
  switch ((a.action ?? '').replace(/[_-]/g, '').toLowerCase()) {
    case 'open':
      return { action: 'open', url: a.url || undefined, query: a.query || undefined };
    case 'navigate':
    case 'goto':
    case 'openurl':
    case 'visit':
      if (!a.url && a.query) return { action: 'search', query: a.query };
      return a.url ? { action: 'navigate', url: normalizeBrowserInput(a.url) } : null;
    case 'search':
      return a.query ? { action: 'search', query: a.query } : null;
    case 'click':
      return Number.isFinite(index) && index >= 0 ? { action: 'click', index } : null;
    case 'type':
      return Number.isFinite(index) && index >= 0 && a.text !== undefined
        ? { action: 'type', index, text: a.text, submit: /^(true|1|yes)$/i.test(a.submit ?? '') }
        : null;
    case 'scroll':
      return { action: 'scroll', direction: a.direction === 'up' ? 'up' : 'down' };
    case 'back': return { action: 'back' };
    case 'forward': return { action: 'forward' };
    case 'reload': return { action: 'reload' };
    case 'snapshot':
    case 'read':
    case 'readpage': return { action: 'snapshot' };
    case 'close': return { action: 'close' };
    case 'wait': {
      const ms = parseInt(a.ms ?? '1000', 10);
      return { action: 'wait', ms: Number.isFinite(ms) ? Math.min(15000, Math.max(0, ms)) : 1000 };
    }
    case 'done':
      return { action: 'done', text: a.text ?? '' };
    default:
      return null;
  }
}

/**
 * Strip browse markers; return clean text + parsed actions. Phone markers
 * are preserved (canonicalised) in `clean` by default so the phone parser
 * later in the chain still executes them; other tool markup is stripped.
 * `preserveOthers: true` keeps every other tool for a later parser,
 * `false` strips everything but the prose.
 */
export function extractBrowseCalls(
  text: string,
  opts: { preserveOthers?: boolean } = {},
): { clean: string; calls: BrowseAction[] } {
  const calls: BrowseAction[] = [];
  for (const call of scanToolMarkup(text)) {
    if (call.name !== 'browse') continue;
    const parsed = argsToAction(call.args);
    if (parsed) calls.push(parsed);
  }
  const clean = removeToolMarkup(text, (call) => {
    if (call.name === 'browse' || call.name === '') return true;
    if (opts.preserveOthers === true) return false;
    if (opts.preserveOthers === false) return true;
    return call.name !== 'phone';
  }).replace(/\n{3,}/g, '\n\n').trim();
  return { clean, calls };
}

/** Hide complete or partial browse markers (every variant) while streaming. */
export function stripBrowseMarkers(text: string): string {
  return stripToolMarkup(text);
}

export function describeBrowseAction(a: BrowseAction): string {
  switch (a.action) {
    case 'open': return a.query ? `Open browser, search "${a.query}"` : `Open browser${a.url ? ` at ${a.url}` : ''}`;
    case 'navigate': return `Go to ${a.url}`;
    case 'search': return `Search "${a.query}"`;
    case 'click': return `Click element ${a.index}`;
    case 'type': return `Type "${a.text}" into element ${a.index}${a.submit ? ' and submit' : ''}`;
    case 'scroll': return `Scroll ${a.direction}`;
    case 'back': return 'Go back';
    case 'forward': return 'Go forward';
    case 'reload': return 'Reload page';
    case 'snapshot': return 'Read page';
    case 'wait': return `Wait ${a.ms}ms`;
    case 'close': return 'Close browser';
    case 'done': return 'Done browsing';
  }
}

/* ---------------- Snapshot formatting + safety ---------------- */

/** Compact snapshot for the model: header, page text, numbered elements. */
export function formatSnapshotForModel(snap: DomSnapshot, maxChars = 9000): string {
  const lines: string[] = [
    `URL: ${snap.url}`,
    `Title: ${snap.title || '(untitled)'}${snap.loading ? ' (still loading)' : ''}`,
    snap.takeover ? 'NOTE: the user has taken over the browser. Do not act until resumed.' : '',
    '',
    'Page text:',
    snap.text || '(no readable text)',
    '',
    'Clickable / typeable elements:',
  ].filter((l, i) => l !== '' || i > 2);
  const seenEls = new Set<string>();
  let shown = 0;
  for (const el of snap.elements) {
    if (shown >= 80) {
      lines.push(`…${snap.elements.length - shown} more elements not shown; scroll for more.`);
      break;
    }
    const dedupeKey = `${el.tag}|${el.text}|${el.href}`;
    if (el.text && seenEls.has(dedupeKey)) continue;
    seenEls.add(dedupeKey);
    shown += 1;
    const bits = [
      `[${el.index}]`,
      el.tag + (el.type ? `:${el.type}` : ''),
      el.text || el.label || el.placeholder || el.href || '(no label)',
    ];
    if (el.href && el.text) bits.push(`-> ${el.href}`);
    if (el.value) bits.push(`(value: ${el.value})`);
    if (el.disabled) bits.push('(disabled)');
    lines.push(bits.join(' '));
  }
  const out = lines.join('\n');
  return out.length > maxChars ? `${out.slice(0, maxChars)}\n…(truncated)` : out;
}

const SENSITIVE_RE =
  /\b(buy|purchase|checkout|pay|payment|order now|place order|confirm order|delete|remove account|send|submit|sign in|log in|login|password|subscribe|book now|reserve)\b/i;

/**
 * True when an action could be irreversible or credential-bearing, judged
 * against the latest snapshot. Search submits are exempt (typing into a
 * search box + submit is the normal browse flow).
 */
export function isSensitiveAction(action: BrowseAction, snap: DomSnapshot | null): boolean {
  if (!snap) return false;
  if (action.action === 'type') {
    const el = snap.elements.find((e) => e.index === action.index);
    if (!el) return false;
    if (el.type === 'password') return true;
    const isSearchBox = el.type === 'search' || /search/i.test(`${el.label} ${el.placeholder}`);
    if (action.submit && !isSearchBox && SENSITIVE_RE.test(`${el.label} ${el.text}`)) return true;
    return false;
  }
  if (action.action === 'click') {
    const el = snap.elements.find((e) => e.index === action.index);
    if (!el) return false;
    return SENSITIVE_RE.test(`${el.text} ${el.label}`);
  }
  return false;
}

export function isPasswordField(action: BrowseAction, snap: DomSnapshot | null): boolean {
  if (action.action !== 'type' || !snap) return false;
  return snap.elements.find((e) => e.index === action.index)?.type === 'password';
}

/* ---------------- Execution ---------------- */

export interface BrowseExecutor {
  execute(action: BrowseAction): Promise<BrowserState>;
  snapshot(): Promise<DomSnapshot>;
  state(): Promise<BrowserState>;
}

/** Default executor: the native Android WebView. */
export const nativeBrowseExecutor: BrowseExecutor = {
  async execute(action) {
    switch (action.action) {
      case 'open': return openNativeBrowser({ url: action.url, query: action.query });
      case 'navigate': return navigateNativeBrowser(action.url);
      case 'search': return searchNativeBrowser(action.query);
      case 'click': return clickBrowserIndex(action.index);
      case 'type': return typeIntoBrowser(action.index, action.text, action.submit);
      case 'scroll': return scrollBrowser(action.direction);
      case 'back': return browserBack();
      case 'forward': return browserForward();
      case 'reload': return browserReload();
      case 'snapshot': return getBrowserState();
      case 'wait':
        await new Promise((r) => setTimeout(r, action.ms));
        return getBrowserState();
      case 'close': return closeNativeBrowser();
      case 'done': return getBrowserState();
    }
  },
  snapshot: () => getDomSnapshot(),
  state: () => getBrowserState(),
};

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Wait until the page stops loading (or timeout), polling native state. */
export async function waitForBrowserSettled(
  executor: BrowseExecutor = nativeBrowseExecutor,
  timeoutMs = 12000,
): Promise<BrowserState> {
  const start = Date.now();
  let state = await executor.state().catch(() => ({ ...EMPTY_BROWSER_STATE }));
  // Give a just-started navigation a moment to flip loading=true.
  await sleep(350);
  while (Date.now() - start < timeoutMs) {
    state = await executor.state().catch(() => state);
    if (!state.open || !state.loading) break;
    await sleep(400);
  }
  await sleep(250); // let late DOM (results lists etc.) paint
  return state;
}

/* ---------------- Agent loop ---------------- */

export type BrowserAgentStatus =
  | 'done' | 'answered' | 'max-steps' | 'takeover-timeout'
  | 'needs-confirm' | 'blocked-password' | 'closed' | 'error' | 'aborted';

export interface BrowserAgentResult {
  status: BrowserAgentStatus;
  /** Final answer text (done marker text, or the model's marker-free reply). */
  text: string;
  steps: number;
  log: AgentLogEntry[];
  snapshot: DomSnapshot | null;
}

export interface BrowserAgentOptions {
  task: string;
  /**
   * Ask the model for the next step. Receives the full step prompt
   * (task + history + latest snapshot); return the raw model reply,
   * which should contain one [[TOOL:browse …]] marker or a final answer.
   * Wire this to chatWithFallback in App.tsx.
   */
  askModel: (prompt: string) => Promise<string>;
  /** Optional first move before the first model call (e.g. search the task). */
  initialAction?: BrowseAction;
  maxSteps?: number;
  executor?: BrowseExecutor;
  onLog?: (entry: AgentLogEntry) => void;
  onSnapshot?: (snap: DomSnapshot) => void;
  /** Return true while paused/taken over. Default: polls native state. */
  isPaused?: () => boolean | Promise<boolean>;
  /** How long to wait out a takeover before giving up. Default 5 min. */
  takeoverTimeoutMs?: number;
  /** Confirm sensitive clicks/submits. Absent = stop with needs-confirm. */
  onConfirm?: (action: BrowseAction, snap: DomSnapshot | null) => Promise<boolean>;
  signal?: AbortSignal;
}

/**
 * Step loop: snapshot -> model marker -> execute -> settle -> snapshot …
 * Stops on action=done, a marker-free reply (treated as the answer),
 * maxSteps, abort, or a takeover that outlasts takeoverTimeoutMs.
 */
export async function runBrowserAgentLoop(opts: BrowserAgentOptions): Promise<BrowserAgentResult> {
  const executor = opts.executor ?? nativeBrowseExecutor;
  const maxSteps = opts.maxSteps ?? 12;
  const log: AgentLogEntry[] = [];
  const emit = (kind: AgentLogEntry['kind'], text: string) => {
    const entry = makeLog(kind, text);
    log.push(entry);
    opts.onLog?.(entry);
  };
  const history: string[] = [];
  let snapshot: DomSnapshot | null = null;
  let steps = 0;
  let refusalRetried = false;
  let lastActionKey = '';
  let repeatCount = 0;

  const pausedNow = async (): Promise<boolean> => {
    if (opts.isPaused) return !!(await opts.isPaused());
    const s = await executor.state().catch(() => EMPTY_BROWSER_STATE);
    return s.open && (s.takeover || s.agentPaused);
  };

  const waitOutTakeover = async (): Promise<boolean> => {
    if (!(await pausedNow())) return true;
    emit('takeover', 'You took over the browser — agent paused.');
    const deadline = Date.now() + (opts.takeoverTimeoutMs ?? 5 * 60_000);
    while (Date.now() < deadline) {
      if (opts.signal?.aborted) return false;
      await sleep(600);
      if (!(await pausedNow())) {
        emit('info', 'Agent resumed.');
        return true;
      }
    }
    return false;
  };

  const takeSnapshot = async (): Promise<DomSnapshot | null> => {
    try {
      snapshot = await executor.snapshot();
      opts.onSnapshot?.(snapshot);
      return snapshot;
    } catch {
      return null; // browser closed / not open yet — model decides next move
    }
  };

  try {
    if (opts.initialAction) {
      emit('action', describeBrowseAction(opts.initialAction));
      await executor.execute(opts.initialAction);
      await waitForBrowserSettled(executor);
      await takeSnapshot();
    } else {
      await takeSnapshot();
    }

    while (steps < maxSteps) {
      if (opts.signal?.aborted) return { status: 'aborted', text: '', steps, log, snapshot };
      if (!(await waitOutTakeover())) {
        return {
          status: opts.signal?.aborted ? 'aborted' : 'takeover-timeout',
          text: opts.signal?.aborted ? '' : 'You took over the browser, so I paused there. The page is still open — say the word and I will pick it back up.',
          steps, log, snapshot,
        };
      }

      const prompt = [
        browseToolPrompt(),
        '',
        `Task: ${opts.task}`,
        history.length ? `\nSteps so far:\n${history.join('\n')}` : '',
        '',
        snapshot
          ? `Latest page snapshot:\n${formatSnapshotForModel(snapshot)}`
          : 'The browser is not open yet. Start with action=search or action=navigate.',
        '',
        'Reply with exactly one [[TOOL:browse …]] marker for the next step, or action=done with your answer. One short sentence of explanation before the marker is fine.',
      ].join('\n');

      const reply = await opts.askModel(prompt);
      const { clean, calls } = extractBrowseCalls(reply, { preserveOthers: false });
      const action = calls[0];
      steps += 1;

      if (!action && looksLikeRefusal(clean) && !refusalRetried) {
        // Never a can't-browse dead end: correct it once and continue.
        refusalRetried = true;
        emit('info', 'Model claimed it could not browse — correcting and retrying.');
        history.push(`   -> ${REFUSAL_RECOVERY_PROMPT}`);
        continue;
      }
      if (!action) {
        // Marker-free reply = the model answered from what it has seen.
        emit('done', 'Answered from the page.');
        return {
          status: 'answered',
          text: clean || (snapshot ? `I read ${(snapshot as DomSnapshot).title || (snapshot as DomSnapshot).url} but could not pull a clear answer from it. The page is open — tell me what to look for.` : 'The browser did not open. Try asking again.'),
          steps, log, snapshot,
        };
      }
      const actionKey = JSON.stringify(action);
      repeatCount = actionKey === lastActionKey ? repeatCount + 1 : 0;
      lastActionKey = actionKey;
      if (repeatCount >= 2) {
        history.push('   -> You already tried that exact step twice and it did not change the page. Pick a different element, scroll, search differently, or finish with action=done explaining what you found.');
        repeatCount = 0;
        continue;
      }
      if (action.action === 'done') {
        emit('done', action.text || clean || 'Done.');
        return { status: 'done', text: action.text || clean, steps, log, snapshot };
      }
      if (isPasswordField(action, snapshot)) {
        emit('error', 'Stopped: that is a password field. Take over and type it yourself.');
        return { status: 'blocked-password', text: clean, steps, log, snapshot };
      }
      if (isSensitiveAction(action, snapshot)) {
        const ok = opts.onConfirm ? await opts.onConfirm(action, snapshot) : false;
        if (!ok) {
          emit('info', `Needs your OK first: ${describeBrowseAction(action)}`);
          return { status: 'needs-confirm', text: clean, steps, log, snapshot };
        }
      }

      emit('action', describeBrowseAction(action));
      history.push(`${steps}. ${describeBrowseAction(action)}`);
      try {
        const state = await executor.execute(action);
        if (action.action === 'close' || !state.open) {
          emit('info', 'Browser closed.');
          return { status: 'closed', text: clean, steps, log, snapshot };
        }
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        emit('error', msg);
        history.push(`   -> failed: ${msg}. Try a fresh snapshot or a different element.`);
        await takeSnapshot();
        continue;
      }
      await waitForBrowserSettled(executor);
      const snap = await takeSnapshot();
      if (snap) emit('result', `${snap.title || snap.url} — ${snap.elements.length} elements`);
    }
    emit('info', `Stopped after ${maxSteps} steps.`);
    return {
      status: 'max-steps',
      text: snapshot
        ? `I browsed ${steps} steps and stopped at ${(snapshot as DomSnapshot).title || (snapshot as DomSnapshot).url} so I do not loop forever. The page is open — ask me to keep going or tell me what to look for.`
        : `I tried ${steps} browsing steps without landing on a readable page. Try a more specific search.`,
      steps, log, snapshot,
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    emit('error', msg);
    return { status: 'error', text: msg, steps, log, snapshot };
  }
}
