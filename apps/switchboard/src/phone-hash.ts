import { normalizeE164 } from '@phonicfactory/switchboard-shared';

function toHex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Computes a deterministic, keyed HMAC-SHA-256 hash of a normalized E.164
 * phone number so raw phone numbers are never stored or logged.
 * Falls back to plain SHA-256 only when `pepper` is unset (local dev/tests).
 */
export async function hashPhone(rawPhone: string, pepper?: string): Promise<string> {
  const normalized = normalizeE164(rawPhone) ?? rawPhone.trim();
  const enc = new TextEncoder();
  const data = enc.encode(normalized);

  if (pepper && pepper.length > 0) {
    const key = await crypto.subtle.importKey(
      'raw',
      enc.encode(pepper),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign'],
    );
    return toHex(await crypto.subtle.sign('HMAC', key, data));
  }
  return toHex(await crypto.subtle.digest('SHA-256', data));
}
