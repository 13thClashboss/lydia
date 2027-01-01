import { Capacitor, registerPlugin } from '@capacitor/core';
import type { ActOptions, ScreenNode, ScreenSnapshot } from '../automation';

/**
 * Area 5 — phone control bridge (native: PhoneControlPlugin.kt +
 * PhoneTaskService.kt + TaskOverlay.kt + LydiaAccessibilityService.kt).
 *
 * The agent loop (agentLoop.ts) drives tasks through here:
 * startTask brings up the foreground-service notification and the
 * floating pause/takeover/stop pill; phoneAct is the loop's only act
 * path and enforces the draft gate for Send taps natively. Snapshot
 * reading still goes through ../automation (Automation plugin).
 */

export type PhoneTaskStatus =
  | 'idle'
  | 'running'
  | 'paused'
  | 'takeover'
  | 'awaitingApproval'
  | 'done'
  | 'stopped'
  | 'error';

export interface PhoneTaskState {
  taskId: string;
  goal: string;
  status: PhoneTaskStatus;
  step: number;
  statusText: string;
  overlayShown: boolean;
  updatedAt: number;
}

export type DraftStatus = 'pending' | 'approved' | 'discarded' | 'sent';
export type ApprovalSource = 'overlay' | 'manual' | 'voice';

export interface MessageDraft {
  id: string;
  channel: string;
  recipientName: string;
  recipientAddress: string;
  contactId: string;
  body: string;
  status: DraftStatus;
  approvalSource: ApprovalSource | '';
  hash: string;
  createdAt: number;
  updatedAt: number;
  sentAt?: number;
}

export interface ContactCandidate {
  contactId: string;
  name: string;
  number: string;
  label: string;
  score: number;
}

export interface ContactResolution {
  query: string;
  candidates: ContactCandidate[];
  /** Top two different people scored within 10 — ask the user, never guess. */
  ambiguous: boolean;
}

export interface ShizukuStatus {
  installed: boolean;
  versionName: string;
  /** Always true in this build: detection is real, virtual display is not wired. */
  scaffold: boolean;
  virtualDisplayAvailable: boolean;
  reason: string;
}

export interface PhoneControlStatus {
  native: boolean;
  disclosure: string;
  killSwitch: boolean;
  accessibility: { enabled: boolean; running: boolean };
  overlay: { granted: boolean; pillShowing: boolean };
  contacts: { granted: boolean };
  task: PhoneTaskState;
  shizuku: ShizukuStatus;
}

/** Snapshot node with the Area 5 native additions. */
export interface PhoneScreenNode extends ScreenNode {
  /** 'password' | 'paymentOrCode' | 'payment' | '' */
  sensitive?: string;
  injectionSuspected?: boolean;
}

export interface PhoneScreenSnapshot extends Omit<ScreenSnapshot, 'nodes'> {
  nodes: PhoneScreenNode[];
  untrusted?: boolean;
  injectionSuspectedCount?: number;
}

export class PhoneControlError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'PhoneControlError';
    this.code = code;
  }
}

interface PhoneControlNativePlugin {
  status(): Promise<PhoneControlStatus>;
  openOverlaySettings(): Promise<{ opened: boolean }>;
  openAccessibilitySettings(): Promise<{ opened: boolean }>;
  setKillSwitch(opts: { engaged: boolean }): Promise<{ engaged: boolean; task: PhoneTaskState }>;
  startTask(opts: { goal: string }): Promise<{
    task: PhoneTaskState;
    overlayShown: boolean;
    overlayHint: string;
  }>;
  reportProgress(opts: { step: number; statusText: string }): Promise<{ task: PhoneTaskState }>;
  pauseTask(): Promise<{ task: PhoneTaskState }>;
  resumeTask(): Promise<{ task: PhoneTaskState }>;
  takeoverTask(): Promise<{ task: PhoneTaskState }>;
  stopTask(): Promise<{ task: PhoneTaskState }>;
  finishTask(opts: { status: 'done' | 'error'; statusText: string }): Promise<{ task: PhoneTaskState }>;
  getTaskState(): Promise<{ task: PhoneTaskState }>;
  phoneAct(
    opts: ActOptions & { draftId?: string },
  ): Promise<{ ok: boolean; action: string; detail: string; draftSent: boolean }>;
  createDraft(opts: {
    channel?: string;
    recipientName: string;
    recipientAddress?: string;
    contactId?: string;
    body: string;
  }): Promise<{ draft: MessageDraft; approvalCardShown: boolean }>;
  approveDraft(opts: { id: string; source: 'manual' | 'voice' }): Promise<{ draft: MessageDraft }>;
  discardDraft(opts: { id: string }): Promise<{ draft: MessageDraft }>;
  editDraft(opts: { id: string; body: string }): Promise<{ draft: MessageDraft }>;
  getDraft(opts: { id: string }): Promise<{ draft: MessageDraft }>;
  listDrafts(): Promise<{ drafts: MessageDraft[] }>;
  requestContactsPermission(): Promise<{ granted: boolean }>;
  resolveContact(opts: { query: string; limit?: number }): Promise<ContactResolution>;
  openShizuku(): Promise<{ opened: boolean }>;
  addListener(
    event: 'taskState',
    cb: (data: PhoneTaskState) => void,
  ): Promise<{ remove: () => Promise<void> }>;
  addListener(
    event: 'draftChanged',
    cb: (data: MessageDraft) => void,
  ): Promise<{ remove: () => Promise<void> }>;
}

