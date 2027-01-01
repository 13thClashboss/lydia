/**
 * Smart task routing: fast, on-device heuristics (no API call, no cost) that
 * guess what kind of task a message is, so the app can pick the right brain:
 *  - chat       -> on-device model first (fast, private, unlimited)
 *  - device     -> cloud first (the deterministic parser already missed this
 *                  phrasing, so it needs a model that tool-calls reliably;
 *                  on-device is still the fallback and gets the same tools)
 *  - browser    -> cloud first (multi-step: search, read snapshot, click…)
 *  - screen     -> cloud first (multi-step: snapshot, pick element, act…)
 *  - search     -> cloud first (needs current information from the web)
 *  - coding     -> cloud chat chain first (small local models write weak code)
 *  - reasoning  -> cloud chat chain first (hard/long asks need a bigger brain)
 *  - image      -> image generation lane (Gemini), not a text model
 *  - voice      -> spoken reply through the voice-out chain
 * Order matters: image > screen > browser > search > coding > device > reasoning >
 * voice > chat, so "draw me a picture" said out loud routes to image AND
 * still gets a spoken reply, and "look up this error online" browses instead
 * of being treated as a coding question.
 */

export type Intent =
  | 'chat'
  | 'coding'
  | 'reasoning'
  | 'image'
  | 'voice'
  | 'device'
  | 'browser'
  | 'screen'
  | 'search';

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

