import { isNativeApp } from './localModel';

/**
 * Control mode: an always-listening voice session that runs inside the app,
 * framed by a blended blue/purple glow around the screen edges. Entered
 * from "Hey Lydia", the power-button assist gesture, or a live call
 * (CallActivity opens `/?call=…&control=1`). On Android the glow is the
 * native overlay (LydiaControlOverlay.kt) drawn above the app; in the
 * browser preview the CSS edge below stands in for it.
 *
 * Layout follows Gemini Live's in-app look (top label, big transcript, glass
 * control bar at the bottom) while keeping Lydia's own dark theme.
 */
export function isControlModeLaunch(): boolean {
  if (typeof location === 'undefined') return false;
  return new URLSearchParams(location.search).get('control') === '1';
}

const CONTROL_CSS = `
@property --control-angle { syntax: '<angle>'; initial-value: 0deg; inherits: false; }
.control-edge { position: fixed; inset: 0; z-index: 60; pointer-events: none; }
.control-edge-glow, .control-edge-halo, .control-edge-core, .control-edge-gloss {
  position: absolute; inset: 0; border-radius: 34px;
  background: conic-gradient(from var(--control-angle), #3d7bff, #47c4ff, #5b6cff, #8e5bff, #c56bff, #3d7bff);
  -webkit-mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);
  -webkit-mask-composite: xor; mask-composite: exclude;
  animation: control-angle 9s linear infinite;
}
.control-edge-glow { padding: 46px; filter: blur(26px); opacity: .55; }
.control-edge-halo { padding: 20px; filter: blur(10px); opacity: .7; }
.control-edge-core { padding: 4px; }
.control-edge-gloss {
  padding: 2px;
  background: linear-gradient(160deg, rgba(255,255,255,.95), rgba(180,210,255,.35) 30%, rgba(255,255,255,0) 60%, rgba(200,170,255,.55));
  animation: none;
}
@keyframes control-angle { to { --control-angle: 360deg; } }

/* Control mode is a normal in-app screen now (the app stays in front). */
.voice-screen.voice-control {
  background: var(--piano) !important;
  overflow: hidden;
  backdrop-filter: none !important;
}
.voice-live-head {
  display: flex; align-items: center; gap: 10px;
  padding: max(1rem, env(safe-area-inset-top)) 18px 10px;
}
.voice-live-dot {
  width: 8px; height: 8px; border-radius: 50%;
  background: #7db4ff; box-shadow: 0 0 12px #7db4ff; flex: none;
}
.voice-live-title { flex: 1; min-width: 0; font-size: 15px; font-weight: 600; letter-spacing: -.02em; }
.voice-live-x {
  width: 38px; height: 38px; display: grid; place-items: center; border-radius: 50%;
  color: #e5e5e5; background: rgba(255,255,255,.06); border: 1px solid rgba(255,255,255,.14);
}
.voice-live-x:active { background: rgba(255,255,255,.14); }
.voice-live-scroll { flex: 1; min-height: 0; overflow-y: auto; padding: 4px 20px 12px; }
.voice-live-reply { font-size: 22px; line-height: 1.35; letter-spacing: -.02em; color: #f4f4f4; }
.voice-live-user { font-size: 15px; line-height: 1.45; color: #a3a3a3; }
.voice-live-hint { font-size: 15px; line-height: 1.45; color: #8a8a8a; }
.voice-live-error {
  font-size: 13px; line-height: 1.5; color: #f1d7d7;
  background: rgba(255,255,255,.06); border: 1px solid rgba(255,255,255,.14);
  border-radius: 16px; padding: 10px 12px;
}
.voice-live-bottom {
  display: flex; flex-direction: column; align-items: center; gap: 4px;
  padding: 4px 16px max(1rem, env(safe-area-inset-bottom));
}
.voice-live-status { font-size: 13px; color: #c9c9c9; text-align: center; }
.voice-live-bar { display: flex; flex-direction: column; align-items: center; width: 100%; }
.voice-control .voice-live-bar canvas { width: 64px !important; height: 64px !important; mask-image: none; }
.voice-control .call-controls { margin: 4px auto 2px !important; width: min(96%, 300px) !important; }
.voice-control .voice-live-bar time { font-size: 12px; }
`;

export function ControlEdgeGlow() {
  return (
    <>
      <style>{CONTROL_CSS}</style>
      {isNativeApp() ? null : (
        <div className="control-edge" aria-hidden="true">
          <div className="control-edge-glow" />
          <div className="control-edge-halo" />
          <div className="control-edge-core" />
          <div className="control-edge-gloss" />
        </div>
      )}
    </>
  );
}

/** Phrases that mean "stop what you're doing" without waking her again. */
export const CANCEL_PHRASE =
  /^(never\s?mind|forget it|cancel|stop( it)?|that'?s all|shut up|no,? stop)[.!]?$/i;

/** True when a transcript is only a spoken cancel command. */
export function isCancelPhrase(text: string): boolean {
  return CANCEL_PHRASE.test(text.trim().replace(/[,.!?]+$/g, ''));
}
