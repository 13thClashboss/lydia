/**
 * In-app debug log buffer.
 *
 * Keeps the last few hundred log lines in memory and saves a trimmed copy
 * to localStorage so the log survives a restart or crash. Secrets (API
 * keys, bearer tokens, passwords) are masked before anything is stored.
 * The Debug panel can show the log, share it as a text file, or copy it.
 */

export type DebugLevel = 'log' | 'info' | 'warn' | 'error' | 'event';

export type DebugEntry = {
  /** Epoch ms. */
  t: number;
  lvl: DebugLevel;
  /** Short source tag: console, route, model, phone, capture ... */
  tag: string;
  msg: string;
};

const MAX_MEMORY = 500;
const MAX_SAVED = 250;
const STORE_KEY = 'lydia.debug.logs.v1';
const MAX_MSG = 600;

let entries: DebugEntry[] = [];
let installed = false;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
const listeners = new Set<() => void>();

/** Mask API keys, tokens and passwords in a string. */
export function redactSecrets(text: string): string {
  return String(text)
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, '[redacted-key]')
    .replace(/sk-[0-9A-Za-z_-]{16,}/g, '[redacted-key]')
    .replace(/gh[pousr]_[0-9A-Za-z]{20,}/g, '[redacted-token]')
    .replace(/github_pat_[0-9A-Za-z_]{20,}/g, '[redacted-token]')
    .replace(/(Bearer\s+)[A-Za-z0-9._-]{10,}/gi, '$1[redacted]')
    .replace(
      /((?:api[_-]?key|apikey|token|authorization|password|secret)["']?\s*[:=]\s*["']?)[^\s"',&}]{6,}/gi,
      '$1[redacted]',
    );
}

function clip(text: string): string {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length > MAX_MSG ? `${one.slice(0, MAX_MSG)}…` : one;
}

function stringify(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value instanceof Error) return `${value.name}: ${value.message}`;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function push(lvl: DebugLevel, tag: string, msg: string) {
  const entry: DebugEntry = {
    t: Date.now(),
    lvl,
    tag: tag.slice(0, 24),
    msg: clip(redactSecrets(msg)),
  };
  entries.push(entry);
  if (entries.length > MAX_MEMORY) entries = entries.slice(-MAX_MEMORY);
  scheduleSave();
  for (const fn of listeners) {
    try {
      fn();
    } catch {
      /* a broken listener must never break logging */
    }
  }
}

/** Write one debug line (strings are stored as-is, other values as JSON). */
export function debugLog(tag: string, msg: unknown, data?: unknown) {
  const rest = data === undefined ? '' : ` ${stringify(data)}`;
  push('event', tag, `${stringify(msg)}${rest}`);
}

function scheduleSave() {
  if (typeof localStorage === 'undefined') return;
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    flushDebugLogs();
  }, 1200);
}

/** Save the trimmed log to localStorage now. */
export function flushDebugLogs() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(entries.slice(-MAX_SAVED)));
  } catch {
    /* storage full or blocked — the in-memory log still works */
  }
}

/** Load the log saved by the previous session. */
function loadSaved() {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (!raw) return;
    const saved = JSON.parse(raw) as DebugEntry[];
    if (!Array.isArray(saved)) return;
    const clean = saved
      .filter((e) => e && typeof e.t === 'number' && typeof e.msg === 'string')
      .map((e) => ({
        t: e.t,
        lvl: (['log', 'info', 'warn', 'error', 'event'].includes(e.lvl) ? e.lvl : 'log') as DebugLevel,
        tag: String(e.tag ?? 'app').slice(0, 24),
        msg: String(e.msg).slice(0, MAX_MSG),
      }))
      .slice(-MAX_SAVED);
    entries = [...clean, ...entries].slice(-MAX_MEMORY);
  } catch {
    /* corrupt log: start fresh */
  }
}

/** Wrap console + global error hooks once. Safe to call more than once. */
export function installDebugLogger() {
  if (installed) return;
  installed = true;
  loadSaved();
  debugLog('app', 'Debug logger started');
  const c = console as unknown as Record<string, (...args: unknown[]) => void>;
  const levels: [string, DebugLevel][] = [
    ['log', 'log'],
    ['info', 'info'],
    ['warn', 'warn'],
    ['error', 'error'],
  ];
  for (const [name, lvl] of levels) {
    const original = c[name]?.bind(console);
    if (!original) continue;
    c[name] = (...args: unknown[]) => {
      try {
        push(lvl, 'console', args.map(stringify).join(' '));
      } catch {
        /* never let logging throw */
      }
      original(...args);
    };
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('error', (event) => {
      push(
        'error',
        'window',
        `${event.message || 'Script error'} (${event.filename || '?'}:${event.lineno || 0})`,
      );
    });
    window.addEventListener('unhandledrejection', (event) => {
      const reason = (event as PromiseRejectionEvent).reason;
      push('error', 'promise', `Unhandled rejection: ${stringify(reason)}`);
    });
    window.addEventListener('pagehide', () => flushDebugLogs());
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) flushDebugLogs();
    });
  }
  flushDebugLogs();
}

/** Snapshot of the current log (oldest first). */
export function getDebugEntries(): DebugEntry[] {
  return entries.slice();
}

export function clearDebugLogs() {
  entries = [];
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  try {
    localStorage.removeItem(STORE_KEY);
  } catch {
    /* ignore */
  }
  for (const fn of listeners) {
    try {
      fn();
    } catch {
      /* ignore */
    }
  }
}

export function subscribeDebugLog(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Plain-text log file with a small device/header block (no secrets). */
export function formatDebugLogs(): string {
  const head = [
    'Lydia debug log',
    `exported: ${new Date().toISOString()}`,
    typeof navigator !== 'undefined' ? `agent: ${navigator.userAgent}` : '',
    typeof screen !== 'undefined'
      ? `screen: ${screen.width}x${screen.height} @${window.devicePixelRatio || 1}`
      : '',
    `lines: ${entries.length}`,
    '----',
  ].filter(Boolean);
  const body = entries.map((e) => {
    const d = new Date(e.t);
    const ts = `${d.toISOString().slice(11, 23)}`;
    return `${ts} [${e.lvl}] ${e.tag}: ${e.msg}`;
  });
  return [...head, ...body].join('\n') + '\n';
}
