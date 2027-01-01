import {
  approveMessageDraft,
  createMessageDraft,
  discardMessageDraft,
  getMessageDraft,
  onDraftChanged,
  requestContactsPermission,
  resolveContact,
  type ContactCandidate,
  type MessageDraft,
} from './native';

/**
 * Messaging drafts + contacts resolution.
 *
 * A message is always drafted first and never auto-sent: the draft sits
 * "pending" until the user approves the exact recipient and body via
 * the overlay card, an in-app button, or an explicit spoken yes to a
 * readback. Only then may the agent loop type that exact body and tap
 * Send, and native code re-checks (and consumes) the approval at the
 * tap. Editing the body voids approval.
 */

export interface ResolvedRecipient {
  name: string;
  address: string;
  contactId: string;
  candidate: ContactCandidate | null;
}

export type RecipientResult =
  | { kind: 'resolved'; recipient: ResolvedRecipient }
  | { kind: 'ambiguous'; candidates: ContactCandidate[] }
  | { kind: 'not-found'; query: string }
  | { kind: 'no-permission'; query: string };

const looksLikeNumber = (s: string): boolean => /^[+()\-.\s\d]{7,}$/.test(s.trim());

/**
 * Resolve "Mom" / "John Smith" / a raw number to one recipient.
 * Ambiguous near-ties are returned for the user to choose between —
 * this never guesses which person gets a message.
 */
export async function resolveRecipient(
  query: string,
  opts: { requestPermissionIfNeeded?: boolean } = {},
): Promise<RecipientResult> {
  const trimmed = query.trim();
  if (looksLikeNumber(trimmed)) {
    return {
      kind: 'resolved',
      recipient: { name: trimmed, address: trimmed, contactId: '', candidate: null },
    };
  }
  let resolution;
  try {
    resolution = await resolveContact(trimmed);
  } catch (e) {
    const code = (e as { code?: string })?.code;
    if (code === 'PERMISSION_DENIED') {
      if (opts.requestPermissionIfNeeded) {
        const granted = await requestContactsPermission().catch(() => false);
        if (granted) return resolveRecipient(trimmed);
      }
      return { kind: 'no-permission', query: trimmed };
    }
    throw e;
  }
  const [top] = resolution.candidates;
  if (!top) return { kind: 'not-found', query: trimmed };
  if (resolution.ambiguous) return { kind: 'ambiguous', candidates: resolution.candidates };
  return {
    kind: 'resolved',
    recipient: {
      name: top.name,
      address: top.number,
      contactId: top.contactId,
      candidate: top,
    },
  };
}

export function candidateToRecipient(candidate: ContactCandidate): ResolvedRecipient {
  return {
    name: candidate.name,
    address: candidate.number,
    contactId: candidate.contactId,
    candidate,
  };
}

/** Exact readback for voice approval. The user must hear this verbatim. */
export function draftReadback(draft: MessageDraft): string {
  return `Send this ${draft.channel || 'message'} to ${draft.recipientName}: "${draft.body}" Say yes to approve, or no to discard.`;
}

export interface ApprovalCallbacks {
  /**
   * Voice/manual approval collected by the caller (e.g. speak
   * draftReadback, listen for yes/no). Return true only on an explicit
   * yes to that exact readback. The overlay card and in-app buttons
   * work in parallel; whichever the user uses first wins.
   */
  approve?: (draft: MessageDraft, readback: string) => Promise<boolean>;
  /** How the approval was collected. Defaults to 'voice'. */
  approvalSource?: 'voice' | 'manual';
  timeoutMs?: number;
  signal?: AbortSignal;
}

export type ApprovalOutcome =
  | { kind: 'approved'; draft: MessageDraft }
  | { kind: 'discarded'; draft: MessageDraft }
  | { kind: 'timeout'; draft: MessageDraft }
  | { kind: 'aborted'; draft: MessageDraft };

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Wait for the user to approve or discard a pending draft, via any
 * surface. Polls native state as a backstop to the draftChanged event
 * (the overlay card approves natively while the app is backgrounded).
 * On timeout/abort the draft is left pending — never sent, and still
 * approvable later from the in-app list.
 */
export async function waitForDraftApproval(
  draft: MessageDraft,
  opts: ApprovalCallbacks = {},
): Promise<ApprovalOutcome> {
  const timeoutMs = opts.timeoutMs ?? 5 * 60_000;
  const deadline = Date.now() + timeoutMs;
  let current = draft;

  // Kick off the caller's voice/manual prompt without blocking the
  // overlay/in-app paths.
  if (opts.approve && current.status === 'pending') {
    const source = opts.approvalSource ?? 'voice';
    void opts
      .approve(current, draftReadback(current))
      .then(async (yes) => {
        const latest = await getMessageDraft(current.id).catch(() => null);
        if (!latest || latest.status !== 'pending') return;
        if (yes) await approveMessageDraft(current.id, source).catch(() => {});
        else await discardMessageDraft(current.id).catch(() => {});
      })
      .catch(() => {});
  }

  let eventDraft: MessageDraft | null = null;
  const unsubscribe = onDraftChanged((changed) => {
    if (changed.id === current.id) eventDraft = changed;
  });
  try {
    for (;;) {
      if (eventDraft) {
        current = eventDraft;
        eventDraft = null;
      } else {
        current = await getMessageDraft(current.id).catch(() => current);
      }
      if (current.status === 'approved' || current.status === 'sent') {
        return { kind: 'approved', draft: current };
      }
      if (current.status === 'discarded') return { kind: 'discarded', draft: current };
      if (opts.signal?.aborted) return { kind: 'aborted', draft: current };
      if (Date.now() >= deadline) return { kind: 'timeout', draft: current };
      await sleep(600);
    }
  } finally {
    unsubscribe();
  }
}

/**
 * Full draft flow for callers outside the agent loop: resolve the
 * recipient (asking via `chooseCandidate` when ambiguous), create the
 * draft, and wait for approval. Returns the approved draft — sending
 * it is still the loop's job, behind the native draft gate.
 */
export async function draftMessageWithApproval(
  input: { channel?: string; recipient: string; body: string },
  opts: ApprovalCallbacks & {
    chooseCandidate?: (candidates: ContactCandidate[]) => Promise<ContactCandidate | null>;
  } = {},
): Promise<
  | ApprovalOutcome
  | { kind: 'ambiguous'; candidates: ContactCandidate[] }
  | { kind: 'not-found'; query: string }
  | { kind: 'no-permission'; query: string }
> {
  const resolved = await resolveRecipient(input.recipient, {
    requestPermissionIfNeeded: true,
  });
  let recipient: ResolvedRecipient;
  if (resolved.kind === 'resolved') {
    recipient = resolved.recipient;
  } else if (resolved.kind === 'ambiguous') {
    const chosen = opts.chooseCandidate ? await opts.chooseCandidate(resolved.candidates) : null;
    if (!chosen) return resolved;
    recipient = candidateToRecipient(chosen);
  } else {
    return resolved;
  }
  const { draft } = await createMessageDraft({
    channel: input.channel ?? 'message',
    recipientName: recipient.name,
    recipientAddress: recipient.address,
    contactId: recipient.contactId,
    body: input.body,
  });
  return waitForDraftApproval(draft, opts);
}
