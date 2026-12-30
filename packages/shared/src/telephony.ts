import { z } from 'zod';
import { BindPhoneOutputSchema, DidSchema } from './identity';

/**
 * Mask a phone number for logs and UI so full digits never appear in plain text.
 * Keeps at most the last 4 digits.
 */
export function maskPhoneNumber(phone: string): string {
  const trimmed = phone.trim();
  const digits = trimmed.replace(/\D/g, '');
  if (digits.length === 0) return '***';
  if (digits.length <= 4) return `***${digits}`;
  return `***${digits.slice(-4)}`;
}

/** Default geo-permission allowlist: NANP (`+1`) only. Never open by default. */
export const DEFAULT_ALLOWED_CALLING_CODES = ['1'] as const;

export function allowedCallingCodes(raw?: string): string[] {
  if (!raw) return [...DEFAULT_ALLOWED_CALLING_CODES];
  const codes = raw
    .split(',')
    .map((entry) => entry.trim().replace(/^\+/, ''))
    .filter((entry) => /^\d{1,4}$/.test(entry));
  return codes.length > 0 ? codes : [...DEFAULT_ALLOWED_CALLING_CODES];
}

/**
 * Checks whether outbound voice or SMS traffic may target `phoneNumber`.
 * Strict E.164 shape required; defaults to NANP (`+1`) when `rawAllowedCodes` is unset.
 */
export function isAllowedDestination(phoneNumber: string | undefined, rawAllowedCodes?: string): boolean {
  if (!phoneNumber) return false;
  const trimmed = phoneNumber.trim();
  if (!/^\+[1-9]\d{6,14}$/.test(trimmed)) return false;
  const digits = trimmed.slice(1);
  return allowedCallingCodes(rawAllowedCodes).some((code) => digits.startsWith(code));
}

export interface CarrierInfo {
  id: string;
  name: string;
  conditionalCodes: { label: string; code: string }[];
  unconditionalCode: string;
  deactivateCode: string;
  notes?: string;
}

export const CARRIERS: CarrierInfo[] = [
  {
    id: 'verizon',
    name: 'Verizon',
    conditionalCodes: [{ label: 'Busy / No Answer / Unreachable', code: '*71{number}' }],
    unconditionalCode: '*72{number}',
    deactivateCode: '*73',
    notes: 'Wi-Fi Calling may block USSD codes. Disable it temporarily if the code fails.',
  },
  {
    id: 'att',
    name: 'AT&T',
    conditionalCodes: [{ label: 'All conditional (busy, no answer, unreachable)', code: '*004*{number}#' }],
    unconditionalCode: '*21*{number}#',
    deactivateCode: '##21#',
    notes: 'Wi-Fi Calling may block USSD codes. Disable it temporarily if the code fails.',
  },
  {
    id: 'tmobile',
    name: 'T-Mobile',
    conditionalCodes: [
      { label: 'No answer (ring timeout)', code: '**61*{number}#' },
      { label: 'Busy', code: '**67*{number}#' },
      { label: 'Unreachable', code: '**62*{number}#' },
    ],
    unconditionalCode: '*21*{number}#',
    deactivateCode: '#21#',
  },
  {
    id: 'uscellular',
    name: 'US Cellular',
    conditionalCodes: [
      { label: 'Busy', code: '*90{number}' },
      { label: 'No answer', code: '*92{number}' },
    ],
    unconditionalCode: '*72{number}',
    deactivateCode: '*73',
  },
];

const CARRIER_PATTERNS: [RegExp, string][] = [
  [/verizon/i, 'verizon'],
  [/at&t|at ?& ?t|cingular/i, 'att'],
  [/t-?mobile|metro ?by ?t-?mobile|metro ?pcs/i, 'tmobile'],
  [/u\.?s\.?\s*cellular/i, 'uscellular'],
];

export const CarrierInfoSchema = z.object({
  id: z.string(),
  name: z.string(),
  conditionalCodes: z.array(z.object({ label: z.string(), code: z.string() })),
  unconditionalCode: z.string(),
  deactivateCode: z.string(),
  notes: z.string().optional(),
});

export const ForwardingInstructionsSchema = z.object({
  carrier: CarrierInfoSchema.nullable(),
  steps: z.array(z.string()),
  isKnownCarrier: z.boolean(),
});
export type ForwardingInstructions = z.infer<typeof ForwardingInstructionsSchema>;

export function resolveCarrier(carrierName: string | null): CarrierInfo | null {
  if (!carrierName) return null;
  for (const [pattern, carrierId] of CARRIER_PATTERNS) {
    if (pattern.test(carrierName)) {
      return CARRIERS.find((c) => c.id === carrierId) ?? null;
    }
  }
  return null;
}

