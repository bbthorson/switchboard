import { z } from 'zod';

const VerifyResponseSchema = z.object({
  status: z.string().min(1),
});

const TwilioErrorBodySchema = z.object({
  code: z.number().int().optional(),
  message: z.string().optional(),
});

export class TwilioVerifyError extends Error {
  constructor(
    public readonly httpStatus: number,
    public readonly providerCode: number | undefined,
    message: string,
  ) {
    super(message);
    this.name = 'TwilioVerifyError';
  }
}

export interface TwilioVerifyClient {
  sendVerification(input: { to: string; channel?: 'sms' }): Promise<{ status: string }>;
  checkVerification(input: { to: string; code: string }): Promise<{ approved: boolean; status: string }>;
}

export interface CreateTwilioVerifyClientOptions {
  accountSid: string;
  authToken: string;
  serviceSid: string;
  fetchImpl?: typeof globalThis.fetch;
}

/**
 * Zero-SDK pure-fetch Twilio Verify v2 client.
 * Never logs raw destination phone numbers or verification codes.
 */
export function createTwilioVerifyClient(opts: CreateTwilioVerifyClientOptions): TwilioVerifyClient {
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  const authHeader = `Basic ${btoa(`${opts.accountSid}:${opts.authToken}`)}`;
  const baseUrl = `https://verify.twilio.com/v2/Services/${encodeURIComponent(opts.serviceSid)}`;

  async function postForm(path: string, params: Record<string, string>, eventName: string): Promise<{ status: string }> {
    let res: Response;
    try {
      res = await fetchFn(`${baseUrl}/${path}`, {
        method: 'POST',
        headers: {
          authorization: authHeader,
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams(params).toString(),
        signal: AbortSignal.timeout(10_000),
      });
    } catch (err) {
      console.warn(JSON.stringify({ event: `${eventName}_error`, error: String(err) }));
      throw new TwilioVerifyError(502, undefined, 'Twilio Verify request failed');
    }

    const rawBody: unknown = await res.json().catch(() => null);
    if (!res.ok) {
      const errBody = TwilioErrorBodySchema.safeParse(rawBody);
      const providerCode = errBody.data?.code;
      const message = errBody.data?.message ?? `Twilio Verify returned HTTP ${res.status}`;
      console.warn(JSON.stringify({ event: `${eventName}_failed`, status: res.status, providerCode }));
      throw new TwilioVerifyError(res.status, providerCode, message);
    }

    const parsed = VerifyResponseSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new TwilioVerifyError(502, undefined, 'Unexpected response from Twilio Verify');
    }
    return { status: parsed.data.status };
  }

  return {
    async sendVerification(input) {
      return postForm(
        'Verifications',
        { To: input.to, Channel: input.channel ?? 'sms' },
        'twilio_verify_send',
      );
    },

    async checkVerification(input) {
      const result = await postForm(
        'VerificationCheck',
        { To: input.to, Code: input.code },
        'twilio_verify_check',
      );
      return {
        approved: result.status === 'approved',
        status: result.status,
      };
    },
  };
}
