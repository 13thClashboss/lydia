import { useCallback, useEffect, useState } from 'react';
import {
  approveMessageDraft,
  discardMessageDraft,
  getPhoneControlStatus,
  listMessageDrafts,
  onDraftChanged,
  onPhoneTaskState,
  openOverlaySettings,
  openPhoneAccessibilitySettings,
  openShizuku,
  pausePhoneTask,
  requestContactsPermission,
  resumePhoneTask,
  setPhoneKillSwitch,
  stopPhoneTask,
  takeoverPhoneTask,
  type MessageDraft,
  type PhoneControlStatus,
} from './native';

/**
 * Phone-control settings section (Area 5). Self-contained: mount it in
 * Settings as <PhoneControlSettings /> — it polls native status, shows
 * permission state with the exact Settings buttons, the kill switch,
 * live task controls, pending message drafts with manual
 * approve/discard, and the honest Shizuku scaffold status.
 */

const sectionCls = 'rounded-2xl bg-night-850 border border-blue-500/20 p-4';
const hintCls = 'text-sm text-slate-400';
const btnCls =
  'inline-flex items-center gap-1 rounded-full bg-sky-500/15 border border-sky-400/40 text-sky-200 text-sm font-semibold px-3.5 py-1.5 hover:bg-sky-500/25 disabled:opacity-50';
const btnGhostCls =
  'inline-flex items-center gap-1 rounded-full border border-slate-500/40 text-slate-200 text-sm font-semibold px-3.5 py-1.5 hover:bg-slate-500/15 disabled:opacity-50';
const btnDangerCls =
  'inline-flex items-center gap-1 rounded-full bg-red-500/15 border border-red-400/40 text-red-200 text-sm font-semibold px-3.5 py-1.5 hover:bg-red-500/25 disabled:opacity-50';

function StatusRow(props: { label: string; ok: boolean; detail: string }) {
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-xl bg-night-900 border border-blue-500/15 px-3 py-2.5 min-w-0">
      <span className={props.ok ? 'text-emerald-300' : 'text-amber-300'} aria-hidden>
        {props.ok ? '●' : '○'}
      </span>
      <span className="flex-1 min-w-[140px] font-medium text-[15px] break-words">{props.label}</span>
      <span className="text-sm text-slate-400">{props.detail}</span>
    </div>
  );
}

