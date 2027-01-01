import type { PhoneScreenNode, PhoneScreenSnapshot } from './native';
import { nodeLabel } from './safety';

/**
 * SkyDive-style loop hardening for the accessibility agent loop.
 *
 * Pure, dependency-free helpers used by agentLoop.ts:
 *  - LoopBudget / BudgetTracker: 30 actions / 180 s default, configurable.
 *  - treeIsUseless / needsVision: games, canvas views and some WebViews
 *    expose an empty or unlabelled accessibility tree; the loop then
 *    plans from a screenshot (vision model) instead of the tree.
 *  - detectDialog: unexpected permission prompts, update prompts, ads /
 *    rate-us popups, and login walls. Safe ones (dismiss / "not now")
 *    are handled deterministically; permission grants and login walls
 *    are handed to the user with a clear sentence.
 *  - planRecovery: when an action does not change the screen, change
 *    strategy (wait, vision, scroll, back, ask) instead of looping.
 *  - PhoneCheckpoint + save/load/clear: the task survives an app kill;
 *    progress is written after every step and cleared when the task
 *    reaches a terminal state.
 */

/* ---------------- Budget ---------------- */

export interface LoopBudget {
  /** Model / auto steps before the loop stops. */
  maxActions: number;
  /** Wall-clock limit for the whole task. */
  maxMs: number;
}

export const DEFAULT_LOOP_BUDGET: LoopBudget = { maxActions: 30, maxMs: 180_000 };
export const MAX_LOOP_BUDGET: LoopBudget = { maxActions: 200, maxMs: 30 * 60_000 };

/** Clamp user-configured limits; non-finite values fall back to defaults. */
export function sanitizeBudget(partial?: Partial<LoopBudget>): LoopBudget {
  const pick = (value: number | undefined, fallback: number, max: number): number =>
    typeof value === 'number' && Number.isFinite(value)
      ? Math.min(max, Math.max(1, Math.round(value)))
      : fallback;
  return {
    maxActions: pick(partial?.maxActions, DEFAULT_LOOP_BUDGET.maxActions, MAX_LOOP_BUDGET.maxActions),
    maxMs: pick(partial?.maxMs, DEFAULT_LOOP_BUDGET.maxMs, MAX_LOOP_BUDGET.maxMs),
  };
}

export class BudgetTracker {
  readonly budget: LoopBudget;
  readonly startedAt: number;
  private actions = 0;
  private readonly now: () => number;

  constructor(budget: LoopBudget, now: () => number = Date.now) {
    this.budget = budget;
    this.now = now;
    this.startedAt = now();
  }

  /** Count one step (model plan, auto action, or recovery). */
  consume(): void {
    this.actions += 1;
  }

  get spent(): number {
    return this.actions;
  }

  get elapsedMs(): number {
    return Math.max(0, this.now() - this.startedAt);
  }

  /** The limit that is hit, or null while the loop may continue. */
  exceeded(): 'actions' | 'time' | null {
    if (this.actions >= this.budget.maxActions) return 'actions';
    if (this.elapsedMs >= this.budget.maxMs) return 'time';
    return null;
  }
}

/* ---------------- Screen quality / vision need ---------------- */

const BOILERPLATE_LABEL = /^(\d{1,2}[:.]\d{2}|wifi|wi-fi|battery|lte|4g|5g|100%|\d+%)$/i;

function usefulLabel(node: PhoneScreenNode): string {
  const label = nodeLabel(node).replace(/\s+/g, ' ').trim();
  if (label.length < 2) return '';
  if (BOILERPLATE_LABEL.test(label)) return '';
  return label;
}

export interface TreeQuality {
  /** Labels that describe something a person could act on or read. */
  labelled: number;
  interactive: number;
  /** True when planning from this tree alone is not realistic. */
  useless: boolean;
}

export function treeQuality(snapshot: PhoneScreenSnapshot): TreeQuality {
  if (!snapshot.packageName && snapshot.nodes.length === 0) {
    return { labelled: 0, interactive: 0, useless: true };
  }
  let labelled = 0;
  let interactive = 0;
  for (const node of snapshot.nodes) {
    const label = usefulLabel(node);
    if (label) labelled += 1;
    if (label && (node.clickable || node.editable || node.checkable || node.longClickable)) {
      interactive += 1;
    }
  }
  // No labels at all (canvas / game / GPU surface), or a single label
  // with nothing interactive (a WebView that has not finished drawing).
  const useless = labelled === 0 || (labelled <= 1 && interactive === 0);
  return { labelled, interactive, useless };
}

