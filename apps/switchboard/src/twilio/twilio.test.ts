import { describe, expect, it, vi } from 'vitest';
import { isTwilioPlayable } from './playable-audio';
import { fetchTwilioRecording, RecordingFetchError } from './recording';
import { createTwilioRestClient, friendlyNameForOwner } from './rest';

describe('isTwilioPlayable', () => {
  it('accepts audio/mpeg and rejects unsupported types or errors', async () => {
    const okFetch = vi.fn<typeof fetch>(async () =>
      new Response(new Uint8Array([1]), { status: 206, headers: { 'content-type': 'audio/mpeg; charset=binary' } }),
    );
    expect(await isTwilioPlayable('https://cdn.example/a.mp3', { fetchImpl: okFetch })).toBe(true);

    const webmFetch = vi.fn<typeof fetch>(async () =>
      new Response(new Uint8Array([1]), { status: 200, headers: { 'content-type': 'video/webm' } }),
    );
    expect(await isTwilioPlayable('https://cdn.example/a.webm', { fetchImpl: webmFetch })).toBe(false);

    const errFetch = vi.fn<typeof fetch>(async () => new Response('nope', { status: 404 }));
    expect(await isTwilioPlayable('https://cdn.example/missing.mp3', { fetchImpl: errFetch })).toBe(false);
  });
});

describe('fetchTwilioRecording', () => {
  const sid = 'AC1234567890';
  const validUrl = `https://api.twilio.com/2010-04-01/Accounts/${sid}/Recordings/RE999`;

  it('rejects non-HTTPS, non-Twilio host, and wrong-account URLs', async () => {
    await expect(
      fetchTwilioRecording(`http://api.twilio.com/2010-04-01/Accounts/${sid}/Recordings/RE999`, {
        accountSid: sid,
        authToken: 'tok',
      }),
    ).rejects.toBeInstanceOf(RecordingFetchError);

    await expect(
      fetchTwilioRecording(`https://evil.example/2010-04-01/Accounts/${sid}/Recordings/RE999`, {
        accountSid: sid,
        authToken: 'tok',
      }),
    ).rejects.toBeInstanceOf(RecordingFetchError);

    await expect(
      fetchTwilioRecording('https://api.twilio.com/2010-04-01/Accounts/AC_OTHER/Recordings/RE999', {
        accountSid: sid,
        authToken: 'tok',
      }),
    ).rejects.toBeInstanceOf(RecordingFetchError);
  });

  it('appends .mp3 and retries on 404 and empty 200 body', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('', { status: 404 }))
      .mockResolvedValueOnce(new Response(new Uint8Array(0), { status: 200 }))
      .mockResolvedValueOnce(new Response(new Uint8Array([0x49, 0x44, 0x33]), { status: 200 }));

    const blob = await fetchTwilioRecording(validUrl, {
      accountSid: sid,
      authToken: 'tok',
      fetchImpl,
      retryDelaysMs: [0, 0],
    });
    expect(blob.type).toBe('audio/mpeg');
    expect(blob.size).toBe(3);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(String(fetchImpl.mock.calls[0]![0])).toBe(`${validUrl}.mp3`);
  });
});

