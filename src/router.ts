/**
 * Smart task routing: fast, on-device heuristics (no API call, no cost) that
 * guess what kind of task a message is, so the app can pick the right brain:
 *  - chat       -> on-device model first (fast, private, unlimited)
 *  - coding     -> cloud chat chain first (small local models write weak code)
 *  - reasoning  -> cloud chat chain first (hard/long asks need a bigger brain)
 *  - image      -> image generation lane (Gemini), not a text model
 *  - voice      -> spoken reply through the voice-out chain
 * Order matters: image > coding > reasoning > voice > chat, so "draw me a
 * picture" said out loud routes to image AND still gets a spoken reply.
 */

export type Intent = 'chat' | 'coding' | 'reasoning' | 'image' | 'voice' | 'search';

export interface RouteDecision {
  intent: Intent;
  /** Short human reason, e.g. "mentions writing code". */
  reason: string;
}

const IMAGE_PATTERNS: RegExp[] = [
  // "draw/generate/create/make/render/design … image/picture/photo/…"
  /\b(draw|paint|sketch|generate|create|make|render|design|illustrate)\b[^.!?\n]{0,60}\b(image|picture|photo|illustration|artwork|drawing|painting|wallpaper|logo|icon|poster|portrait)\b/i,
  // "picture/image/photo of …", "draw me …"
  /\b(picture|image|photo|drawing|illustration)\s+of\b/i,
  /\bdraw\s+(me|us)\b/i,
  /\bshow\s+me\s+(a|an|the)\s+(picture|image|photo|drawing)\b/i,
  /\bturn\s+this\s+into\s+(a|an)\s+(image|picture|drawing|cartoon|anime)\b/i,
];

const CODING_PATTERNS: RegExp[] = [
  /```/, // pasted code fence
  /\b(write|fix|debug|refactor|optimize|optimise|review|explain|generate|create|build)\b[^.!?\n]{0,60}\b(code|function|script|program|app|website|webpage|bug|error|regex|query|component|class|algorithm)\b/i,
  /\b(code|script|function|debug|debugging|stack\s*trace|syntax\s*error|compile|compiler|runtime\s*error|exception|segfault|refactor|regex)\b/i,
  // language/framework named with an action, or a source file mentioned
  /\b(javascript|typescript|python|java|kotlin|swift|rust|golang|c\+\+|c#|php|ruby|html|css|sql|react|node\.?js|lua|bash|powershell)\b[^.!?\n]{0,40}\b(code|function|script|error|bug|program|app|how|write|fix)\b/i,
  /\b[\w-]+\.(js|ts|tsx|jsx|py|java|kt|swift|rs|go|cpp|c|h|cs|php|rb|html|css|sql|lua|sh|json|ya?ml)\b/i,
  /\b(why|what)\b[^.!?\n]{0,40}\b(error|exception|crash|bug)\b/i,
];

const REASONING_PATTERNS: RegExp[] = [
  /\b(step\s*by\s*step|think\s+(hard|deeply|carefully)|in\s+detail|detailed\s+(plan|analysis|explanation)|pros\s+and\s+cons|compare\s+and\s+contrast|analyze|analyse|analysis\s+of|prove\s+that|proof\s+of|calculate|calculation|solve\s+(this|the)\s+(math|equation|problem)|essay|research\s+(this|the|on)|deep\s+dive|trade-?offs?)\b/i,
  /\b(plan|strategy|roadmap)\b[^.!?\n]{0,40}\b(for|to)\b[^.!?\n]{0,60}\b(month|week|year|business|project|trip|move|build)\b/i,
];

export function classifyIntent(text: string, viaVoice = false): RouteDecision {
  const t = text.trim();
  if (IMAGE_PATTERNS.some((re) => re.test(t)))
    return { intent: 'image', reason: 'asks for a picture' };
  if (/\b(search (the )?(web|internet)|look up|latest news|current weather|find sources|browse (the )?web)\b/i.test(t))
    return { intent: 'search', reason: 'needs current information' };
  if (CODING_PATTERNS.some((re) => re.test(t)))
    return { intent: 'coding', reason: 'looks like coding' };
  const words = t.split(/\s+/).filter(Boolean).length;
  const questions = (t.match(/\?/g) ?? []).length;
  if (
    REASONING_PATTERNS.some((re) => re.test(t)) ||
    words > 140 ||
    (words > 70 && questions >= 2) ||
    questions >= 3
  )
    return { intent: 'reasoning', reason: 'long or complex ask' };
  if (viaVoice) return { intent: 'voice', reason: 'sent by voice' };
  return { intent: 'chat', reason: 'everyday chat' };
}

/** True when this intent should skip the small on-device model for a cloud brain. */
export const prefersCloud = (intent: Intent): boolean =>
  intent === 'coding' || intent === 'reasoning' || intent === 'search';
