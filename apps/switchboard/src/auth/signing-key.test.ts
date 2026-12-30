import { parseMultikey, formatDidKey } from '@atproto/crypto';
import { verifyServiceAuth } from '@phonicfactory/atproto-cf-auth/service-auth';
import { describe, expect, it } from 'vitest';
import { loadSigningKey } from './signing-key';

describe('loadSigningKey', () => {
  it('derives a valid ES256 Multikey and signs JWTs verifiable against the derived did:key', async () => {
    const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const jwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
    const iss = 'did:web:switchboard.example';
    const aud = 'did:web:bouncer.example';
    const lxm = 'com.phonicfactory.bouncer.checkListMembership';

    const loaded = await loadSigningKey({ jwkJson: JSON.stringify(jwk), iss, aud });
    expect(loaded.publicKeyMultibase.startsWith('z')).toBe(true);

    const { jwtAlg, keyBytes } = parseMultikey(loaded.publicKeyMultibase);
    expect(jwtAlg).toBe('ES256');
    const derivedDidKey = formatDidKey(jwtAlg, keyBytes);

    const token = await loaded.signer({ lxm });
    const result = await verifyServiceAuth(token, {
      expectedAudience: aud,
      expectedLxm: lxm,
      resolveDidKey: async (did) => (did === iss ? derivedDidKey : null),
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.iss).toBe(iss);
      expect(result.claims.lxm).toBe(lxm);
    }
  });
});