export function treeIsUseless(snapshot: PhoneScreenSnapshot): boolean {
  return treeQuality(snapshot).useless;
}

/** True when a node exists that can scroll (used by the recovery ladder). */
export function canScrollScreen(snapshot: PhoneScreenSnapshot): boolean {
  return snapshot.nodes.some((node) => node.scrollable);
}

/**
 * Screen size in device pixels, estimated from the farthest node edges.
 * The root/status-bar nodes usually span the whole screen; used to map
 * screenshot pixel positions to tapAt/swipe coordinates. Null when the
 * snapshot has no bounds at all.
 */
export function screenSizeEstimate(snapshot: PhoneScreenSnapshot): { width: number; height: number } | null {
  let width = 0;
  let height = 0;
  for (const node of snapshot.nodes) {
    const b = node.bounds;
    if (!b) continue;
    if (b.right > width) width = b.right;
    if (b.bottom > height) height = b.bottom;
  }
  return width > 0 && height > 0 ? { width, height } : null;
}

/* ---------------- Dialog detection ---------------- */

export type DialogKind = 'permission' | 'update' | 'popup' | 'login' | 'none';

export type DialogStep =
  | { do: 'click'; index: number; label: string; check: boolean }
  | { do: 'back' }
  | { do: 'ask'; text: string };

export interface ScreenDialog {
  kind: DialogKind;
  reason: string;
  step: DialogStep;
}

const PERMISSION_PACKAGES = [
  'com.android.permissioncontroller',
  'com.google.android.permissioncontroller',
  'com.android.packageinstaller',
  'com.google.android.packageinstaller',
];
const STORE_PACKAGES = ['com.android.vending', 'com.samsung.android.galaxyapps', 'com.sec.android.app.samsungapps'];

const PERMISSION_PROMPT = /\b(allow|grant)\b.*\b(to (access|send|take|record|read|use|view|modify|manage|find|make|call|see|connect|discover|control|display|draw|run)|access|permission)\b/i;
const ALLOW_BUTTON = /^(allow(\s+(all|only|while using the app|this time))?|while using the app|only this time|allow all the time)$/i;
const ASK_GRANT_GOAL = /\b(allow|grant|give|enable|turn on|permit)\b.*\b(permission|access|notifications?|camera|microphone|mic|contacts|location|storage|files|photos)\b/i;

const UPDATE_TEXT = /\b(update (available|required|now)|new version (is )?available|software update|app update|critical update|security update)\b/i;
const UPDATE_LATER = /^(later|not now|remind me later|skip|no thanks|dismiss|cancel)$/i;
const UPDATE_NOW = /^(update|update now|install|restart|restart now|update & restart|update and restart)$/i;

const DISMISS_LABEL = /^(close|dismiss|no thanks|no, thanks|not now|maybe later|skip|skip ad|got it|x|✕|✖|×)$/i;
const POPUP_TEXT =
  /\b(rate (this|our) app|rate us|enjoying (this|the) app|special offer|limited time|subscribe (now|today)|try (it )?free|would you like to|advertisement|sponsored)\b/i;
const AD_BADGE = /^(ad|advertisement|sponsored)$/i;

const LOGIN_TEXT = /\b(sign in|log in|login|create (an )?account|sign up|continue with (google|apple|email|phone|password))\b/i;
const LOGIN_FIELD = /\b(email|username|user name|phone( number)?|password)\b/i;
const LOGIN_GOAL = /\b(sign in|sign into|log in|log into|login|create (an )?account|sign up|register)\b/i;

const clean = (raw: string): string => raw.replace(/\s+/g, ' ').trim();

function isClickable(node: PhoneScreenNode): boolean {
  return node.clickable || node.checkable || node.editable;
}

function findClickable(snapshot: PhoneScreenSnapshot, pattern: RegExp): PhoneScreenNode | undefined {
  return snapshot.nodes.find((node) => isClickable(node) && node.enabled && pattern.test(clean(nodeLabel(node))));
}

