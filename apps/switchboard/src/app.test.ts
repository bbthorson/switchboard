import { createHmac } from 'node:crypto';
import { SWITCHBOARD_METHOD } from '@phonicfactory/switchboard-shared';
import { describe, expect, it, vi } from 'vitest';
import { createApp, type RecordingCompleteEvent } from './app';
import type { BouncerChecker } from './bouncer';
import { MemoryStore } from './store';
import type { TwilioRestClient } from './twilio/rest';
import type { TwilioVerifyClient } from './twilio/verify';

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
  twilioClient?: TwilioRestClient;
  verifyClient?: TwilioVerifyClient;
  signCallback?: (opts: { audienceDid: string; lxm?: string }) => Promise<string>;
  callbackFetch?: typeof globalThis.fetch;
  allowedCallingCodes?: string;
  probePlayableAudio?: (url: string) => Promise<boolean>;
  onRecordingComplete?: (event: RecordingCompleteEvent) => Promise<void>;
  now?: () => Date;
  twilioAuthToken?: string;
} = {}) {
  const store = new MemoryStore();
  const app = createApp({
    store,
    verifyCaller: async (req) => req.headers.get('x-test-did'),
    allowedCallerDids: opts.allowedCallerDids ?? new Set([VOXPOP_APP, DIALER_APP]),
    provisionCallerDids: opts.provisionCallerDids ?? new Set([VOXPOP_APP]),
    bouncer: opts.bouncer,
    twilioClient: opts.twilioClient,
    verifyClient: opts.verifyClient,
    signCallback: opts.signCallback,
    callbackFetch: opts.callbackFetch,
    allowedCallingCodes: opts.allowedCallingCodes,
    probePlayableAudio: opts.probePlayableAudio ?? (async () => true),
    onRecordingComplete: opts.onRecordingComplete,
    phoneHashPepper: 'test-pepper',
    publicBaseUrl: 'https://switchboard.example',
    switchboardDid: 'did:web:switchboard.example',
    now: opts.now,
    twilioAuthToken: opts.twilioAuthToken,
  });
  return { app, store };
}

/** A form POST signed as Twilio signs it: full URL with query, then sorted params. */
function twilioPost(path: string, params: Record<string, string>, signedPath = path) {
  const data = Object.keys(params)
    .sort()
    .reduce((s, k) => s + k + params[k], `https://switchboard.example${signedPath}`);
  return new Request(`https://switchboard.example${path}`, {
    method: 'POST',
    headers: { 'x-twilio-signature': createHmac('sha1', 'tw-token').update(data).digest('base64') },
    body: new URLSearchParams(params),
  });
}

