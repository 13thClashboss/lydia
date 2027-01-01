import type { PhoneAgentOptions, PhoneAgentResult } from './agentLoop';
import type { PhoneCheckpoint } from './loopHardening';
import type { PhoneControlStatus } from './native';

/**
 * Resume a saved phone task after an app kill.
 *
 * The agent loop writes a checkpoint after every step (loopHardening.ts)
 * and leaves it in place for hand-over / budget / paused endings. On the
 * next app launch the resume watcher loads that checkpoint and starts
 * the loop again with `resumeFrom`, so the task continues from its saved
 * history and step count instead of starting over.
 *
 * This function is pure orchestration (deps injected) so the phone
 * checks can run without Android. It never resumes when it cannot act:
 * no checkpoint, not the native app, no plugin status, kill switch on,
 * a task already active natively, or the accessibility service off — in
 * those cases the checkpoint stays for a later launch and ages out.
 */

export interface PhoneResumeDeps {
  load(): PhoneCheckpoint | null;
  hasControl(): boolean;
  status(): Promise<PhoneControlStatus | null>;
  askModel: PhoneAgentOptions['askModel'];
  run(opts: PhoneAgentOptions): Promise<PhoneAgentResult>;
  signal?: AbortSignal;
}

export type ResumeSkipReason =
  | 'no-checkpoint'
  | 'not-native'
  | 'no-status'
  | 'kill-switch'
  | 'task-active'
  | 'accessibility-off';

export type PhoneResumeOutcome =
  | { resumed: true; result: PhoneAgentResult }
  | { resumed: false; reason: ResumeSkipReason };

const ACTIVE_TASK_STATUSES = ['running', 'paused', 'takeover', 'awaitingApproval'];

export async function resumeSavedPhoneTask(deps: PhoneResumeDeps): Promise<PhoneResumeOutcome> {
  const checkpoint = deps.load();
  if (!checkpoint) return { resumed: false, reason: 'no-checkpoint' };
  if (!deps.hasControl()) return { resumed: false, reason: 'not-native' };
  const status = await deps.status().catch(() => null);
  if (!status) return { resumed: false, reason: 'no-status' };
  if (status.killSwitch) return { resumed: false, reason: 'kill-switch' };
  if (ACTIVE_TASK_STATUSES.includes(status.task.status)) return { resumed: false, reason: 'task-active' };
  if (!status.accessibility.running) return { resumed: false, reason: 'accessibility-off' };
  const result = await deps.run({
    goal: checkpoint.goal,
    askModel: deps.askModel,
    resumeFrom: checkpoint,
    startTask: true,
    signal: deps.signal,
  });
  return { resumed: true, result };
}
