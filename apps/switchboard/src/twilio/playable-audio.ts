export const TWILIO_PLAYABLE_TYPES: ReadonlySet<string> = new Set([
  'audio/mpeg',
  'audio/wav',
  'audio/x-wav',
  'audio/wave',
  'audio/aiff',
  'audio/x-aiff',
  'audio/basic',
  'audio/mulaw',
  'audio/ulaw',
  'audio/l16',
]);

export const DEFAULT_PROBE_TIMEOUT_MS = 5000;

/**
 * Probes an audio URL via `GET Range: bytes=0-0` to verify its `Content-Type`
 * is playable by Twilio's `<Play>` verb. Returns `false` on any error, timeout,
 * or missing/unsupported content type so callers gracefully fall back to TTS.
 */
export async function isTwilioPlayable(
  url: string,
  opts: { method?: 'GET' | 'HEAD'; timeoutMs?: number; fetchImpl?: typeof globalThis.fetch } = {},
): Promise<boolean> {
  const method = opts.method ?? 'GET';
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS);

  try {
    const res = await fetchFn(url, {
      method,
      ...(method === 'GET' ? { headers: { Range: 'bytes=0-0' } } : {}),
      signal: controller.signal,
    });
    if (!res.ok && res.status !== 206) return false;
    const contentType = (res.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
    if (!contentType) return false;
    return TWILIO_PLAYABLE_TYPES.has(contentType);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}
