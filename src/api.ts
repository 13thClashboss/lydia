import { GEMINI_BASE, Lane, Message, Provider, Settings } from './types';
import { chatLocal, isNativeApp, tierLabel } from './localModel';

export interface ChatTurn {
  role: 'user' | 'assistant';
  content: string;
}

/** Pull the provider's own error message out of a JSON error body, if there is one. */
function providerMessage(body: string): string {
  try {
    const json = JSON.parse(body);
    const msg =
      json?.error?.message ?? // Google + OpenAI style
      (typeof json?.error === 'string' ? json.error : undefined) ??
      json?.message;
    if (typeof msg === 'string' && msg.trim()) return msg.trim().slice(0, 300);
  } catch {
    /* not JSON — fall through */
  }
  return '';
}

function friendlyError(status: number, body: string, providerName = 'The provider'): string {
  const real = providerMessage(body);
  const detail = real ? ` ${providerName} said: “${real}”` : '';
  if (status === 400)
    return `The request was rejected (400) — often a wrong model name. Check the model in Settings → Models & Voice.${detail}`;
  if (status === 401 || status === 403)
    return `${providerName} rejected this API key (${status}). Re-copy the whole key from where you created it — check nothing is missing from the start or end — and make sure the key has no restrictions blocking this app.${detail}`;
  if (status === 404)
    return `Model not found (404). The key may be fine, but that model name doesn't exist for this provider — check it in Settings, it has to match exactly.${detail}`;
  if (status === 429)
    return `Rate limit hit (429) — the free tier needs a breather, or today's free quota is used up. Wait a bit, or add a backup provider in Settings.${detail}`;
  if (status >= 500)
    return `${providerName} had a server problem (${status}). Try again in a moment.${detail}`;
  return `Request failed (${status}).${detail || ' ' + body.slice(0, 160)}`;
}

/**
 * fetch() that turns network-level failures (no HTTP response at all) into a
 * plain-English explanation instead of a bare "Failed to fetch".
 */
async function apiFetch(url: string, init: RequestInit, providerName: string): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch (e: any) {
    if (e?.name === 'AbortError') throw e;
    const localFile = typeof location !== 'undefined' && location.protocol === 'file:';
    throw new Error(
      `Couldn't reach ${providerName} at all — no answer came back. ` +
        (localFile
          ? 'This copy of the app was opened as a local file, which some providers and browsers block. Opening the hosted/installed version of the app usually fixes this. '
          : '') +
        'Other possible causes: no internet connection, a VPN/firewall/ad-blocker interfering, or (for a local provider) the address being wrong or that program not running.',
    );
  }
}

const cleanKey = (p: Provider) => (p.apiKey ?? '').trim();
const cleanBase = (p: Provider) => (p.baseUrl ?? '').trim().replace(/\/+$/, '');

/** True when at least one chat lane points at a provider that could answer. */
export function hasUsableChatProvider(settings: Settings): boolean {
  if (settings.localFirst && isNativeApp()) return true;
  return settings.roles.chat.some((lane) => {
    const p = settings.providers.find((x) => x.id === lane.providerId);
    if (!p) return false;
    // Gemini always needs a key; OpenAI-style may be a local no-key setup.
    return p.type === 'gemini' ? !!cleanKey(p) : !!cleanBase(p);
  });
}

async function readSse(
  res: Response,
  extract: (json: any) => string,
  onChunk: (text: string) => void,
): Promise<string> {
  if (!res.body) throw new Error('No response stream from provider.');
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let full = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) continue;
      const data = trimmed.slice(5).trim();
      if (!data || data === '[DONE]') continue;
      try {
        const piece = extract(JSON.parse(data));
        if (piece) {
          full += piece;
          onChunk(piece);
        }
      } catch {
        /* partial JSON across chunks is handled by buffering lines; ignore junk */
      }
    }
  }
  return full;
}