describe('Switchboard app', () => {
  it('accepts a signed call from greeting to recording, and rejects altered addresses', async () => {
    const onRecordingComplete = vi.fn(async () => {});
    const { app } = makeApp({ twilioAuthToken: 'tw-token', onRecordingComplete });
    const target = { postId: 'p_show', title: 'The Show' };
    const put = await app.request(
      xrpc(SWITCHBOARD_METHOD.putScreeningConfig),
      jsonPost(
        { ownerDid: ALICE_DID, defaultTarget: target, options: [{ ...target, extension: '1' }], forwardedPhone: '+15551112222' },
        VOXPOP_APP,
      ),
    );
    expect(put.status).toBe(200);

    const call = { From: '+15559998888', To: '+15550001111', ForwardedFrom: '+15551112222' };
    const actionUrl = (xml: string, tag: string) =>
      new RegExp(`<${tag}[^>]* action="([^"]+)"`).exec(xml)![1]!.replaceAll('&amp;', '&');

    const voice = await app.request(twilioPost('/webhooks/twilio/voice', call));
    expect(voice.status).toBe(200);
    const menuPath = actionUrl(await voice.text(), 'Gather');
    expect(menuPath).toContain('?ownerDid=');

    const menu = await app.request(twilioPost(menuPath, { ...call, Digits: '1' }));
    expect(menu.status).toBe(200);
    const recordPath = actionUrl(await menu.text(), 'Record');

    const recording = { ...call, RecordingUrl: 'https://api.twilio.com/RE1', RecordingSid: 'RE1' };
    expect((await app.request(twilioPost(recordPath, recording))).status).toBe(200);
    expect(onRecordingComplete).toHaveBeenCalledTimes(1);

    // Signed for one owner, sent for another.
    const altered = recordPath.replace(encodeURIComponent(ALICE_DID), encodeURIComponent(BOB_DID));
    expect(altered).not.toBe(recordPath);
    expect((await app.request(twilioPost(altered, recording, recordPath))).status).toBe(403);
    // Signature that leaves the query out.
    expect((await app.request(twilioPost(recordPath, recording, '/webhooks/twilio/record'))).status).toBe(403);
    expect(onRecordingComplete).toHaveBeenCalledTimes(1);
  });

  it('sends the bare address to its docs page', async () => {
    const res = await makeApp().app.request('/');
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('https://phonicfactory.com/parts/switchboard/');
  });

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

    const smsBind = await app.request(
      xrpc(SWITCHBOARD_METHOD.bindPhone),
      jsonPost({ uid: 'u_bob', did: BOB_DID, phone: '+15551234567', method: 'sms_otp' }, VOXPOP_APP),
    );
    expect(smsBind.status).toBe(200);
    expect((await readJson<{ downgradePrevented: boolean }>(smsBind)).downgradePrevented).toBe(false);

    const carrierBind = await app.request(
      xrpc(SWITCHBOARD_METHOD.bindPhone),
      jsonPost({ uid: 'u_bob', phone: '+15551234567', method: 'carrier_stir_a' }, VOXPOP_APP),
    );
    const carrierJson = await readJson<{ verificationMethod: string; downgradePrevented: boolean }>(carrierBind);
    expect(carrierJson.verificationMethod).toBe('sms_otp');
    expect(carrierJson.downgradePrevented).toBe(true);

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

    await app.request(
      xrpc(SWITCHBOARD_METHOD.bindPhone),
      jsonPost({ uid: 'u_bob', did: BOB_DID, phone: '+15551112222', method: 'carrier_stir_a' }, VOXPOP_APP),
    );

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

    memberLists.add('dialer:blocked');
    const blkRes = await app.request(
      xrpc(SWITCHBOARD_METHOD.getRouting),
      jsonPost({ did: ALICE_DID, callerPhone: '+15551112222', stirVerstat: 'TN-Validation-Passed-A' }, DIALER_APP),
    );
    const blkJson = await readJson<{ screening: { action: string; reason: string } }>(blkRes);
    expect(blkJson.screening.action).toBe('block');
    expect(blkJson.screening.reason).toBe('bouncer_list_blocked');
    memberLists.delete('dialer:blocked');

    const badRes = await app.request(
      xrpc(SWITCHBOARD_METHOD.getRouting),
      jsonPost({ did: ALICE_DID, callerPhone: '+15551112222', stirVerstat: 'TN-Validation-Failed' }, DIALER_APP),
    );
    const badJson = await readJson<{ screening: { action: string; reason: string } }>(badRes);
    expect(badJson.screening.action).toBe('voicemail_only');
    expect(badJson.screening.reason).toBe('allowlist_stir_failed');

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

  it('supports lookupPhone, geo-gated sendSms/placeCall, dedicated numbers, and IVR Gather/record webhooks', async () => {
    const twilioClient: TwilioRestClient = {
      lookupLineType: vi.fn(async () => ({
        lineType: 'mobile',
        carrier: 'Verizon Wireless',
        mobileCountryCode: '311',
        mobileNetworkCode: '480',
      })),
      sendSms: vi.fn(async () => true),
      provisionNumber: vi.fn(async () => ({ sid: 'PN_ALICE', phoneNumber: '+15552223333' })),
      releaseNumber: vi.fn(async () => {}),
      placeCall: vi.fn(async () => ({ callSid: 'CA_99' })),
    };
    const onRecordingComplete = vi.fn(async () => {});
    const { app } = makeApp({
      twilioClient,
      onRecordingComplete,
      probePlayableAudio: async (url) => url.endsWith('.mp3'),
    });

    // lookupPhone with carrier forwarding instructions
    const lookup = await app.request(
      xrpc(SWITCHBOARD_METHOD.lookupPhone),
      jsonPost({ phone: '+15551234567', forwardingNumber: '+15552223333', appName: 'Dialer' }, DIALER_APP),
    );
    expect(lookup.status).toBe(200);
    const lookupJson = await readJson<{ carrier: string; forwardingInstructions: { isKnownCarrier: boolean } }>(lookup);
    expect(lookupJson.carrier).toBe('Verizon Wireless');
    expect(lookupJson.forwardingInstructions.isKnownCarrier).toBe(true);

    // sendSms geo-blocked outside +1, succeeds for +1, suppressed on STIR failed
    const geoSms = await app.request(
      xrpc(SWITCHBOARD_METHOD.sendSms),
      jsonPost({ to: '+442079460958', body: 'hi' }, VOXPOP_APP),
    );
    expect(await geoSms.json()).toEqual({ sent: false, suppressedReason: 'geo_blocked' });

    const stirSms = await app.request(
      xrpc(SWITCHBOARD_METHOD.sendSms),
      jsonPost({ to: '+15551234567', body: 'hi', stirVerstat: 'TN-Validation-Failed' }, VOXPOP_APP),
    );
    expect(await stirSms.json()).toEqual({ sent: false, suppressedReason: 'stir_failed' });

    const okSms = await app.request(
      xrpc(SWITCHBOARD_METHOD.sendSms),
      jsonPost({ to: '+15551234567', body: 'Confirm reply' }, VOXPOP_APP),
    );
    expect(await okSms.json()).toEqual({ sent: true });

    // placeCall geo-blocked outside +1, succeeds for +1
    const geoCall = await app.request(
      xrpc(SWITCHBOARD_METHOD.placeCall),
      jsonPost({ to: '+442079460958', callbackUrl: 'https://switchboard.example/webhooks/twilio/verify-callback' }, VOXPOP_APP),
    );
    expect(geoCall.status).toBe(403);

    const okCall = await app.request(
      xrpc(SWITCHBOARD_METHOD.placeCall),
      jsonPost({ to: '+15551234567', callbackUrl: 'https://switchboard.example/webhooks/twilio/verify-callback' }, VOXPOP_APP),
    );
    expect(await okCall.json()).toEqual({ callSid: 'CA_99' });

    // Provision dedicated number for Alice
    const prov = await app.request(
      xrpc(SWITCHBOARD_METHOD.provisionNumber),
      jsonPost({ ownerDid: ALICE_DID, ownerUid: 'u_alice', country: 'US' }, VOXPOP_APP),
    );
    expect(await prov.json()).toEqual({ sid: 'PN_ALICE', phoneNumber: '+15552223333', ownerDid: ALICE_DID });

    // Release refused for wrong ownerDid
    const wrongRel = await app.request(
      xrpc(SWITCHBOARD_METHOD.releaseNumber),
      jsonPost({ sid: 'PN_ALICE', ownerDid: BOB_DID }, VOXPOP_APP),
    );
    expect(wrongRel.status).toBe(403);

    // Configure IVR menu with unplayable audioUrl (falls back to TTS)
    await app.request(
      xrpc(SWITCHBOARD_METHOD.putScreeningConfig),
      jsonPost(
        {
          ownerDid: ALICE_DID,
          defaultTarget: { postId: 'p_default', title: 'Alice', audioUrl: 'https://cdn.example/bad.webm' },
          options: [{ extension: '101', postId: 'p_show', title: 'Show Line' }],
        },
        DIALER_APP,
      ),
    );

    // Inbound call via /webhooks/sip resolves ownerDid from To dedicated number and emits <Gather>
    const sip = await app.request('/webhooks/sip', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'From=%2B15559998888&To=%2B15552223333',
    });
    const sipXml = await sip.text();
    expect(sipXml).toContain('<Gather');
    expect(sipXml).toContain('Press 1 0 1 for Show Line');
    expect(sipXml).not.toContain('bad.webm');

    // Caller presses 101 -> routed to p_show recording webhook
    const input = await app.request(`/webhooks/twilio/handle-input?ownerDid=${encodeURIComponent(ALICE_DID)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'Digits=101',
    });
    expect(await input.text()).toContain('promptPostId=p_show');

    // Recording webhook invokes onRecordingComplete with honest provenance
    const rec = await app.request(
      `/webhooks/twilio/record?ownerDid=${encodeURIComponent(ALICE_DID)}&promptPostId=p_show`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'From=%2B15559998888&RecordingUrl=https%3A%2F%2Fapi.twilio.com%2F2010-04-01%2FAccounts%2FAC1%2FRecordings%2FRE1&RecordingSid=RE1',
      },
    );
    expect(rec.status).toBe(200);
    expect(onRecordingComplete).toHaveBeenCalledWith(
      expect.objectContaining({
        ownerDid: ALICE_DID,
        promptPostId: 'p_show',
        recordingSid: 'RE1',
      }),
    );

    // Release succeeds for actual ownerDid
    const okRel = await app.request(
      xrpc(SWITCHBOARD_METHOD.releaseNumber),
      jsonPost({ sid: 'PN_ALICE', ownerDid: ALICE_DID }, VOXPOP_APP),
    );
    expect(await okRel.json()).toEqual({ released: true });
  });

  it('supports ForwardedFrom routing, custom allowBypassAction, recordMaxLengthSeconds, and verify-callback', async () => {
    const callbacks: { url: string; auth: string | null; body: Record<string, unknown> }[] = [];
    const callbackFetch = vi.fn<typeof fetch>(async (url, init) => {
      callbacks.push({
        url: String(url),
        auth: new Headers(init?.headers).get('authorization'),
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    const signCallback = vi.fn(async ({ audienceDid, lxm }: { audienceDid: string; lxm?: string }) => `jwt:${audienceDid}:${lxm ?? ''}`);
    const { app } = makeApp({ signCallback, callbackFetch });

    await app.request(
      xrpc(SWITCHBOARD_METHOD.putScreeningConfig),
      jsonPost(
        {
          ownerDid: ALICE_DID,
          ownerUid: 'u_alice',
          defaultTarget: { postId: 'p_alice', title: 'Alice Line' },
          localPhoneRules: [{ id: 'vip', action: 'allow', e164: '+15551112222' }],
          allowBypassAction: [{ type: 'dial', to: '+15550004444', timeoutSeconds: 20 }],
          recordMaxLengthSeconds: 60,
          forwardedPhone: '+15553334444',
          callback: {
            audienceDid: 'did:web:did.voxpop.audio',
            verificationUrl: 'https://voxpop.audio/xrpc/audio.voxpop.verifyCallback',
          },
        },
        DIALER_APP,
      ),
    );

    // ForwardedFrom routes to Alice and respects recordMaxLengthSeconds
    const fwdCall = await app.request('/webhooks/twilio/voice', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'From=%2B15559990000&To=%2B15558887777&ForwardedFrom=%2B15553334444',
    });
    const fwdXml = await fwdCall.text();
    expect(fwdXml).toContain('Alice Line');
    expect(fwdXml).toContain('maxLength="60"');

    // allow_bypass with STIR A compiles allowBypassAction DSL into TwiML
    const vipCall = await app.request(`/webhooks/twilio/voice?ownerDid=${encodeURIComponent(ALICE_DID)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'From=%2B15551112222&StirVerstat=TN-Validation-Passed-A',
    });
    expect(await vipCall.text()).toContain('<Dial timeout="20"><Number>+15550004444</Number></Dial>');

    // verify-callback succeeds when ForwardedFrom matches
    const okVerify = await app.request('/webhooks/twilio/verify-callback', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'Called=%2B15558887777&ForwardedFrom=%2B15553334444',
    });
    expect(okVerify.status).toBe(200);
    expect(callbacks[0]).toEqual({
      url: 'https://voxpop.audio/xrpc/audio.voxpop.verifyCallback',
      auth: 'Bearer jwt:did:web:did.voxpop.audio:audio.voxpop.verifyCallback',
      body: { ownerDid: ALICE_DID, ownerUid: 'u_alice', verified: true },
    });

    // verify-callback reports failure when ForwardedFrom mismatches
    await app.request(`/webhooks/twilio/verify-callback?ownerDid=${encodeURIComponent(ALICE_DID)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'Called=%2B15558887777&ForwardedFrom=%2B15550000000',
    });
    expect(callbacks[1]?.body).toEqual({
      ownerDid: ALICE_DID,
      ownerUid: 'u_alice',
      verified: false,
      failureReason: 'forwarded_from_mismatch',
    });
  });

  it('handles getCallerVerification preview and inbound SMS YES confirmation callback', async () => {
    const now = new Date('2026-12-30T00:00:00.000Z');
    const smsCallbacks: Record<string, unknown>[] = [];
    const callbackFetch = vi.fn<typeof fetch>(async (_url, init) => {
      smsCallbacks.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response('{}', { status: 200 });
    });
    const signCallback = vi.fn(async () => 'sms-jwt');
    const { app, store } = makeApp({ now: () => now, callbackFetch, signCallback });

    await app.request(
      xrpc(SWITCHBOARD_METHOD.putScreeningConfig),
      jsonPost(
        {
          ownerDid: ALICE_DID,
          defaultTarget: null,
          callback: {
            audienceDid: 'did:web:did.voxpop.audio',
            smsConfirmUrl: 'https://voxpop.audio/api/sms-confirm',
          },
        },
        DIALER_APP,
      ),
    );

    const issued = await readJson<{ suppressed: boolean; token: string }>(
      await app.request(
        xrpc(SWITCHBOARD_METHOD.issueCallerVerification),
        jsonPost(
          {
            phone: '+15554445555',
            unverifiedUid: 'unv_caller_1',
            promptPostId: 'prompt_1',
            creatorHandle: 'alice.bsky.social',
            replyPostId: 'reply_1',
            ownerDid: ALICE_DID,
          },
          VOXPOP_APP,
        ),
      ),
    );
    expect(issued.suppressed).toBe(false);

    // Read-only preview returns pending without consuming token
    const preview1 = await readJson(
      await app.request(xrpc(SWITCHBOARD_METHOD.getCallerVerification), jsonPost({ token: issued.token }, DIALER_APP)),
    );
    expect(preview1).toEqual({
      status: 'pending',
      creatorHandle: 'alice.bsky.social',
      promptPostId: 'prompt_1',
      replyPostId: 'reply_1',
    });

    // SMS YES confirms verification, upgrades binding to sms_confirmation, and posts signed callback
    const smsRes = await app.request('/webhooks/twilio/sms', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'From=%2B15554445555&Body=YES',
    });
    expect(await smsRes.text()).toContain('Thank you! Your phone number has been verified.');
    expect(smsCallbacks).toEqual([
      {
        uid: 'unv_caller_1',
        promptPostId: 'prompt_1',
        replyPostId: 'reply_1',
        verifiedAt: now.toISOString(),
      },
    ]);
    const binding = await store.getBindingByUid('unv_caller_1');
    expect(binding?.phoneVerificationMethod).toBe('sms_confirmation');

    // Preview now reports verified
    const preview2 = await readJson(
      await app.request(xrpc(SWITCHBOARD_METHOD.getCallerVerification), jsonPost({ token: issued.token }, DIALER_APP)),
    );
    expect(preview2.status).toBe('verified');
  });

  it('handles sendOtp and verifyOtp with geo-allowlist, providerCode errors, and atomic sms_otp binding', async () => {
    const { TwilioVerifyError } = await import('./twilio/verify');
    const verifyClient: TwilioVerifyClient = {
      sendVerification: vi.fn(async ({ to }: { to: string }) => {
        if (to === '+15550006020') {
          throw new TwilioVerifyError(400, 60205, 'SMS is not supported by landline phone number');
        }
        return { status: 'pending' };
      }),
      checkVerification: vi.fn(async ({ code }: { code: string }) =>
        code === '123456' ? { approved: true, status: 'approved' } : { approved: false, status: 'pending' },
      ),
    };
    const { app, store } = makeApp({ verifyClient });

    // Non-provision caller denied
    const denied = await app.request(
      xrpc(SWITCHBOARD_METHOD.sendOtp),
      jsonPost({ to: '+15551234567' }, DIALER_APP),
    );
    expect(denied.status).toBe(403);

    // Geo-blocked destination
    const geo = await app.request(
      xrpc(SWITCHBOARD_METHOD.sendOtp),
      jsonPost({ to: '+442079460958' }, VOXPOP_APP),
    );
    expect(geo.status).toBe(403);
    expect((await readJson<{ error: string }>(geo)).error).toBe('GeoBlocked');

    // Provider error preserves numeric providerCode
    const landline = await app.request(
      xrpc(SWITCHBOARD_METHOD.sendOtp),
      jsonPost({ to: '+15550006020' }, VOXPOP_APP),
    );
    expect(landline.status).toBe(400);
    expect(await readJson(landline)).toMatchObject({
      error: 'VerifyError',
      providerCode: 60205,
    });

    // Success sendOtp
    const sent = await app.request(
      xrpc(SWITCHBOARD_METHOD.sendOtp),
      jsonPost({ to: '+15551234567', channel: 'sms' }, VOXPOP_APP),
    );
    expect(await readJson(sent)).toEqual({ status: 'pending' });

    // Wrong code does not bind
    const badCode = await app.request(
      xrpc(SWITCHBOARD_METHOD.verifyOtp),
      jsonPost({ to: '+15551234567', code: '000000', bind: { uid: 'u_otp', did: ALICE_DID } }, VOXPOP_APP),
    );
    expect(await readJson(badCode)).toEqual({ approved: false, status: 'pending' });
    expect(await store.getBindingByUid('u_otp')).toBeNull();

    // Approved code atomically binds with sms_otp
    const goodCode = await app.request(
      xrpc(SWITCHBOARD_METHOD.verifyOtp),
      jsonPost({ to: '+15551234567', code: '123456', bind: { uid: 'u_otp', did: ALICE_DID } }, VOXPOP_APP),
    );
    const goodJson = await readJson<{ approved: boolean; status: string; binding?: { verificationMethod: string } }>(goodCode);
    expect(goodJson.approved).toBe(true);
    expect(goodJson.binding?.verificationMethod).toBe('sms_otp');
    expect((await store.getBindingByUid('u_otp'))?.phoneVerificationMethod).toBe('sms_otp');
  });
});