const Native = registerPlugin<PhoneControlNativePlugin>('PhoneControl');

export const hasPhoneControl = (): boolean => Capacitor.isNativePlatform();

async function call<T>(fn: () => Promise<T>): Promise<T> {
  if (!hasPhoneControl()) {
    throw new PhoneControlError(
      'NOT_NATIVE',
      'Phone control needs the Android app — it does not work in the browser version.',
    );
  }
  try {
    return await fn();
  } catch (e) {
    const err = e as { code?: string; message?: string };
    throw new PhoneControlError(err?.code ?? 'ACTION_FAILED', err?.message ?? 'Phone control failed.');
  }
}

/** Null on web or on an older APK without the plugin. */
export async function getPhoneControlStatus(): Promise<PhoneControlStatus | null> {
  if (!hasPhoneControl()) return null;
  try {
    return await Native.status();
  } catch {
    return null;
  }
}

export const openOverlaySettings = () => call(() => Native.openOverlaySettings());
export const openPhoneAccessibilitySettings = () => call(() => Native.openAccessibilitySettings());
export const setPhoneKillSwitch = (engaged: boolean) => call(() => Native.setKillSwitch({ engaged }));

export const startPhoneTask = (goal: string) => call(() => Native.startTask({ goal }));
export const reportPhoneProgress = (step: number, statusText: string) =>
  call(async () => (await Native.reportProgress({ step, statusText })).task);
export const pausePhoneTask = () => call(async () => (await Native.pauseTask()).task);
export const resumePhoneTask = () => call(async () => (await Native.resumeTask()).task);
export const takeoverPhoneTask = () => call(async () => (await Native.takeoverTask()).task);
export const stopPhoneTask = () => call(async () => (await Native.stopTask()).task);
export const finishPhoneTask = (status: 'done' | 'error', statusText: string) =>
  call(async () => (await Native.finishTask({ status, statusText })).task);
export const getPhoneTaskState = () => call(async () => (await Native.getTaskState()).task);

/**
 * The loop's hands. Send-like clicks require `draftId` of an approved
 * draft (native-enforced); payments/passwords/codes are refused
 * natively no matter what is passed here.
 */
export const phoneAct = (opts: ActOptions & { draftId?: string }) =>
  call(() => Native.phoneAct(opts));

export const createMessageDraft = (opts: {
  channel?: string;
  recipientName: string;
  recipientAddress?: string;
  contactId?: string;
  body: string;
}) => call(() => Native.createDraft(opts));

/**
 * Record the user's approval. `source: 'voice'` must only be passed
 * after the user explicitly said yes to a readback of the exact
 * recipient and body — native code cannot verify a spoken yes itself.
 * Overlay-card approvals happen natively and arrive via onDraftChanged.
 */
export const approveMessageDraft = (id: string, source: 'manual' | 'voice') =>
  call(async () => (await Native.approveDraft({ id, source })).draft);
export const discardMessageDraft = (id: string) =>
  call(async () => (await Native.discardDraft({ id })).draft);
/** Editing voids any earlier approval and re-presents the draft. */
export const editMessageDraft = (id: string, body: string) =>
  call(async () => (await Native.editDraft({ id, body })).draft);
export const getMessageDraft = (id: string) =>
  call(async () => (await Native.getDraft({ id })).draft);

export async function listMessageDrafts(): Promise<MessageDraft[]> {
  if (!hasPhoneControl()) return [];
  const result = await call(() => Native.listDrafts());
  return result.drafts ?? [];
}

export const requestContactsPermission = () =>
  call(async () => (await Native.requestContactsPermission()).granted);
export const resolveContact = (query: string, limit = 5) =>
  call(() => Native.resolveContact({ query, limit }));
export const openShizuku = () => call(() => Native.openShizuku());

function subscribe<T>(event: 'taskState' | 'draftChanged', cb: (data: T) => void): () => void {
  if (!hasPhoneControl()) return () => {};
  let handle: { remove: () => Promise<void> } | null = null;
  let removed = false;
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

export const onPhoneTaskState = (cb: (state: PhoneTaskState) => void) =>
  subscribe<PhoneTaskState>('taskState', cb);
export const onDraftChanged = (cb: (draft: MessageDraft) => void) =>
  subscribe<MessageDraft>('draftChanged', cb);
