import { Capacitor, registerPlugin } from '@capacitor/core';
import {
  describeCommand,
  executeDeviceCommand,
  type DeviceCommand,
} from './deviceControl';

/**
 * Phase 5+6 bridge: accessibility screen reading/acting, notification
 * reading/replying, routines, geofences, car mode, kill switch.
 * Native side: AutomationPlugin.kt (+ LydiaAccessibilityService.kt,
 * NotificationListener.kt). Android app only — every call is safe to make
 * on web (reads return null/empty, writes throw AutomationError).
 *
 * Confirmation tiers (mirrored natively; native is the backstop):
 *  - Tier 0 read-only: status/snapshot/screenshot/list*. No confirmation.
 *  - Tier 1 reversible: back/home/scroll/focus/type/plain click/tap/swipe,
 *    routines without call/text. No confirmation.
 *  - Tier 2 consequential: clicking a send/pay/buy/delete/… element,
 *    replying to a notification, routines containing call/text. The UI
 *    must confirm with the user, then pass `confirmed: true`. Without it
 *    native refuses with code CONFIRMATION_REQUIRED.
 *  - Always blocked: password fields (read or type) and anything while
 *    the kill switch is engaged. No confirmation overrides these.
 */

export type AutomationErrorCode =
  | 'NOT_NATIVE'
  | 'NOT_ENABLED'
  | 'KILL_SWITCH'
  | 'PASSWORD_FIELD'
  | 'CONFIRMATION_REQUIRED'
  | 'STALE_SNAPSHOT'
  | 'NO_WINDOW'
  | 'NOT_EDITABLE'
  | 'UNSUPPORTED'
  | 'PERMISSION_DENIED'
  | 'NO_LOCATION'
  | 'NOTIFICATION_GONE'
  | 'NO_REPLY_ACTION'
  | 'BAD_ARGS'
  | 'ACTION_FAILED';

export class AutomationError extends Error {
  code: AutomationErrorCode | string;
  constructor(code: AutomationErrorCode | string, message: string) {
    super(message);
    this.name = 'AutomationError';
    this.code = code;
  }
}

export interface AutomationStatus {
  native: boolean;
  disclosure: string;
  killSwitch: boolean;
  carMode: boolean;
  accessibility: {
    enabled: boolean;
    running: boolean;
    foregroundPackage: string;
    screenshotSupported: boolean;
  };
  notifications: { granted: boolean; connected: boolean };
  locationPermission: boolean;
  geofenceWatching: boolean;
}

export interface ScreenNode {
  index: number;
  depth: number;
  className: string;
  viewId: string;
  text: string;
  contentDescription: string;
  hint: string;
  bounds: { left: number; top: number; right: number; bottom: number };
  clickable: boolean;
  longClickable: boolean;
  editable: boolean;
  scrollable: boolean;
  checkable: boolean;
  checked: boolean;
  enabled: boolean;
  focused: boolean;
  password: boolean;
  actions?: string[];
}

export interface ScreenSnapshot {
  snapshotId: number;
  packageName: string;
  takenAt: number;
  nodeCount: number;
  truncated: boolean;
  nodes: ScreenNode[];
}

export type ScreenAction =
  | 'click'
  | 'longClick'
  | 'type'
  | 'clearText'
  | 'focus'
  | 'pressEnter'
  | 'scroll'
  | 'back'
  | 'home'
  | 'quickSettings'
  | 'recents'
  | 'notifications'
  | 'tapAt'
  | 'swipe';

export interface ActOptions {
  action: ScreenAction;
  /** Node index from the latest snapshot (click/type/scroll/focus/…). */
  index?: number;
  /** Pass the snapshot's id so a stale index is refused, not mis-tapped. */
  snapshotId?: number;
  text?: string;
  append?: boolean;
  direction?: 'up' | 'down' | 'left' | 'right';
  x?: number;
  y?: number;
  x2?: number;
  y2?: number;
  durationMs?: number;
  /** Tier 2 only: true after the user confirmed in the UI. */
  confirmed?: boolean;
}

export interface Screenshot {
  base64: string;
  mimeType: 'image/jpeg';
  width: number;
  height: number;
}

