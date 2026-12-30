export const RECORDING_MIME_TYPE = 'audio/mpeg';
const DEFAULT_FETCH_TIMEOUT_MS = 30_000;
const DEFAULT_RETRY_DELAYS_MS = [500, 1500, 3000];

export class RecordingFetchError extends Error {
  constructor(
    public readonly status: number | null,
    message: string,
  ) {
    super(message);
    this.name = 'RecordingFetchError';
  }
}

export interface FetchTwilioRecordingOptions {
  accountSid: string;
  authToken: string;
  fetchImpl?: typeof globalThis.fetch;
  timeoutMs?: number;
  retryDelaysMs?: number[];
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Downloads a Twilio recording as an `audio/mpeg` Blob.
 * Enforces strict SSRF & credential-scope guards: `https:`, hostname
 * `api.twilio.com`, and pathname containing `/Accounts/<accountSid>/Recordings/`.
 * Retries on 404, empty 200 body, and transient transport errors.
 */
export async function fetchTwilioRecording(
  recordingUrl: string,
  opts: FetchTwilioRecordingOptions,
): Promise<Blob> {
  const { accountSid, authToken } = opts;
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const retryDelaysMs = opts.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const maxAttempts = retryDelaysMs.length + 1;

  let parsed: URL;
  try {
    parsed = new URL(recordingUrl);
  } catch {
    throw new RecordingFetchError(400, 'Invalid recording URL');
  }
  if (parsed.protocol !== 'https:') {
    throw new RecordingFetchError(400, 'Recording URL must use HTTPS');
  }
  if (parsed.hostname !== 'api.twilio.com') {
    throw new RecordingFetchError(400, `Recording URL must be on api.twilio.com (got ${parsed.hostname})`);
  }
  if (!parsed.pathname.includes(`/Accounts/${accountSid}/Recordings/`)) {
    throw new RecordingFetchError(400, "Recording URL must point to a recording on this service's Twilio account");
  }

  const url = /\.(mp3|wav)$/i.test(recordingUrl) ? recordingUrl : `${recordingUrl}.mp3`;
  const authorization = `Basic ${btoa(`${accountSid}:${authToken}`)}`;

  let lastStatus: number | null = null;
  let lastError: unknown;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (attempt > 0) {
      const delay = retryDelaysMs[attempt - 1] ?? 0;
      if (delay > 0) await sleep(delay);
    }

    let res: Response;
    try {
      res = await fetchFn(url, {
        headers: { authorization },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      lastError = err;
      continue;
    }

    if (res.ok) {
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (bytes.byteLength === 0) {
        lastStatus = 200;
        continue;
      }
      return new Blob([bytes], { type: RECORDING_MIME_TYPE });
    }

    lastStatus = res.status;
    if (res.status !== 404) {
      throw new RecordingFetchError(res.status, `Twilio returned ${res.status} for the recording`);
    }
  }

  const cause = lastError instanceof Error ? `: ${lastError.message}` : '';
  throw new RecordingFetchError(
    lastStatus,
    lastStatus === null && lastError
      ? `Twilio recording could not be fetched after ${maxAttempts} attempts${cause}`
      : `Twilio recording was still unavailable after ${maxAttempts} attempts`,
  );
}
