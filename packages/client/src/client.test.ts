import { SWITCHBOARD_METHOD } from '@bbthorson/switchboard-shared';
import { describe, expect, it, vi } from 'vitest';
import { createServiceAuthSwitchboardTransport, SwitchboardClient, SwitchboardError } from './index';

describe('SwitchboardClient', () => {
  it('calls resolveOffProtocol via POST JSON with service-auth bearer token', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      new Response(
        JSON.stringify({
          did: 'did:plc:alice1234567890abcdef1234',
          confidence: 'carrier_attested',
          stirAttestation: 'passed_a',
          stale: false,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    const getToken = vi.fn(async (lxm: string) => `tok-${lxm}`);
    const client = new SwitchboardClient({
      transport: createServiceAuthSwitchboardTransport({
        baseUrl: 'https://switchboard.example/',
        getToken,
        fetchImpl,
      }),
    });

    const out = await client.resolveOffProtocol({
      channel: 'phone',
      identifier: '+15551234567',
      evidence: { stirVerstat: 'TN-Validation-Passed-A' },
    });
    expect(out.confidence).toBe('carrier_attested');
    expect(getToken).toHaveBeenCalledWith(SWITCHBOARD_METHOD.resolveOffProtocol);
    expect(fetchImpl).toHaveBeenCalledWith(
      `https://switchboard.example/xrpc/${SWITCHBOARD_METHOD.resolveOffProtocol}`,
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          authorization: `Bearer tok-${SWITCHBOARD_METHOD.resolveOffProtocol}`,
        }),
      }),
    );
  });

  it('throws SwitchboardError on non-2xx responses', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      new Response(JSON.stringify({ error: 'CallerNotAllowed', message: 'denied' }), { status: 403 }),
    );
    const client = new SwitchboardClient({
      transport: createServiceAuthSwitchboardTransport({
        baseUrl: 'https://switchboard.example',
        getToken: async () => 'tok',
        fetchImpl,
      }),
    });

    await expect(client.getRouting({ did: 'did:plc:alice1234567890abcdef1234' })).rejects.toMatchObject({
      name: 'SwitchboardError',
      status: 403,
      code: 'CallerNotAllowed',
    });
    expect(new SwitchboardError(404, 'NotFound', 'missing').code).toBe('NotFound');
  });
});
