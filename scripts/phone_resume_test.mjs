/**
 * Phone task resume + vision coordinate mapping tests.
 *
 * Run from app/:  node scripts/phone_resume_test.mjs
 * Bundles the real TS sources with esbuild; no phone needed.
 */
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const appDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(mkdtempSync(join(tmpdir(), 'lydia-phone-resume-')), 'bundle.mjs');
await build({
  stdin: {
    contents: `
      export * from './src/phone/resume.ts';
      export * from './src/phone/agentLoop.ts';
      export * from './src/phone/loopHardening.ts';
    `,
    resolveDir: appDir,
    loader: 'ts',
  },
  bundle: true,
  platform: 'node',
  format: 'esm',
  outfile: out,
  logLevel: 'silent',
});
const mod = await import(pathToFileURL(out).href);
const {
  resumeSavedPhoneTask,
  runPhoneAgentLoop,
  savePhoneCheckpoint,
  loadPhoneCheckpoint,
  clearPhoneCheckpoint,
  CHECKPOINT_KEY,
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

/* ---------------- Fixtures ---------------- */

const memStore = new Map();
globalThis.localStorage = {
  getItem: (k) => (memStore.has(k) ? memStore.get(k) : null),
  setItem: (k, v) => memStore.set(k, String(v)),
  removeItem: (k) => memStore.delete(k),
  clear: () => memStore.clear(),
};

let snapshotSeq = 0;
const node = (over = {}) => ({
  index: 0,
  depth: 0,
  className: 'android.widget.Button',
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
const screen = (nodes, packageName = 'com.facebook.katana') => ({
  snapshotId: ++snapshotSeq,
  packageName,
  takenAt: Date.now(),
  nodeCount: nodes.length,
  truncated: false,
  nodes,
});
const appScreen = () =>
  screen([
    node({ index: 0, text: 'Search', editable: true, clickable: true }),
    node({ index: 1, text: 'Marketplace' }),
  ]);
const blankScreen = () => screen([node({ index: 0, text: '', clickable: true })]);

function makeExecutor({ frames, screenshot = null }) {
  let frame = 0;
  const acts = [];
  const state = {
    taskId: 'task-resumed',
    goal: '',
    status: 'idle',
    step: 0,
    statusText: '',
    overlayShown: true,
    updatedAt: 0,
  };
  const exec = {
    acts,
    state,
    async startTask(goal) {
      state.goal = goal;
      state.status = 'running';
      return { task: { ...state }, overlayShown: true, overlayHint: '' };
    },
    async taskState() {
      return { ...state };
    },
    async reportProgress(step, statusText) {
      state.step = step;
      state.statusText = statusText;
      return { ...state };
    },
    async finishTask(status, statusText) {
      state.status = status;
      state.statusText = statusText;
      return { ...state };
    },
    async pauseTask() {
      state.status = 'paused';
      return { ...state };
    },
    async takeoverTask() {
      state.status = 'takeover';
      return { ...state };
    },
    async snapshot() {
      return frames[Math.min(frame, frames.length - 1)]();
    },
    async act(action) {
      acts.push(action);
      frame = Math.min(frame + 1, frames.length - 1);
    },
  };
  if (screenshot) exec.screenshot = async () => screenshot;
  return exec;
}

const goal = 'Open Facebook and search cars in Marketplace';
const nativeStatus = (over = {}) => ({
  native: true,
  disclosure: '',
  killSwitch: false,
  accessibility: { enabled: true, running: true },
  overlay: { granted: true, pillShowing: false },
  contacts: { granted: true },
  task: { taskId: '', goal: '', status: 'idle', step: 0, statusText: '', overlayShown: false, updatedAt: 0, isActive: false },
  shizuku: { installed: false, versionName: '', scaffold: true, virtualDisplayAvailable: false, reason: '' },
  ...over,
});

function savePendingCheckpoint() {
  savePhoneCheckpoint({
    v: 1,
    taskId: 'task-killed',
    goal,
    steps: 6,
    startedAt: Date.now() - 20_000,
    updatedAt: Date.now(),
    history: ['5. Tapped Marketplace -> Verified: screen changed.', '6. Searched cars -> Verified: results shown.'],
    actionFingerprints: [],
    recoveryUsed: [],
    noProgress: 0,
  });
}

/* ---------------- Resume orchestration ---------------- */

await check('resume: saved task continues from its checkpoint through the real loop', async () => {
  localStorage.clear();
  savePendingCheckpoint();
  const exec = makeExecutor({ frames: [appScreen, appScreen] });
  let seenSteps = null;
  const outcome2 = await resumeSavedPhoneTask({
    load: loadPhoneCheckpoint,
    hasControl: () => true,
    status: async () => nativeStatus(),
    run: (opts) => {
      seenSteps = opts.resumeFrom?.steps ?? null;
      return runPhoneAgentLoop({ ...opts, executor: exec });
    },
    askModel: async () => '[[TOOL:phone action=done text=Found the cars.]]',
  });
  assert.equal(outcome2.resumed, true);
  assert.equal(seenSteps, 6, 'loop receives the saved checkpoint');
  assert.equal(outcome2.result.status, 'done');
  assert.equal(outcome2.result.steps, 7, 'continues from saved step count');
  assert.equal(outcome2.result.task.status, 'done');
  assert.equal(loadPhoneCheckpoint(), null, 'checkpoint cleared after the resumed task finishes');
});

await check('resume: skips cleanly when it cannot act, and keeps the checkpoint', async () => {
  localStorage.clear();
  const base = {
    load: loadPhoneCheckpoint,
    hasControl: () => true,
    status: async () => nativeStatus(),
    askModel: async () => '[[TOOL:phone action=done text=x]]',
    run: async () => {
      throw new Error('must not run');
    },
  };

  clearPhoneCheckpoint();
  assert.deepEqual(await resumeSavedPhoneTask(base), { resumed: false, reason: 'no-checkpoint' });

  savePendingCheckpoint();
  assert.deepEqual(
    await resumeSavedPhoneTask({ ...base, hasControl: () => false }),
    { resumed: false, reason: 'not-native' },
  );
  assert.deepEqual(
    await resumeSavedPhoneTask({ ...base, status: async () => null }),
    { resumed: false, reason: 'no-status' },
  );
  assert.deepEqual(
    await resumeSavedPhoneTask({ ...base, status: async () => nativeStatus({ killSwitch: true }) }),
    { resumed: false, reason: 'kill-switch' },
  );
  assert.deepEqual(
    await resumeSavedPhoneTask({
      ...base,
      status: async () =>
        nativeStatus({ task: { ...nativeStatus().task, status: 'running', isActive: true } }),
    }),
    { resumed: false, reason: 'task-active' },
  );
  assert.deepEqual(
    await resumeSavedPhoneTask({
      ...base,
      status: async () => nativeStatus({ accessibility: { enabled: false, running: false } }),
    }),
    { resumed: false, reason: 'accessibility-off' },
  );
  const still = loadPhoneCheckpoint();
  assert.ok(still && still.steps === 6, 'checkpoint is kept for a later launch');
});

await check('resume: a stale checkpoint is ignored', async () => {
  localStorage.clear();
  savePhoneCheckpoint({
    v: 1,
    taskId: 't',
    goal,
    steps: 3,
    startedAt: 1,
    updatedAt: 2,
    history: [],
    actionFingerprints: [],
    recoveryUsed: [],
    noProgress: 0,
  });
  // UpdatedAt is stored as Date.now() by savePhoneCheckpoint, so age it out by hand.
  const raw = JSON.parse(localStorage.getItem(CHECKPOINT_KEY));
  raw.updatedAt = Date.now() - 60 * 60_000;
  localStorage.setItem(CHECKPOINT_KEY, JSON.stringify(raw));
  const outcome = await resumeSavedPhoneTask({
    load: loadPhoneCheckpoint,
    hasControl: () => true,
    status: async () => nativeStatus(),
    askModel: async () => '',
    run: async () => {
      throw new Error('must not run');
    },
  });
  assert.deepEqual(outcome, { resumed: false, reason: 'no-checkpoint' });
});

/* ---------------- Vision coordinate mapping ---------------- */

await check('vision: planner is told the real screen size and exact scale factors', async () => {
  localStorage.clear();
  const exec = makeExecutor({
    frames: [blankScreen, appScreen],
    // JPEG is scaled down to 720x1560; the phone screen is 1080x2340.
    screenshot: { base64: 'AAAA', mimeType: 'image/jpeg', width: 720, height: 1560, screenWidth: 1080, screenHeight: 2340 },
  });
  let prompt = '';
  const result = await runPhoneAgentLoop({
    goal,
    executor: exec,
    askModel: async () => '[[TOOL:phone action=done text=unused]]',
    askModelVision: async (p) => {
      prompt = p;
      return '[[TOOL:phone action=tapAt x=810 y=1950]]';
    },
  });
  assert.equal(result.status, 'done');
  assert.match(prompt, /The screenshot is 720x1560 px; the phone screen is about 1080x2340 px\./);
  assert.match(prompt, /multiply screenshot pixel positions by about 1\.50 horizontally, 1\.50 vertically/);
  assert.deepEqual(exec.acts[0], { action: 'tapAt', x: 810, y: 1950 });
});

await check('vision: without screen size it falls back to node-bounds estimate', async () => {
  localStorage.clear();
  const exec = makeExecutor({
    frames: [blankScreen, appScreen],
    screenshot: { base64: 'AAAA', mimeType: 'image/jpeg', width: 500, height: 1000 },
  });
  let prompt = '';
  const result = await runPhoneAgentLoop({
    goal,
    executor: exec,
    askModel: async () => '[[TOOL:phone action=done text=unused]]',
    askModelVision: async (p) => {
      prompt = p;
      return '[[TOOL:phone action=tapAt x=50 y=50]]';
    },
  });
  assert.equal(result.status, 'done');
  // Blank tree node bounds are 0..100 x 0..100 -> estimate 100x100.
  assert.match(prompt, /the phone screen is about 100x100 px/);
  assert.match(prompt, /multiply screenshot pixel positions by about 0\.20 horizontally, 0\.10 vertically/);
});

if (process.exitCode) {
  console.error(`\n${passed} checks passed, with failures above.`);
} else {
  console.log(`All ${passed} phone resume + vision mapping checks passed`);
}
