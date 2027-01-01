import { isNativeApp } from './localModel';

/**
 * Control mode: an always-listening voice session that runs over whatever
 * app is on screen, framed by a blended multi-color glow around the screen
 * edges. Entered from "Hey Lydia", the power-button assist gesture, or a
 * live call (CallActivity opens `/?call=…&control=1`). On Android the glow
 * is the native overlay (LydiaControlOverlay.kt) drawn above every app; in
 * the browser preview the CSS edge below stands in for it.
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
.voice-screen.voice-control { background: transparent !important; overflow: hidden; backdrop-filter: none !important; }
.voice-control .voice-control-sheet {
  background: rgba(12, 12, 14, .82); border: 1px solid rgba(255, 255, 255, .17);
  box-shadow: 0 10px 40px rgba(0, 0, 0, .65); backdrop-filter: blur(18px);
}
.voice-control .voice-control-sheet canvas { width: 92px !important; height: 92px !important; }
.voice-control [aria-live] { font-size: 15px !important; }
.voice-control .call-controls { margin: 8px auto 2px !important; width: min(96%, 300px) !important; }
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
