import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AgentLogEntry,
  BrowserState,
  EMPTY_BROWSER_STATE,
  browserBack,
  browserForward,
  browserReload,
  closeNativeBrowser,
  getBrowserState,
  getDomSnapshot,
  hasNativeBrowser,
  makeLog,
  navigateNativeBrowser,
  normalizeBrowserInput,
  onBrowserEvent,
  openNativeBrowser,
  screenshotBrowser,
  setBrowserAgentPaused,
} from './browserAgent';
import {
  ArrowLeftIcon,
  ChevronRightIcon,
  EyeIcon,
  PauseIcon,
  PlayIcon,
  XIcon,
} from './icons';

/**
 * Phase 4 — in-chat visible browser panel.
 *
 * Android: the actual page renders in the native BrowserActivity WebView
 * (visible, touchable, persistent cookies). This panel is the in-chat
 * control surface behind/around it: address bar, back/forward/reload,
 * takeover banner + resume, and the agent action log. It mirrors native
 * state via LydiaBrowser events.
 * Web/PWA: falls back to a sandboxed iframe. Many sites refuse framing
 * (X-Frame-Options) and cross-origin pages can't be agent-clicked — the
 * panel says so and offers "open externally".
 */

export interface BrowserPanelProps {
  /** Render nothing when false. Default true. */
  open?: boolean;
  /** Open/navigate here when the panel mounts (URL or bare host). */
  initialUrl?: string;
  /** Open with this search when the panel mounts (ignored if initialUrl set). */
  initialQuery?: string;
  /** Agent log owned by App (runBrowserAgentLoop onLog). Internal log if omitted. */
  log?: AgentLogEntry[];
  onClose?: () => void;
  onLog?: (entry: AgentLogEntry) => void;
  onStateChange?: (state: BrowserState) => void;
  className?: string;
}

const btn =
  'h-9 min-w-9 px-2 grid place-items-center rounded-full border border-neutral-500/25 ' +
  'text-neutral-200 text-sm hover:bg-neutral-500/10 active:bg-neutral-500/20 transition-colors ' +
  'disabled:opacity-35 disabled:pointer-events-none';

