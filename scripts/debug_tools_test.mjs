/**
 * Debug panel + capture regression tests.
 *
 * Run from app/:  node scripts/debug_tools_test.mjs
 * Bundles the real debug logger with esbuild; no phone needed.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const appDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(mkdtempSync(join(tmpdir(), 'lydia-debug-')), 'bundle.mjs');
await build({
  stdin: {
    contents: `export * from './src/debugLog.ts';`,
    resolveDir: appDir,
    loader: 'ts',
  },
  bundle: true,
  platform: 'node',
  format: 'esm',
  outfile: out,
  logLevel: 'silent',
});

const lstore = new Map();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (k) => (lstore.has(k) ? lstore.get(k) : null),
    setItem: (k, v) => lstore.set(k, String(v)),
    removeItem: (k) => lstore.delete(k),
  },
});

const mod = await import(pathToFileURL(out).href);
const { debugLog, redactSecrets, getDebugEntries, formatDebugLogs, clearDebugLogs, flushDebugLogs, subscribeDebugLog } = mod;

let passed = 0;
function check(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed += 1;
    })
    .catch((e) => {
      console.error(`FAIL: ${name}\n${e?.stack ?? e}`);
      process.exitCode = 1;
    });
}

const read = (rel) => readFileSync(join(appDir, rel), 'utf8');

/* ---------------- Runtime: log buffer ---------------- */

await check('Debug log keeps lines, tags and levels', () => {
  clearDebugLogs();
  debugLog('route', 'open facebook → device', { voice: false });
  const entries = getDebugEntries();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].tag, 'route');
  assert.equal(entries[0].lvl, 'event');
  assert.match(entries[0].msg, /open facebook/);
  assert.match(entries[0].msg, /voice/);
});

await check('Secrets are masked before they reach the log', () => {
  const raw = 'key=AIzaSyA1234567890abcdefghijklmnop and Bearer abcdef1234567890 and sk-abcdef1234567890abcdef';
  const clean = redactSecrets(raw);
  assert.doesNotMatch(clean, /AIzaSyA1234/);
  assert.doesNotMatch(clean, /abcdef1234567890/);
  assert.doesNotMatch(clean, /sk-abcdef/);
  debugLog('test', 'apiKey=supersecretvalue token: abc123456789');
  const last = getDebugEntries().at(-1);
  assert.doesNotMatch(last.msg, /supersecretvalue/);
  assert.match(last.msg, /\[redacted\]/);
});

await check('Log export has a header and one line per entry', () => {
  clearDebugLogs();
  debugLog('a', 'first');
  debugLog('b', 'second');
  const text = formatDebugLogs();
  assert.match(text, /Lydia debug log/);
  assert.match(text, /lines: 2/);
  assert.equal(text.trim().split('\n').filter((l) => /\[event\]/.test(l)).length, 2);
});

await check('Subscribers are told about new lines; clear empties the log', () => {
  clearDebugLogs();
  let calls = 0;
  const off = subscribeDebugLog(() => {
    calls += 1;
  });
  debugLog('x', 'one');
  assert.equal(calls, 1);
  off();
  debugLog('x', 'two');
  assert.equal(calls, 1);
  clearDebugLogs();
  assert.equal(getDebugEntries().length, 0);
});

await check('Log is saved to localStorage and trimmed', () => {
  clearDebugLogs();
  for (let i = 0; i < 300; i++) debugLog('bulk', 'line ' + i);
  flushDebugLogs();
  const saved = JSON.parse(lstore.get('lydia.debug.logs.v1'));
  assert.equal(saved.length, 250);
  assert.match(saved.at(-1).msg, /line 299/);
  clearDebugLogs();
  assert.equal(lstore.has('lydia.debug.logs.v1'), false);
});

/* ---------------- Wiring: app side ---------------- */

await check('Debug logger starts at app launch and logs are trimmed of secrets', () => {
  const main = read('src/main.tsx');
  assert.match(main, /installDebugLogger\(\)/);
  const log = read('src/debugLog.ts');
  assert.match(log, /redactSecrets/);
  assert.match(log, /unhandledrejection/);
  assert.match(log, /pagehide/);
});

await check('Debug panel opens from a floating launcher and closes on Android Back', () => {
  const main = read('src/main.tsx');
  assert.match(main, /import \{ DebugLauncher \} from '\.\/DebugPanel'/);
  assert.match(main, /<DebugLauncher \/>/);
  const panel = read('src/DebugPanel.tsx');
  assert.match(panel, /export function DebugLauncher/);
  assert.match(panel, /aria-label="Debug tools"/);
  // Rendered in a <dialog open>: App.tsx's Back handler closes open dialogs.
  assert.match(panel, /<dialog\s+open\s+onClose=\{onClose\}/);
  assert.match(panel, /params\.get\('panel'\) === '1' \|\| params\.has\('call'\)/);
});

await check('Debug panel offers logs, recording, screenshots, share and delete', () => {
  const panel = read('src/DebugPanel.tsx');
  assert.match(panel, /Subscribe|subscribeDebugLog/);
  for (const fn of ['startScreenRecording', 'stopScreenRecording', 'takeScreenshot', 'shareCapture', 'deleteCapture', 'shareLogs', 'saveLogs']) {
    assert.match(panel, new RegExp(fn), fn);
  }
  assert.match(panel, /Record screen/);
  assert.match(panel, /Take screenshot/);
  assert.match(panel, /Share logs/);
  assert.match(panel, /Clear/);
});

