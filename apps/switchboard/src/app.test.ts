import { SWITCHBOARD_METHOD } from '@bbthorson/switchboard-shared';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from './app';
import type { BouncerChecker } from './bouncer';
import { MemoryStore } from './store';

async function readJson<T = Record<string, unknown>>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

const ALICE_DID = 'did:plc:alice1234567890abcdef1234';
const BOB_DID = 'did:plc:bob1234567890abcdef123456';
const VOXPOP_APP = 'did:web:voxpop.example';
const DIALER_APP = 'did:web:dialer.example';

const xrpc = (method: string) => `/xrpc/${method}`;
const jsonPost = (body: unknown, did?: string) => ({
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    ...(did ? { 'x-test-did': did } : {}),
  },
  body: JSON.stringify(body),
});

function makeApp(opts: {
  allowedCallerDids?: ReadonlySet<string>;
  provisionCallerDids?: ReadonlySet<string>;
  bouncer?: BouncerChecker;
  now?: () => Date;
} = {}) {
  const store = new MemoryStore();
  const app = createApp({
    store,
    verifyCaller: async (req) => req.headers.get('x-test-did'),
    allowedCallerDids: opts.allowedCallerDids ?? new Set([VOXPOP_APP, DIALER_APP]),
    provisionCallerDids: opts.provisionCallerDids ?? new Set([VOXPOP_APP]),
    bouncer: opts.bouncer,
    phoneHashPepper: 'test-pepper',
    publicBaseUrl: 'https://switchboard.example',
    switchboardDid: 'did:web:switchboard.example',
    now: opts.now,
  });
  return { app, store };
}

