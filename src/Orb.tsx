import { useEffect, useRef } from 'react';
import { OrbState } from './types';

/**
 * Orb: a sphere made of ~750 white dots on black (fibonacci sphere),
 * rotating in 3D on canvas. No solid fill — depth drives dot size/alpha.
 * idle = slow breathing rotation, listening = ripples with mic level,
 * thinking = faster swirl, speaking = dots bounce outward with amplitude.
 * `level` (0..1) is live mic volume when listening; speaking uses a
 * simulated speech envelope.
 */

type Pt = { x: number; y: number; z: number; seed: number };

function fibonacciSphere(n: number): Pt[] {
  const pts: Pt[] = [];
  const golden = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < n; i++) {
    const y = 1 - (i / (n - 1)) * 2;
    const r = Math.sqrt(Math.max(0, 1 - y * y));
    const theta = golden * i;
    pts.push({
      x: Math.cos(theta) * r,
      y,
      z: Math.sin(theta) * r,
      seed: ((i * 2654435761) % 1000) / 1000,
    });
  }
  return pts;
}

const POINTS = fibonacciSphere(960);
const SMALL = fibonacciSphere(210);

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
    const points = size < 70 ? SMALL : POINTS;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = size * dpr;
    canvas.height = size * dpr;

    let raf = 0;
    let rotY = 0;
    let rotX = 0.35;
    let last = performance.now();
    const start = last;
    // Smoothed amplitude so state changes ease instead of snapping.
    let amp = 0;

    const draw = (now: number) => {
      raf = requestAnimationFrame(draw);
      if (document.hidden || now - last < 32) return;
      if (document.hidden) {
        last = now;
        return;
      }
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      const t = (now - start) / 1000;
      const s = stateRef.current;
      const lvl = Math.min(1, levelRef.current);

      // Per-state motion targets.
      let speedY = 0.25; // idle: gentle rotation
      let targetAmp = 0.02 + 0.015 * Math.sin(t * 1.6); // breathing
      if (s === 'listening') {
        speedY = 0.45;
        targetAmp = 0.05 + lvl * 0.22;
      } else if (s === 'thinking') {
        speedY = 1.6;
        targetAmp = 0.07 + 0.03 * Math.sin(t * 3.2);
      } else if (s === 'speaking') {
        speedY = 0.6;
        // Simulated speech envelope: syllable-ish bursts with pauses.
        const env =
          Math.max(0, Math.sin(t * 2.1)) *
          (0.45 + 0.55 * Math.abs(Math.sin(t * 7.3) * Math.sin(t * 3.7 + 1.3)));
        targetAmp = 0.04 + env * 0.2;
      }
      amp += (targetAmp - amp) * Math.min(1, dt * 10);
      rotY += speedY * dt;
      rotX = 0.35 + Math.sin(t * (s === 'thinking' ? 0.9 : 0.35)) * (s === 'thinking' ? 0.22 : 0.1);

      const w = canvas.width;
      const cx = w / 2;
      const cy = w / 2;
      const baseR = w * 0.383;
      ctx.clearRect(0, 0, w, w);

      // Soft halo behind the dots.
      const glowA = 0.075 + amp * 0.32;
      const glow = ctx.createRadialGradient(cx, cy, baseR * 0.2, cx, cy, w * 0.5);
      glow.addColorStop(0, `rgba(255, 255, 255, ${glowA * 0.55})`);
      glow.addColorStop(0.6, `rgba(255, 255, 255, ${glowA * 0.18})`);
      glow.addColorStop(1, 'rgba(255, 255, 255, 0)');
      ctx.fillStyle = glow;
      ctx.fillRect(0, 0, w, w);

      const cosY = Math.cos(rotY);
      const sinY = Math.sin(rotY);
      const cosX = Math.cos(rotX);
      const sinX = Math.sin(rotX);

      // Project all points, then draw back-to-front.
      const proj = new Array<{ sx: number; sy: number; z: number; seed: number }>(points.length);
      for (let i = 0; i < points.length; i++) {
        const p = points[i];
        // Radial displacement: listening ripples / speaking bounce travel
        // over the surface; idle/thinking just breathe.
        let disp = amp;
        if (s === 'listening') {
          disp = amp * (0.6 + 0.4 * Math.sin(t * 6 - p.y * 4 + p.seed * 2));
        } else if (s === 'speaking') {
          disp = amp * (0.55 + 0.45 * Math.sin(t * 9 + p.seed * 6.28 + p.y * 3));
        } else if (s === 'thinking') {
          disp = amp * (0.7 + 0.3 * Math.sin(t * 4 + p.seed * 6.28));
        }
        const rr = 1 + disp;
        const x = p.x * rr;
        const y = p.y * rr;
        const z = p.z * rr;
        // Rotate Y then X.
        const x1 = x * cosY + z * sinY;
        const z1 = -x * sinY + z * cosY;
        const y2 = y * cosX - z1 * sinX;
        const z2 = y * sinX + z1 * cosX;
        // Mild perspective.
        const persp = 1 / (1 + z2 * 0.18);
        proj[i] = { sx: cx + x1 * baseR * persp, sy: cy + y2 * baseR * persp, z: z2, seed: p.seed };
      }
      proj.sort((a, b) => b.z - a.z);

      const dotBase = w * (size < 70 ? 0.014 : 0.0062);
      for (const q of proj) {
        const depth = (1 - q.z) / 2; // 1 = front, 0 = back
        const twinkle = 0.85 + 0.15 * Math.sin(t * 2 + q.seed * 6.28);
        const alpha = (0.07 + depth ** 2) * twinkle;
        const radius = dotBase * (0.38 + depth * 1.15) * (1 + amp * 1.2);
        // White dots only: back dots dim gray, front dots pure white.
        const v = Math.round(70 + depth * 185);
        const rC = v;
        const gC = v;
        const bC = v;
        ctx.beginPath();
        ctx.arc(q.sx, q.sy, radius, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(255, 255, 255, ${alpha})`;
        ctx.fill();
        // Bright core on front dots for glow feel.
        if (depth > 0.78) {
          ctx.beginPath();
          ctx.arc(q.sx, q.sy, radius * 0.45, 0, Math.PI * 2);
          ctx.fillStyle = `rgba(255, 255, 255, ${(depth - 0.78) * 2.6 * twinkle})`;
          ctx.fill();
        }
      }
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