function screenText(snapshot: PhoneScreenSnapshot): string {
  return snapshot.nodes.map((node) => clean(nodeLabel(node))).filter(Boolean).join(' | ');
}

function permissionDialog(snapshot: PhoneScreenSnapshot, goal: string): ScreenDialog | null {
  const pkg = snapshot.packageName || '';
  const isPermissionSurface = PERMISSION_PACKAGES.some((p) => pkg === p || pkg.startsWith(`${p}/`) );
  const text = screenText(snapshot);
  const allowNode = snapshot.nodes.find(
    (node) => isClickable(node) && node.enabled && ALLOW_BUTTON.test(clean(nodeLabel(node))),
  );
  const looksLikePrompt = allowNode && PERMISSION_PROMPT.test(text);
  if (!isPermissionSurface && !looksLikePrompt) return null;
  if (!allowNode) {
    // A permission-controller screen without an obvious allow button
    // (for example an app-info page) is left to the user.
    if (isPermissionSurface && PERMISSION_PROMPT.test(text)) {
      return {
        kind: 'permission',
        reason: 'Android is showing a permission screen.',
        step: {
          do: 'ask',
          text: 'Android is showing a permission screen. Please handle it, then resume me.',
        },
      };
    }
    return null;
  }
  const promptLine = snapshot.nodes
    .map((node) => clean(nodeLabel(node)))
    .find((label) => PERMISSION_PROMPT.test(label) && label.length > 12);
  const what = promptLine ? `"${promptLine.slice(0, 90)}"` : 'a permission';
  if (ASK_GRANT_GOAL.test(goal)) {
    // The user asked for this access. Tapping Allow still needs the
    // loop's confirmation tier (classifyNode marks it 'confirm').
    return {
      kind: 'permission',
      reason: `Android asks for permission (${what}).`,
      step: { do: 'click', index: allowNode.index, label: clean(nodeLabel(allowNode)), check: true },
    };
  }
  return {
    kind: 'permission',
    reason: `Android asks for permission (${what}).`,
    step: {
      do: 'ask',
      text:
        `Android is asking for permission (${what}). I did not tap Allow on my own. ` +
        'Allow it on screen if you want me to continue, then resume me.',
    },
  };
}

function updateDialog(snapshot: PhoneScreenSnapshot): ScreenDialog | null {
  const pkg = snapshot.packageName || '';
  const inStore = STORE_PACKAGES.includes(pkg);
  const text = screenText(snapshot);
  const later = findClickable(snapshot, UPDATE_LATER);
  const install = findClickable(snapshot, UPDATE_NOW);
  if (!UPDATE_TEXT.test(text) && !(inStore && (later || install))) return null;
  if (later && (UPDATE_TEXT.test(text) || install)) {
    return {
      kind: 'update',
      reason: 'An update prompt is in the way.',
      step: { do: 'click', index: later.index, label: clean(nodeLabel(later)), check: true },
    };
  }
  if (install && UPDATE_TEXT.test(text)) {
    return {
      kind: 'update',
      reason: 'An update prompt is in the way and offers only Update.',
      step: {
        do: 'ask',
        text: 'An app update prompt is blocking the screen and I cannot dismiss it. Please dismiss or finish it, then resume me.',
      },
    };
  }
  return null;
}

function popupDialog(snapshot: PhoneScreenSnapshot): ScreenDialog | null {
  const text = screenText(snapshot);
  const hasAdBadge = snapshot.nodes.some((node) => AD_BADGE.test(clean(nodeLabel(node))));
  if (!POPUP_TEXT.test(text) && !hasAdBadge) return null;
  const dismiss = snapshot.nodes.find((node) => {
    const label = clean(nodeLabel(node));
    if (!label) return false;
    return DISMISS_LABEL.test(label) && (node.clickable || node.longClickable);
  });
  if (dismiss) {
    return {
      kind: 'popup',
      reason: 'A popup/ad is covering the app.',
      step: { do: 'click', index: dismiss.index, label: clean(nodeLabel(dismiss)), check: true },
    };
  }
  // Back usually closes an in-app ad sheet; only when an ad badge or
  // promo text is actually present, and never on a bare app screen.
  return {
    kind: 'popup',
    reason: 'A popup/ad is covering the app with no visible close button.',
    step: { do: 'back' },
  };
}

