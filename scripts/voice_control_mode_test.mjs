/**
 * Search-bar typing + Control mode + Whisper voice-in regression tests.
 *
 * Run from app/:  node scripts/voice_control_mode_test.mjs
 * Bundles the real TS sources with esbuild; no phone needed.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const appDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(mkdtempSync(join(tmpdir(), 'lydia-voice-control-')), 'bundle.mjs');
await build({
  stdin: {
    contents: `
      export * from './src/phone/safety.ts';
      export * from './src/voiceFlow.ts';
      export * from './src/whisper.ts';
      export * from './src/ControlMode.tsx';
      export * from './src/router.ts';
      export * from './src/phone/agentLoop.ts';
    `,
    resolveDir: appDir,
    loader: 'tsx',
  },
  bundle: true,
  platform: 'node',
  format: 'esm',
  outfile: out,
  logLevel: 'silent',
});
const mod = await import(pathToFileURL(out).href);
const {
  classifyNode,
  isPromptLikeNode,
  cleanupTranscript,
  finalizeWhisperText,
  downsample16k,
  floatPcmToBase64,
  isCancelPhrase,
  isCompoundPhoneTask,
  fallbackPhoneAction,
} = mod;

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

const node = (over = {}) => ({
  index: 0,
  depth: 0,
  className: 'android.widget.TextView',
  viewId: '',
  text: '',
  contentDescription: '',
  hint: '',
  bounds: { left: 0, top: 0, right: 100, bottom: 100 },
  clickable: true,
  longClickable: false,
  editable: false,
  scrollable: false,
  checkable: false,
  checked: false,
  enabled: true,
  focused: false,
  password: false,
  ...over,
});

/* ---------------- Search-bar typing (prompt vs action) ---------------- */

await check('Marketplace search prompt is not "consequential"', () => {
  const search = node({
    text: 'What do you want to buy? What do you want to buy? What do yo',
    editable: true,
  });
  assert.equal(classifyNode(search), 'ok');
  assert.equal(isPromptLikeNode(search), true);
});

await check('Search box placeholders are never Send/confirm targets', () => {
  for (const label of ['Search Marketplace', 'Search', 'What are you looking for?', 'Type to search']) {
    assert.equal(classifyNode(node({ text: label })), 'ok', label);
  }
});

await check('Real consequential buttons still need confirmation', () => {
  assert.equal(classifyNode(node({ text: 'Buy' })), 'confirm');
  assert.equal(classifyNode(node({ text: 'Delete post' })), 'confirm');
  assert.equal(classifyNode(node({ text: 'Send' })), 'send');
  assert.equal(classifyNode(node({ text: 'Buy now' })), 'manual');
  assert.equal(classifyNode(node({ text: 'Place order' })), 'manual');
});

await check('Password / card fields are still manual (no override)', () => {
  assert.equal(classifyNode(node({ text: 'Card number', editable: true })), 'manual');
  assert.equal(classifyNode(node({ text: 'PIN', editable: true, password: true })), 'manual');
  assert.equal(classifyNode(node({ text: 'CVV', editable: true })), 'manual');
});

/* ---------------- Wispr-style cleanup (shared voice-in) ---------------- */

await check('cleanupTranscript still runs from voiceFlow (moved, not lost)', () => {
  assert.equal(cleanupTranscript('um so what time is it', false), 'So what time is it');
  assert.equal(cleanupTranscript('open facebook period', true), 'Open facebook.');
  assert.equal(cleanupTranscript('i think its fine', true), "I think it's fine.".replace("it's", "its").replace('Its', "It's"));
});

await check('Whisper final text is Wispr-cleaned', () => {
  assert.equal(finalizeWhisperText('uh open marketplace and search for cars'), 'Open marketplace and search for cars.');
  assert.equal(finalizeWhisperText('   '), '');
});

/* ---------------- Control mode follow-up phrases ---------------- */

await check('Cancel phrases are recognized without a wake word', () => {
  for (const phrase of ['nevermind', 'Never mind.', 'cancel', 'stop', "that's all", 'forget it!']) {
    assert.equal(isCancelPhrase(phrase), true, phrase);
  }
});

await check('Normal follow-ups are not mistaken for cancel', () => {
  for (const phrase of ['instead search this', 'search cars on marketplace', 'stop the music please', 'no']) {
    assert.equal(isCancelPhrase(phrase), false, phrase);
  }
});

/* ---------------- Whisper PCM helpers ---------------- */

await check('downsample16k converts 48k to 16k (3:1)', () => {
  const input = new Float32Array(4800).fill(0.5);
  const out = downsample16k(input, 48000);
  assert.equal(out.length, 1600);
  assert.ok(Math.abs(out[10] - 0.5) < 1e-6);
});

await check('downsample16k keeps 16k input untouched', () => {
  const input = new Float32Array([0.1, -0.2, 0.3]);
  const out = downsample16k(input, 16000);
  assert.deepEqual([...out], [...input]);
});

await check('floatPcmToBase64 encodes 16-bit little-endian PCM', () => {
  const b64 = floatPcmToBase64(new Float32Array([1, -1, 0]));
  const bytes = Buffer.from(b64, 'base64');
  assert.equal(bytes.length, 6);
  assert.equal(bytes.readInt16LE(0), 32767);
  assert.equal(bytes.readInt16LE(2), -32768);
  assert.equal(bytes.readInt16LE(4), 0);
});

/* ---------------- Wiring checks (source level) ---------------- */

const read = (rel) => readFileSync(join(appDir, rel), 'utf8');

