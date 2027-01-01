/**
 * Debug panel: view and share app logs, record the screen, take
 * screenshots, and share or delete the saved captures. Opens from the
 * floating Debug button (DebugLauncher, mounted in main.tsx). Everything
 * stays on the device until the user taps Share.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  DebugCaptureFile,
  deleteCapture,
  hasNativeDebug,
  listCaptures,
  recordingState,
  saveLogs,
  shareCapture,
  shareLogs,
  startScreenRecording,
  stopScreenRecording,
  takeScreenshot,
} from './debugCapture';
import {
  clearDebugLogs,
  formatDebugLogs,
  getDebugEntries,
  subscribeDebugLog,
} from './debugLog';
import { LinesIcon, StopIcon, TrashIcon, XIcon } from './icons';

const fmtSize = (bytes: number) => {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
};

const fmtTime = (t: number) =>
  new Date(t).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });

function levelColor(lvl: string) {
  if (lvl === 'error') return 'text-red-300';
  if (lvl === 'warn') return 'text-amber-300';
  if (lvl === 'event') return 'text-sky-300';
  return 'text-neutral-300';
}

export default function DebugPanel({ onClose }: { onClose: () => void }) {
  const [entries, setEntries] = useState(getDebugEntries);
  const [recording, setRecording] = useState(false);
  const [recStartedAt, setRecStartedAt] = useState<number | null>(null);
  const [captures, setCaptures] = useState<DebugCaptureFile[]>([]);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState<string>('');
  const [now, setNow] = useState(Date.now());
  const logRef = useRef<HTMLDivElement>(null);
  const wasRecording = useRef(false);

  const native = hasNativeDebug();

  const refresh = useCallback(async () => {
    if (!native) return;
    const st = await recordingState().catch(() => ({ recording: false, autoStopped: false }));
    if (wasRecording.current && !st.recording && st.autoStopped) {
      setMsg('Recording stopped at 4.8 MB and was saved. Tap Share to send it. Start a new recording for the next part.');
    }
    wasRecording.current = st.recording;
    setRecording(st.recording);
    if (!st.recording) setRecStartedAt(null);
    setCaptures(await listCaptures());
  }, [native]);

  useEffect(() => subscribeDebugLog(() => setEntries(getDebugEntries())), []);

  useEffect(() => {
    void refresh();
    const timer = setInterval(() => {
      if (recording) {
        setNow(Date.now());
        // Poll so an automatic stop at the size limit shows up in the panel.
        void refresh();
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [refresh, recording]);

  useEffect(() => {
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [entries]);

  useEffect(() => {
    if (!msg) return;
    const t = setTimeout(() => setMsg(''), 5000);
    return () => clearTimeout(t);
  }, [msg]);

  const run = async (key: string, fn: () => Promise<string | void>) => {
    if (busy) return;
    setBusy(key);
    try {
      const note = await fn();
      if (note) setMsg(note);
    } catch (e: any) {
      setMsg(e?.message ?? 'That did not work.');
    } finally {
      setBusy('');
      await refresh();
    }
  };

  const toggleRecording = () =>
    run('rec', async () => {
      if (recording) {
        const res = await stopScreenRecording();
        setRecStartedAt(null);
        return res.stopped
          ? `Recording saved${res.name ? ` as ${res.name}` : ''}. Tap Share to send it.`
          : 'Recording was not running.';
      }
      const res = await startScreenRecording();
      if (!res.started) return res.reason ?? 'Screen recording was not started.';
      setRecStartedAt(Date.now());
      setNow(Date.now());
      return 'Recording started. It keeps going while you use the app (and during phone control), and stops by itself near 4.8 MB. Tap Stop when done.';
    });

  const shot = () =>
    run('shot', async () => {
      if (!native) return 'Screenshots work in the Android app only.';
      const res = await takeScreenshot();
      if ('error' in res) return res.error;
      return `Screenshot saved as ${res.name}. Tap Share to send it.`;
    });

  const doShareLogs = () =>
    run('sharelogs', async () => {
      const res = await shareLogs();
      if (!res.ok) return res.error ?? 'Could not share logs.';
      return native ? 'Pick an app to send the log file.' : 'Log file downloaded.';
    });

  const doSaveLogs = () =>
    run('savelogs', async () => {
      const res = await saveLogs();
      if (!res.ok) return res.error ?? 'Could not save logs.';
      return native ? `Log saved on the phone (${res.name ?? 'log file'}). Share it from the captures list or tap Share logs.` : 'Log file downloaded.';
    });

  const copyLogs = () =>
    run('copy', async () => {
      const text = formatDebugLogs();
      try {
        await navigator.clipboard.writeText(text);
      } catch {
        const area = document.createElement('textarea');
        area.value = text;
        document.body.appendChild(area);
        area.select();
        document.execCommand('copy');
        area.remove();
      }
      return 'Logs copied to the clipboard.';
    });

  const elapsed = recording && recStartedAt ? Math.max(0, Math.floor((now - recStartedAt) / 1000)) : 0;
  const mmss = `${String(Math.floor(elapsed / 60)).padStart(2, '0')}:${String(elapsed % 60).padStart(2, '0')}`;
  const shown = entries.slice(-250);

  return (
    <dialog
      open
      onClose={onClose}
      className="fixed inset-0 z-50 m-0 w-full h-full max-w-none max-h-none border-0 p-0 bg-black/95 text-neutral-50 flex flex-col"
    >
      <div className="flex items-center gap-2 px-4 py-3 pt-[max(0.75rem,env(safe-area-inset-top))] max-w-2xl w-full mx-auto">
        <h2 className="flex-1 text-xl font-semibold tracking-tight">Debug</h2>
        <button
          onClick={onClose}
          className="rounded-full w-11 h-11 grid place-items-center text-neutral-200 hover:bg-white/10 active:bg-white/15 transition-colors"
          aria-label="Close debug panel"
        >
          <XIcon size={20} />
        </button>
      </div>

      <div className="flex-1 overflow-y-auto px-4 pb-12">
        <div className="max-w-2xl mx-auto space-y-4">
          {msg && (
            <div className="glass-strong rounded-2xl px-4 py-3 text-sm text-neutral-100">{msg}</div>
          )}

          <section className="glass-card rounded-[1.75rem] p-4 space-y-3">
            <h3 className="font-bold">Screen capture</h3>
            <p className="text-[13px] text-neutral-400 leading-relaxed">
              Record the screen or take a screenshot while you use the app. Android asks for your
              permission each time. Recordings stop by themselves near 4.8 MB so the file stays
              small enough to share in chat. Files stay on this phone until you tap Share. Before
              you share a recording, hide anything private (passwords, messages, payment screens).
            </p>
            {!native && (
              <p className="text-[13px] text-amber-300/90">
                Screen capture works in the Android app only. Logs work here too.
              </p>
            )}
            <div className="flex flex-wrap gap-2">
              <button
                className="rounded-full px-4 py-2.5 text-sm font-semibold bg-white text-black hover:bg-neutral-200 active:bg-neutral-300 disabled:opacity-40 transition-colors inline-flex items-center gap-2"
                disabled={!native || !!busy}
                onClick={toggleRecording}
              >
                {recording ? <StopIcon size={15} /> : <span className="w-2.5 h-2.5 rounded-full bg-red-500 inline-block" />}
                {busy === 'rec' ? 'Working…' : recording ? `Stop recording (${mmss})` : 'Record screen'}
              </button>
              <button
                className="glass-chip rounded-full px-4 py-2.5 text-sm font-semibold text-neutral-100 disabled:opacity-40"
                disabled={!native || !!busy}
                onClick={shot}
              >
                {busy === 'shot' ? 'Working…' : 'Take screenshot'}
              </button>
            </div>
            {recording && (
              <p className="text-[13px] text-red-300">Recording is on. Tap Stop before you share.</p>
            )}
          </section>

          {native && (
            <section className="glass-card rounded-[1.75rem] p-4 space-y-3">
              <h3 className="font-bold">Saved captures ({captures.length})</h3>
              {captures.length === 0 ? (
                <p className="text-[13px] text-neutral-400">No screenshots or recordings yet.</p>
              ) : (
                <ul className="space-y-2">
                  {captures.map((c) => (
                    <li
                      key={c.name}
                      className="flex items-center gap-2 rounded-2xl border border-white/10 px-3 py-2.5"
                    >
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm font-medium">{c.name}</p>
                        <p className="text-xs text-neutral-500">
                          {c.kind === 'video' ? 'Recording' : 'Screenshot'} · {fmtSize(c.size)} ·{' '}
                          {fmtTime(c.time)}
                        </p>
                      </div>
                      <button
                        className="shrink-0 rounded-full bg-white text-black text-xs font-semibold px-3.5 py-2 disabled:opacity-40"
                        disabled={!!busy}
                        onClick={() =>
                          run('share:' + c.name, async () => {
                            const ok = await shareCapture(c.name);
                            return ok ? 'Pick an app to send the file.' : 'Could not share that file.';
                          })
                        }
                      >
                        Share
                      </button>
                      <button
                        className="shrink-0 rounded-full w-9 h-9 grid place-items-center text-neutral-400 hover:text-red-300 hover:bg-red-500/10"
                        aria-label={`Delete ${c.name}`}
                        disabled={!!busy}
                        onClick={() =>
                          run('del:' + c.name, async () => {
                            await deleteCapture(c.name);
                            return 'Capture deleted.';
                          })
                        }
                      >
                        <TrashIcon size={15} />
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}

          <section className="glass-card rounded-[1.75rem] p-4 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h3 className="font-bold">Logs ({entries.length})</h3>
              <span className="text-xs text-neutral-500">API keys and tokens are hidden</span>
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                className="rounded-full px-4 py-2.5 text-sm font-semibold bg-white text-black hover:bg-neutral-200 active:bg-neutral-300 disabled:opacity-40 transition-colors"
                disabled={!!busy}
                onClick={doShareLogs}
              >
                {busy === 'sharelogs' ? 'Working…' : 'Share logs'}
              </button>
              <button
                className="glass-chip rounded-full px-4 py-2.5 text-sm font-semibold text-neutral-100 disabled:opacity-40"
                disabled={!!busy}
                onClick={doSaveLogs}
              >
                {busy === 'savelogs' ? 'Working…' : 'Save logs'}
              </button>
              <button
                className="glass-chip rounded-full px-4 py-2.5 text-sm font-semibold text-neutral-100 disabled:opacity-40"
                disabled={!!busy}
                onClick={copyLogs}
              >
                Copy
              </button>
              <button
                className="glass-chip rounded-full px-4 py-2.5 text-sm font-semibold text-red-200 disabled:opacity-40"
                disabled={!!busy}
                onClick={() => {
                  clearDebugLogs();
                  setMsg('Logs cleared.');
                }}
              >
                Clear
              </button>
            </div>
            <div
              ref={logRef}
              className="max-h-80 overflow-y-auto rounded-2xl bg-black/60 border border-white/10 p-3 font-mono text-[11px] leading-relaxed"
            >
              {shown.length === 0 ? (
                <p className="text-neutral-500">No log lines yet.</p>
              ) : (
                shown.map((e, i) => (
                  <div key={`${e.t}-${i}`} className="break-words">
                    <span className="text-neutral-600">{fmtTime(e.t)}</span>{' '}
                    <span className={levelColor(e.lvl)}>[{e.lvl}]</span>{' '}
                    <span className="text-neutral-500">{e.tag}:</span> {e.msg}
                  </div>
                ))
              )}
            </div>
          </section>

          <section className="glass-card rounded-[1.75rem] p-4 space-y-2">
            <h3 className="font-bold">What gets logged</h3>
            <p className="text-[13px] text-neutral-400 leading-relaxed">
              Console output, script errors, failed promises, chat routing (which brain answered),
              phone-control steps and capture actions. Chats and memories are not included. The last
              few hundred lines are kept after a restart so a crash can still be shared.
            </p>
          </section>
        </div>
      </div>
    </dialog>
  );
}

/**
 * Small floating button that opens the Debug panel. Mounted from
 * main.tsx so the panel works without touching App.tsx. Hidden on the
 * assistant panel and call surfaces.
 */
export function DebugLauncher() {
  const [open, setOpen] = useState(false);
  const params = new URLSearchParams(location.search);
  if (params.get('panel') === '1' || params.has('call')) return null;
  if (open) return <DebugPanel onClose={() => setOpen(false)} />;
  return (
    <button
      onClick={() => setOpen(true)}
      aria-label="Debug tools"
      title="Debug tools"
      className="fixed right-3 bottom-[calc(env(safe-area-inset-bottom)+5rem)] z-30 w-10 h-10 grid place-items-center rounded-full glass-chip text-neutral-300 opacity-75 hover:opacity-100 active:opacity-100 transition-opacity"
    >
      <LinesIcon size={17} />
    </button>
  );
}