export default function PhoneControlSettings() {
  const [status, setStatus] = useState<PhoneControlStatus | null>(null);
  const [drafts, setDrafts] = useState<MessageDraft[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const refresh = useCallback(async () => {
    const [nextStatus, nextDrafts] = await Promise.all([
      getPhoneControlStatus(),
      listMessageDrafts().catch(() => [] as MessageDraft[]),
    ]);
    setStatus(nextStatus);
    setDrafts(nextDrafts.filter((d) => d.status === 'pending' || d.status === 'approved'));
  }, []);

  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), 3_000);
    const offTask = onPhoneTaskState(() => void refresh());
    const offDraft = onDraftChanged(() => void refresh());
    return () => {
      clearInterval(timer);
      offTask();
      offDraft();
    };
  }, [refresh]);

  const run = useCallback(
    async (fn: () => Promise<unknown>) => {
      setBusy(true);
      setError('');
      try {
        await fn();
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setBusy(false);
        void refresh();
      }
    },
    [refresh],
  );

  if (!status) {
    return (
      <section className={sectionCls}>
        <h3 className="font-bold">Phone control</h3>
        <p className={hintCls + ' mt-1'}>
          Phone control runs in the Android app. It is not available in this browser version, or
          this APK predates it.
        </p>
      </section>
    );
  }

  const task = status.task;
  const taskActive = ['running', 'paused', 'takeover', 'awaitingApproval'].includes(task.status);

  return (
    <div className="space-y-4 min-w-0">
      <section className={sectionCls}>
        <h3 className="font-bold">Phone control</h3>
        <p className={hintCls + ' mt-1'}>{status.disclosure}</p>
        {error && <p className="mt-2 text-sm text-red-300">{error}</p>}

        <div className="mt-3 grid gap-2">
          <StatusRow
            label="Accessibility service"
            ok={status.accessibility.running}
            detail={status.accessibility.running ? 'On — Lydia can see and tap' : 'Off'}
          />
          <StatusRow
            label="Floating pill (draw over other apps)"
            ok={status.overlay.granted}
            detail={
              status.overlay.granted
                ? status.overlay.pillShowing
                  ? 'Showing now'
                  : 'Allowed'
                : 'Off — notification controls still work'
            }
          />
          <StatusRow
            label="Contacts (look up who to message)"
            ok={status.contacts.granted}
            detail={status.contacts.granted ? 'Allowed, read-only' : 'Off'}
          />
          <StatusRow
            label="Kill switch"
            ok={!status.killSwitch}
            detail={status.killSwitch ? 'ENGAGED — automation is off' : 'Off (automation allowed)'}
          />
        </div>

        <div className="mt-3 flex flex-wrap gap-2">
          {!status.accessibility.running && (
            <button className={btnCls} disabled={busy} onClick={() => void run(openPhoneAccessibilitySettings)}>
              Open Accessibility settings
            </button>
          )}
          {!status.overlay.granted && (
            <button className={btnCls} disabled={busy} onClick={() => void run(openOverlaySettings)}>
              Allow floating pill
            </button>
          )}
          {!status.contacts.granted && (
            <button className={btnCls} disabled={busy} onClick={() => void run(requestContactsPermission)}>
              Allow contacts lookup
            </button>
          )}
          {status.killSwitch ? (
            <button className={btnCls} disabled={busy} onClick={() => void run(() => setPhoneKillSwitch(false))}>
              Turn kill switch off
            </button>
          ) : (
            <button className={btnDangerCls} disabled={busy} onClick={() => void run(() => setPhoneKillSwitch(true))}>
              Engage kill switch
            </button>
          )}
        </div>
      </section>

      {taskActive && (
        <section className={sectionCls}>
          <h3 className="font-bold">Current task</h3>
          <p className={hintCls + ' mt-1'}>
            {task.goal} — step {task.step}, {task.status}. {task.statusText}
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            {task.status === 'running' ? (
              <button className={btnGhostCls} disabled={busy} onClick={() => void run(pausePhoneTask)}>
                Pause
              </button>
            ) : (
              <button className={btnCls} disabled={busy} onClick={() => void run(resumePhoneTask)}>
                Resume
              </button>
            )}
            <button className={btnGhostCls} disabled={busy} onClick={() => void run(takeoverPhoneTask)}>
              Take over
            </button>
            <button className={btnDangerCls} disabled={busy} onClick={() => void run(stopPhoneTask)}>
              Stop task
            </button>
          </div>
        </section>
      )}

      {drafts.length > 0 && (
        <section className={sectionCls}>
          <h3 className="font-bold">Message drafts</h3>
          <p className={hintCls + ' mt-1'}>
            Nothing here has been sent. Approving lets Lydia send exactly this text, once.
          </p>
          <div className="mt-3 grid gap-2">
            {drafts.map((draft) => (
              <div
                key={draft.id}
                className="rounded-xl bg-night-900 border border-blue-500/15 px-3 py-2.5 min-w-0"
              >
                <div className="font-medium text-[15px] break-words">
                  {draft.channel} to {draft.recipientName}
                  {draft.recipientAddress ? ` (${draft.recipientAddress})` : ''} — {draft.status}
                </div>
                <p className="mt-1 text-sm text-slate-300 break-words">“{draft.body}”</p>
                {draft.status === 'pending' && (
                  <div className="mt-2 flex flex-wrap gap-2">
                    <button
                      className={btnCls}
                      disabled={busy}
                      onClick={() => void run(() => approveMessageDraft(draft.id, 'manual'))}
                    >
                      Approve send
                    </button>
                    <button
                      className={btnDangerCls}
                      disabled={busy}
                      onClick={() => void run(() => discardMessageDraft(draft.id))}
                    >
                      Discard
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
        </section>
      )}

      <section className={sectionCls}>
        <h3 className="font-bold">Background display (Shizuku)</h3>
        <p className={hintCls + ' mt-1'}>
          {status.shizuku.installed
            ? `Shizuku ${status.shizuku.versionName} is installed. `
            : 'Shizuku is not installed. '}
          {status.shizuku.reason}
        </p>
        {status.shizuku.installed && (
          <div className="mt-3">
            <button className={btnGhostCls} disabled={busy} onClick={() => void run(openShizuku)}>
              Open Shizuku
            </button>
          </div>
        )}
      </section>
    </div>
  );
}
