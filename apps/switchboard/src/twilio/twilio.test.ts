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
});