await check('Live call uses the free-tier Live model, not the paid-only one', () => {
  const live = read('src/LiveCall.tsx');
  assert.match(live, /model: 'models\/gemini-4-live'/);
  assert.doesNotMatch(live, /model: 'models\/gemini-live-1'/);
  assert.match(live, /thinkingLevel: 'MINIMAL'/);
});

await check('Control mode is wired from CallActivity with the edge glow', () => {
  const call = read('android/app/src/main/java/app/lydia/assistant/CallActivity.kt');
  assert.match(call, /control=1/);
  assert.match(call, /ControlOverlay\.show\(this\)/);
  assert.match(call, /ControlOverlay\.hide\(\)/);
  const overlay = read('android/app/src/main/java/app/lydia/assistant/LydiaControlOverlay.kt');
  assert.match(overlay, /FLAG_NOT_TOUCHABLE/);
  assert.match(overlay, /SweepGradient/);
});

await check('Power-button hold (assist) enters Control mode', () => {
  const panel = read('android/app/src/main/java/app/lydia/assistant/AssistantPanelActivity.java');
  assert.match(panel, /ACTION_ASSIST/);
  assert.match(panel, /CallActivity\.intent\(this, "local"\)/);
  const svc = read('android/app/src/main/java/app/lydia/assistant/AssistantService.kt');
  assert.match(svc, /else -> CallActivity\.intent\(context, "local"\)/);
});

await check('Native typing resolves the real field and falls back to tap + paste', () => {
  const kt = read('android/app/src/main/java/app/lydia/assistant/LydiaAccessibilityService.kt');
  assert.match(kt, /editableTargetFor/);
  assert.match(kt, /pasteInto/);
  assert.match(kt, /PROMPT_LIKE/);
  assert.match(kt, /ACTION_PASTE/);
});

await check('Whisper plugin is registered and preferred for voice-in', () => {
  const main = read('android/app/src/main/java/app/lydia/assistant/MainActivity.java');
  assert.match(main, /registerPlugin\(WhisperPlugin\.class\)/);
  const dv = read('src/deviceVoice.ts');
  assert.match(dv, /startWhisperRecognition/);
  const phoneIndex = read('src/phone/index.ts');
  assert.match(phoneIndex, /ensureWhisper\(\)/);
  assert.match(phoneIndex, /refreshWhisperReady\(\)/);
});

await check('Call screens read control=1 and render the compact layer', () => {
  const local = read('src/LocalCall.tsx');
  assert.match(local, /isControlModeLaunch\(\)/);
  assert.match(local, /voice-control-sheet/);
  assert.match(local, /isCancelPhrase\(heard\)/);
  const live = read('src/LiveCall.tsx');
  assert.match(live, /isControlModeLaunch\(\)/);
  assert.match(live, /voice-control-sheet/);
});

/* ---------------- Phone control with local models ---------------- */

await check('"Open facebook marketplace and lookup cars" routes to phone control', () => {
  assert.equal(isCompoundPhoneTask('Open facebook marketplace and lookup cars'), true);
  assert.equal(isCompoundPhoneTask('Open facebook and search cars'), true);
  assert.equal(isCompoundPhoneTask('open facebook and lookup cars'), true);
  assert.equal(isCompoundPhoneTask('how do I open facebook'), false);
});

await check('Generic tool markers from a local model map to phone actions', () => {
  assert.deepEqual(fallbackPhoneAction('[[TOOL:open_app name=Facebook]]'), {
    action: 'openApp',
    name: 'Facebook',
  });
  assert.deepEqual(fallbackPhoneAction('[[TOOL:screen action=click index=4 snapshotId=2]]'), {
    action: 'click',
    index: 4,
  });
  assert.deepEqual(
    fallbackPhoneAction('[[TOOL:screen action=type index=2 snapshotId=2 text=cars]]'),
    { action: 'type', index: 2, text: 'cars' },
  );
  assert.deepEqual(fallbackPhoneAction('[[TOOL:screen action=scroll direction=down]]'), {
    action: 'scroll',
    direction: 'down',
  });
});

await check('Voice calls run the phone loop for phone markers', () => {
  const agent = read('src/agent.ts');
  assert.match(agent, /extractPhoneCalls/);
  assert.match(agent, /runPhoneAgentLoop/);
  const loop = read('src/phone/agentLoop.ts');
  assert.match(loop, /fallbackPhoneAction\(reply\)/);
});

/* ---------------- Overlay look ---------------- */

await check('Control glow is blue/purple and hugs the whole screen', () => {
  const overlay = read('android/app/src/main/java/app/lydia/assistant/LydiaControlOverlay.kt');
  assert.match(overlay, /#3D7BFF/);
  assert.match(overlay, /#8E5BFF/);
  assert.doesNotMatch(overlay, /#FF5F6D/);
  assert.match(overlay, /SweepGradient/);
});

await check('Phone task bar sits at the bottom, not over the content', () => {
  const task = read('android/app/src/main/java/app/lydia/assistant/TaskOverlay.kt');
  const show = task.slice(task.indexOf('fun showPill'), task.indexOf('fun updatePill'));
  assert.match(show, /Gravity\.BOTTOM or Gravity\.CENTER_HORIZONTAL/);
  assert.doesNotMatch(show, /Gravity\.TOP/);
});

await check('Local model runs with a big enough window and fast settings', () => {
  const lm = read('android/app/src/main/java/app/lydia/assistant/LocalModelPlugin.kt');
  assert.match(lm, /maxNumTokens = 8192/);
  assert.match(lm, /SpeculativeDecodingMode\.ADAPTIVE/);
  assert.match(lm, /enableThinking = false/);
});

if (!process.exitCode) {
  console.log(`voice/control-mode tests: ${passed}/${passed} passed`);
}