await check('Capture bridge uses the native plugin and a web fallback', () => {
  const cap = read('src/debugCapture.ts');
  assert.match(cap, /registerPlugin<LydiaDebugPlugin>\('LydiaDebug'\)/);
  assert.match(cap, /isNativeApp\(\)/);
  assert.match(cap, /downloadText/);
  assert.match(cap, /shareLogs/);
});

await check('Chat routing, model choice and phone steps are logged', () => {
  const send = read('src/sendAgent.ts');
  assert.match(send, /debugLog\('route'/);
  assert.match(send, /debugLog\('model'/);
  assert.match(send, /debugLog\('tools'/);
  assert.match(send, /debugLog\('error'/);
  const local = read('src/sendLocal.ts');
  assert.match(local, /debugLog\('phone'/);
});

/* ---------------- Wiring: Android side ---------------- */

await check('Native debug plugin is registered and declared', () => {
  const main = read('android/app/src/main/java/app/lydia/assistant/MainActivity.java');
  assert.match(main, /registerPlugin\(DebugPlugin\.class\)/);
  const plugin = read('android/app/src/main/java/app/lydia/assistant/DebugPlugin.kt');
  assert.match(plugin, /@CapacitorPlugin\(name = "LydiaDebug"\)/);
  for (const m of ['fun startRecording', 'fun stopRecording', 'fun takeScreenshot', 'fun listCaptures', 'fun deleteCapture', 'fun shareCapture', 'fun shareLogs', 'fun saveLogs']) {
    assert.match(plugin, new RegExp(m), m);
  }
  assert.match(plugin, /createScreenCaptureIntent\(\)/);
  assert.match(plugin, /ACTION_SEND/);
  assert.match(plugin, /FileProvider\.getUriForFile/);
  assert.match(plugin, /FLAG_GRANT_READ_URI_PERMISSION/);
});

await check('Screen recording asks consent, runs a mediaProjection foreground service, stops cleanly', () => {
  const manifest = read('android/app/src/main/AndroidManifest.xml');
  assert.match(manifest, /<service android:name="\.ScreenRecordService" android:exported="false"\s+android:foregroundServiceType="mediaProjection" \/>/);
  assert.match(manifest, /android\.permission\.FOREGROUND_SERVICE_MEDIA_PROJECTION/);
  const svc = read('android/app/src/main/java/app/lydia/assistant/ScreenRecordService.kt');
  assert.match(svc, /FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION/);
  assert.match(svc, /registerCallback/);
  assert.match(svc, /MediaRecorder\.VideoSource\.SURFACE/);
  assert.match(svc, /MPEG_4/);
  assert.match(svc, /createVirtualDisplay/);
  assert.match(svc, /setVideoEncodingBitRate/);
  assert.match(svc, /MediaRecorder\(this\)/);
  assert.match(svc, /stopForeground\(STOP_FOREGROUND_REMOVE\)/);
  assert.doesNotMatch(svc, /setAudioSource|RECORD_AUDIO/);
  assert.match(svc, /MAX_WIDTH = 480f/);
  assert.match(svc, /setVideoFrameRate\(10\)/);
  assert.match(svc, /setVideoEncodingBitRate\(400_000\)/);
  assert.match(svc, /MAX_BYTES = 4_800_000L/);
  assert.match(svc, /scheduleSizeCheck\(file\)/);
  const pluginSrc = read('android/app/src/main/java/app/lydia/assistant/DebugPlugin.kt');
  assert.match(pluginSrc, /put\("autoStopped", ScreenRecordService\.lastAutoStopped\)/);
  const cap = read('src/debugCapture.ts');
  assert.match(cap, /autoStopped\?: boolean/);
  const panel = read('src/DebugPanel.tsx');
  assert.match(panel, /Recordings stop by themselves near 4\.8 MB/);
  assert.match(panel, /stopped at 4\.8 MB/);
  assert.match(panel, /void refresh\(\);/);
  assert.match(plugin, /startActivityForResult\(call, mpm\.createScreenCaptureIntent\(\), "recordingConsent"\)/);
  assert.match(plugin, /@ActivityCallback\s+fun recordingConsent/);
});

await check('Screenshots capture one frame into a PNG and time out safely', () => {
  const plugin = read('android/app/src/main/java/app/lydia/assistant/DebugPlugin.kt');
  assert.match(plugin, /ImageReader\.newInstance\(width, height, PixelFormat\.RGBA_8888, 2\)/);
  assert.match(plugin, /Bitmap\.CompressFormat\.PNG/);
  assert.match(plugin, /acquireLatestImage/);
  assert.match(plugin, /rowPadding/);
  assert.match(plugin, /postDelayed\(\{[\s\S]{0,260}\},\s*4000\)/);
  assert.match(plugin, /"shot-\$\{System\.currentTimeMillis\(\)\}\.png"/);
});

await check('Captures and logs stay in the app cache until shared', () => {
  const plugin = read('android/app/src/main/java/app/lydia/assistant/DebugPlugin.kt');
  assert.match(plugin, /File\(context\.cacheDir, "debug"\)/);
  assert.match(plugin, /isSafeName/);
  assert.match(plugin, /"video\/mp4"/);
  assert.match(plugin, /"image\/png"/);
  assert.match(plugin, /"text\/plain"/);
  const paths = read('android/app/src/main/res/xml/file_paths.xml');
  assert.match(paths, /cache-path/);
});

if (!process.exitCode) {
  console.log(`debug tools tests: ${passed}/${passed} passed`);
}