describe('Switchboard app', () => {
  it('serves /health and /.well-known/did.json', async () => {
    const { app } = makeApp();
    expect((await app.request('/health')).status).toBe(200);
    expect(await (await app.request('/.well-known/did.json')).json()).toEqual({
      '@context': ['https://www.w3.org/ns/did/v1'],
      id: 'did:web:switchboard.example',
      service: [{ id: '#switchboard', type: 'SwitchboardService', serviceEndpoint: 'https://switchboard.example' }],
    });
  });

  it('fails closed when ALLOWED_CALLER_DIDS is empty and enforces provision role', async () => {
    const closed = makeApp({ allowedCallerDids: new Set(), provisionCallerDids: new Set() });
    const denied = await closed.app.request(
      xrpc(SWITCHBOARD_METHOD.resolveOffProtocol),
      jsonPost({ channel: 'phone', identifier: '+15551234567' }, VOXPOP_APP),
    );
    expect(denied.status).toBe(403);
    expect((await readJson<{ error: string }>(denied)).error).toBe('CallerNotAllowed');

    const { app } = makeApp();
    const noProv = await app.request(
      xrpc(SWITCHBOARD_METHOD.resolveOffProtocol),
      jsonPost({ channel: 'phone', identifier: '+15551234567', createUnverified: true }, DIALER_APP),
    );
    expect(noProv.status).toBe(403);
    expect((await readJson<{ error: string }>(noProv)).error).toBe('Forbidden');
  });

  it('prevents carrier_stir_a from downgrading sms_otp and blocks STIR failed attribution', async () => {
    const now = new Date('2026-12-30T00:00:00.000Z');
    const { app } = makeApp({ now: () => now });

    // Bind SMS-verified owner
    const smsBind = await app.request(
      xrpc(SWITCHBOARD_METHOD.bindPhone),
      jsonPost({ uid: 'u_bob', did: BOB_DID, phone: '+15551234567', method: 'sms_otp' }, VOXPOP_APP),
    );
    expect(smsBind.status).toBe(200);
    expect((await readJson<{ downgradePrevented: boolean }>(smsBind)).downgradePrevented).toBe(false);

    // Carrier STIR A re-bind must NOT downgrade sms_otp
    const carrierBind = await app.request(
      xrpc(SWITCHBOARD_METHOD.bindPhone),
      jsonPost({ uid: 'u_bob', phone: '+15551234567', method: 'carrier_stir_a' }, VOXPOP_APP),
    );
    const carrierJson = await readJson<{ verificationMethod: string; downgradePrevented: boolean }>(carrierBind);
    expect(carrierJson.verificationMethod).toBe('sms_otp');
    expect(carrierJson.downgradePrevented).toBe(true);

    // STIR failed must NEVER attribute to Bob's verified DID
    const failed = await app.request(
      xrpc(SWITCHBOARD_METHOD.resolveOffProtocol),
      jsonPost(
        { channel: 'phone', identifier: '+15551234567', evidence: { stirVerstat: 'TN-Validation-Failed' } },
        DIALER_APP,
      ),
    );
    const failedJson = await readJson<{ confidence: string; stirAttestation: string; did?: string }>(failed);
    expect(failedJson.confidence).toBe('unverified');
    expect(failedJson.stirAttestation).toBe('failed');
    expect(failedJson.did).toBeUndefined();

    // Forwarded call with stripped header must NOT attribute via voice alone
    const fwd = await app.request(
      xrpc(SWITCHBOARD_METHOD.resolveOffProtocol),
      jsonPost(
        { channel: 'phone', identifier: '+15551234567', evidence: { forwarded: true } },
        DIALER_APP,
      ),
    );
    const fwdJson = await readJson<{ confidence: string; did?: string; forwarded?: boolean }>(fwd);
    expect(fwdJson.confidence).toBe('unverified');
    expect(fwdJson.forwarded).toBe(true);
    expect(fwdJson.did).toBeUndefined();
  });

  it('wires STIR A callers to Bouncer list screening (block before allow) and falls back when stale/failed', async () => {
    let now = new Date('2026-12-30T00:00:00.000Z');
    const memberLists = new Set<string>(['kinship:support']);
    const bouncer: BouncerChecker = {
      checkListMembership: vi.fn(async ({ listKeys }: { listKeys: string[] }) => {
        const matchedLists = listKeys.filter((k) => memberLists.has(k));
        return { matched: matchedLists.length > 0, matchedLists };
      }),
    };
    const { app } = makeApp({ bouncer, now: () => now });

    // Bind Bob with carrier_stir_a (90-day TTL)
    await app.request(
      xrpc(SWITCHBOARD_METHOD.bindPhone),
      jsonPost({ uid: 'u_bob', did: BOB_DID, phone: '+15551112222', method: 'carrier_stir_a' }, VOXPOP_APP),
    );

    // Alice configures Bouncer rules (allow kinship:support, block dialer:blocked)
    await app.request(
      xrpc(SWITCHBOARD_METHOD.putScreeningConfig),
      jsonPost(
        {
          ownerDid: ALICE_DID,
          ownerUid: 'u_alice',
          defaultTarget: { postId: 'greet_1', title: 'Alice', audioUrl: 'https://cdn.example/greet.mp3' },
          options: [],
          bouncerListRules: [
            { id: 'r_vip', action: 'allow', listKeys: ['kinship:support', 'voxpop:vip-callers'] },
            { id: 'r_blk', action: 'block', listKeys: ['dialer:blocked'] },
          ],
          localPhoneRules: [{ id: 'r_local', action: 'allow', e164: '+15551112222' }],
        },
        DIALER_APP,
      ),
    );

    // 1. Fresh STIR A caller in kinship:support -> allow_bypass via Bouncer
    const okRes = await app.request(
      xrpc(SWITCHBOARD_METHOD.getRouting),
      jsonPost({ did: ALICE_DID, callerPhone: '+15551112222', stirVerstat: 'TN-Validation-Passed-A' }, DIALER_APP),
    );
    const okJson = await readJson<{ screening: { action: string; reason: string; matchedLists?: string[] } }>(okRes);
    expect(okJson.screening).toEqual({
      action: 'allow_bypass',
      matchedRuleId: 'r_vip',
      matchedLists: ['kinship:support'],
      reason: 'bouncer_list_attested',
    });

    // 2. If also in dialer:blocked, block rule wins over allow rule
    memberLists.add('dialer:blocked');
    const blkRes = await app.request(
      xrpc(SWITCHBOARD_METHOD.getRouting),
      jsonPost({ did: ALICE_DID, callerPhone: '+15551112222', stirVerstat: 'TN-Validation-Passed-A' }, DIALER_APP),
    );
    const blkJson = await readJson<{ screening: { action: string; reason: string } }>(blkRes);
    expect(blkJson.screening.action).toBe('block');
    expect(blkJson.screening.reason).toBe('bouncer_list_blocked');
    memberLists.delete('dialer:blocked');

    // 3. STIR failed skips Bouncer and falls back to voicemail_only
    const badRes = await app.request(
      xrpc(SWITCHBOARD_METHOD.getRouting),
      jsonPost({ did: ALICE_DID, callerPhone: '+15551112222', stirVerstat: 'TN-Validation-Failed' }, DIALER_APP),
    );
    const badJson = await readJson<{ screening: { action: string; reason: string } }>(badRes);
    expect(badJson.screening.action).toBe('voicemail_only');
    expect(badJson.screening.reason).toBe('allowlist_stir_failed');

    // 4. After 91 days, carrier_stir_a binding is stale -> skips Bouncer and returns allowlist_binding_stale
    now = new Date(now.getTime() + 91 * 24 * 60 * 60 * 1000);
    const staleRes = await app.request(
      xrpc(SWITCHBOARD_METHOD.getRouting),
      jsonPost({ did: ALICE_DID, callerPhone: '+15551112222', stirVerstat: 'TN-Validation-Passed-A' }, DIALER_APP),
    );
    const staleJson = await readJson<{ screening: { action: string; reason: string } }>(staleRes);
    expect(staleJson.screening.action).toBe('voicemail_only');
    expect(staleJson.screening.reason).toBe('allowlist_binding_stale');
  });

  it('suppresses SMS verification on STIR failure and STOP opt-out, and serves Twilio TwiML', async () => {
    const { app } = makeApp();

    // STIR failed suppresses verification token creation
    const stirSup = await app.request(
      xrpc(SWITCHBOARD_METHOD.issueCallerVerification),
      jsonPost(
        {
          phone: '+15559998888',
          unverifiedUid: 'unv_1',
          promptPostId: 'p_1',
          stirVerstat: 'TN-Validation-Failed-No-Cert',
        },
        VOXPOP_APP,
      ),
    );
    expect(await stirSup.json()).toEqual({ suppressed: true, reason: 'stir_failed' });

    // Inbound STOP SMS opts out caller
    const stopRes = await app.request('/webhooks/twilio/sms', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'From=%2B15559998888&Body=STOP',
    });
    expect(stopRes.status).toBe(200);
    expect(await stopRes.text()).toContain('unsubscribed');

    const optSup = await app.request(
      xrpc(SWITCHBOARD_METHOD.issueCallerVerification),
      jsonPost({ phone: '+15559998888', unverifiedUid: 'unv_1', promptPostId: 'p_1' }, VOXPOP_APP),
    );
    expect(await optSup.json()).toEqual({ suppressed: true, reason: 'sms_opted_out' });

    // Inbound START resubscribes caller -> verification token issued and verified
    await app.request('/webhooks/twilio/sms', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'From=%2B15559998888&Body=START',
    });
    const issued = await app.request(
      xrpc(SWITCHBOARD_METHOD.issueCallerVerification),
      jsonPost({ phone: '+15559998888', unverifiedUid: 'unv_1', promptPostId: 'p_1' }, VOXPOP_APP),
    );
    const { token } = await readJson<{ token: string }>(issued);
    const verified = await app.request(
      xrpc(SWITCHBOARD_METHOD.verifyCallerToken),
      jsonPost({ token, did: BOB_DID }, VOXPOP_APP),
    );
    expect(await verified.json()).toMatchObject({ verified: true, uid: 'unv_1', promptPostId: 'p_1' });

    // Inbound voice webhook returns voicemail TwiML with audioUrl when configured
    await app.request(
      xrpc(SWITCHBOARD_METHOD.putScreeningConfig),
      jsonPost(
        {
          ownerDid: ALICE_DID,
          defaultTarget: { postId: 'p_greet', title: 'Alice', audioUrl: 'https://cdn.example/hi.mp3' },
        },
        DIALER_APP,
      ),
    );
    const voice = await app.request(`/webhooks/twilio/voice?ownerDid=${encodeURIComponent(ALICE_DID)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'From=%2B15559998888',
    });
    expect(voice.status).toBe(200);
    const xml = await voice.text();
    expect(xml).toContain('<Play>https://cdn.example/hi.mp3</Play>');
    expect(xml).toContain('<Record');
  });
});