async function geminiChat(
  provider: Provider,
  model: string,
  system: string,
  turns: ChatTurn[],
  onChunk: (t: string) => void,
  signal: AbortSignal,
): Promise<string> {
  const res = await apiFetch(
    `${GEMINI_BASE}/models/${encodeURIComponent(model.trim())}:streamGenerateContent?alt=sse`,
    {
      method: 'POST',
      signal,
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': cleanKey(provider) },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: turns.map((t) => ({
          role: t.role === 'assistant' ? 'model' : 'user',
          parts: [{ text: t.content }],
        })),
      }),
    },
    provider.name,
  );
  if (!res.ok) throw new Error(friendlyError(res.status, await res.text().catch(() => ''), provider.name));
  return readSse(
    res,
    (json) =>
      (json?.candidates?.[0]?.content?.parts ?? [])
        .map((p: any) => p?.text ?? '')
        .join(''),
    onChunk,
  );
}

async function openAiChat(
  provider: Provider,
  model: string,
  system: string,
  turns: ChatTurn[],
  onChunk: (t: string) => void,
  signal: AbortSignal,
): Promise<string> {
  const base = cleanBase(provider);
  const res = await apiFetch(`${base}/chat/completions`, {
    method: 'POST',
    signal,
    headers: {
      'Content-Type': 'application/json',
      ...(cleanKey(provider) ? { Authorization: `Bearer ${cleanKey(provider)}` } : {}),
    },
    body: JSON.stringify({
      model,
      stream: true,
      messages: [
        { role: 'system', content: system },
        ...turns.map((t) => ({ role: t.role, content: t.content })),
      ],
    }),
  }, provider.name);
  if (!res.ok) throw new Error(friendlyError(res.status, await res.text().catch(() => ''), provider.name));
  return readSse(res, (json) => json?.choices?.[0]?.delta?.content ?? '', onChunk);
}

export interface ChatResult {
  text: string;
  laneLabel: string;
  /** True when the first lane failed and a backup answered. */
  usedFallback: boolean;
}

/**
 * Try each lane in the chat fallback chain until one answers.
 * A lane that fails before producing any text falls through to the next.
 */
export async function chatWithFallback(
  settings: Settings,
  system: string,
  turns: ChatTurn[],
  onChunk: (t: string) => void,
  onLaneSwitch: (label: string) => void,
  signal: AbortSignal,
): Promise<ChatResult> {
  const lanes = settings.roles.chat.filter((l) =>
    settings.providers.some((p) => p.id === l.providerId),
  );
  if (lanes.length === 0 && !(settings.localFirst && isNativeApp())) {
    throw new Error('No chat provider is set up yet. Open Settings → Providers and add one.');
  }
  let lastError: Error | null = null;
  // On-device brain first (Android app): free, private, works offline.
  // If it fails before producing text, cloud lanes below take over.
  if (settings.localFirst && isNativeApp()) {
    let gotText = false;
    try {
      const text = await chatLocal(settings.localTier, system, turns, (t) => {
        gotText = true;
        onChunk(t);
      }, signal);
      return { text, laneLabel: tierLabel(settings.localTier), usedFallback: false };
    } catch (e: any) {
      if (signal.aborted) throw e;
      lastError = e instanceof Error ? e : new Error(String(e));
      if (gotText || lanes.length === 0) throw lastError;
      const next = lanes[0];
      const nextProvider = settings.providers.find((p) => p.id === next.providerId);
      onLaneSwitch(`${nextProvider?.name ?? 'backup'} · ${next.model}`);
    }
  }
  for (let i = 0; i < lanes.length; i++) {
    const lane = lanes[i];
    const provider = settings.providers.find((p) => p.id === lane.providerId)!;
    const label = `${provider.name} · ${lane.model}`;
    if (!cleanKey(provider) && provider.type === 'gemini') {
      lastError = new Error('No Gemini API key saved yet. Open Settings → Providers and paste your key.');
      continue;
    }
    let gotText = false;
    try {
      const wrapped = (t: string) => {
        gotText = true;
        onChunk(t);
      };
      const text =
        provider.type === 'gemini'
          ? await geminiChat(provider, lane.model, system, turns, wrapped, signal)
          : await openAiChat(provider, lane.model, system, turns, wrapped, signal);
      if (!text.trim()) throw new Error('The model sent back an empty reply.');
      return { text, laneLabel: label, usedFallback: i > 0 || lastError !== null };
    } catch (e: any) {
      if (signal.aborted) throw e;
      lastError = e instanceof Error ? e : new Error(String(e));
      if (gotText) throw lastError; // partial answer already shown; don't restart on another lane
      if (i < lanes.length - 1) {
        const next = lanes[i + 1];
        const nextProvider = settings.providers.find((p) => p.id === next.providerId);
        onLaneSwitch(`${nextProvider?.name ?? 'backup'} · ${next.model}`);
      }
    }
  }
  throw lastError ?? new Error('Every provider in the fallback chain failed.');
}

