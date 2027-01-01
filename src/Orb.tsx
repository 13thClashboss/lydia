import { useEffect, useRef } from 'react';
import { OrbState } from './types';

/**
 * Orb: a sphere made of white dots on black (fibonacci sphere),
 * rotating in 3D on canvas. No solid fill — depth drives dot size/alpha.
 * idle = slow breathing rotation, listening = ripples with mic level,
 * thinking = faster swirl, speaking = dots bounce outward with amplitude.
 * `level` (0..1) is live mic volume when listening; speaking uses a
 * simulated speech envelope.
 *
 * Performance: the loop pauses when the canvas is off-screen or the app is
 * hidden, dots are drawn in alpha buckets (a few fills per frame instead of
 * one per dot), and `still` draws a single frame with no animation loop so
 * message-list avatars cost no CPU.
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

const POINTS = fibonacciSphere(720);
const SMALL = fibonacciSphere(140);
const FRAME_MS = 33;
const ALPHA_BUCKETS = 12;

export default function Orb({
  state,
  level = 0,
  size = 92,
  still = false,
}: {
  state: OrbState;
  level?: number;
  size?: number;
  /** Draw one static frame and stop (cheap avatar for chat messages). */
  still?: boolean;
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
    const dpr = Math.min(window.devicePixelRatio || 1, 1.75);
    canvas.width = size * dpr;
    canvas.height = size * dpr;

    const w = canvas.width;
    const cx = w / 2;
    const cy = w / 2;
    const baseR = w * 0.383;
    const dotBase = w * (size < 70 ? 0.014 : 0.0062);
    const proj = points.map(() => ({ sx: 0, sy: 0, z: 0, seed: 0 }));
    const order = points.map((_, i) => i);
    const bucketIdx: number[][] = Array.from({ length: ALPHA_BUCKETS }, () => []);
    let haloGrad: CanvasGradient | null = null;
    let haloKey = -1;

    const drawFrame = (t: number, rotY: number, rotX: number, amp: number, s: OrbState) => {
      ctx.clearRect(0, 0, w, w);

      // Soft halo behind the dots (gradient cached per quantized alpha).
      const glowA = Math.round((0.075 + amp * 0.32) * 100) / 100;
      if (!haloGrad || glowA !== haloKey) {
        haloKey = glowA;
        const glow = ctx.createRadialGradient(cx, cy, baseR * 0.2, cx, cy, w * 0.5);
        glow.addColorStop(0, `rgba(255, 255, 255, ${glowA * 0.55})`);
        glow.addColorStop(0.6, `rgba(255, 255, 255, ${glowA * 0.18})`);
        glow.addColorStop(1, 'rgba(255, 255, 255, 0)');
        haloGrad = glow;
      }
      ctx.fillStyle = haloGrad;
      ctx.fillRect(0, 0, w, w);

      const cosY = Math.cos(rotY);
      const sinY = Math.sin(rotY);
      const cosX = Math.cos(rotX);
      const sinX = Math.sin(rotX);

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
        const q = proj[i];
        q.sx = cx + x1 * baseR * persp;
        q.sy = cy + y2 * baseR * persp;
        q.z = z2;
        q.seed = p.seed;
      }
      order.sort((a, b) => proj[b].z - proj[a].z);

      // Group dots into alpha buckets: one fill call per bucket instead of
      // 720 fillStyle changes per frame.
      for (let b = 0; b < ALPHA_BUCKETS; b++) bucketIdx[b].length = 0;
      for (let i = 0; i < order.length; i++) {
        const q = proj[order[i]];
        const depth = (1 - q.z) / 2; // 1 = front, 0 = back
        const twinkle = 0.85 + 0.15 * Math.sin(t * 2 + q.seed * 6.28);
        const core = depth > 0.78 ? (depth - 0.78) * 2.6 * twinkle : 0;
        const alpha = Math.min(1, Math.max(0, (0.07 + depth ** 2) * twinkle + core));
        const radius = dotBase * (0.38 + depth * 1.15) * (1 + amp * 1.2);
        const bucket = Math.min(ALPHA_BUCKETS - 1, Math.floor(alpha * ALPHA_BUCKETS));
        bucketIdx[bucket].push(q.sx, q.sy, radius);
      }
      for (let b = 0; b < ALPHA_BUCKETS; b++) {
        const list = bucketIdx[b];
        if (!list.length) continue;
        ctx.beginPath();
        for (let i = 0; i < list.length; i += 3) {
          const sx = list[i];
          const sy = list[i + 1];
          const r = list[i + 2];
          ctx.moveTo(sx + r, sy);
          ctx.arc(sx, sy, r, 0, Math.PI * 2);
        }
        ctx.fillStyle = `rgba(255, 255, 255, ${(b + 0.5) / ALPHA_BUCKETS})`;
        ctx.fill();
      }
    };

    let rotY = 0.4;
    const rotXBase = 0.35;

    // A still orb draws one frame and never starts the animation loop.
    if (still) {
      drawFrame(0, rotY, rotXBase, 0.02, stateRef.current);
      return;
    }

    let raf = 0;
    let last = performance.now();
    const start = last;
    let amp = 0;
    let visible = true;
    let stopped = false;

    const draw = (now: number) => {
      if (stopped) return;
      raf = requestAnimationFrame(draw);
      if (!visible || document.hidden) {
        last = now;
        return;
      }
      if (now - last < FRAME_MS) return;
      const dt = Math.min(0.05, (now - last) / 1000 || FRAME_MS / 1000);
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
      const rotX = rotXBase + Math.sin(t * (s === 'thinking' ? 0.9 : 0.35)) * (s === 'thinking' ? 0.22 : 0.1);
      drawFrame(t, rotY, rotX, amp, s);
    };

    // Pause the loop while off-screen (long chats with many orbs).
    let io: IntersectionObserver | null = null;
    if (typeof IntersectionObserver !== 'undefined') {
      io = new IntersectionObserver(
        (entries) => {
          visible = entries.some((e) => e.isIntersecting);
          if (visible) last = performance.now();
        },
        { threshold: 0.01 },
      );
      io.observe(canvas);
    }
    const onVisibility = () => {
      if (!document.hidden) last = performance.now();
    };
    document.addEventListener('visibilitychange', onVisibility);

    drawFrame(0, rotY, rotXBase, 0.02, stateRef.current);
    raf = requestAnimationFrame(draw);
    return () => {
      stopped = true;
      cancelAnimationFrame(raf);
      io?.disconnect();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [size, still]);

  return (
    <canvas
      ref={canvasRef}
      style={{ width: size, height: size }}
      aria-label={`Lydia is ${state}`}
      role="img"
    />
  );
}
