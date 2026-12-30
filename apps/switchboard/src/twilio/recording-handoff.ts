import { maskPhoneNumber, normalizeE164 } from '@phonicfactory/switchboard-shared';
import type { RecordingCompleteEvent } from '../app';
import { deriveLxmFromUrl } from '../auth/signing-key';
import { hashPhone } from '../phone-hash';
import type { SwitchboardStore } from '../store';
import { fetchTwilioRecording } from './recording';

export interface RecordingHandoffOptions {
  store: SwitchboardStore;
  accountSid: string;
  authToken: string;
  phoneHashPepper?: string;
  signCallback: (opts: { audienceDid: string; lxm?: string }) => Promise<string>;
  fetchImpl?: typeof globalThis.fetch;
  retryDelaysMs?: number[];
}

/**
 * Creates an `onRecordingComplete` handler that downloads Twilio recordings
 * using Switchboard's credentials and delivers them via signed multipart POST
 * to the owner's configured `callback.recordingUrl`.
 */
export function createRecordingHandoffHandler(opts: RecordingHandoffOptions) {
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;

  return async (event: RecordingCompleteEvent): Promise<void> => {
    const config = await opts.store.getScreeningConfigByDid(event.ownerDid);
    const recordingCallbackUrl = config?.callback?.recordingUrl;
    if (!config?.callback || !recordingCallbackUrl) return;

    const audioBlob = await fetchTwilioRecording(event.recordingUrl, {
      accountSid: opts.accountSid,
      authToken: opts.authToken,
      fetchImpl: opts.fetchImpl,
      retryDelaysMs: opts.retryDelaysMs,
    });

    const lxm = deriveLxmFromUrl(recordingCallbackUrl);
    const jwt = await opts.signCallback({
      audienceDid: config.callback.audienceDid,
      ...(lxm ? { lxm } : {}),
    });

    const phoneHash = event.callerPhone ? await hashPhone(event.callerPhone, opts.phoneHashPepper) : undefined;
    const maskedPhone = event.callerPhone ? maskPhoneNumber(event.callerPhone) : undefined;
    const normalizedCaller =
      config.callback.includeCallerE164 === true && event.callerPhone
        ? (normalizeE164(event.callerPhone) ?? event.callerPhone)
        : undefined;

    const metadata = {
      ownerDid: event.ownerDid,
      ...(config.ownerUid ? { ownerUid: config.ownerUid } : {}),
      targetId: event.promptPostId,
      ...(event.recordingSid ? { recordingSid: event.recordingSid } : {}),
      ...(phoneHash ? { phoneHash } : {}),
      ...(maskedPhone ? { maskedPhone } : {}),
      provenance: event.provenance,
      ...(normalizedCaller ? { callerE164: normalizedCaller } : {}),
    };

    const form = new FormData();
    form.append('audio', audioBlob, `${event.recordingSid ?? 'recording'}.mp3`);
    form.append('metadata', JSON.stringify(metadata));

    const idempotencyKey = event.recordingSid ?? event.recordingUrl;
    let lastError: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await fetchFn(recordingCallbackUrl, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${jwt}`,
            'Idempotency-Key': idempotencyKey,
          },
          body: form,
          signal: AbortSignal.timeout(30_000),
        });
        if (res.ok) return;
        if (res.status < 500) {
          throw new Error(`Recording callback returned HTTP ${res.status}`);
        }
        lastError = new Error(`Recording callback returned HTTP ${res.status}`);
      } catch (err) {
        if (err instanceof Error && /^Recording callback returned HTTP 4/.test(err.message)) {
          throw err;
        }
        lastError = err;
      }
    }
    throw lastError instanceof Error ? lastError : new Error('Recording callback delivery failed');
  };
}