/**
 * "Does this key work?" check used by the wizard and provider cards.
 * Deliberately sends a tiny real chat request instead of listing models:
 * newer AI Studio keys can be rejected by the model-list endpoint while
 * actually working fine for chat, which made good keys look broken.
 */
export async function testProvider(provider: Provider, model?: string): Promise<string> {
  const key = cleanKey(provider);
  if (provider.type === 'gemini') {
    if (!key) throw new Error('Paste your Gemini API key first.');
    const testModel = (model ?? '').trim() || 'gemini-3.8-flash';
    const res = await apiFetch(
      `${GEMINI_BASE}/models/${encodeURIComponent(testModel)}:generateContent`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
        body: JSON.stringify({
          contents: [{ parts: [{ text: 'Reply with the single word: ok' }] }],
          generationConfig: { maxOutputTokens: 16 },
        }),
      },
      provider.name,
    );
    if (!res.ok)
      throw new Error(friendlyError(res.status, await res.text().catch(() => ''), provider.name));
    return `Key works — Gemini answered using ${testModel}.`;
  }
  const base = cleanBase(provider);
  if (!base)
    throw new Error(
      'Enter the provider address (base URL) first, like https://openrouter.ai/api/v1',
    );
  const testModel = (model ?? '').trim();
  if (testModel) {
    const res = await apiFetch(
      `${base}/chat/completions`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(key ? { Authorization: `Bearer ${key}` } : {}),
        },
        body: JSON.stringify({
          model: testModel,
          max_tokens: 4,
          messages: [{ role: 'user', content: 'Reply with the single word: ok' }],
        }),
      },
      provider.name,
    );
    if (!res.ok)
      throw new Error(friendlyError(res.status, await res.text().catch(() => ''), provider.name));
    return `Connection works — ${provider.name} answered using ${testModel}.`;
  }
  const res = await apiFetch(
    `${base}/models`,
    { headers: key ? { Authorization: `Bearer ${key}` } : {} },
    provider.name,
  );
  if (!res.ok)
    throw new Error(friendlyError(res.status, await res.text().catch(() => ''), provider.name));
  return `Connection works — ${provider.name} answered.`;
}

/* ---------------- Voice out (TTS) ---------------- */