describe('createTwilioRestClient', () => {
  it('refuses to release a number owned by someone else', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      new Response(JSON.stringify({ sid: 'PN1', phone_number: '+15550001111', friendly_name: 'Switchboard other' }), {
        status: 200,
      }),
    );
    const client = createTwilioRestClient({ accountSid: 'AC1', authToken: 'tok', fetchImpl });
    await expect(client.releaseNumber({ sid: 'PN1', expectedOwnerTag: 'alice' })).rejects.toThrow(/does not belong/);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('deletes a number when friendly_name matches owner tag', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            sid: 'PN1',
            phone_number: '+15550001111',
            friendly_name: friendlyNameForOwner('alice'),
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const client = createTwilioRestClient({ accountSid: 'AC1', authToken: 'tok', fetchImpl });
    await client.releaseNumber({ sid: 'PN1', expectedOwnerTag: 'alice' });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl.mock.calls[1]![1]?.method).toBe('DELETE');
  });

  it('deletes a number the retired Vox Pop telephony service bought for the same owner', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ sid: 'PN1', phone_number: '+15550001111', friendly_name: 'VoxPop alice' }), { status: 200 }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const client = createTwilioRestClient({ accountSid: 'AC1', authToken: 'tok', fetchImpl });
    await client.releaseNumber({ sid: 'PN1', expectedOwnerTag: 'alice' });
    expect(fetchImpl.mock.calls[1]![1]?.method).toBe('DELETE');
  });

  it.each(['VoxPop bob', 'VoxPop ', 'alice'])('refuses to delete a number labelled %j for alice', async (friendly_name) => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ sid: 'PN1', phone_number: '+15550001111', friendly_name }), { status: 200 }));
    const client = createTwilioRestClient({ accountSid: 'AC1', authToken: 'tok', fetchImpl });
    await expect(client.releaseNumber({ sid: 'PN1', expectedOwnerTag: 'alice' })).rejects.toThrow(/does not belong/);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe('compileCallActionsToTwiml', () => {
  it('compiles all CallAction variants with XML escaping, SIP vs Number dial, and stream params', async () => {
    const { compileCallActionsToTwiml } = await import('./twiml');
    const xml = compileCallActionsToTwiml([
      { type: 'say', text: 'Hello <Alice> & "Friends"' },
      { type: 'play', url: 'https://cdn.example/intro.mp3?a=1&b=2' },
      {
        type: 'gather',
        actionUrl: '/webhooks/twilio/handle-input?ownerDid=did:plc:abc',
        numDigits: 1,
        finishOnKey: '#',
        timeoutSeconds: 7,
        actions: [{ type: 'say', text: 'Press 1' }],
      },
      { type: 'record', actionUrl: '/rec', maxLengthSeconds: 90, playBeep: false },
      { type: 'dial', to: '+15551112222', callerId: '+15550009999', timeoutSeconds: 25 },
      { type: 'dial', to: 'sip:agent@sip.example.com' },
      { type: 'stream', url: 'wss://voice.example/ws', parameters: { room: 'a&b' } },
      { type: 'stream', url: 'wss://voice.example/plain' },
      { type: 'reject', reason: 'busy' },
      { type: 'hangup' },
    ]);

    expect(xml).toContain('<Say>Hello &lt;Alice&gt; &amp; &quot;Friends&quot;</Say>');
    expect(xml).toContain('<Play>https://cdn.example/intro.mp3?a=1&amp;b=2</Play>');
    expect(xml).toContain('<Gather input="dtmf" action="/webhooks/twilio/handle-input?ownerDid=did:plc:abc" method="POST" numDigits="1" finishOnKey="#" timeout="7"><Say>Press 1</Say></Gather>');
    expect(xml).toContain('<Record maxLength="90" playBeep="false" action="/rec"/>');
    expect(xml).toContain('<Dial callerId="+15550009999" timeout="25"><Number>+15551112222</Number></Dial>');
    expect(xml).toContain('<Dial><Sip>sip:agent@sip.example.com</Sip></Dial>');
    expect(xml).toContain('<Connect><Stream url="wss://voice.example/ws"><Parameter name="room" value="a&amp;b"/></Stream></Connect>');
    expect(xml).toContain('<Connect><Stream url="wss://voice.example/plain"/></Connect>');
    expect(xml).toContain('<Reject reason="busy"/>');
    expect(xml).toContain('<Hangup/>');
  });
});

describe('createTwilioVerifyClient', () => {
  it('sends and checks OTPs and propagates numeric providerCode on errors', async () => {
    const { createTwilioVerifyClient, TwilioVerifyError } = await import('./verify');
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ status: 'pending' }), { status: 201 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ status: 'approved' }), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ code: 60205, message: 'SMS is not supported by landline phone number' }), {
          status: 400,
        }),
      );

    const client = createTwilioVerifyClient({
      accountSid: 'AC123',
      authToken: 'tok',
      serviceSid: 'VA123',
      fetchImpl,
    });

    expect(await client.sendVerification({ to: '+15551234567' })).toEqual({ status: 'pending' });
    expect(String(fetchImpl.mock.calls[0]![0])).toBe('https://verify.twilio.com/v2/Services/VA123/Verifications');

    expect(await client.checkVerification({ to: '+15551234567', code: '123456' })).toEqual({
      approved: true,
      status: 'approved',
    });
    expect(String(fetchImpl.mock.calls[1]![0])).toBe('https://verify.twilio.com/v2/Services/VA123/VerificationCheck');

    await expect(client.sendVerification({ to: '+15551234567' })).rejects.toMatchObject({
      name: TwilioVerifyError.name,
      httpStatus: 400,
      providerCode: 60205,
    });
  });
});

