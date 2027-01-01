/**
 * Tool-markup + learned-skill regression tests.
 *
 * Run from app/:  node scripts/tool_markup_test.mjs
 * Bundles the real TS sources with esbuild (already in node_modules via
 * Vite) and exercises the exported parsers/strippers — no browser needed.
 */
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const appDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(mkdtempSync(join(tmpdir(), 'lydia-tool-markup-')), 'bundle.mjs');
await build({
  stdin: {
    contents: `
      export * from './src/deviceControl.ts';
      export * from './src/browserAgent.ts';
      export * from './src/phone/agentLoop.ts';
      export { visibleAnswer } from './src/agent.ts';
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

// Learned skills persist in localStorage; stub it before importing.
const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};
const M = await import(pathToFileURL(out).href);
const {
  extractToolCalls, stripToolMarkers, extractBrowseCalls, stripBrowseMarkers,
  extractPhoneCalls, stripPhoneMarkers, loadLearnedSkills, learnSkill,
  matchLearnedSkill, scanToolMarkup, removeToolMarkup, visibleAnswer,
} = M;

let passed = 0;
const check = (label, fn) => {
  try { fn(); passed += 1; }
  catch (e) { console.error(`FAIL: ${label}\n  ${e.message}`); process.exitCode = 1; }
};
const noMarkup = (s) =>
  !/TOOL\s*:|<\|[^>]*tool|tool_?call|call\s*:\s*tool|\[\[?\s*TOOL/i.test(s);

/* ---- Exact reported leaks ---- */
const LEAK1 = '<|tool_call:start|>name TOOL:phone action=openApp name=Facebook';
const LEAK2 = '<|tool_call>call:tool_call:start|>name TOOL:phone action=openApp name=Facebook<tool_call|>';
for (const [label, leak] of [['leak1', LEAK1], ['leak2', LEAK2]]) {
  check(`${label}: extractPhoneCalls parses openApp Facebook, clean empty`, () => {
    const { clean, calls } = extractPhoneCalls(leak);
    assert.deepEqual(calls, [{ action: 'openApp', name: 'Facebook' }]);
    assert.equal(clean, '');
  });
  check(`${label}: App order device->browse->phone still parses phone`, () => {
    const device = extractToolCalls(leak);
    assert.deepEqual(device.calls, [], 'device parser must not consume phone');
    const browse = extractBrowseCalls(device.clean);
    assert.deepEqual(browse.calls, []);
    const phone = extractPhoneCalls(browse.clean);
    assert.deepEqual(phone.calls, [{ action: 'openApp', name: 'Facebook' }]);
    assert.equal(phone.clean, '');
  });
  check(`${label}: every streaming prefix strips to nothing`, () => {
    for (let i = 1; i <= leak.length; i += 1) {
      const prefix = leak.slice(0, i);
      for (const strip of [stripToolMarkers, stripBrowseMarkers, stripPhoneMarkers]) {
        const visible = strip(prefix);
        assert.ok(noMarkup(visible), `prefix ${JSON.stringify(prefix)} -> ${JSON.stringify(visible)}`);
        assert.equal(visible, '', `prefix ${JSON.stringify(prefix)} -> ${JSON.stringify(visible)}`);
      }
    }
  });
}

/* ---- Marker variants: device ---- */
const deviceCases = [
  ['canonical', 'Opening. [[TOOL:open_app name=Facebook]]', { kind: 'openApp', name: 'Facebook' }],
  ['single bracket', 'Opening. [TOOL:open_app name=Facebook]', { kind: 'openApp', name: 'Facebook' }],
  ['bare', 'Opening. TOOL:open_app name=Facebook', { kind: 'openApp', name: 'Facebook' }],
  ['bare no args', 'TOOL:list_apps', { kind: 'listApps' }],
  ['wrapper pipe', '<|tool_call:start|>TOOL:media action=pause<|tool_call:end|>', { kind: 'media', action: 'pause' }],
  ['wrapper tag', '<tool_call>TOOL:flashlight mode=on</tool_call>', { kind: 'flashlight', mode: 'on' }],
  ['call:tool_call', 'call:tool_call TOOL:volume percent=40', { kind: 'media', action: 'setVolume', percent: 40 }],
  ['name prefix', 'name TOOL:open_app name=Google Maps', { kind: 'openApp', name: 'Google Maps' }],
  ['name= prefix', '<tool_call>name=open_app name=Facebook</tool_call>', { kind: 'openApp', name: 'Facebook' }],
  ['quoted value', '[[TOOL:open_app name="Google Maps"]]', { kind: 'openApp', name: 'Google Maps' }],
  ['space tool name', '[[TOOL:open app name=Facebook]]', { kind: 'openApp', name: 'Facebook' }],
  ['camel tool name', 'TOOL:openApp name=Facebook', { kind: 'openApp', name: 'Facebook' }],
  ['json tool', '{"tool":"open_app","name":"Facebook"}', { kind: 'openApp', name: 'Facebook' }],
  ['json name+arguments', '{"name":"media","arguments":{"action":"next"}}', { kind: 'media', action: 'next' }],
  ['json tool_call object', '{"tool_call":{"name":"timer","arguments":{"seconds":300}}}', { kind: 'timer', seconds: 300, label: undefined }],
  ['json in wrapper', '<tool_call>{"name":"flashlight","arguments":{"mode":"off"}}</tool_call>', { kind: 'flashlight', mode: 'off' }],
  ['json args after TOOL', 'TOOL:open_app {"name":"Facebook"}', { kind: 'openApp', name: 'Facebook' }],
];
for (const [label, text, command] of deviceCases) {
  check(`device ${label}`, () => {
    const { clean, calls } = extractToolCalls(text);
    assert.equal(calls.length, 1, JSON.stringify(calls));
    assert.deepEqual(calls[0].command, command);
    assert.ok(noMarkup(clean), `clean=${JSON.stringify(clean)}`);
  });
}
check('device: prose after bare single-token arg survives', () => {
  const { clean, calls } = extractToolCalls('TOOL:media action=pause All done.');
  assert.deepEqual(calls[0].command, { kind: 'media', action: 'pause' });
  assert.equal(clean, 'All done.');
});
check('device: unknown tool stripped, not executed, prose kept', () => {
  const { clean, calls } = extractToolCalls('Hi [[TOOL:routines]] there');
  assert.deepEqual(calls, []);
  assert.equal(clean, 'Hi  there'.replace(/\s+/g, ' ').trim() === 'Hi there' ? 'Hi  there' : clean);
  assert.ok(noMarkup(clean));
});
check('device: ordinary JSON answer untouched', () => {
  const text = 'Result: {"total": 3, "name": "Facebook"}';
  const { clean, calls } = extractToolCalls(text);
  assert.deepEqual(calls, []);
  assert.equal(clean, text);
});

/* ---- Marker variants: browse ---- */
const browseCases = [
  ['canonical', '[[TOOL:browse action=search query=best gpu]]', { action: 'search', query: 'best gpu' }],
  ['single bracket', '[TOOL:browse action=click index=3]', { action: 'click', index: 3 }],
  ['bare', 'TOOL:browse action=navigate url=https://example.com/page', { action: 'navigate', url: 'https://example.com/page' }],
  ['wrapper', '<|tool_call:start|>name TOOL:browse action=scroll direction=down<|tool_call:end|>', { action: 'scroll', direction: 'down' }],
  ['json', '{"tool":"browse","action":"search","query":"coffee"}', { action: 'search', query: 'coffee' }],
  ['json arguments', '{"name":"browse","arguments":{"action":"done","text":"found it"}}', { action: 'done', text: 'found it' }],
];
for (const [label, text, action] of browseCases) {
  check(`browse ${label}`, () => {
    const { clean, calls } = extractBrowseCalls(text);
    assert.deepEqual(calls, [action]);
    assert.ok(noMarkup(clean), `clean=${JSON.stringify(clean)}`);
  });
}
check('browse: preserveOthers keeps device marker for later parser', () => {
  const { clean, calls } = extractBrowseCalls(
    'TOOL:browse action=search query=x [[TOOL:media action=pause]]',
    { preserveOthers: true },
  );
  assert.equal(calls.length, 1);
  assert.deepEqual(extractToolCalls(clean).calls[0].command, { kind: 'media', action: 'pause' });
});

/* ---- Marker variants: phone ---- */
const phoneCases = [
  ['canonical', '[[TOOL:phone action=click index=3]]', { action: 'click', index: 3 }],
  ['single bracket', '[TOOL:phone action=back]', { action: 'back' }],
  ['bare', 'TOOL:phone action=scroll direction=down', { action: 'scroll', direction: 'down', index: undefined }],
  ['wrapper tag', '<tool_call>TOOL:phone action=type index=2 text=hello there</tool_call>', { action: 'type', index: 2, text: 'hello there' }],
  ['name=phone', '<|tool_call:start|>name=phone action=openApp name=Facebook<|tool_call:end|>', { action: 'openApp', name: 'Facebook' }],
  ['json', '{"tool":"phone","action":"openApp","name":"Facebook"}', { action: 'openApp', name: 'Facebook' }],
  ['json arguments', '{"name":"phone","arguments":{"action":"draft","channel":"whatsapp","recipient":"Mom","body":"hi there"}}',
    { action: 'draft', channel: 'whatsapp', recipient: 'Mom', body: 'hi there' }],
  ['json tool_calls mixed', '{"tool_calls":[{"name":"phone","arguments":{"action":"home"}},{"name":"media","arguments":{"action":"pause"}}]}',
    { action: 'home' }],
];
for (const [label, text, action] of phoneCases) {
  check(`phone ${label}`, () => {
    const { clean, calls } = extractPhoneCalls(text);
    assert.deepEqual(calls, [action]);
    assert.ok(noMarkup(clean), `clean=${JSON.stringify(clean)}`);
  });
}
check('browse default preserves phone for the phone parser (App order)', () => {
  const browse = extractBrowseCalls('[[TOOL:browse action=back]] [[TOOL:phone action=home]]');
  assert.deepEqual(browse.calls, [{ action: 'back' }]);
  assert.deepEqual(extractPhoneCalls(browse.clean).calls, [{ action: 'home' }]);
});
check('fenced JSON and paren forms parse', () => {
  const fenced = extractPhoneCalls('```json\n{"tool":"phone","action":"openApp","name":"Facebook"}\n```');
  assert.deepEqual(fenced.calls, [{ action: 'openApp', name: 'Facebook' }]);
  assert.equal(fenced.clean, '');
  const paren = extractPhoneCalls('call:tool_call(name=phone, action=openApp, name=Facebook)');
  assert.deepEqual(paren.calls, [{ action: 'openApp', name: 'Facebook' }]);
  const code = extractToolCalls('Example:\n```js\nconst x = "[[TOOL:media action=pause]]";\n```');
  assert.deepEqual(code.calls, [], 'code blocks are not executed');
});
check('mixed JSON tool_calls survive the device->browse->phone chain', () => {
  const text = '{"tool_calls":[{"name":"media","arguments":{"action":"pause"}},' +
    '{"name":"browse","arguments":{"action":"back"}},' +
    '{"name":"phone","arguments":{"action":"home"}}]}';
  const device = extractToolCalls(text);
  assert.deepEqual(device.calls.map((c) => c.command), [{ kind: 'media', action: 'pause' }]);
  const browse = extractBrowseCalls(device.clean);
  assert.deepEqual(browse.calls, [{ action: 'back' }]);
  const phone = extractPhoneCalls(browse.clean);
  assert.deepEqual(phone.calls, [{ action: 'home' }]);
  assert.equal(phone.clean, '');
});
check('phone: device marker in same reply stripped from clean, not executed as phone', () => {
  const { clean, calls } = extractPhoneCalls('[[TOOL:media action=pause]] [[TOOL:phone action=home]]');
  assert.deepEqual(calls, [{ action: 'home' }]);
  assert.equal(clean, '');
});

/* ---- Streaming partials with prose ---- */
const streamCases = [
  'Opening Facebook. [[TOOL:open_app name=Facebook]]',
  'Opening Facebook. [TOOL:phone action=openApp name=Facebook]',
  'Opening Facebook. TOOL:phone action=openApp name=Facebook',
  'Opening Facebook. <tool_call>{"name":"phone","arguments":{"action":"openApp","name":"Facebook"}}</tool_call>',
  'Searching. {"tool":"browse","action":"search","query":"coffee"}',
  'One sec. call:tool_call:start|>name TOOL:media action=next<tool_call|>',
  'Opening. call:tool_call(name=phone, action=openApp, name=Facebook)',
  'Opening.\nname=phone action=openApp name=Facebook',
  'Opening. <tool_call>phone action=openApp name=Facebook</tool_call>',
];
for (const full of streamCases) {
  check(`streaming prefixes never show markup: ${full.slice(0, 44)}…`, () => {
    for (let i = 1; i <= full.length; i += 1) {
      const visible = stripToolMarkers(full.slice(0, i));
      assert.ok(noMarkup(visible), `prefix ${JSON.stringify(full.slice(0, i))} -> ${JSON.stringify(visible)}`);
      assert.ok(!visible.includes('Facebook]') && !visible.includes('action='),
        `prefix ${JSON.stringify(full.slice(0, i))} -> ${JSON.stringify(visible)}`);
    }
  });
}
check('streaming: normal prose and markdown survive', () => {
  assert.equal(stripToolMarkers('See [the docs](https://example.com) for details'), 'See [the docs](https://example.com) for details');
  assert.equal(stripToolMarkers('Your name is Isaiah'), 'Your name is Isaiah');
  assert.equal(stripToolMarkers('Call me maybe'), 'Call me maybe');
});

/* ---- Assistant-panel extra tools + visibleAnswer (agent.ts) ---- */
check('extra tools parse in variants via shared scanner', () => {
  const extra = new Set(['notifications', 'routines', 'routine', 'screen', 'tap', 'scroll']);
  for (const text of [
    '[[TOOL:tap index=3]]', '[TOOL:tap index=3]', 'TOOL:tap index=3',
    '<tool_call>name TOOL:tap index=3</tool_call>',
    '{"tool":"tap","index":3}',
  ]) {
    const calls = scanToolMarkup(text).filter((c) => extra.has(c.name));
    assert.equal(calls.length, 1, text);
    assert.equal(calls[0].args.index, '3', text);
    assert.equal(removeToolMarkup(text, (c) => extra.has(c.name)).trim(), '', text);
  }
  const routine = scanToolMarkup('<|tool_call:start|>name TOOL:routine id=abc123<|tool_call:end|>');
  assert.deepEqual(routine.map((c) => [c.name, c.args.id]), [['routine', 'abc123']]);
});
check('visibleAnswer hides leaks and partial memory markers', () => {
  assert.equal(visibleAnswer(LEAK1), '');
  assert.equal(visibleAnswer(LEAK2), '');
  assert.equal(visibleAnswer('Hi [[REMEMBER: likes tea]] there'), 'Hi  there');
  assert.equal(visibleAnswer('Hi [[REMEM'), 'Hi');
  for (let i = 1; i <= LEAK2.length; i += 1)
    assert.equal(visibleAnswer(LEAK2.slice(0, i)), '', `prefix ${i}`);
});

/* ---- Learned skills ---- */
const SKILLS_KEY = 'lydia-learned-skills';
const badSkill = (phrase) => ({
  id: Math.random().toString(36).slice(2), phrase,
  commands: [{ kind: 'openApp', name: 'Facebook' }], ts: 1, uses: 0,
});
store.set(SKILLS_KEY, JSON.stringify([
  badSkill('try again'), badSkill('again'), badSkill('yes'), badSkill('ok'),
  badSkill('continue'), badSkill('do it'),
  { id: 'good1', phrase: 'play music on Metrolist', commands: [{ kind: 'openAppAndPlay', name: 'Metrolist' }], ts: 1, uses: 0 },
]));
check('skills: generic stored skills purged on load', () => {
  const skills = loadLearnedSkills();
  assert.deepEqual(skills.map((s) => s.phrase), ['play music on Metrolist']);
  assert.deepEqual(JSON.parse(store.get(SKILLS_KEY)).map((s) => s.phrase), ['play music on Metrolist'],
    'purge must rewrite storage');
});
for (const generic of ['try again', 'again', 'continue', 'do it', 'yes', 'ok', 'okay',
  'go ahead', 'keep going', 'retry', 'same again', 'do that', 'yeah', 'sure', 'please do it',
  'continue with that', 'do the same thing', 'try that again']) {
  check(`skills: generic "${generic}" never matches`, () => {
    assert.equal(matchLearnedSkill(generic), null);
  });
  check(`skills: generic "${generic}" never learned`, () => {
    assert.equal(learnSkill(generic, [{ kind: 'openApp', name: 'Facebook' }]), null);
    assert.ok(!loadLearnedSkills().some((s) => s.phrase === generic));
  });
}
check('skills: exact-ish match (filler/case/punctuation, word order)', () => {
  assert.equal(matchLearnedSkill('Please play music on Metrolist!')?.id, 'good1');
  assert.equal(matchLearnedSkill('play some music on Metrolist')?.id, 'good1');
  assert.equal(matchLearnedSkill('Metrolist play music on')?.id, 'good1');
});
check('skills: no loose fuzzy match', () => {
  assert.equal(matchLearnedSkill('play music on Spotify'), null);
  assert.equal(matchLearnedSkill('play music'), null);
  assert.equal(matchLearnedSkill('play music on Metrolist now please and shuffle'), null);
  assert.equal(matchLearnedSkill("don't play music on Metrolist"), null);
  assert.equal(matchLearnedSkill('play music on Metrolist?'), null);
});
check('skills: specific phrase learns and matches exact-ish', () => {
  const learned = learnSkill('open my banking thing', [{ kind: 'openApp', name: 'Bank' }]);
  assert.ok(learned);
  assert.equal(matchLearnedSkill('open my banking thing')?.id, learned.id);
  assert.equal(matchLearnedSkill('open my banking app'), null);
});

console.log(process.exitCode ? `\n${passed} passed, FAILURES above` : `\nAll ${passed} checks passed`);
