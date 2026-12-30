import { z } from 'zod';

export type SwitchboardTransport = (lxm: string, body: unknown) => Promise<Response>;

const XrpcErrorSchema = z.object({
  error: z.string().optional(),
  message: z.string().optional(),
  providerCode: z.number().int().optional(),
});

export class SwitchboardError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly providerCode?: number,
  ) {
    super(message);
    this.name = 'SwitchboardError';
  }
}

export function parseXrpcError(
  body: unknown,
  fallbackCode: string,
  fallbackMessage: string,
): { code: string; message: string; providerCode?: number } {
  const parsed = XrpcErrorSchema.safeParse(body);
  return {
    code: parsed.data?.error ?? fallbackCode,
    message: parsed.data?.message ?? fallbackMessage,
    ...(parsed.data?.providerCode !== undefined ? { providerCode: parsed.data.providerCode } : {}),
  };
}

export interface ServiceAuthTransportOptions {
  baseUrl: string;
  /** Returns a DID-signed service-auth JWT scoped to `lxm`. */
  getToken: (lxm: string) => Promise<string>;
  fetchImpl?: typeof globalThis.fetch;
}

/**
 * All Switchboard XRPC calls use POST JSON bodies so phone numbers never
 * appear in URL query strings or access logs.
 */
export function createServiceAuthSwitchboardTransport(opts: ServiceAuthTransportOptions): SwitchboardTransport {
  const base = opts.baseUrl.replace(/\/+$/, '');
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  return async (lxm, body) => {
    const token = await opts.getToken(lxm);
    return fetchFn(`${base}/xrpc/${lxm}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    });
  };
}