describe('createRecordingHandoffHandler', () => {
  it('downloads mp3 and POSTs signed multipart form-data with Idempotency-Key and optional callerE164', async () => {
    const { MemoryStore } = await import('../store');
    const { createRecordingHandoffHandler } = await import('./recording-handoff');

    const store = new MemoryStore();
    await store.putScreeningConfig({
      ownerDid: 'did:plc:alice1234567890abcdef1234',
      ownerUid: 'u_alice',
      defaultTarget: null,
      options: [],
      bouncerListRules: [],
      localPhoneRules: [],
      callback: {
        audienceDid: 'did:web:did.voxpop.audio',
        recordingUrl: 'https://voxpop.audio/xrpc/audio.voxpop.ingestRecording',
        includeCallerE164: false,
      },
      updatedAt: Date.now(),
    });

    let capturedInit: RequestInit | undefined;
    const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
      if (String(url).startsWith('https://api.twilio.com/')) {
        return new Response(new Uint8Array([0x49, 0x44, 0x33]), { status: 200 });
      }
      capturedInit = init;
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const signCallback = vi.fn(async () => 'signed-jwt');
    const handler = createRecordingHandoffHandler({
      store,
      accountSid: 'AC123',
      authToken: 'tok',
      phoneHashPepper: 'pepper',
      signCallback,
      fetchImpl,
      retryDelaysMs: [0],
    });

    await handler({
      ownerDid: 'did:plc:alice1234567890abcdef1234',
      promptPostId: 'prompt_1',
      recordingUrl: 'https://api.twilio.com/2010-04-01/Accounts/AC123/Recordings/RE123',
      recordingSid: 'RE123',
      callerPhone: '+15551234567',
      provenance: { channel: 'phone', confidence: 'unverified', stirAttestation: 'none' },
    });

    expect(signCallback).toHaveBeenCalledWith({
      audienceDid: 'did:web:did.voxpop.audio',
      lxm: 'audio.voxpop.ingestRecording',
    });
    const headers = new Headers(capturedInit?.headers);
    expect(headers.get('authorization')).toBe('Bearer signed-jwt');
    expect(headers.get('Idempotency-Key')).toBe('RE123');
    const form = capturedInit?.body as FormData;
    const audio = form.get('audio') as Blob;
    expect(audio.type).toBe('audio/mpeg');
    const meta = JSON.parse(String(form.get('metadata'))) as Record<string, unknown>;
    expect(meta.ownerDid).toBe('did:plc:alice1234567890abcdef1234');
    expect(meta.targetId).toBe('prompt_1');
    expect(meta.recordingSid).toBe('RE123');
    expect(meta.maskedPhone).toBe('***4567');
    expect(meta.callerE164).toBeUndefined();

    // Now opt into includeCallerE164
    await store.putScreeningConfig({
      ownerDid: 'did:plc:alice1234567890abcdef1234',
      ownerUid: 'u_alice',
      defaultTarget: null,
      options: [],
      bouncerListRules: [],
      localPhoneRules: [],
      callback: {
        audienceDid: 'did:web:did.voxpop.audio',
        recordingUrl: 'https://voxpop.audio/xrpc/audio.voxpop.ingestRecording',
        includeCallerE164: true,
      },
      updatedAt: Date.now(),
    });
    await handler({
      ownerDid: 'did:plc:alice1234567890abcdef1234',
      promptPostId: 'prompt_1',
      recordingUrl: 'https://api.twilio.com/2010-04-01/Accounts/AC123/Recordings/RE124',
      recordingSid: 'RE124',
      callerPhone: '+15551234567',
      provenance: { channel: 'phone', confidence: 'unverified', stirAttestation: 'none' },
    });
    const meta2 = JSON.parse(String((capturedInit?.body as FormData).get('metadata'))) as Record<string, unknown>;
    expect(meta2.callerE164).toBe('+15551234567');
  });
});
