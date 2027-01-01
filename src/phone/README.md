# Area 5 — Phone control

Accessibility agent loop (observe → plan → act → verify) with a floating
pause/takeover/stop pill, a foreground-service persistent notification,
approval-gated message drafts, contacts resolution, hard-manual
payment/password/code handling, a prompt-injection guard, and the kill
switch. Shizuku virtual display is a detected-but-not-wired scaffold
(reported honestly in status/UI; tasks run visibly on the main display).

## Files

- `native.ts` — `PhoneControl` Capacitor bridge + types.
- `safety.ts` — node/screen classification, injection scan, snapshot
  formatting for the model (untrusted wrapper, instruction-like text
  withheld), verify fingerprint.
- `messaging.ts` — contacts resolution (ambiguous = ask, never guess),
  draft approval wait (overlay / in-app / voice readback race).
- `loopHardening.ts` — budgets (30 actions / 180 s default), empty-tree
  detection for vision fallback, dialog detection (permission, update,
  popup/ad, login wall), the stuck-recovery ladder (wait → vision →
  re-read → scroll → back → ask), screen-size estimate, and the task
  checkpoint store.
- `vision.ts` — vision planner for the loop: reads saved settings and
  asks the Gemini chat lane for the next step with a screenshot attached
  (undefined when no Gemini key is set).
- `resume.ts` + `resumeWatcher.ts` — resume a saved task after an app
  kill. `index.ts` installs the watcher at launch: it checks for a fresh
  checkpoint at start and whenever the app comes back to the foreground,
  then restarts the loop with `resumeFrom` (pill + notification show the
  resumed task). Skipped when the checkpoint is stale, the kill switch
  is on, a task is already active, or accessibility is off.
- `agentLoop.ts` — `runPhoneAgentLoop`, `phoneToolPrompt()`,
  `extractPhoneCalls` / `stripPhoneMarkers` for streaming. Actions:
  click, doubleClick, longClick, tapAt, swipe, type, clearText,
  pressEnter, scroll, back, home, recents, vision, openApp, wait,
  snapshot, draft, sendDraft, askUser, manual, done, fail.
- `PhoneControlSettings.tsx` — self-contained settings section.
- Native: `PhoneControlPlugin.kt`, `PhoneTaskService.kt` (task state,
  draft store, controller, foreground service), `TaskOverlay.kt`
  (pill + approval card), guards in `LydiaAccessibilityService.kt`.

## Integration (App.tsx / Settings.tsx owners)

1. Settings: mount `<PhoneControlSettings />` from `./phone`.
2. System prompt: add `phoneToolPrompt()` next to `browseToolPrompt()`,
   and strip markers while streaming with `stripPhoneMarkers`.
3. When a reply contains a `[[TOOL:phone …]]` marker (or the user asks
   Lydia to do something in another app), run the loop with the chat
   model as the planner:

```ts
import { runPhoneAgentLoop } from './phone';

const result = await runPhoneAgentLoop({
  goal: userRequest,
  askModel: async (prompt) => {
    const r = await chatWithFallback(settings, systemPrompt,
      [{ role: 'user', content: prompt }], () => {}, () => {}, signal);
    return r.text;
  },
  onLog: (entry) => appendAgentLog(entry),
  // Tier 2 confirmations (delete/install/allow/submit…):
  confirm: async (prompt) => askUserYesNo(prompt),
  // Voice draft approval: speak the readback, return true only on an
  // explicit yes. Overlay/in-app approval works in parallel.
  approveDraft: async (_draft, readback) => speakAndListenYesNo(readback),
  approvalSource: 'voice',
  chooseCandidate: async (candidates) => askUserPickContact(candidates),
  signal,
});
// result.status: done | needs-manual | needs-confirm | needs-user |
// ambiguous-contact | draft-discarded | injection-blocked | stopped | …
// needs-manual / needs-confirm / ambiguous-contact leave the task
// paused with the pill up; after the user acts, resumePhoneTask() and
// re-run with { startTask: false }.
```

## Safety invariants

- Messages are drafted first and **never auto-sent**: Send taps require
  an approved draft natively (`PhoneControl.phoneAct`), approval is
  bound to the exact recipient+body hash, single-use, and editing
  voids it. The loop additionally verifies the approved body (and
  recipient) is on screen before `sendDraft`.
- Payments, passwords, PINs, one-time codes, and card fields are
  **hard-manual**: native refusals (`MANUAL_REQUIRED` /
  `PASSWORD_FIELD`) that no confirmation overrides, including raw
  coordinate taps (hit-tested) and screenshots of such screens.
  Snapshot text is card-redacted; password contents never leave native.
- Screen text is **untrusted**: wrapped for the model, instruction-like
  lines withheld, acting on such a node refused
  (`INJECTION_SUSPECTED`).
- Pause/takeover/awaiting-approval/stop from the pill, notification,
  or app **block native actions** (`TASK_PAUSED`/`TASK_STOPPED`), not
  just the JS loop. The kill switch stops the task and refuses all
  automation until turned off in Settings.
- Contacts resolution returns scored candidates; near-ties between
  different people are `ambiguous` and must be user-chosen.

## Loop hardening (SkyDive-style)

- Budget: 30 actions / 180 s per task by default (`maxActions`, `maxMs`).
- Vision fallback: when the tree is empty/useless or the model emits
  `action=vision`, the loop sends a screenshot (with image size and an
  estimated screen size for `tapAt` mapping) to the vision planner.
  `vision.ts` uses the Gemini chat lane when a Gemini key is saved; it
  reads settings itself, so every entry point gets the same fallback.
  Without a vision model the loop stays tree-only. An explicit
  `askModelVision` option overrides the default planner.
- Dialogs: ad/rate popups and update prompts with a Later/Not now
  button are dismissed deterministically; permission prompts are tapped
  only when the goal asks for that access (still confirm-tier) — else
  the loop hands over; login walls hand over (passwords stay manual).
- Recovery: an unverified step or a repeated dead action runs a
  different strategy each time (wait, vision, re-read, scroll, back)
  and hands over before looping forever.
- Checkpoint: progress is saved after each step (`lydia.phone.checkpoint.v1`)
  and cleared on terminal states. After an app kill, the resume watcher
  loads a fresh checkpoint (30 min max age) and continues the task.
- Vision coordinates: the native screenshot reports the real screen size
  (`screenWidth`/`screenHeight`) next to the JPEG size, so the planner's
  `tapAt`/`swipe` scale factor is exact. Older APKs fall back to a
  screen-size estimate from the node bounds.

## Honest limits

- No overlay permission → no pill/approval card; the persistent
  notification + in-app draft list are the control surfaces, and
  `startTask` says so (`overlayHint`).
- Voice approval trust boundary: native cannot verify a spoken yes;
  JS must only pass `source: 'voice'` after an explicit yes to the
  exact readback (`draftReadback`).
- Shizuku virtual display: scaffold only. Wiring it needs the Shizuku
  API dependency, a privileged user service, virtual-display creation,
  and input injection on that display — not in this build.
- The foreground service starts from the plugin while the app is in
  the foreground (user just asked), per Android 12+ FGS rules; type
  `specialUse` with the manifest subtype justification.
