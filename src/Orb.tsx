import { useEffect, useRef } from 'react';
import { OrbState } from './types';

/**
 * Gemini-style glowing orb. Canvas-drawn so it can react smoothly:
 * idle = slow breathing, listening = eager pulse, thinking = swirling,
 * speaking = rhythmic bounce. `level` (0..1) is live mic volume when listening.
 */
export default function Orb({
  state,
  level = 0,
  size = 92,
}: {
  state: OrbState;
  level?: number;
  size?: number;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const stateRef = useRef(state);
  const levelRef = useRef(level);
  stateRef.current = state;
  levelRef.current = level;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = size * dpr;
    canvas.height = size * dpr;
    let raf = 0;
    const start = performance.now();

    const draw = (now: number) => {
      const t = (now - start) / 1000;
      const s = stateRef.current;
      const lvl = levelRef.current;
      const w = canvas.width;
      const cx = w / 2;
      const cy = w / 2;

      // Energy drives radius + glow per state.
      let energy = 0.25 + 0.08 * Math.sin(t * 1.6); // idle breathing
      if (s === 'listening') energy = 0.55 + Math.min(0.45, lvl * 1.6) + 0.06 * Math.sin(t * 6);
      if (s === 'thinking') energy = 0.45 + 0.15 * Math.sin(t * 3.2);
      if (s === 'speaking') energy = 0.55 + 0.22 * Math.abs(Math.sin(t * 5.4)) + 0.08 * Math.sin(t * 11);

      const baseR = w * 0.30;
      const r = baseR * (0.92 + energy * 0.22);

      ctx.clearRect(0, 0, w, w);

      // Outer glow
      const glow = ctx.createRadialGradient(cx, cy, r * 0.4, cx, cy, w * 0.5);
      const glowAlpha = 0.28 + energy * 0.4;
      glow.addColorStop(0, `rgba(56, 130, 246, ${glowAlpha})`);
      glow.addColorStop(0.55, `rgba(37, 99, 235, ${glowAlpha * 0.45})`);
      glow.addColorStop(1, 'rgba(37, 99, 235, 0)');
      ctx.fillStyle = glow;
      ctx.fillRect(0, 0, w, w);

      // Swirling arcs while thinking / speaking
      if (s === 'thinking' || s === 'speaking') {
        const speed = s === 'thinking' ? 1.8 : 1.1;
        for (let i = 0; i < 3; i++) {
          const rr = r * (1.18 + i * 0.16);
          const a0 = t * speed * (i % 2 === 0 ? 1 : -1) + (i * Math.PI * 2) / 3;
          ctx.beginPath();
          ctx.arc(cx, cy, rr, a0, a0 + Math.PI * 0.85);
          ctx.strokeStyle = `rgba(${i === 1 ? '125, 211, 252' : '96, 165, 250'}, ${0.55 - i * 0.13})`;
          ctx.lineWidth = Math.max(1.5, w * 0.012);
          ctx.lineCap = 'round';
          ctx.stroke();
        }
      }

      // Listening ripple rings
      if (s === 'listening') {
        for (let i = 0; i < 2; i++) {
          const phase = (t * 0.9 + i * 0.5) % 1;
          ctx.beginPath();
          ctx.arc(cx, cy, r * (1.05 + phase * 0.55), 0, Math.PI * 2);
          ctx.strokeStyle = `rgba(96, 165, 250, ${(1 - phase) * 0.5})`;
          ctx.lineWidth = Math.max(1.5, w * 0.01);
          ctx.stroke();
        }
      }

      // Core sphere with moving highlight (Gemini-ish gradient)
      const hx = cx + Math.cos(t * 0.7) * r * 0.35;
      const hy = cy + Math.sin(t * 0.9) * r * 0.3 - r * 0.25;
      const core = ctx.createRadialGradient(hx, hy, r * 0.1, cx, cy, r * 1.15);
      core.addColorStop(0, '#e0f2fe');
      core.addColorStop(0.35, '#7dd3fc');
      core.addColorStop(0.65, '#2563eb');
      core.addColorStop(1, '#172554');
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.fillStyle = core;
      ctx.fill();

      // Specular dot
      ctx.beginPath();
      ctx.arc(hx, hy, r * 0.16, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(255,255,255,0.85)';
      ctx.fill();

      raf = requestAnimationFrame(draw);
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [size]);

  return (
    <canvas
      ref={canvasRef}
      style={{ width: size, height: size }}
      aria-label={`Lydia is ${state}`}
      role="img"
    />
  );
}
