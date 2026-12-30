import { SWITCHBOARD_METHOD } from '@phonicfactory/switchboard-shared';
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

  it('calls telephony parity methods over POST JSON', async () => {
    const responses: Record<string, unknown> = {
      [SWITCHBOARD_METHOD.lookupPhone]: {
        lineType: 'mobile',
        carrier: 'Verizon',
        mobileCountryCode: '311',
        mobileNetworkCode: '480',
      },
      [SWITCHBOARD_METHOD.sendSms]: { sent: true },
      [SWITCHBOARD_METHOD.provisionNumber]: {
        sid: 'PN123',
        phoneNumber: '+15550001111',
        ownerDid: 'did:plc:alice1234567890abcdef1234',
      },
      [SWITCHBOARD_METHOD.releaseNumber]: { released: true },
      [SWITCHBOARD_METHOD.placeCall]: { callSid: 'CA123' },
    };
    const fetchImpl = vi.fn<typeof fetch>(async (url) => {
      const lxm = String(url).split('/xrpc/')[1] ?? '';
      return new Response(JSON.stringify(responses[lxm]), { status: 200 });
    });
    const client = new SwitchboardClient({
      transport: createServiceAuthSwitchboardTransport({
        baseUrl: 'https://switchboard.example',
        getToken: async () => 'tok',
        fetchImpl,
      }),
    });

    expect((await client.lookupPhone({ phone: '+15551234567' })).carrier).toBe('Verizon');
    expect((await client.sendSms({ to: '+15551234567', body: 'hi' })).sent).toBe(true);
    expect(
      (await client.provisionNumber({ ownerDid: 'did:plc:alice1234567890abcdef1234', country: 'US' })).sid,
    ).toBe('PN123');
    expect(
      (await client.releaseNumber({ sid: 'PN123', ownerDid: 'did:plc:alice1234567890abcdef1234' })).released,
    ).toBe(true);
    expect(
      (await client.placeCall({ to: '+15551234567', callbackUrl: 'https://example.com/twiml' })).callSid,
    ).toBe('CA123');
  });

  it('calls getCallerVerification, sendOtp, verifyOtp and preserves providerCode on error', async () => {
    const responses: Record<string, { status: number; body: unknown }> = {
      [SWITCHBOARD_METHOD.getCallerVerification]: {
        status: 200,
        body: { status: 'pending', creatorHandle: 'alice.bsky.social', promptPostId: 'p1', replyPostId: 'r1' },
      },
      [SWITCHBOARD_METHOD.sendOtp]: {
        status: 200,
        body: { status: 'pending' },
      },
      [SWITCHBOARD_METHOD.verifyOtp]: {
        status: 200,
        body: {
          approved: true,
          status: 'approved',
          binding: {
            uid: 'u_alice',
            did: 'did:plc:alice1234567890abcdef1234',
            verificationMethod: 'sms_otp',
            verifiedAt: '2026-12-30T00:00:00.000Z',
            downgradePrevented: false,
          },
        },
      },
    };
    const fetchImpl = vi.fn<typeof fetch>(async (url) => {
      const lxm = String(url).split('/xrpc/')[1] ?? '';
      const r = responses[lxm]!;
      return new Response(JSON.stringify(r.body), { status: r.status });
    });
    const client = new SwitchboardClient({
      transport: createServiceAuthSwitchboardTransport({
        baseUrl: 'https://switchboard.example',
        getToken: async () => 'tok',
        fetchImpl,
      }),
    });

    const preview = await client.getCallerVerification({ token: 'tok_1' });
    expect(preview).toEqual({
      status: 'pending',
      creatorHandle: 'alice.bsky.social',
      promptPostId: 'p1',
      replyPostId: 'r1',
    });
    expect((await client.sendOtp({ to: '+15551234567', channel: 'sms' })).status).toBe('pending');
    const verified = await client.verifyOtp({
      to: '+15551234567',
      code: '123456',
      bind: { uid: 'u_alice', did: 'did:plc:alice1234567890abcdef1234' },
    });
    expect(verified.approved).toBe(true);
    expect(verified.binding?.verificationMethod).toBe('sms_otp');

    const errClient = new SwitchboardClient({
      transport: createServiceAuthSwitchboardTransport({
        baseUrl: 'https://switchboard.example',
        getToken: async () => 'tok',
        fetchImpl: async () =>
          new Response(JSON.stringify({ error: 'VerifyError', message: 'Invalid number', providerCode: 60200 }), {
            status: 400,
          }),
      }),
    });
    await expect(errClient.sendOtp({ to: '+15551234567' })).rejects.toMatchObject({
      name: 'SwitchboardError',
      status: 400,
      code: 'VerifyError',
      providerCode: 60200,
    });
  });
});
