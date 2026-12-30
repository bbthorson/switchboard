import { z } from 'zod';

export interface LineTypeLookupResult {
  lineType: string | null;
  carrier: string | null;
  mobileCountryCode: string | null;
  mobileNetworkCode: string | null;
}

export interface ProvisionedNumber {
  sid: string;
  phoneNumber: string;
}

/**
 * Pure-fetch Twilio REST client (zero Node SDKs / zero axios).
 */
export interface TwilioRestClient {
  lookupLineType(phone: string): Promise<LineTypeLookupResult>;
  sendSms(input: { to: string; body: string; from?: string }): Promise<boolean>;
  provisionNumber(input: { ownerTag: string; voiceUrl: string; country?: string }): Promise<ProvisionedNumber>;
  releaseNumber(input: { sid: string; expectedOwnerTag: string }): Promise<void>;
  placeCall(input: { to: string; from?: string; url: string }): Promise<{ callSid: string }>;
}

const LookupV2Schema = z.object({
  line_type_intelligence: z
    .object({
      type: z.string().nullable().optional(),
      carrier_name: z.string().nullable().optional(),
      mobile_country_code: z.string().nullable().optional(),
      mobile_network_code: z.string().nullable().optional(),
    })
    .nullable()
    .optional(),
});

const AvailableNumbersSchema = z.object({
  available_phone_numbers: z.array(z.object({ phone_number: z.string() })),
});

const IncomingNumberSchema = z.object({
  sid: z.string(),
  phone_number: z.string(),
  friendly_name: z.string().optional(),
});

const CallCreateSchema = z.object({
  sid: z.string(),
});

export interface CreateTwilioRestClientOptions {
  accountSid: string;
  authToken: string;
  fromNumber?: string;
  fetchImpl?: typeof globalThis.fetch;
}

export function friendlyNameForOwner(ownerTag: string): string {
  return `Switchboard ${ownerTag}`;
}

/**
 * Labels that prove `ownerTag` owns a number. Vox Pop's retired telephony service
 * bought numbers as `VoxPop <uid>` before Switchboard took over the same account.
 */
function isOwnedBy(friendlyName: string | undefined, ownerTag: string): boolean {
  return friendlyName === friendlyNameForOwner(ownerTag) || friendlyName === `VoxPop ${ownerTag}`;
}

export function createTwilioRestClient(opts: CreateTwilioRestClientOptions): TwilioRestClient {
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  const authHeader = `Basic ${btoa(`${opts.accountSid}:${opts.authToken}`)}`;
  const apiBase = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(opts.accountSid)}`;

  return {
    async lookupLineType(phone) {
      try {
        const res = await fetchFn(
          `https://lookups.twilio.com/v2/PhoneNumbers/${encodeURIComponent(phone)}?Fields=line_type_intelligence`,
          {
            method: 'GET',
            headers: { authorization: authHeader },
            signal: AbortSignal.timeout(10_000),
          },
        );
        if (!res.ok) {
          console.warn(JSON.stringify({ event: 'twilio_lookup_failed', status: res.status }));
          return { lineType: null, carrier: null, mobileCountryCode: null, mobileNetworkCode: null };
        }
        const parsed = LookupV2Schema.safeParse(await res.json());
        const lti = parsed.success ? parsed.data.line_type_intelligence : null;
        return {
          lineType: lti?.type ?? null,
          carrier: lti?.carrier_name ?? null,
          mobileCountryCode: lti?.mobile_country_code ?? null,
          mobileNetworkCode: lti?.mobile_network_code ?? null,
        };
      } catch (err) {
        console.warn(JSON.stringify({ event: 'twilio_lookup_error', error: String(err) }));
        return { lineType: null, carrier: null, mobileCountryCode: null, mobileNetworkCode: null };
      }
    },

    async sendSms(input) {
      const from = input.from ?? opts.fromNumber;
      if (!from) return false;
      try {
        const res = await fetchFn(`${apiBase}/Messages.json`, {
          method: 'POST',
          headers: {
            authorization: authHeader,
            'content-type': 'application/x-www-form-urlencoded',
          },
          body: new URLSearchParams({ To: input.to, From: from, Body: input.body }).toString(),
          signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) {
          console.warn(JSON.stringify({ event: 'twilio_sms_failed', status: res.status }));
          return false;
        }
        return true;
      } catch (err) {
        console.warn(JSON.stringify({ event: 'twilio_sms_error', error: String(err) }));
        return false;
      }
    },

    async provisionNumber(input) {
      const country = input.country ?? 'US';
      const availRes = await fetchFn(
        `${apiBase}/AvailablePhoneNumbers/${encodeURIComponent(country)}/Local.json?VoiceEnabled=true&PageSize=1`,
        {
          method: 'GET',
          headers: { authorization: authHeader },
          signal: AbortSignal.timeout(10_000),
        },
      );
      if (!availRes.ok) {
        throw new Error(`Twilio available numbers lookup failed with HTTP ${availRes.status}`);
      }
      const avail = AvailableNumbersSchema.parse(await availRes.json());
      const candidate = avail.available_phone_numbers[0]?.phone_number;
      if (!candidate) {
        throw new Error(`No Twilio numbers available for provisioning in ${country}`);
      }

      const buyRes = await fetchFn(`${apiBase}/IncomingPhoneNumbers.json`, {
        method: 'POST',
        headers: {
          authorization: authHeader,
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          PhoneNumber: candidate,
          VoiceUrl: input.voiceUrl,
          VoiceMethod: 'POST',
          FriendlyName: friendlyNameForOwner(input.ownerTag),
        }).toString(),
        signal: AbortSignal.timeout(10_000),
      });
      if (!buyRes.ok) {
        throw new Error(`Twilio number purchase failed with HTTP ${buyRes.status}`);
      }
      const purchased = IncomingNumberSchema.parse(await buyRes.json());
      return { sid: purchased.sid, phoneNumber: purchased.phone_number };
    },

    async releaseNumber(input) {
      const fetchRes = await fetchFn(`${apiBase}/IncomingPhoneNumbers/${encodeURIComponent(input.sid)}.json`, {
        method: 'GET',
        headers: { authorization: authHeader },
        signal: AbortSignal.timeout(10_000),
      });
      if (!fetchRes.ok) {
        throw new Error(`Twilio number fetch failed with HTTP ${fetchRes.status}`);
      }
      const number = IncomingNumberSchema.parse(await fetchRes.json());
      if (!isOwnedBy(number.friendly_name, input.expectedOwnerTag)) {
        throw new Error('Refusing to release a Twilio number that does not belong to this owner');
      }

      const delRes = await fetchFn(`${apiBase}/IncomingPhoneNumbers/${encodeURIComponent(input.sid)}.json`, {
        method: 'DELETE',
        headers: { authorization: authHeader },
        signal: AbortSignal.timeout(10_000),
      });
      if (!delRes.ok && delRes.status !== 204) {
        throw new Error(`Twilio number release failed with HTTP ${delRes.status}`);
      }
    },

    async placeCall(input) {
      const from = input.from ?? opts.fromNumber;
      if (!from) throw new Error('Twilio `from` phone number is not configured');
      const res = await fetchFn(`${apiBase}/Calls.json`, {
        method: 'POST',
        headers: {
          authorization: authHeader,
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({ To: input.to, From: from, Url: input.url, Method: 'POST' }).toString(),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {
        throw new Error(`Twilio call creation failed with HTTP ${res.status}`);
      }
      const call = CallCreateSchema.parse(await res.json());
      return { callSid: call.sid };
    },
  };
}
