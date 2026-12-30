import { formatMultikey } from '@atproto/crypto';
import {
  createServiceAuthSigner,
  importPrivateKeyJwk,
  type ServiceAuthSigner,
} from '@phonicfactory/atproto-cf-auth/service-auth';
import { z } from 'zod';

const P256JwkSchema = z.object({
  kty: z.literal('EC'),
  crv: z.literal('P-256'),
  x: z.string().min(1),
  y: z.string().min(1),
  d: z.string().min(1),
});

function fromBase64Url(s: string): Uint8Array {
  const padded = s.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(s.length / 4) * 4, '=');
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * Computes the compressed SEC1 P-256 public key (33 bytes) and encodes it as
 * an ATProto `Multikey` (`z...`) suitable for `/.well-known/did.json`.
 */
export function p256JwkToPublicKeyMultibase(jwk: { x: string; y: string }): string {
  const x = fromBase64Url(jwk.x);
  const y = fromBase64Url(jwk.y);
  if (x.length !== 32 || y.length !== 32) {
    throw new Error(`Expected 32-byte P-256 coordinates, got x=${x.length}, y=${y.length}`);
  }
  const compressed = new Uint8Array(33);
  compressed[0] = (y[31]! & 1) === 1 ? 0x03 : 0x02;
  compressed.set(x, 1);
  return formatMultikey('ES256', compressed);
}

export interface LoadedSigningKey {
  publicKeyMultibase: string;
  signer: ServiceAuthSigner;
  signForAudience: (aud: string, lxm?: string) => Promise<string>;
}

/**
 * Extracts an XRPC NSID from a URL pathname ending in `/xrpc/<nsid>`.
 */
export function deriveLxmFromUrl(url: string): string | undefined {
  try {
    const pathname = new URL(url).pathname;
    const match = pathname.match(/\/xrpc\/([a-zA-Z0-9.-]+)$/);
    return match?.[1];
  } catch {
    return undefined;
  }
}

/**
 * Loads `SWITCHBOARD_SIGNING_JWK` into its public `Multikey` (advertised
 * at `/.well-known/did.json#atproto`), a default ES256 `ServiceAuthSigner` bound
 * to `iss` -> `aud`, and a multi-audience `signForAudience` helper.
 */
export async function loadSigningKey(opts: {
  jwkJson: string;
  iss: string;
  aud?: string;
}): Promise<LoadedSigningKey> {
  const raw: unknown = JSON.parse(opts.jwkJson);
  const jwk = P256JwkSchema.parse(raw);
  const publicKeyMultibase = p256JwkToPublicKeyMultibase(jwk);
  const privateKey = await importPrivateKeyJwk(jwk as JsonWebKey);
  const signer = createServiceAuthSigner({
    iss: opts.iss,
    aud: opts.aud ?? opts.iss,
    privateKey,
  });
  const signForAudience = async (aud: string, lxm?: string): Promise<string> => {
    const audSigner = createServiceAuthSigner({
      iss: opts.iss,
      aud,
      privateKey,
    });
    return audSigner(lxm ? { lxm } : {});
  };
  return { publicKeyMultibase, signer, signForAudience };
}