function pcmToWavBlob(pcm: Uint8Array, sampleRate = 24000): Blob {
  const header = new ArrayBuffer(44);
  const v = new DataView(header);
  const writeStr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  v.setUint32(4, 36 + pcm.length, true);
  writeStr(8, 'WAVEfmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, 1, true); // mono
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  writeStr(36, 'data');
  v.setUint32(40, pcm.length, true);
  return new Blob([header, pcm.buffer as ArrayBuffer], { type: 'audio/wav' });
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

/** Returns an audio Blob for the text, or null if no TTS lane could do it. */
export async function synthesizeSpeech(settings: Settings, text: string): Promise<Blob | null> {
  const clean = text
    .replace(/\[\[REMEMBER:[^\]]*\]\]/g, '')
    .replace(/[*_#>`~]/g, '')
    .slice(0, 1200)
    .trim();
  if (!clean) return null;
  for (const lane of settings.roles.tts) {
    const provider = settings.providers.find((p) => p.id === lane.providerId);
    if (!provider) continue;
    try {
      if (provider.type === 'gemini') {
        if (!cleanKey(provider)) continue;
        const res = await apiFetch(
          `${GEMINI_BASE}/models/${encodeURIComponent(lane.model.trim())}:generateContent`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-goog-api-key': cleanKey(provider) },
            body: JSON.stringify({
              contents: [{ parts: [{ text: `Say this in a friendly, natural way: ${clean}` }] }],
              generationConfig: {
                responseModalities: ['AUDIO'],
                speechConfig: {
                  voiceConfig: { prebuiltVoiceConfig: { voiceName: settings.voiceName } },
                },
              },
            }),
          },
          provider.name,
        );
        if (!res.ok) continue;
        const json = await res.json();
        const part = (json?.candidates?.[0]?.content?.parts ?? []).find((p: any) => p?.inlineData?.data);
        if (!part) continue;
        const mime: string = part.inlineData.mimeType ?? '';
        const bytes = base64ToBytes(part.inlineData.data);
        if (mime.includes('wav') || mime.includes('mpeg') || mime.includes('mp3') || mime.includes('ogg')) {
          return new Blob([bytes.buffer as ArrayBuffer], { type: mime.split(';')[0] });
        }
        const rateMatch = mime.match(/rate=(\d+)/);
        return pcmToWavBlob(bytes, rateMatch ? parseInt(rateMatch[1], 10) : 24000);
      } else {
        const base = cleanBase(provider);
        const res = await apiFetch(`${base}/audio/speech`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(cleanKey(provider) ? { Authorization: `Bearer ${cleanKey(provider)}` } : {}),
          },
          body: JSON.stringify({ model: lane.model.trim(), input: clean, voice: settings.voiceName.toLowerCase() }),
        }, provider.name);
        if (!res.ok) continue;
        return await res.blob();
      }
    } catch {
      continue;
    }
  }
  return null;
}

/* ---------------- Voice in (STT) ---------------- */

export function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

/** Transcribe recorded audio through the STT fallback chain. Returns null if none worked. */
export async function transcribeAudio(settings: Settings, audio: Blob): Promise<string | null> {
  for (const lane of settings.roles.stt) {
    const provider = settings.providers.find((p) => p.id === lane.providerId);
    if (!provider) continue;
    try {
      if (provider.type === 'gemini') {
        if (!cleanKey(provider)) continue;
        const data = await blobToBase64(audio);
        const res = await apiFetch(
          `${GEMINI_BASE}/models/${encodeURIComponent(lane.model.trim())}:generateContent`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-goog-api-key': cleanKey(provider) },
            body: JSON.stringify({
              contents: [
                {
                  parts: [
                    { text: 'Transcribe this audio exactly as spoken. Reply with only the transcript, nothing else.' },
                    { inlineData: { mimeType: audio.type || 'audio/webm', data } },
                  ],
                },
              ],
            }),
          },
          provider.name,
        );
        if (!res.ok) continue;
        const json = await res.json();
        const text = (json?.candidates?.[0]?.content?.parts ?? [])
          .map((p: any) => p?.text ?? '')
          .join('')
          .trim();
        if (text) return text;
      } else {
        const base = cleanBase(provider);
        const form = new FormData();
        form.append('file', audio, 'recording.webm');
        form.append('model', lane.model);
        const res = await apiFetch(`${base}/audio/transcriptions`, {
          method: 'POST',
          headers: cleanKey(provider) ? { Authorization: `Bearer ${cleanKey(provider)}` } : {},
          body: form,
        }, provider.name);
        if (!res.ok) continue;
        const json = await res.json();
        if (json?.text) return String(json.text).trim();
      }
    } catch {
      continue;
    }
  }
  return null;
}

export function laneLabel(settings: Settings, lane: Lane): string {
  const p = settings.providers.find((x) => x.id === lane.providerId);
  return `${p?.name ?? 'Unknown'} · ${lane.model}`;
}

export type { Message };