export interface PhoneNotification {
  key: string;
  packageName: string;
  appLabel: string;
  title: string;
  text: string;
  subText: string;
  category: string;
  postTime: number;
  ongoing: boolean;
  clearable: boolean;
  active: boolean;
  hasReplyAction: boolean;
  actions: { title: string; isReply: boolean }[];
}

export interface Routine {
  id: string;
  name: string;
  trigger: string;
  commands: DeviceCommand[];
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface Geofence {
  id: string;
  name: string;
  latitude: number;
  longitude: number;
  radiusMeters: number;
  triggerOn: 'enter' | 'exit' | 'both';
  routineId: string;
  enabled: boolean;
  inside?: boolean;
}

export interface GeofenceState {
  id: string;
  name: string;
  inside: boolean;
  distanceMeters: number;
  transition: '' | 'enter' | 'exit';
}

export interface GeofenceEvent {
  geofenceId: string;
  name: string;
  transition: 'enter' | 'exit';
  distanceMeters: number;
}

export interface RoutineTriggeredEvent {
  routine: Routine;
  source: string;
  geofenceName?: string;
  transition?: string;
}

interface AutomationNativePlugin {
  status(): Promise<AutomationStatus>;
  openAccessibilitySettings(): Promise<{ opened: boolean }>;
  openNotificationSettings(): Promise<{ opened: boolean }>;
  setKillSwitch(opts: { engaged: boolean }): Promise<{ engaged: boolean }>;
  getCarMode(): Promise<{ enabled: boolean }>;
  setCarMode(opts: { enabled: boolean }): Promise<{ enabled: boolean }>;
  snapshot(opts: { maxNodes?: number; behindPanel?: boolean }): Promise<ScreenSnapshot>;
  act(opts: ActOptions): Promise<{ ok: boolean; action: string; detail: string }>;
  screenshot(opts: { quality?: number; maxDimension?: number }): Promise<Screenshot>;
  listNotifications(opts: {
    limit?: number;
    activeOnly?: boolean;
  }): Promise<{ notifications: PhoneNotification[]; granted: boolean; connected: boolean }>;
  replyNotification(opts: {
    key: string;
    text: string;
    confirmed: boolean;
  }): Promise<{ ok: boolean }>;
  listRoutines(): Promise<{ routines: Routine[] }>;
  saveRoutine(opts: {
    id?: string;
    name: string;
    trigger: string;
    commands: DeviceCommand[];
    enabled?: boolean;
  }): Promise<{ routine: Routine }>;
  deleteRoutine(opts: { id: string }): Promise<{ removed: boolean }>;
  matchRoutine(opts: { phrase: string }): Promise<{ routine: Routine | null }>;
  requestLocationPermission(): Promise<{ granted: boolean }>;
  listGeofences(): Promise<{
    geofences: Geofence[];
    watching: boolean;
    locationPermission: boolean;
  }>;
  saveGeofence(opts: {
    id?: string;
    name: string;
    latitude: number;
    longitude: number;
    radiusMeters?: number;
    triggerOn?: Geofence['triggerOn'];
    routineId?: string;
    enabled?: boolean;
  }): Promise<{ geofence: Geofence }>;
  deleteGeofence(opts: { id: string }): Promise<{ removed: boolean }>;
  checkGeofences(): Promise<{
    states: GeofenceState[];
    latitude: number;
    longitude: number;
    accuracyMeters: number;
    fixAt: number;
  }>;
  startGeofenceWatch(): Promise<{ watching: boolean }>;
  stopGeofenceWatch(): Promise<{ watching: boolean }>;
  addListener(
    event: 'notification',
    cb: (data: PhoneNotification) => void,
  ): Promise<{ remove: () => Promise<void> }>;
  addListener(
    event: 'geofence',
    cb: (data: GeofenceEvent) => void,
  ): Promise<{ remove: () => Promise<void> }>;
  addListener(
    event: 'routineTriggered',
    cb: (data: RoutineTriggeredEvent) => void,
  ): Promise<{ remove: () => Promise<void> }>;
  addListener(
    event: 'carModeChanged' | 'killSwitchChanged',
    cb: (data: { enabled?: boolean; engaged?: boolean }) => void,
  ): Promise<{ remove: () => Promise<void> }>;
}

const Native = registerPlugin<AutomationNativePlugin>('Automation');

export const hasAutomation = (): boolean => Capacitor.isNativePlatform();

function notNative(): AutomationError {
  return new AutomationError(
    'NOT_NATIVE',
    'Automation needs the Android app — it does not work in the browser version.',
  );
}

/** Normalize Capacitor rejections (which carry our native error code). */
async function call<T>(fn: () => Promise<T>): Promise<T> {
  if (!hasAutomation()) throw notNative();
  try {
    return await fn();
  } catch (e) {
    const err = e as { code?: string; message?: string };
    throw new AutomationError(
      err?.code ?? 'ACTION_FAILED',
      err?.message ?? 'Automation action failed.',
    );
  }
}

/* ---------------- Status / settings / switches ---------------- */

/** Null on web or if the plugin is not registered yet (older APK). */
export async function getAutomationStatus(): Promise<AutomationStatus | null> {
  if (!hasAutomation()) return null;
  try {
    return await Native.status();
  } catch {
    return null;
  }
}

export const openAccessibilitySettings = () => call(() => Native.openAccessibilitySettings());
export const openNotificationSettings = () => call(() => Native.openNotificationSettings());
export const setKillSwitch = (engaged: boolean) =>
  call(() => Native.setKillSwitch({ engaged }));

export async function getCarMode(): Promise<boolean> {
  if (!hasAutomation()) return false;
  try {
    return (await Native.getCarMode()).enabled;
  } catch {
    return false;
  }
}

export const setCarMode = (enabled: boolean) => call(() => Native.setCarMode({ enabled }));

/* ---------------- Screen snapshot / act / screenshot ---------------- */

export const snapshotUnderPanel = () =>
  call(() => Native.snapshot({ maxNodes: 300, behindPanel: true }));

export const snapshotScreen = (maxNodes = 300) =>
  call(() => Native.snapshot({ maxNodes }));

export const actOnScreen = (opts: ActOptions) => call(() => Native.act(opts));

export const screenshotScreen = (opts: { quality?: number; maxDimension?: number } = {}) =>
  call(() => Native.screenshot(opts));

/** Keep in sync with SENSITIVE_CLICK in LydiaAccessibilityService.kt. */
const SENSITIVE_CLICK =
  /\b(send|pay|buy|purchase|checkout|place order|confirm order|delete|remove account|transfer|wire|install|uninstall|allow|grant|approve|authorize|sign in|log in|submit|post|publish|call now|dial)\b/i;

/**
 * Which confirmation tier an action falls in, so the UI can ask first
 * instead of bouncing off the native CONFIRMATION_REQUIRED refusal.
 * Pass the target node (from the snapshot) for click/longClick.
 */
export function classifyActTier(opts: ActOptions, node?: ScreenNode | null): 1 | 2 {
  if ((opts.action === 'click' || opts.action === 'longClick') && node) {
    const label = `${node.text} ${node.contentDescription}`.trim();
    if (label && SENSITIVE_CLICK.test(label)) return 2;
  }
  return 1;
}

/**
 * Compact text rendering of a snapshot for a model prompt: only nodes a
 * person would act on or read, one per line, index first.
 * Example: `[12] Button "Send" clickable`
 */
export function snapshotToPrompt(snapshot: ScreenSnapshot, maxLines = 120): string {
  const lines: string[] = [
    `Screen of ${snapshot.packageName || 'unknown app'} (snapshotId=${snapshot.snapshotId}` +
      `${snapshot.truncated ? ', truncated' : ''}). Act with [[TOOL:screen action=click index=N snapshotId=${snapshot.snapshotId}]] using an index below, then snapshot again.`,
  ];
  const seen = new Set<string>();
  let chars = lines[0].length;
  for (const node of snapshot.nodes) {
    if (lines.length > maxLines || chars > 7000) {
      lines.push('…more elements not shown; scroll or take another snapshot.');
      break;
    }
    const rawLabel = node.password
      ? '(password field)'
      : node.text || node.contentDescription || node.hint;
    const label = rawLabel.length > 90 ? `${rawLabel.slice(0, 90)}…` : rawLabel;
    const dedupeKey = `${node.className}|${label}|${node.clickable}|${node.editable}`;
    if (label && seen.has(dedupeKey) && !node.clickable && !node.editable) continue;
    seen.add(dedupeKey);
    const interesting =
      label || node.clickable || node.editable || node.scrollable || node.checkable;
    if (!interesting) continue;
    const flags = [
      node.clickable ? 'clickable' : '',
      node.editable ? 'editable' : '',
      node.scrollable ? 'scrollable' : '',
      node.checkable ? (node.checked ? 'checked' : 'unchecked') : '',
      node.focused ? 'focused' : '',
      !node.enabled ? 'disabled' : '',
    ]
      .filter(Boolean)
      .join(' ');
    const line = `[${node.index}] ${node.className}${label ? ` "${label}"` : ''}${flags ? ` ${flags}` : ''}`;
    chars += line.length + 1;
    lines.push(line);
  }
  return lines.join('\n');
}

/* ---------------- Model screen tools ---------------- */

/** Prompt fragment; deviceControl's tool prompt already includes these. */
export function screenToolPrompt(): string {
  return `Screen tools: [[TOOL:screen action=snapshot]] reads the current screen as numbered elements; [[TOOL:screen action=click index=N snapshotId=S]] / type / scroll direction=down / back / home act on it; [[TOOL:notifications]] reads notifications. Always snapshot first, act on indexes from the latest snapshot only, and snapshot again after acting. Password fields are blocked — ask the user to type those.`;
}

type ScreenToolCommand = Extract<DeviceCommand, { kind: 'screen' }>;

/**
 * Run one [[TOOL:screen …]] command and return model-ready text. Every
 * failure explains the next step (enable accessibility, re-snapshot,
 * confirm) instead of dead-ending the agent loop.
 */
export async function executeScreenTool(command: ScreenToolCommand): Promise<string> {
  const status = await getAutomationStatus().catch(() => null);
  if (!status) {
    return 'Screen reading needs the Android app with the automation plugin. In this build it is unavailable — use the browser tools for web tasks, or open the app for the user with open_app.';
  }
  if (!status.accessibility.enabled || !status.accessibility.running) {
    return 'Screen access is not enabled yet. Tell the user: open Settings in this app, turn on Accessibility for Lydia (Android Settings → Accessibility → Installed apps → Lydia), then ask again — after that I can read and tap the screen myself. Do not claim it is impossible.';
  }
  if (status.killSwitch) {
    return 'The automation kill switch is on, so screen actions are paused. Tell the user to turn the kill switch off in Settings if they want me to act on the screen.';
  }
  try {
    if (command.action === 'snapshot') {
      return snapshotToPrompt(await snapshotScreen());
    }
    const direction =
      command.direction === 'up' || command.direction === 'left' || command.direction === 'right'
        ? command.direction
        : 'down';
    const result = await actOnScreen({
      action: command.action as ScreenAction,
      index: command.index,
      snapshotId: command.snapshotId,
      text: command.text,
      direction,
    });
    // Fresh snapshot so the model sees the result and can take the next step.
    await new Promise((r) => setTimeout(r, 450));
    const snap = await snapshotScreen().catch(() => null);
    return snap
      ? `${result.detail || `Did ${command.action}.`}\n${snapshotToPrompt(snap)}`
      : result.detail || `Did ${command.action}. Take a snapshot to see the result.`;
  } catch (e) {
    if (e instanceof AutomationError) {
      if (e.code === 'CONFIRMATION_REQUIRED')
        return `That tap needs the user's OK first (${e.message}). Ask them to confirm, and only retry after they say yes.`;
      if (e.code === 'STALE_SNAPSHOT')
        return 'That element index is stale — the screen changed. Take a fresh [[TOOL:screen action=snapshot]] and act on the new indexes.';
      if (e.code === 'PASSWORD_FIELD')
        return 'That is a password field, which is always blocked. Ask the user to type it themselves, then continue.';
      if (e.code === 'NOT_ENABLED')
        return 'Accessibility is not running. Tell the user to enable Lydia under Android Settings → Accessibility → Installed apps, then ask again.';
    }
    return `Screen action failed: ${e instanceof Error ? e.message : String(e)}. Take a fresh snapshot and try a different element, or tell the user what blocked it.`;
  }
}

export function formatNotificationsForModel(list: PhoneNotification[]): string {
  if (!list.length) return 'No current notifications.';
  const lines = list.slice(0, 25).map((n) => {
    const body = [n.title, n.text].filter(Boolean).join(': ');
    return `- [${n.appLabel}] ${body.slice(0, 220)}${n.hasReplyAction ? ` (can reply: [[TOOL:reply_notification key=${n.key} body=…]])` : ''}`;
  });
  return `Notifications (${list.length}):\n${lines.join('\n')}`;
}

/** [[TOOL:notifications]] executor with the same never-dead-end errors. */
export async function executeNotificationsTool(): Promise<string> {
  const status = await getAutomationStatus().catch(() => null);
  if (!status)
    return 'Notification reading needs the Android app. It is unavailable in this build.';
  if (!status.notifications.granted)
    return 'Notification access is not granted yet. Tell the user: enable Lydia under Android Settings → Notifications → Device & app notifications (notification access), then ask again. Do not claim it is impossible.';
  try {
    return formatNotificationsForModel(await listNotifications({ limit: 25, activeOnly: true }));
  } catch (e) {
    return `Could not read notifications: ${e instanceof Error ? e.message : String(e)}.`;
  }
}

/* ---------------- Notifications ---------------- */

export async function listNotifications(
  opts: { limit?: number; activeOnly?: boolean } = {},
): Promise<PhoneNotification[]> {
  if (!hasAutomation()) return [];
  const result = await call(() => Native.listNotifications(opts));
  return result.notifications ?? [];
}

/**
 * Tier 2: only call with `confirmed: true` after the user has confirmed
 * sending this exact reply. Native refuses otherwise.
 */
export const replyToNotification = (key: string, text: string, confirmed: boolean) =>
  call(() => Native.replyNotification({ key, text, confirmed }));

/* ---------------- Routines ---------------- */

export async function listRoutines(): Promise<Routine[]> {
  if (!hasAutomation()) return [];
  const result = await call(() => Native.listRoutines());
  return result.routines ?? [];
}

export const saveRoutine = (routine: {
  id?: string;
  name: string;
  trigger: string;
  commands: DeviceCommand[];
  enabled?: boolean;
}) => call(async () => (await Native.saveRoutine(routine)).routine);

export const deleteRoutine = (id: string) => call(() => Native.deleteRoutine({ id }));

export async function matchRoutine(phrase: string): Promise<Routine | null> {
  if (!hasAutomation()) return null;
  try {
    return (await Native.matchRoutine({ phrase })).routine ?? null;
  } catch {
    return null;
  }
}

/** Tier 2 when the routine would call or text someone. */
export function routineNeedsConfirm(routine: Routine): boolean {
  return routine.commands.some((c) => c.kind === 'call' || c.kind === 'text');
}

export function describeRoutine(routine: Routine): string {
  return routine.commands.map(describeCommand).join(', then ');
}

/**
 * Run a routine's commands in order through the existing device-command
 * executor. Throws CONFIRMATION_REQUIRED for Tier 2 routines unless
 * `confirmed` is true. Returns one result line per command; a failing
 * command stops the routine (later steps may depend on it).
 */
export async function runRoutine(
  routine: Routine,
  opts: { confirmed?: boolean } = {},
): Promise<string[]> {
  if (routineNeedsConfirm(routine) && !opts.confirmed) {
    throw new AutomationError(
      'CONFIRMATION_REQUIRED',
      `Routine "${routine.name}" would ${describeRoutine(routine)}. Confirm before running it.`,
    );
  }
  const results: string[] = [];
  for (const command of routine.commands) {
    results.push(await executeDeviceCommand(command));
  }
  return results;
}

/**
 * Chat/voice integration point: if `phrase` matches a routine trigger,
 * run it (asking via `confirm` first for Tier 2) and return result lines.
 * Returns null when nothing matched, so normal chat handling continues.
 */
const normalizeTrigger = (t: string) =>
  t.toLowerCase().replace(/[^a-z0-9 ]+/g, '').replace(/\b(please|hey|lydia|can|you|just|now)\b/g, '').replace(/\s+/g, ' ').trim();

/** Native exact match first, then filler-stripped / near-identical trigger. */
export async function matchRoutineFuzzy(phrase: string): Promise<Routine | null> {
  const exact = await matchRoutine(phrase);
  if (exact) return exact;
  if (!hasAutomation() || phrase.includes('?')) return null;
  const norm = normalizeTrigger(phrase);
  if (!norm) return null;
  const routines = await listRoutines().catch(() => [] as Routine[]);
  const tokens = new Set(norm.split(' '));
  let best: Routine | null = null;
  let bestScore = 0;
  for (const r of routines) {
    if (!r.enabled) continue;
    const trigger = normalizeTrigger(r.trigger);
    if (trigger === norm) return r;
    const other = new Set(trigger.split(' ').filter(Boolean));
    if (!other.size) continue;
    const inter = [...tokens].filter((t) => other.has(t)).length;
    const score = inter / (tokens.size + other.size - inter);
    if (score > bestScore) { bestScore = score; best = r; }
  }
  return bestScore >= 0.85 ? best : null;
}

export async function tryRunRoutinePhrase(
  phrase: string,
  confirm?: (prompt: string) => Promise<boolean>,
): Promise<string[] | null> {
  const routine = await matchRoutineFuzzy(phrase);
  if (!routine) return null;
  let confirmed = false;
  if (routineNeedsConfirm(routine)) {
    const prompt = `Run "${routine.name}"? It would ${describeRoutine(routine)}.`;
    confirmed = confirm ? await confirm(prompt) : false;
    if (!confirmed) return [`Okay, I won't run "${routine.name}".`];
  }
  return runRoutine(routine, { confirmed });
}

/* ---------------- Geofences ---------------- */

export const requestLocationPermission = () =>
  call(async () => (await Native.requestLocationPermission()).granted);

export async function listGeofences(): Promise<Geofence[]> {
  if (!hasAutomation()) return [];
  const result = await call(() => Native.listGeofences());
  return result.geofences ?? [];
}

export const saveGeofence = (fence: {
  id?: string;
  name: string;
  latitude: number;
  longitude: number;
  radiusMeters?: number;
  triggerOn?: Geofence['triggerOn'];
  routineId?: string;
  enabled?: boolean;
}) => call(async () => (await Native.saveGeofence(fence)).geofence);

export const deleteGeofence = (id: string) => call(() => Native.deleteGeofence({ id }));
export const checkGeofences = () => call(() => Native.checkGeofences());
export const startGeofenceWatch = () => call(() => Native.startGeofenceWatch());
export const stopGeofenceWatch = () => call(() => Native.stopGeofenceWatch());

/* ---------------- Events ---------------- */

function subscribe<T>(
  event: 'notification' | 'geofence' | 'routineTriggered' | 'carModeChanged' | 'killSwitchChanged',
  cb: (data: T) => void,
): () => void {
  if (!hasAutomation()) return () => {};
  let handle: { remove: () => Promise<void> } | null = null;
  let removed = false;
  // The overloads are per-event; this generic helper is the one place
  // that needs the cast.
  (Native.addListener as (e: string, c: (d: T) => void) => Promise<{ remove: () => Promise<void> }>)(
    event,
    cb,
  )
    .then((h) => {
      if (removed) h.remove().catch(() => {});
      else handle = h;
    })
    .catch(() => {});
  return () => {
    removed = true;
    handle?.remove().catch(() => {});
  };
}

export const onNotification = (cb: (n: PhoneNotification) => void) =>
  subscribe<PhoneNotification>('notification', cb);

export const onGeofence = (cb: (e: GeofenceEvent) => void) =>
  subscribe<GeofenceEvent>('geofence', cb);

export const onRoutineTriggered = (cb: (e: RoutineTriggeredEvent) => void) =>
  subscribe<RoutineTriggeredEvent>('routineTriggered', cb);

export const onCarModeChanged = (cb: (enabled: boolean) => void) =>
  subscribe<{ enabled?: boolean }>('carModeChanged', (d) => cb(d.enabled ?? false));

/**
 * Handle a geofence-fired routine: Tier 2 routines still ask first
 * (a geofence is not user confirmation to call/text someone).
 */
export async function handleRoutineTrigger(
  event: RoutineTriggeredEvent,
  confirm?: (prompt: string) => Promise<boolean>,
): Promise<string[]> {
  const routine = event.routine;
  let confirmed = false;
  if (routineNeedsConfirm(routine)) {
    const where = event.geofenceName ? ` (${event.transition ?? 'near'} ${event.geofenceName})` : '';
    confirmed = confirm
      ? await confirm(`Run "${routine.name}"${where}? It would ${describeRoutine(routine)}.`)
      : false;
    if (!confirmed) return [`Skipped "${routine.name}" — it needs confirmation.`];
  }
  return runRoutine(routine, { confirmed });
}