export function BrowserPanel({
  open = true,
  initialUrl,
  initialQuery,
  log: externalLog,
  onClose,
  onLog,
  onStateChange,
  className = '',
}: BrowserPanelProps) {
  const native = hasNativeBrowser();
  const [state, setState] = useState<BrowserState>({ ...EMPTY_BROWSER_STATE });
  const [address, setAddress] = useState(initialUrl ?? initialQuery ?? '');
  const [internalLog, setInternalLog] = useState<AgentLogEntry[]>([]);
  const [webUrl, setWebUrl] = useState<string>(() =>
    initialUrl
      ? normalizeBrowserInput(initialUrl)
      : initialQuery
        ? normalizeBrowserInput(initialQuery)
        : 'about:blank',
  );
  const [webHistory, setWebHistory] = useState<string[]>([]);
  const [webFuture, setWebFuture] = useState<string[]>([]);
  const [reloadKey, setReloadKey] = useState(0);
  const [webTakeover, setWebTakeover] = useState(false);
  const [shot, setShot] = useState<string>('');
  const editingRef = useRef(false);
  const openedForRef = useRef<string>('');
  const logRef = useRef<HTMLDivElement>(null);

  const log = externalLog ?? internalLog;
  const takeover = native ? state.takeover || state.agentPaused : webTakeover;

  const pushLog = useCallback(
    (kind: AgentLogEntry['kind'], text: string) => {
      const entry = makeLog(kind, text);
      if (!externalLog) setInternalLog((prev) => [...prev.slice(-99), entry]);
      onLog?.(entry);
    },
    [externalLog, onLog],
  );

  const applyState = useCallback(
    (s: BrowserState) => {
      setState(s);
      onStateChange?.(s);
      if (!editingRef.current && s.url) setAddress(s.url);
    },
    [onStateChange],
  );

  /* Native: subscribe to events + open initial target once per panel open. */
  useEffect(() => {
    if (!open || !native) return;
    const off = onBrowserEvent((e) => {
      applyState(e);
      if (e.type === 'takeover') pushLog('takeover', 'You took over the browser — agent paused.');
      if (e.type === 'resumed') pushLog('info', 'Agent resumed.');
      if (e.type === 'error' && e.message) pushLog('error', e.message);
    });
    getBrowserState().then(applyState).catch(() => {});
    const key = `${initialUrl ?? ''}|${initialQuery ?? ''}`;
    if ((initialUrl || initialQuery) && openedForRef.current !== key) {
      openedForRef.current = key;
      openNativeBrowser({ url: initialUrl, query: initialQuery })
        .then(applyState)
        .catch((e) => pushLog('error', e instanceof Error ? e.message : String(e)));
    }
    return off;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, native, initialUrl, initialQuery]);

  /* Keep the log pinned to the latest entry. */
  useEffect(() => {
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [log.length]);

  const runNative = useCallback(
    async (label: string, fn: () => Promise<BrowserState>) => {
      try {
        applyState(await fn());
        pushLog('action', label);
      } catch (e) {
        pushLog('error', e instanceof Error ? e.message : String(e));
      }
    },
    [applyState, pushLog],
  );

  const go = useCallback(() => {
    const target = normalizeBrowserInput(address);
    if (!target || target === 'about:blank') return;
    if (native) {
      void runNative(`Go to ${target}`, () =>
        state.open ? navigateNativeBrowser(target) : openNativeBrowser({ url: target }),
      );
    } else {
      setWebHistory((h) => [...h, webUrl]);
      setWebFuture([]);
      setWebUrl(target);
      setAddress(target);
      pushLog('action', `Go to ${target}`);
    }
  }, [address, native, runNative, state.open, webUrl, pushLog]);

  const back = useCallback(() => {
    if (native) void runNative('Go back', browserBack);
    else if (webHistory.length) {
      const prev = webHistory[webHistory.length - 1];
      setWebHistory(webHistory.slice(0, -1));
      setWebFuture((f) => [webUrl, ...f]);
      setWebUrl(prev);
      setAddress(prev);
    }
  }, [native, runNative, webHistory, webUrl]);

  const forward = useCallback(() => {
    if (native) void runNative('Go forward', browserForward);
    else if (webFuture.length) {
      const next = webFuture[0];
      setWebFuture(webFuture.slice(1));
      setWebHistory((h) => [...h, webUrl]);
      setWebUrl(next);
      setAddress(next);
    }
  }, [native, runNative, webFuture, webUrl]);

  const reload = useCallback(() => {
    if (native) void runNative('Reload page', browserReload);
    else setReloadKey((k) => k + 1);
  }, [native, runNative]);

  const close = useCallback(() => {
    if (native && state.open) {
      closeNativeBrowser().then(applyState).catch(() => {});
    }
    onClose?.();
  }, [native, state.open, applyState, onClose]);

  const resumeAgent = useCallback(() => {
    if (native) void runNative('Agent resumed', () => setBrowserAgentPaused(false));
    else {
      setWebTakeover(false);
      pushLog('info', 'Agent resumed.');
    }
  }, [native, runNative, pushLog]);

  const pauseAgent = useCallback(() => {
    if (native) void runNative('Agent paused', () => setBrowserAgentPaused(true));
    else {
      setWebTakeover(true);
      pushLog('takeover', 'You took over the browser — agent paused.');
    }
  }, [native, runNative, pushLog]);

  const readPage = useCallback(async () => {
    try {
      const snap = await getDomSnapshot();
      pushLog('result', `${snap.title || snap.url} — ${snap.elements.length} clickable elements`);
    } catch (e) {
      pushLog('error', e instanceof Error ? e.message : String(e));
    }
  }, [pushLog]);

  const capture = useCallback(async () => {
    try {
      const s = await screenshotBrowser();
      setShot(s.dataUrl);
      pushLog('result', `Screenshot ${s.width}x${s.height}`);
    } catch (e) {
      pushLog('error', e instanceof Error ? e.message : String(e));
    }
  }, [pushLog]);

  if (!open) return null;

  const currentUrl = native ? state.url : webUrl;
  const canBack = native ? state.canGoBack : webHistory.length > 0;
  const canForward = native ? state.canGoForward : webFuture.length > 0;

  return (
    <section
      aria-label="Browser"
      className={`flex flex-col overflow-hidden rounded-3xl border border-neutral-500/25 bg-night-900/90 fade-up ${className}`}
    >
      {/* Chrome bar */}
      <div className="flex items-center gap-1.5 px-2.5 py-2 border-b border-neutral-500/15">
        <button type="button" className={btn} onClick={back} disabled={!canBack} aria-label="Back">
          <ArrowLeftIcon size={17} />
        </button>
        <button type="button" className={btn} onClick={forward} disabled={!canForward} aria-label="Forward">
          <ChevronRightIcon size={17} />
        </button>
        <button type="button" className={btn} onClick={reload} aria-label="Reload">
          <span className="text-xs font-semibold px-1">Reload</span>
        </button>
        <form
          className="flex-1 min-w-0"
          onSubmit={(e) => {
            e.preventDefault();
            editingRef.current = false;
            go();
          }}
        >
          <input
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            onFocus={() => { editingRef.current = true; }}
            onBlur={() => { editingRef.current = false; }}
            placeholder="Search or type a web address"
            aria-label="Address or search"
            inputMode="url"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            className="w-full h-9 rounded-full border border-neutral-500/25 bg-night-850/80 px-3.5 text-sm text-neutral-100 placeholder:text-neutral-500 outline-none focus:border-neutral-400/60"
          />
        </form>
        <button type="button" className={btn} onClick={close} aria-label="Close browser">
          <XIcon size={17} />
        </button>
      </div>

      {/* Status + takeover banner */}
      <div className="flex items-center gap-2 px-3.5 py-1.5 text-xs text-neutral-400 border-b border-neutral-500/10">
        <EyeIcon size={14} className="shrink-0 text-neutral-300" />
        <span className="truncate">
          {native
            ? state.open
              ? `${state.loading ? 'Loading… ' : ''}${state.title || currentUrl || 'Browser open'}`
              : 'Browser closed — it opens full-screen so you can watch and take over.'
            : 'Web preview — some sites block framing; agent clicking needs the Android app.'}
        </span>
        {!takeover && (native ? state.open : true) && (
          <button
            type="button"
            onClick={pauseAgent}
            className="ml-auto shrink-0 inline-flex items-center gap-1 rounded-full border border-neutral-500/25 px-2.5 py-1 text-xs font-semibold text-neutral-200 hover:bg-neutral-500/10"
          >
            <PauseIcon size={12} /> Take over
          </button>
        )}
      </div>

      {takeover && (
        <div
          role="status"
          className="flex items-center gap-2 px-3.5 py-2 bg-neutral-500/15 border-b border-neutral-400/30 text-neutral-100 text-sm"
        >
          <PauseIcon size={16} className="shrink-0" />
          <span className="flex-1">You took over — agent paused. Browse freely; logins stay saved in this browser.</span>
          <button
            type="button"
            onClick={resumeAgent}
            className="shrink-0 inline-flex items-center gap-1.5 rounded-full bg-neutral-400 text-night-950 font-semibold px-3 py-1.5 text-sm hover:bg-neutral-300"
          >
            <PlayIcon size={14} /> Resume agent
          </button>
        </div>
      )}

      {/* Page area */}
      {native ? (
        <div className="px-4 py-4 flex flex-col items-start gap-3">
          <p className="text-sm text-neutral-300 leading-relaxed">
            {state.open
              ? 'The page is open in the visible browser. Touch it any time to take over — the agent pauses until you resume it.'
              : 'No page open yet. Open the browser and Lydia will drive it where you can see.'}
          </p>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className="rounded-full bg-neutral-600 hover:bg-neutral-500 active:bg-neutral-700 text-white text-sm font-semibold px-4 py-2 transition-colors"
              onClick={() =>
                void runNative(state.open ? 'Bring browser to front' : 'Open browser', () =>
                  // No url = bring the existing WebView forward without reloading.
                  address.trim() && !state.open
                    ? openNativeBrowser({ url: normalizeBrowserInput(address) })
                    : openNativeBrowser({}),
                )
              }
            >
              {state.open ? 'Show browser' : 'Open browser'}
            </button>
            {state.open && (
              <>
                <button type="button" className={btn} onClick={() => void readPage()}>
                  <span className="text-xs font-semibold px-1">Read page</span>
                </button>
                <button type="button" className={btn} onClick={() => void capture()}>
                  <span className="text-xs font-semibold px-1">Screenshot</span>
                </button>
              </>
            )}
          </div>
          {shot && (
            <img
              src={shot}
              alt="Browser screenshot"
              className="w-full max-w-sm rounded-2xl border border-neutral-500/25"
            />
          )}
        </div>
      ) : (
        <div className="relative bg-white" style={{ height: 'min(55dvh, 520px)' }}>
          <iframe
            key={`${webUrl}|${reloadKey}`}
            src={webUrl}
            title="Browser preview"
            sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox"
            referrerPolicy="no-referrer-when-downgrade"
            className="absolute inset-0 h-full w-full border-0"
          />
          {webUrl !== 'about:blank' && (
            <a
              href={webUrl}
              target="_blank"
              rel="noreferrer"
              className="absolute bottom-2 right-2 rounded-full bg-night-900/85 text-neutral-200 text-xs font-semibold px-3 py-1.5 border border-neutral-500/30"
            >
              Open externally
            </a>
          )}
        </div>
      )}

      {/* Agent action log */}
      <div className="border-t border-neutral-500/15">
        <div className="px-3.5 pt-2 text-[11px] font-semibold uppercase tracking-wide text-neutral-500">
          Agent actions
        </div>
        <div ref={logRef} className="max-h-36 overflow-y-auto px-3.5 py-2 space-y-1" aria-live="polite">
          {log.length === 0 ? (
            <p className="text-xs text-neutral-500">Nothing yet — ask Lydia to search or open a site.</p>
          ) : (
            log.map((entry) => (
              <p
                key={entry.id}
                className={`text-xs leading-relaxed ${
                  entry.kind === 'error'
                    ? 'text-neutral-300'
                    : entry.kind === 'takeover'
                      ? 'text-neutral-200'
                      : entry.kind === 'done'
                        ? 'text-neutral-300'
                        : 'text-neutral-300'
                }`}
              >
                <span className="text-neutral-500">
                  {new Date(entry.ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}{' '}
                </span>
                {entry.text}
              </p>
            ))
          )}
        </div>
      </div>
    </section>
  );
}

export default BrowserPanel;
