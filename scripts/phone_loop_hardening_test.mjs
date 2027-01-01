/**
 * Phone-control loop hardening tests (SkyDive-style control engine).
 *
 * Run from app/:  node scripts/phone_loop_hardening_test.mjs
 * Bundles the real TS sources with esbuild and drives the loop with a
 * mocked executor and mocked planner — no phone needed.
 */
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const appDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(mkdtempSync(join(tmpdir(), 'lydia-phone-loop-')), 'bundle.mjs');
await build({
  stdin: {
    contents: `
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
  runPhoneAgentLoop,
  extractPhoneCalls,
  describePhoneAction,
  sanitizeBudget,
  BudgetTracker,
  DEFAULT_LOOP_BUDGET,
  treeIsUseless,
  detectDialog,
  planRecovery,
  MAX_RECOVERY_STEPS,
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
const screen = (nodes, packageName = 'com.example.app') => ({
  snapshotId: ++snapshotSeq,
  packageName,
  takenAt: Date.now(),
  nodeCount: nodes.length,
  truncated: false,
  nodes,
});

const memStore = new Map();
globalThis.localStorage = {
  getItem: (k) => (memStore.has(k) ? memStore.get(k) : null),
  setItem: (k, v) => memStore.set(k, String(v)),
  removeItem: (k) => memStore.delete(k),
  clear: () => memStore.clear(),
};

function makeExecutor({ frames, screenshot = null }) {
  let frame = 0;
  const acts = [];
  let finished = null;
  const state = {
    taskId: 'task-1',
    goal: '',
    status: 'running',
    step: 0,
    statusText: '',
    overlayShown: true,
    updatedAt: 0,
  };
  const advance = () => {
    frame = Math.min(frame + 1, frames.length - 1);
  };
  const exec = {
    acts,
    get finished() {
      return finished;
    },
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
      finished = status;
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
      return frames[frame]();
    },
    async act(action, _snapshot, confirmed) {
      acts.push({ action, confirmed });
      advance();
    },
    async createDraft() {
      throw new Error('not used in this test');
    },
    resolveRecipient: async () => ({ kind: 'not-found', query: '' }),
    waitForApproval: async () => ({ kind: 'timeout' }),
  };
  if (screenshot) {
    exec.screenshot = async () => screenshot;
  }
  return exec;
}

const goal = 'Open Facebook and search cars in Marketplace';
const appScreen = () =>
  screen([
    node({ index: 0, text: 'Search', editable: true, clickable: true, bounds: { left: 0, top: 0, right: 1000, bottom: 80 } }),
    node({ index: 1, text: 'Marketplace', bounds: { left: 0, top: 100, right: 1000, bottom: 180 } }),
    node({ index: 2, text: 'Feed', scrollable: true, clickable: false, bounds: { left: 0, top: 200, right: 1000, bottom: 1900 } }),
  ]);

/* ---------------- Pure helpers ---------------- */

await check('parser: new SkyDive actions parse and strip markup', () => {
  const cases = [
    ['[[TOOL:phone action=doubleClick index=4]]', { action: 'doubleClick', index: 4 }],
    ['[[TOOL:phone action=tapAt x=540 y=1200]]', { action: 'tapAt', x: 540, y: 1200 }],
    ['[[TOOL:phone action=swipe x1=540 y1=1600 x2=540 y2=600 durationMs=300]]', { action: 'swipe', x1: 540, y1: 1600, x2: 540, y2: 600, durationMs: 300 }],
    ['[[TOOL:phone action=pressEnter index=2]]', { action: 'pressEnter', index: 2 }],
    ['[[TOOL:phone action=recents]]', { action: 'recents' }],
    ['[[TOOL:phone action=vision]]', { action: 'vision' }],
    ['[[TOOL:phone action=fail text=no matching item]]', { action: 'fail', text: 'no matching item' }],
  ];
  for (const [text, expected] of cases) {
    const { clean, calls } = extractPhoneCalls(text);
    assert.equal(clean, '');
    assert.deepEqual(calls[0], expected, text);
  }
  const { calls } = extractPhoneCalls('<|tool_call:start|>name TOOL:phone action=doubleClick index=1<|tool_call:end|>');
  assert.deepEqual(calls[0], { action: 'doubleClick', index: 1 });
});

await check('budget: defaults 30 actions / 180 s, clamped, tracker stops', () => {
  assert.deepEqual(DEFAULT_LOOP_BUDGET, { maxActions: 30, maxMs: 180_000 });
  assert.deepEqual(sanitizeBudget(), { maxActions: 30, maxMs: 180_000 });
  assert.deepEqual(sanitizeBudget({ maxActions: 0, maxMs: 99999999 }), { maxActions: 1, maxMs: 30 * 60_000 });
  let t = 0;
  const tracker = new BudgetTracker({ maxActions: 2, maxMs: 1000 }, () => t);
  assert.equal(tracker.exceeded(), null);
  tracker.consume();
  assert.equal(tracker.exceeded(), null);
  tracker.consume();
  assert.equal(tracker.exceeded(), 'actions');
  const timeTracker = new BudgetTracker({ maxActions: 10, maxMs: 1000 }, () => t);
  t = 1500;
  assert.equal(timeTracker.exceeded(), 'time');
});

await check('tree quality: empty/canvas tree is useless, labelled app tree is fine', () => {
  assert.equal(treeIsUseless(screen([])), true);
  assert.equal(treeIsUseless(screen([node({ index: 0, text: '', clickable: true })])), true);
  assert.equal(treeIsUseless(appScreen()), false);
});

await check('dialog: permission prompt hands over unless the goal asks to grant', () => {
  const perm = () =>
    screen(
      [
        node({ index: 0, text: 'Allow Facebook to send you notifications?', clickable: false }),
        node({ index: 1, text: 'Allow', bounds: { left: 600, top: 900, right: 1000, bottom: 1000 } }),
        node({ index: 2, text: 'Don\u2019t allow', bounds: { left: 0, top: 900, right: 400, bottom: 1000 } }),
      ],
      'com.android.permissioncontroller',
    );
  const plain = detectDialog(perm(), goal);
  assert.equal(plain.kind, 'permission');
  assert.equal(plain.step.do, 'ask');
  const asked = detectDialog(perm(), 'allow notifications for Facebook');
  assert.equal(asked.step.do, 'click');
  assert.equal(asked.step.index, 1);
  assert.equal(asked.step.check, true);
});

await check('dialog: update prompt dismissed with Not now; update-only asks', () => {
  const update = () =>
    screen(
      [
        node({ index: 0, text: 'Update available for Messenger', clickable: false }),
        node({ index: 1, text: 'Update now' }),
        node({ index: 2, text: 'Not now' }),
      ],
      'com.android.vending',
    );
  const d = detectDialog(update(), goal);
  assert.equal(d.kind, 'update');
  assert.deepEqual(d.step, { do: 'click', index: 2, label: 'Not now', check: true });
  const forced = detectDialog(
    screen([node({ index: 0, text: 'Update required', clickable: false }), node({ index: 1, text: 'Update now' })], 'com.android.vending'),
    goal,
  );
  assert.equal(forced.step.do, 'ask');
});

await check('dialog: ad/rate popup dismissed; login wall handed over', () => {
  const popup = detectDialog(
    screen([
      node({ index: 0, text: 'Enjoying this app? Rate this app now!', clickable: false }),
      node({ index: 1, text: 'No thanks' }),
    ]),
    goal,
  );
  assert.equal(popup.kind, 'popup');
  assert.deepEqual(popup.step, { do: 'click', index: 1, label: 'No thanks', check: true });

  const login = () =>
    screen([
      node({ index: 0, text: 'Log in to continue', clickable: false }),
      node({ index: 1, text: 'Email or phone number', editable: true, clickable: false }),
      node({ index: 2, text: 'Password', editable: true, clickable: false, password: true }),
      node({ index: 3, text: 'Log in' }),
    ]);
  const wall = detectDialog(login(), goal);
  assert.equal(wall.kind, 'login');
  assert.equal(wall.step.do, 'ask');
  assert.equal(detectDialog(login(), 'log into my account and check messages').kind, 'none');
});

await check('recovery ladder changes strategy every time and ends with ask', () => {
  const used = [];
  const kinds = [];
  for (let attempts = 1; attempts <= 8; attempts += 1) {
    const step = planRecovery({ attempts, used: [...used], hasVision: false, canScroll: true, treeUseless: false });
    assert.ok(step, 'always returns a step');
    kinds.push(step.kind);
    if (step.kind === 'ask') break;
    used.push(step.kind);
  }
  assert.deepEqual(kinds, ['wait', 'snapshot', 'scroll', 'back', 'ask']);
  const withVision = planRecovery({ attempts: 1, used: ['wait'], hasVision: true, canScroll: true, treeUseless: true });
  assert.equal(withVision.kind, 'vision');
  assert.ok(MAX_RECOVERY_STEPS >= 4);
});

await check('checkpoint: save, validate, reject stale, clear', () => {
  clearPhoneCheckpoint();
  assert.equal(loadPhoneCheckpoint(), null);
  const now = 1_000_000;
  savePhoneCheckpoint({
    v: 1,
    taskId: 't',
    goal,
    steps: 4,
    startedAt: now - 5000,
    updatedAt: now,
    history: ['1. did a thing'],
    actionFingerprints: [['k', 2]],
    recoveryUsed: ['wait'],
    noProgress: 1,
  });
  const loaded = loadPhoneCheckpoint(Date.now());
  assert.ok(loaded);
  assert.equal(loaded.goal, goal);
  assert.equal(loaded.steps, 4);
  assert.deepEqual(loaded.recoveryUsed, ['wait']);
  // Corrupt / stale entries are ignored.
  localStorage.setItem(CHECKPOINT_KEY, '{"v":1,"goal":"x","steps":1,"updatedAt":1}');
  assert.equal(loadPhoneCheckpoint(10_000_000), null);
  localStorage.setItem(CHECKPOINT_KEY, 'not json');
  assert.equal(loadPhoneCheckpoint(), null);
  clearPhoneCheckpoint();
  assert.equal(localStorage.getItem(CHECKPOINT_KEY), null);
});

/* ---------------- Loop behaviour ---------------- */

await check('loop: empty tree plans from a screenshot through vision', async () => {
  localStorage.clear();
  const blank = () => screen([node({ index: 0, text: '', clickable: true })]);
  const done = () => appScreen();
  const exec = makeExecutor({
    frames: [blank, done],
    screenshot: { base64: 'AAAA', mimeType: 'image/jpeg' },
  });
  const visionPrompts = [];
  const result = await runPhoneAgentLoop({
    goal,
    executor: exec,
    askModel: async () => '[[TOOL:phone action=done text=should not be used]]',
    askModelVision: async (prompt) => {
      visionPrompts.push(prompt);
      return 'I can see the screen now. [[TOOL:phone action=tapAt x=50 y=50]]';
    },
    confirm: async () => true,
  });
  assert.equal(visionPrompts.length, 1);
  assert.match(visionPrompts[0], /screenshot of the current screen is attached/i);
  assert.equal(result.status, 'done');
  assert.deepEqual(exec.acts[0].action, { action: 'tapAt', x: 50, y: 50 });
});

await check('loop: ad popup is dismissed deterministically, model plans the real step', async () => {
  localStorage.clear();
  const popup = () =>
    screen([
      node({ index: 0, text: 'Enjoying this app? Rate this app now!', clickable: false }),
      node({ index: 1, text: 'No thanks' }),
    ]);
  const exec = makeExecutor({ frames: [popup, appScreen, appScreen] });
  const prompts = [];
  const result = await runPhoneAgentLoop({
    goal,
    executor: exec,
    askModel: async (prompt) => {
      prompts.push(prompt);
      return '[[TOOL:phone action=done text=Opened the app.]]';
    },
  });
  assert.equal(result.status, 'done');
  assert.equal(exec.acts.length, 1);
  assert.deepEqual(exec.acts[0].action, { action: 'click', index: 1 });
  assert.equal(prompts.length, 1);
  assert.ok(!prompts[0].includes('Rate this app'), 'model never sees the popup screen');
  assert.ok(result.log.some((l) => l.text.includes('Dialog (popup)')));
});

await check('loop: permission prompt without a grant goal stops for the user', async () => {
  localStorage.clear();
  const perm = () =>
    screen(
      [
        node({ index: 0, text: 'Allow Messenger to access your photos?', clickable: false }),
        node({ index: 1, text: 'Allow' }),
        node({ index: 2, text: 'Don\u2019t allow' }),
      ],
      'com.android.permissioncontroller',
    );
  const exec = makeExecutor({ frames: [perm] });
  let modelCalls = 0;
  const result = await runPhoneAgentLoop({
    goal,
    executor: exec,
    askModel: async () => {
      modelCalls += 1;
      return '[[TOOL:phone action=done text=x]]';
    },
  });
  assert.equal(result.status, 'needs-user');
  assert.equal(exec.acts.length, 0);
  assert.equal(modelCalls, 0);
  assert.match(result.text, /permission/i);
});

await check('loop: fail action ends the task as failed and clears the checkpoint', async () => {
  localStorage.clear();
  const exec = makeExecutor({ frames: [appScreen] });
  const result = await runPhoneAgentLoop({
    goal,
    executor: exec,
    askModel: async () => '[[TOOL:phone action=fail text=no cars listed near me]]',
  });
  assert.equal(result.status, 'failed');
  assert.equal(result.text, 'no cars listed near me');
  assert.equal(exec.finished, 'error');
  assert.equal(loadPhoneCheckpoint(), null);
});

await check('loop: budget stops a looping model at maxActions', async () => {
  localStorage.clear();
  // Every scroll lands on a visibly different screen so each step verifies.
  const frames = Array.from({ length: 10 }, (_, i) => () =>
    screen([
      node({ index: 0, text: 'Search', editable: true, clickable: true }),
      node({ index: 1, text: `Item ${i}` }),
      node({ index: 2, text: 'Feed', scrollable: true, clickable: false, bounds: { left: 0, top: 200, right: 1000, bottom: 1900 } }),
    ]),
  );
  const exec = makeExecutor({ frames });
  let calls = 0;
  const result = await runPhoneAgentLoop({
    goal,
    executor: exec,
    maxActions: 2,
    askModel: async () => {
      calls += 1;
      return `[[TOOL:phone action=scroll direction=down]]`;
    },
  });
  assert.equal(result.status, 'max-steps');
  assert.equal(calls, 2);
  assert.match(result.text, /2-action budget/);
});

await check('loop: repeated dead actions trigger recovery, then hand over (never loop)', async () => {
  localStorage.clear();
  const staticScreen = () => appScreen();
  const exec = makeExecutor({ frames: [staticScreen] });
  const result = await runPhoneAgentLoop({
    goal,
    executor: exec,
    askModel: async () => '[[TOOL:phone action=click index=1]]',
    maxActions: 30,
  });
  assert.equal(result.status, 'needs-user');
  assert.match(result.text, /stuck/i);
  const kinds = result.log.filter((l) => l.text.startsWith('Changing strategy')).map((l) => l.kind);
  assert.ok(kinds.length >= 3);
  assert.ok(exec.acts.length < 12, `bounded actions, got ${exec.acts.length}`);
});

await check('loop: new action types reach the executor (tapAt, swipe, pressEnter, recents)', async () => {
  localStorage.clear();
  // Distinct screens so every action verifies and no recovery interleaves.
  const frames = Array.from({ length: 5 }, (_, i) => () =>
    screen([
      node({ index: 0, text: 'Search', editable: true, clickable: true }),
      node({ index: 1, text: `Step ${i}` }),
    ]),
  );
  const exec = makeExecutor({ frames });
  const replies = [
    '[[TOOL:phone action=tapAt x=500 y=140]]',
    '[[TOOL:phone action=swipe x1=540 y1=1600 x2=540 y2=600]]',
    '[[TOOL:phone action=pressEnter index=0]]',
    '[[TOOL:phone action=recents]]',
    '[[TOOL:phone action=done text=ok]]',
  ];
  const result = await runPhoneAgentLoop({
    goal,
    executor: exec,
    askModel: async () => replies.shift() ?? '[[TOOL:phone action=done text=ok]]',
    confirm: async () => true,
  });
  assert.equal(result.status, 'done');
  assert.deepEqual(
    exec.acts.map((a) => a.action),
    [
      { action: 'tapAt', x: 500, y: 140 },
      { action: 'swipe', x1: 540, y1: 1600, x2: 540, y2: 600 },
      { action: 'pressEnter', index: 0 },
      { action: 'recents' },
    ],
  );
});

await check('loop: coordinate tap on a Pay button is still hard-manual', async () => {
  localStorage.clear();
  const payScreen = () =>
    screen([
      node({ index: 0, text: 'Pay now', bounds: { left: 100, top: 100, right: 900, bottom: 300 } }),
      node({ index: 1, text: 'Total $12', clickable: false, bounds: { left: 100, top: 320, right: 900, bottom: 400 } }),
    ]);
  const exec = makeExecutor({ frames: [payScreen] });
  const result = await runPhoneAgentLoop({
    goal,
    executor: exec,
    askModel: async () => '[[TOOL:phone action=tapAt x=400 y=200]]',
  });
  assert.equal(result.status, 'needs-manual');
  assert.equal(exec.acts.length, 0);
});

await check('loop: checkpoint survives a hand-over and resume continues from saved steps', async () => {
  localStorage.clear();
  const exec1 = makeExecutor({ frames: [appScreen] });
  const first = await runPhoneAgentLoop({
    goal,
    executor: exec1,
    askModel: async () => '[[TOOL:phone action=askUser text=Which car?]]',
  });
  assert.equal(first.status, 'needs-user');
  const saved = loadPhoneCheckpoint();
  assert.ok(saved, 'checkpoint saved on hand-over');
  assert.equal(saved.steps, first.steps);
  assert.equal(saved.goal, goal);

  const exec2 = makeExecutor({ frames: [appScreen] });
  const second = await runPhoneAgentLoop({
    goal,
    executor: exec2,
    resumeFrom: saved,
    askModel: async () => '[[TOOL:phone action=done text=Found it.]]',
  });
  assert.equal(second.status, 'done');
  assert.equal(second.steps, first.steps + 1);
  assert.equal(loadPhoneCheckpoint(), null);
});

await check('loop: auto dialog action that changes nothing still terminates', async () => {
  localStorage.clear();
  const popup = () =>
    screen([
      node({ index: 0, text: 'Special offer! Subscribe now', clickable: false }),
      node({ index: 1, text: 'Close' }),
    ]);
  const exec = makeExecutor({ frames: [popup] });
  const result = await runPhoneAgentLoop({
    goal,
    executor: exec,
    askModel: async () => '[[TOOL:phone action=done text=unused]]',
    maxActions: 30,
  });
  assert.ok(['needs-user', 'stuck'].includes(result.status), `got ${result.status}`);
  assert.ok(exec.acts.length < 12);
});

if (process.exitCode) {
  console.error(`\n${passed} checks passed, with failures above.`);
} else {
  console.log(`All ${passed} phone-loop hardening checks passed`);
}
