import {
  MemoryReplayGuard,
  verifyServiceAuth,
  type ReplayGuard,
  type ServiceAuthFailure,
} from '@phonicfactory/atproto-cf-auth/service-auth';

/**
 * Thin Switchboard adapter over `@phonicfactory/atproto-cf-auth/service-auth`.
 * Imports strictly from `/service-auth` so OAuth deps stay out of the Worker bundle.
 */
export const MAX_TOKEN_LIFETIME_S = 60 * 60;

export { MemoryReplayGuard };
export type { ReplayGuard };

export type AuthFailure = 'missing' | ServiceAuthFailure;
export type AuthResult = { ok: true; did: string } | { ok: false; reason: AuthFailure };

export interface ServiceAuthOptions {
  audience: string;
  serviceId: string;
  replay: ReplayGuard;
  fetchImpl?: typeof fetch;
  plcDirectoryUrl?: string;
  maxLifetimeSec?: number;
  now?: () => number;
}

export function createServiceAuthVerifier(opts: ServiceAuthOptions) {
  const expectedAudience = opts.audience
    ? ([opts.audience, `${opts.audience}#${opts.serviceId}`] as const)
    : undefined;
  const maxLifetimeSec = opts.maxLifetimeSec ?? MAX_TOKEN_LIFETIME_S;

  return async function verify(authorization: string | undefined | null, lxm: string): Promise<AuthResult> {
    if (!authorization?.startsWith('Bearer ')) return { ok: false, reason: 'missing' };
    const token = authorization.slice(7).trim();

    const result = await verifyServiceAuth(token, {
      expectedAudience,
      expectedLxm: lxm,
      replayGuard: opts.replay,
      requireJti: true,
      maxLifetimeSec,
      ...(opts.fetchImpl !== undefined ? { fetchImpl: opts.fetchImpl } : {}),
      ...(opts.plcDirectoryUrl !== undefined ? { plcDirectoryUrl: opts.plcDirectoryUrl } : {}),
      ...(opts.now !== undefined ? { nowSec: Math.floor(opts.now() / 1000) } : {}),
    });

    if (!result.ok) return result;
    return { ok: true, did: result.iss };
  };
}

/** Parses comma-separated DID allowlists. Empty/unset yields empty set (fail closed). */
export function parseDidSet(raw: string | undefined): ReadonlySet<string> {
  if (!raw) return new Set();
  return new Set(
    raw
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0),
  );
}
