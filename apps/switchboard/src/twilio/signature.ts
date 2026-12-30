function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * Verifies Twilio's `X-Twilio-Signature` header using WebCrypto HMAC-SHA1
 * (Cloudflare Workers compatible, zero Node SDKs).
 */
export async function verifyTwilioSignature(opts: {
  authToken: string;
  signature: string | undefined | null;
  url: string;
  params: Record<string, string>;
}): Promise<boolean> {
  if (!opts.signature) return false;
  const sortedKeys = Object.keys(opts.params).sort();
  let payload = opts.url;
  for (const k of sortedKeys) {
    payload += k + (opts.params[k] ?? '');
  }

  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(opts.authToken),
    { name: 'HMAC', hash: 'SHA-1' },
    false,
    ['sign'],
  );
  const sigBytes = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(payload)));
  let bin = '';
  for (const b of sigBytes) bin += String.fromCharCode(b);
  const expected = btoa(bin);
  return timingSafeEqual(expected, opts.signature);
}