function loginWall(snapshot: PhoneScreenSnapshot, goal: string): ScreenDialog | null {
  if (LOGIN_GOAL.test(goal)) return null;
  const text = screenText(snapshot);
  if (!LOGIN_TEXT.test(text)) return null;
  const fields = snapshot.nodes.filter((node) => node.editable);
  const hasCredentialField =
    fields.some((node) => LOGIN_FIELD.test(clean(nodeLabel(node))) || node.password) ||
    snapshot.nodes.some((node) => node.password);
  const hasSkip = !!findClickable(snapshot, /^(skip|not now|later|continue as guest|browse as guest|continue without)/i);
  if (hasSkip) return null;
  // A login wall is a full screen asking for credentials, not a button
  // in a corner of an app the user is already using.
  if (!hasCredentialField && fields.length === 0) return null;
  return {
    kind: 'login',
    reason: 'The app wants a sign-in.',
    step: {
      do: 'ask',
      text:
        'This app needs you to sign in before I can continue. Sign in yourself (I never enter passwords), then resume me.',
    },
  };
}

/**
 * Detect an unexpected dialog on the current screen. Returns kind
 * 'none' with a neutral step when the screen is the app the task is
 * working in.
 */
export function detectDialog(snapshot: PhoneScreenSnapshot, goal: string): ScreenDialog {
  const none: ScreenDialog = { kind: 'none', reason: '', step: { do: 'back' } };
  const perm = permissionDialog(snapshot, goal);
  if (perm) return perm;
  const update = updateDialog(snapshot);
  if (update) return update;
  const popup = popupDialog(snapshot);
  if (popup) return popup;
  const login = loginWall(snapshot, goal);
  if (login) return login;
  return none;
}

/* ---------------- Stuck recovery ---------------- */

export type RecoveryKind = 'wait' | 'snapshot' | 'vision' | 'scroll' | 'back' | 'ask';

export type RecoveryStep =
  | { kind: 'wait'; ms: number; why: string }
  | { kind: 'snapshot'; why: string }
  | { kind: 'vision'; why: string }
  | { kind: 'scroll'; direction: 'down'; why: string }
  | { kind: 'back'; why: string }
  | { kind: 'ask'; text: string };

export interface RecoveryInput {
  /** Consecutive steps with no verified progress (1 = first failure). */
  attempts: number;
  /** Recovery kinds already tried in this stuck spell. */
  used: RecoveryKind[];
  hasVision: boolean;
  canScroll: boolean;
  /** True when the tree is unusable, so vision is the best first move. */
  treeUseless: boolean;
}

/**
 * Pick the next strategy after a step made no progress. The ladder
 * changes strategy every time and never repeats one: wait for the app
 * to settle -> look with vision / re-read -> scroll -> back -> ask the
 * user. Returns null only when attempts is 0.
 */
export function planRecovery(input: RecoveryInput): RecoveryStep | null {
  if (input.attempts <= 0) return null;
  const used = new Set(input.used);
  const take = (step: RecoveryStep): RecoveryStep => step;

  // 1. Give the app a moment: taps often land before a screen settles.
  if (!used.has('wait') && input.attempts <= 2) {
    return take({ kind: 'wait', ms: input.attempts === 1 ? 1000 : 1800, why: 'The app may still be loading.' });
  }
  // 2. Vision first when the accessibility tree tells us nothing.
  if (input.treeUseless && input.hasVision && !used.has('vision')) {
    return take({ kind: 'vision', why: 'The accessibility tree is empty; looking at a screenshot.' });
  }
  // 3. Re-read the screen fresh (tree changed but fingerprint matched).
  if (!used.has('snapshot') && input.attempts >= 2) {
    return take({ kind: 'snapshot', why: 'Re-reading the screen before choosing another element.' });
  }
  // 4. Vision on a tree that exists but may be misleading.
  if (input.hasVision && !used.has('vision')) {
    return take({ kind: 'vision', why: 'Trying a screenshot to see what the tree missed.' });
  }
  // 5. Scroll: the target may be off screen.
  if (input.canScroll && !used.has('scroll')) {
    return take({ kind: 'scroll', direction: 'down', why: 'The target may be further down the screen.' });
  }
  // 6. Back out of a dead-end screen.
  if (!used.has('back') && input.attempts >= 3) {
    return take({ kind: 'back', why: 'Leaving this screen to try another route.' });
  }
  // 7. Hand over clearly instead of looping forever.
  return take({
    kind: 'ask',
    text:
      'I am stuck: my last steps did not change the screen, and I have run out of ' +
      'safe things to try from here. Tell me what you see or take over, then resume me.',
  });
}

