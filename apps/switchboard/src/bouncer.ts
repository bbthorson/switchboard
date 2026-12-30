import { z } from 'zod';

const BOUNCER_CHECK_LIST_METHOD = 'org.phonicfactory.bouncer.checkListMembership';

const BouncerCheckResponseSchema = z.object({
  matched: z.boolean(),
  matchedLists: z.array(z.string()),
});

export interface BouncerCheckInput {
  ownerDid: string;
  memberDid: string;
  listKeys: string[];
}

export interface BouncerCheckResult {
  matched: boolean;
  matchedLists: string[];
}

/**
 * Port used by call screening to check a caller DID against the callee's
 * Bouncer namespaced DID lists (e.g., `kinship:support`, `voxpop:vip-callers`).
 */
export interface BouncerChecker {
  checkListMembership(input: BouncerCheckInput): Promise<BouncerCheckResult>;
}

export class NoopBouncerChecker implements BouncerChecker {
  async checkListMembership(): Promise<BouncerCheckResult> {
    return { matched: false, matchedLists: [] };
  }
}

export interface HttpBouncerCheckerOptions {
  baseUrl: string;
  getToken: (lxm: string) => Promise<string>;
  fetchImpl?: typeof globalThis.fetch;
}

/**
 * Fails closed to `{ matched: false, matchedLists: [] }` on errors so a
 * Bouncer outage never crashes or bypasses inbound call screening.
 */
export function createHttpBouncerChecker(opts: HttpBouncerCheckerOptions): BouncerChecker {
  const base = opts.baseUrl.replace(/\/+$/, '');
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;

  return {
    async checkListMembership(input) {
      if (input.listKeys.length === 0) return { matched: false, matchedLists: [] };
      try {
        const token = await opts.getToken(BOUNCER_CHECK_LIST_METHOD);
        const res = await fetchFn(`${base}/xrpc/${BOUNCER_CHECK_LIST_METHOD}`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify(input),
        });
        if (!res.ok) {
          console.warn(JSON.stringify({ event: 'bouncer_check_failed', status: res.status }));
          return { matched: false, matchedLists: [] };
        }
        const parsed = BouncerCheckResponseSchema.safeParse(await res.json());
        if (!parsed.success) {
          console.warn(JSON.stringify({ event: 'bouncer_check_invalid_response' }));
          return { matched: false, matchedLists: [] };
        }
        return parsed.data;
      } catch (err) {
        console.warn(JSON.stringify({ event: 'bouncer_check_error', error: String(err) }));
        return { matched: false, matchedLists: [] };
      }
    },
  };
}