export function getForwardingInstructions(
  carrierName: string | null,
  forwardingNumber: string,
  appName = 'Switchboard',
): ForwardingInstructions {
  const carrier = resolveCarrier(carrierName);
  if (!carrier) {
    return {
      carrier: null,
      isKnownCarrier: false,
      steps: [
        `Contact your carrier and ask to set up conditional call forwarding to ${forwardingNumber}.`,
        'Request forwarding for: busy, no answer, and unreachable.',
        'Once enabled, come back here to verify the setup.',
      ],
    };
  }

  const steps: string[] = [`Open your Phone app and dial the codes below to forward missed calls to ${appName}.`];
  for (const cond of carrier.conditionalCodes) {
    steps.push(`${cond.label}: dial ${cond.code.replace('{number}', forwardingNumber)}`);
  }
  if (carrier.notes) steps.push(`Note: ${carrier.notes}`);
  steps.push(`To disable forwarding later, dial ${carrier.deactivateCode}`);
  return { carrier, isKnownCarrier: true, steps };
}

export const LookupPhoneInputSchema = z.object({
  phone: z.string().trim().min(1).max(32),
  forwardingNumber: z.string().trim().min(1).max(32).optional(),
  appName: z.string().trim().min(1).max(64).optional(),
});
export type LookupPhoneInput = z.infer<typeof LookupPhoneInputSchema>;

export const LookupPhoneOutputSchema = z.object({
  lineType: z.string().nullable(),
  carrier: z.string().nullable(),
  mobileCountryCode: z.string().nullable(),
  mobileNetworkCode: z.string().nullable(),
  forwardingInstructions: ForwardingInstructionsSchema.optional(),
});
export type LookupPhoneOutput = z.infer<typeof LookupPhoneOutputSchema>;

export const SendSmsInputSchema = z.object({
  to: z.string().trim().min(1).max(32),
  body: z.string().min(1).max(1600),
  stirVerstat: z.string().optional(),
});
export type SendSmsInput = z.infer<typeof SendSmsInputSchema>;

export const SendSmsOutputSchema = z.object({
  sent: z.boolean(),
  suppressedReason: z.enum(['stir_failed', 'sms_opted_out', 'geo_blocked', 'not_configured', 'provider_error']).optional(),
});
export type SendSmsOutput = z.infer<typeof SendSmsOutputSchema>;

export const ProvisionNumberInputSchema = z.object({
  ownerDid: DidSchema,
  ownerUid: z.string().min(1).max(128).optional(),
  country: z.string().regex(/^[A-Z]{2}$/).default('US'),
});
export type ProvisionNumberInput = z.infer<typeof ProvisionNumberInputSchema>;

export const ProvisionNumberOutputSchema = z.object({
  sid: z.string().min(1),
  phoneNumber: z.string().min(1),
  ownerDid: DidSchema,
});
export type ProvisionNumberOutput = z.infer<typeof ProvisionNumberOutputSchema>;

export const ReleaseNumberInputSchema = z.object({
  sid: z.string().min(1).max(128),
  ownerDid: DidSchema,
  ownerUid: z.string().min(1).max(128).optional(),
});
export type ReleaseNumberInput = z.infer<typeof ReleaseNumberInputSchema>;

export const ReleaseNumberOutputSchema = z.object({
  released: z.boolean(),
});
export type ReleaseNumberOutput = z.infer<typeof ReleaseNumberOutputSchema>;

export const PlaceCallInputSchema = z.object({
  to: z.string().trim().min(1).max(32),
  from: z.string().trim().min(1).max(32).optional(),
  callbackUrl: z.string().url().refine((u) => u.startsWith('https://'), 'callbackUrl must use https://'),
});
export type PlaceCallInput = z.infer<typeof PlaceCallInputSchema>;

export const PlaceCallOutputSchema = z.object({
  callSid: z.string().min(1),
});
export type PlaceCallOutput = z.infer<typeof PlaceCallOutputSchema>;

const E164Schema = z.string().trim().regex(/^\+[1-9]\d{6,14}$/, 'must be a valid E.164 phone number');

export const SendOtpInputSchema = z.object({
  to: E164Schema,
  channel: z.enum(['sms']).optional(),
});
export type SendOtpInput = z.infer<typeof SendOtpInputSchema>;

export const SendOtpOutputSchema = z.object({
  status: z.string().min(1),
});
export type SendOtpOutput = z.infer<typeof SendOtpOutputSchema>;

export const VerifyOtpInputSchema = z.object({
  to: E164Schema,
  code: z.string().trim().min(4).max(12),
  bind: z
    .object({
      uid: z.string().min(1).max(128),
      did: DidSchema.optional(),
    })
    .optional(),
});
export type VerifyOtpInput = z.infer<typeof VerifyOtpInputSchema>;

export const VerifyOtpOutputSchema = z.object({
  approved: z.boolean(),
  status: z.string().min(1),
  binding: BindPhoneOutputSchema.optional(),
});
export type VerifyOtpOutput = z.infer<typeof VerifyOtpOutputSchema>;