/** Acting on / reading what's already on the phone screen. */
const SCREEN_PATTERNS: RegExp[] = [
  /\b(what'?s|what is|read|describe|look at|check)\b[^.!?\n]{0,30}\b(on\s+)?(my\s+|the\s+)?screen\b/i,
  /\b(tap|click|press|scroll|swipe|type)\b[^.!?\n]{0,50}\b(on\s+the\s+screen|in\s+(the\s+)?app|button|field|box)\b/i,
  /^(tap|click|press)\s+(the\s+|on\s+)?[\w' -]{1,40}$/i,
  /\b(read|check|show|any|what are)\b[^.!?\n]{0,30}\bnotifications?\b/i,
  /\bwhat'?s playing\b/i,
  /\b(go|press)\s+(back|home)\b/i,
  /\bopen\s+(the\s+)?(notification|quick settings)/i,
];

/** Explicit web work: search / navigate / look something up online. */
const BROWSER_PATTERNS: RegExp[] = [
  /\b(search|google|look\s*up|browse|check)\b[^.!?\n]{0,60}\b(online|on\s+the\s+(web|internet)|in\s+(your|the)\s+browser)\b/i,
  /^(search|google|look\s*up|browse)\s+(for\s+)?\S/i,
  /\b(open|go\s+to|visit|navigate\s+to)\s+(https?:\/\/|www\.)\S+/i,
  /\b(open|go\s+to|visit)\s+[\w-]+\.(com|net|org|io|dev|app|co|tv|me|info)\b/i,
  /\b(in|using|with)\s+(your|the)\s+(built[- ]in\s+)?browser\b/i,
  /\b(find|check|compare)\b[^.!?\n]{0,50}\b(prices?|deals?|reviews?|news|weather|score|release date)\b[^.!?\n]{0,30}\b(online|today|right now|currently|latest)\b/i,
  /\b(latest|current|today'?s)\b[^.!?\n]{0,40}\b(news|price|weather|score|version|release)\b/i,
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

/** Phone actions the instant parser didn't already claim. */
const DEVICE_PATTERNS: RegExp[] = [
  /\b(open|launch|start|play|pause|resume|stop|skip|restart|replay)\b[^.!?\n]{0,40}\b(app|music|song|songs|track|playlist|album|video|podcast)\b/i,
  /\b(flashlight|torch|volume|brightness|alarm|timer|remind me|wake me)\b/i,
  /\b(call|text|message|dial)\s+\w/i,
  /\bwhat\s+apps?\s+(do\s+i\s+have|are\s+installed|is\s+installed)\b/i,
  /\blist\s+(my\s+|the\s+)?(installed\s+)?apps?\b/i,
  /\b(open|launch)\s+(a\s+|an\s+|any\s+)?random\b/i,
  /\bturn\s+(on|off|up|down)\b/i,
  /^(open|launch|start|close)\s+\S+/i,
  /^play\s+[A-Z]\w*/,
  /\b(get|put)\b[^.!?\n]{0,40}\b(going|playing|started|on)\b/i,
  /\bset\s+(a\s+|an\s+|the\s+)?(timer|alarm|volume|brightness)\b/i,
];

const REASONING_PATTERNS: RegExp[] = [
  /\b(step\s*by\s*step|think\s+(hard|deeply|carefully)|in\s+detail|detailed\s+(plan|analysis|explanation)|pros\s+and\s+cons|compare\s+and\s+contrast|analyze|analyse|analysis\s+of|prove\s+that|proof\s+of|calculate|calculation|solve\s+(this|the)\s+(math|equation|problem)|essay|research\s+(this|the|on)|deep\s+dive|trade-?offs?)\b/i,
  /\b(plan|strategy|roadmap)\b[^.!?\n]{0,40}\b(for|to)\b[^.!?\n]{0,60}\b(month|week|year|business|project|trip|move|build)\b/i,
];

/** Verbs that mean "do something inside an app", not just open it. */
const IN_APP_VERB =
  '(?:navigate|tap|click|press|search|find|look\\s*up|look\\s+for|look\\s+at|lookup|browse|shop|check|type|enter|scroll|swipe|select|choose|go\\s+to|head\\s+to|switch\\s+to)';

/**
 * A multi-step task inside another app: "open facebook navigate
 * marketplace tab search cars", "open facebook and search cars in
 * marketplace", "search cars in the facebook app", "control my phone
 * and …". These must go straight to the accessibility phone loop —
 * the instant parser can only open the app and then stop, and a chat
 * model asked cold tends to emit that same single openApp and quit.
 * Single actions stay out: "open facebook" (instant parser),
 * "open spotify and play" (instant open-and-play; play is not an
 * in-app verb here), explicit browser/web searches (browser lane),
 * and how-to questions (chat).
 */
export function isCompoundPhoneTask(raw: string): boolean {
  let t = raw.trim().replace(/\s+/g, ' ');
  if (!t) return false;
  // Polite / framing prefixes: the request underneath is what counts.
  t = t
    .replace(/^(?:hey\s+lydia|lydia|please)[, ]+/i, '')
    .replace(/^(?:can|could|would|will)\s+you\s+(?:please\s+)?/i, '')
    .replace(/^i(?:'d| would)?\s+(?:want|need|like)\s+you\s+to\s+/i, '')
    .replace(/^on\s+my\s+phone[, ]+/i, '')
    .replace(/^please\s+/i, '');
  // Questions about doing it, and negations, are not requests to do it.
  if (
    /^(?:how|why|what|when|where|who|is|are|do|does|did|should|don'?t|do\s+not|never)\b/i.test(t) ||
    /\bhow\s+(?:do|to|can)\b/i.test(t)
  )
    return false;
  // Explicit browser / web work stays in the browser lane.
  if (
    /\b(?:in|using|with|on)\s+(?:your|the|my)\s+(?:built[- ]in\s+)?browser\b/i.test(t) ||
    /\bbrowser\s+app\b/i.test(t) ||
    /\bsearch\b[^.!?]*\b(?:online|on\s+the\s+(?:web|internet))\b/i.test(t)
  )
    return false;

  // Acting inside a named app / its marketplace screen: "search cars on
  // facebook marketplace", "look up cars on marketplace", "check
  // messages in whatsapp". A bare open ("open facebook") or open-and-play
  // ("open spotify and play") has no in-app verb and stays on the instant
  // parser. Web/browser asks and questions were already excluded above.
  if (
    /\b(?:facebook|messenger|marketplace|instagram|whatsapp|tiktok|snapchat|amazon|youtube|gmail|outlook|reddit|linkedin|play\s+store|settings)\b/i.test(
      t,
    ) &&
    new RegExp(`\\b${IN_APP_VERB}\\b`, 'i').test(t)
  )
    return true;

  // "Control my phone and <task>" / "use my phone to <task>": explicit
  // phone control plus a substantive task after it. The lookahead
  // keeps "use my phone number …" out; a bare "control my phone?"
  // has no task and stays chat.
  const control = t.match(
    /\b(?:take\s+control\s+of|control|operate|drive|use)\s+(?:my|the)\s+phone(?=$|[\s,.:;!?]|\s+(?:and|then|to)\b)/i,
  );
  if (control && control.index !== undefined) {
    const rest = `${t.slice(0, control.index)} ${t.slice(control.index + control[0].length)}`
      .replace(/^\s*(?:and\s+then|and|then|to|,|:)\s*/i, '')
      .trim();
    if (
      new RegExp(
        `\\b(?:open|launch|start|check|call|text|message|send|post|play|pause|turn|set|show|read|${IN_APP_VERB})\\b`,
        'i',
      ).test(rest)
    )
      return true;
  }

  // "<in-app verb> … in/on/inside the <something> app":
  // "search cars in the facebook app", "type hi in the messages app".
  if (
    new RegExp(
      `\\b${IN_APP_VERB}\\b[^.!?]*\\b(?:in|on|inside)\\s+(?:the\\s+)?[\\w&.' -]{1,30}?\\bapp\\b`,
      'i',
    ).test(t) ||
    new RegExp(
      `^(?:in|on|inside)\\s+(?:the\\s+)?[\\w&.' -]{1,30}?\\bapp\\b[, ]+${IN_APP_VERB}\\b`,
      'i',
    ).test(t)
  )
    return true;

  // "Open/launch/start/go to <app> [and|then|,] <in-app verb> …", and
  // the juxtaposed form with no connector ("open facebook navigate
  // marketplace tab search cars"). The lazy app segment stops at the
  // first in-app verb, so multi-word app names still parse.
  const open = t.match(
    new RegExp(
      `^(?:open|launch|start|go\\s+to|head\\s+to|switch\\s+to)\\s+(?:up\\s+)?(.+?)\\s*(?:,?\\s*(?:and\\s+then|then|and)\\s+|,\\s*|\\s+)${IN_APP_VERB}\\b`,
      'i',
    ),
  );
  if (!open) return false;
  const app = open[1].trim().replace(/,$/, '');
  const words = app.split(/\s+/).filter(Boolean);
  if (words.length === 0 || words.length > 5) return false;
  // Not an app: a chat/file/link to open, a physical thing, a domain
  // (browser lane), or a question fragment.
  if (/^(?:a|an)\b/i.test(app)) return false;
  if (
    /^(?:the\s+)?(?:browser|file|document|image|picture|link|website|webpage|page|chat|conversation|door|window|fridge|book|box|bag)\b/i.test(
      app,
    )
  )
    return false;
  if (/\b[\w-]+\.(?:com|net|org|io|dev|app|co|tv|me|info)\b/i.test(app)) return false;
  if (/\b(?:how|why|what|when|where|please)\b/i.test(app)) return false;
  return true;
}

export function classifyIntent(text: string, viaVoice = false): RouteDecision {
  const t = text.trim();
  if (isCompoundPhoneTask(t))
    return { intent: 'screen', reason: 'multi-step task in an app' };
  if (IMAGE_PATTERNS.some((re) => re.test(t)))
    return { intent: 'image', reason: 'asks for a picture' };
  if (SCREEN_PATTERNS.some((re) => re.test(t)))
    return { intent: 'screen', reason: 'acts on the phone screen' };
  if (BROWSER_PATTERNS.some((re) => re.test(t)))
    return { intent: 'browser', reason: 'needs the web browser' };
  if (/\b(search (the )?(web|internet)|look up|latest news|current weather|find sources|browse (the )?web)\b/i.test(t))
    return { intent: 'search', reason: 'needs current information' };
  if (CODING_PATTERNS.some((re) => re.test(t)))
    return { intent: 'coding', reason: 'looks like coding' };
  if (DEVICE_PATTERNS.some((re) => re.test(t)))
    return { intent: 'device', reason: 'phone action' };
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

/**
 * True when this intent should skip the small on-device model for a cloud
 * brain. Device/browser/screen asks that reach a model at all are the ones
 * the instant parser missed, and they need reliable multi-step tool
 * markers — the cloud chain goes first, on-device (with the exact same
 * tool prompt) is the fallback, never a dead end.
 */
export const prefersCloud = (intent: Intent): boolean =>
  intent === 'coding' ||
  intent === 'reasoning' ||
  intent === 'device' ||
  intent === 'browser' ||
  intent === 'screen' ||
  intent === 'search';

/** Intents whose replies are expected to carry tool markers. */
export const needsTools = (intent: Intent): boolean =>
  intent === 'device' || intent === 'browser' || intent === 'screen' || intent === 'search';

/**
 * A reply that refuses / claims inability instead of acting. Used to retry
 * once with a correction instead of showing a can't-do dead end. Kept
 * narrow: it must claim inability about acting/access, not merely contain
 * "can't" ("can't wait to…", "I can't believe…").
 */
const REFUSAL_PATTERNS: RegExp[] = [
  /\b(i|i'?m)\s+(can'?t|cannot|can not|am unable to|am not able to)\s+(directly\s+)?(open|control|access|browse|search|play|pause|tap|click|type|scroll|call|text|message|use|interact|perform|do that|help with that)\b/i,
  /\b(as an ai|as a language model)\b[^.!?\n]{0,80}\b(can'?t|cannot|unable|don'?t have|no access)\b/i,
  /\bi\s+(don'?t|do not)\s+have\s+(the\s+)?(ability|access|capability|permission)\b/i,
  /\bi'?m\s+(just\s+)?(a\s+)?(text|chat|language)\s+(model|assistant)\b/i,
  /\bno\s+(direct\s+)?access\s+to\s+(your|the)\s+(phone|device|apps?|browser|screen|internet)\b/i,
  /\bunable\s+to\s+(open|control|access|browse|search|play|interact)\b/i,
];

export function looksLikeRefusal(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  // A tool marker means it acted, whatever the prose around it says.
  if (/\[\[TOOL:/i.test(t)) return false;
  return REFUSAL_PATTERNS.some((re) => re.test(t));
}

/** Corrective turn appended for the one automatic refusal retry. */
export const REFUSAL_RECOVERY_PROMPT =
  'That reply claimed you cannot do it — but you CAN: this app gives you real phone, screen and browser tools (the [[TOOL:…]] markers in your instructions), and they work on both the on-device and cloud models. Do not apologize or explain limitations. Figure the request out yourself: if you need information first (installed apps, screen contents, notifications, a web page), call that tool first, then continue from its result. Emit the matching tool marker now, with at most one short sentence before it. Only ask the user to confirm for call/text, passwords, or payment — everything else, just do it.';