/** Max deterministic recoveries in one stuck spell before handing over. */
export const MAX_RECOVERY_STEPS = 5;

/* ---------------- Checkpoint ---------------- */

export const CHECKPOINT_KEY = 'lydia.phone.checkpoint.v1';
export const CHECKPOINT_MAX_AGE_MS = 30 * 60_000;
const CHECKPOINT_HISTORY_MAX = 40;

export interface PhoneCheckpoint {
  v: 1;
  taskId: string;
  goal: string;
  steps: number;
  startedAt: number;
  updatedAt: number;
  history: string[];
  actionFingerprints: Array<[string, number]>;
  recoveryUsed: RecoveryKind[];
  noProgress: number;
}

function checkpointStorage(): Storage | null {
  try {
    if (typeof localStorage === 'undefined' || !localStorage) return null;
    return localStorage;
  } catch {
    return null;
  }
}

export function savePhoneCheckpoint(cp: PhoneCheckpoint): boolean {
  const storage = checkpointStorage();
  if (!storage) return false;
  try {
    const trimmed: PhoneCheckpoint = {
      ...cp,
      history: cp.history.slice(-CHECKPOINT_HISTORY_MAX),
      actionFingerprints: cp.actionFingerprints.slice(-60),
      updatedAt: Date.now(),
    };
    storage.setItem(CHECKPOINT_KEY, JSON.stringify(trimmed));
    return true;
  } catch {
    return false;
  }
}

/** Load the saved task if it is valid and fresh enough to resume. */
export function loadPhoneCheckpoint(now: number = Date.now(), maxAgeMs = CHECKPOINT_MAX_AGE_MS): PhoneCheckpoint | null {
  const storage = checkpointStorage();
  if (!storage) return null;
  let raw: unknown;
  try {
    const text = storage.getItem(CHECKPOINT_KEY);
    if (!text) return null;
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object') return null;
  const cp = raw as Partial<PhoneCheckpoint>;
  if (cp.v !== 1 || typeof cp.goal !== 'string' || !cp.goal.trim()) return null;
  if (typeof cp.steps !== 'number' || !Number.isFinite(cp.steps) || cp.steps < 0) return null;
  if (typeof cp.updatedAt !== 'number' || now - cp.updatedAt > maxAgeMs) return null;
  if (cp.updatedAt > now + 60_000) return null;
  const history = Array.isArray(cp.history) ? cp.history.filter((h): h is string => typeof h === 'string') : [];
  const fingerprints = Array.isArray(cp.actionFingerprints)
    ? cp.actionFingerprints.filter(
        (entry): entry is [string, number] =>
          Array.isArray(entry) && typeof entry[0] === 'string' && typeof entry[1] === 'number',
      )
    : [];
  const recoveryUsed = Array.isArray(cp.recoveryUsed)
    ? cp.recoveryUsed.filter((k): k is RecoveryKind =>
        ['wait', 'snapshot', 'vision', 'scroll', 'back', 'ask'].includes(k as string),
      )
    : [];
  return {
    v: 1,
    taskId: typeof cp.taskId === 'string' ? cp.taskId : '',
    goal: cp.goal.trim(),
    steps: Math.floor(cp.steps),
    startedAt: typeof cp.startedAt === 'number' ? cp.startedAt : cp.updatedAt,
    updatedAt: cp.updatedAt,
    history,
    actionFingerprints: fingerprints,
    recoveryUsed,
    noProgress: typeof cp.noProgress === 'number' && cp.noProgress >= 0 ? Math.floor(cp.noProgress) : 0,
  };
}

export function clearPhoneCheckpoint(): void {
  const storage = checkpointStorage();
  if (!storage) return;
  try {
    storage.removeItem(CHECKPOINT_KEY);
  } catch {
    /* nothing to clear */
  }
}
