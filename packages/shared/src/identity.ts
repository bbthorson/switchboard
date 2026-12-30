import { z } from 'zod';

/**
 * Job 2 — Off-Protocol Identity Verification & Binding contract.
 * Preserves exact trust-tier semantics extracted from vox-pop.
 */
const IsoTimestampSchema = z.iso.datetime({ offset: true });

export const DidSchema = z.string().regex(/^did:[a-z]+:[a-zA-Z0-9._:%-]+$/, 'not a DID');
export type Did = z.infer<typeof DidSchema>;

export const IdentityConfidenceSchema = z.enum([
  'unverified',
  'carrier_attested',
  'sms_verified',
  'did_authenticated',
]);
export type IdentityConfidence = z.infer<typeof IdentityConfidenceSchema>;

export const IDENTITY_CONFIDENCE_RANK: Record<IdentityConfidence, number> = {
  unverified: 0,
  carrier_attested: 1,
  sms_verified: 2,
  did_authenticated: 3,
};

export const StirAttestationSchema = z.enum([
  'passed_a',
  'passed_b',
  'passed_c',
  'failed',
  'none',
]);
export type StirAttestation = z.infer<typeof StirAttestationSchema>;

export const PhoneVerificationMethodSchema = z.enum([
  'sms_otp',
  'sms_confirmation',
  'carrier_stir_a',
  'legacy_backfill',
]);
export type PhoneVerificationMethod = z.infer<typeof PhoneVerificationMethodSchema>;

export const OffProtocolChannelSchema = z.enum(['phone', 'email']);
export type OffProtocolChannel = z.infer<typeof OffProtocolChannelSchema>;

export const OffProtocolEvidenceSchema = z.object({
  stirVerstat: z.string().optional(),
  forwarded: z.boolean().optional(),
  smsVerifiedAt: IsoTimestampSchema.optional(),
});
export type OffProtocolEvidence = z.infer<typeof OffProtocolEvidenceSchema>;

export const ResolveOffProtocolIdentityInputSchema = z.object({
  channel: OffProtocolChannelSchema,
  identifier: z.string().min(1).max(256),
  evidence: OffProtocolEvidenceSchema.optional(),
  createUnverified: z.boolean().optional(),
});
export type ResolveOffProtocolIdentityInput = z.infer<typeof ResolveOffProtocolIdentityInputSchema>;

export const OffProtocolIdentityResolutionSchema = z.object({
  uid: z.string().optional(),
  did: z.string().optional(),
  confidence: IdentityConfidenceSchema,
  stirAttestation: StirAttestationSchema.optional(),
  forwarded: z.boolean().optional(),
  verifiedAt: IsoTimestampSchema.optional(),
  verificationMethod: PhoneVerificationMethodSchema.optional(),
  stale: z.boolean(),
  created: z.boolean().optional(),
});
export type OffProtocolIdentityResolution = z.infer<typeof OffProtocolIdentityResolutionSchema>;

export const ReplyCallerProvenanceSchema = z.object({
  channel: OffProtocolChannelSchema,
  confidence: IdentityConfidenceSchema,
  stirAttestation: StirAttestationSchema.optional(),
  forwarded: z.boolean().optional(),
  verifiedAt: IsoTimestampSchema.optional(),
});
export type ReplyCallerProvenance = z.infer<typeof ReplyCallerProvenanceSchema>;

export const BindPhoneInputSchema = z.object({
  uid: z.string().min(1).max(128),
  did: DidSchema.optional(),
  phone: z.string().min(1).max(64),
  method: PhoneVerificationMethodSchema,
  verifiedAt: IsoTimestampSchema.optional(),
});
export type BindPhoneInput = z.infer<typeof BindPhoneInputSchema>;

export const BindPhoneOutputSchema = z.object({
  uid: z.string(),
  did: z.string().optional(),
  verificationMethod: PhoneVerificationMethodSchema,
  verifiedAt: IsoTimestampSchema,
  downgradePrevented: z.boolean(),
});
export type BindPhoneOutput = z.infer<typeof BindPhoneOutputSchema>;

export const UnbindPhoneInputSchema = z.object({
  uid: z.string().min(1).max(128),
});
export type UnbindPhoneInput = z.infer<typeof UnbindPhoneInputSchema>;

export const UnbindPhoneOutputSchema = z.object({
  cleared: z.boolean(),
});
export type UnbindPhoneOutput = z.infer<typeof UnbindPhoneOutputSchema>;

export const IssueCallerVerificationInputSchema = z.object({
  phone: z.string().min(1).max(64),
  unverifiedUid: z.string().min(1).max(128),
  promptPostId: z.string().min(1).max(256),
  creatorHandle: z.string().max(256).optional(),
  replyPostId: z.string().max(256).optional(),
  ownerDid: DidSchema.optional(),
  stirVerstat: z.string().optional(),
  ttlSeconds: z.number().int().min(60).max(7 * 86_400).optional(),
});
export type IssueCallerVerificationInput = z.infer<typeof IssueCallerVerificationInputSchema>;

export const IssueCallerVerificationOutputSchema = z.object({
  suppressed: z.boolean(),
  reason: z.enum(['stir_failed', 'sms_opted_out']).optional(),
  token: z.string().optional(),
  expiresAt: IsoTimestampSchema.optional(),
});
export type IssueCallerVerificationOutput = z.infer<typeof IssueCallerVerificationOutputSchema>;

export const GetCallerVerificationInputSchema = z.object({
  token: z.string().min(1).max(256),
});
export type GetCallerVerificationInput = z.infer<typeof GetCallerVerificationInputSchema>;

export const CallerVerificationStatusSchema = z.enum(['pending', 'verified', 'expired', 'not_found']);
export type CallerVerificationStatus = z.infer<typeof CallerVerificationStatusSchema>;

export const GetCallerVerificationOutputSchema = z.object({
  status: CallerVerificationStatusSchema,
  creatorHandle: z.string().optional(),
  promptPostId: z.string().optional(),
  replyPostId: z.string().optional(),
});
export type GetCallerVerificationOutput = z.infer<typeof GetCallerVerificationOutputSchema>;

export const VerifyCallerTokenInputSchema = z.object({
  token: z.string().min(1).max(256),
  /** Optional DID to associate when upgrading the verified caller identity. */
  did: DidSchema.optional(),
});
export type VerifyCallerTokenInput = z.infer<typeof VerifyCallerTokenInputSchema>;

export const VerifyCallerTokenOutputSchema = z.object({
  verified: z.boolean(),
  uid: z.string().optional(),
  promptPostId: z.string().optional(),
  replyPostId: z.string().optional(),
  reason: z.enum(['not_found', 'expired', 'already_verified']).optional(),
});
export type VerifyCallerTokenOutput = z.infer<typeof VerifyCallerTokenOutputSchema>;

/** Decay window (days) for SMS-verified phone bindings (`sms_otp`, `sms_confirmation`, `legacy_backfill`). */
export const SMS_PHONE_BINDING_TTL_DAYS = 180;

/** Decay window (days) for carrier-only phone bindings (`carrier_stir_a`). */
export const CARRIER_PHONE_BINDING_TTL_DAYS = 90;

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * Normalize a phone number string to E.164 (`+<digits>`).
 * Returns `null` if the input does not contain 7..15 digits after stripping formatting.
 */
export function normalizeE164(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const hasPlus = trimmed.startsWith('+');
  const digits = trimmed.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) return null;
  if (!hasPlus && digits.length === 10) return `+1${digits}`;
  if (!hasPlus && digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  return `+${digits}`;
}

/**
 * Normalize Twilio's STIR/SHAKEN `StirVerstat` header into our canonical
 * attestation tier. Forwarded calls and carriers that strip the header yield
 * `'none'` — distinct from explicit `'failed'`.
 */
export function parseStirVerstat(stirVerstat?: string): StirAttestation {
  if (!stirVerstat) return 'none';
  const trimmed = stirVerstat.trim();
  if (trimmed === 'TN-Validation-Passed-A') return 'passed_a';
  if (trimmed === 'TN-Validation-Passed-B') return 'passed_b';
  if (trimmed === 'TN-Validation-Passed-C') return 'passed_c';
  if (trimmed.startsWith('TN-Validation-Failed')) return 'failed';
  return 'none';
}

/** True when `actual` satisfies or exceeds `required` in the confidence ladder. */
export function meetsConfidence(actual: IdentityConfidence, required: IdentityConfidence): boolean {
  return IDENTITY_CONFIDENCE_RANK[actual] >= IDENTITY_CONFIDENCE_RANK[required];
}

/**
 * True when a stored phone binding has exceeded its freshness window (or has no
 * verification timestamp). Carrier-only bindings decay after 90 days;
 * SMS-verified bindings decay after 180 days.
 */
export function isPhoneBindingStale(
  verifiedAt: Date | string | null | undefined,
  method: PhoneVerificationMethod | null | undefined,
  now: Date = new Date(),
): boolean {
  if (verifiedAt === null || verifiedAt === undefined) return true;
  const verifiedDate = verifiedAt instanceof Date ? verifiedAt : new Date(verifiedAt);
  if (Number.isNaN(verifiedDate.getTime())) return true;
  const ttlDays = method === 'carrier_stir_a' ? CARRIER_PHONE_BINDING_TTL_DAYS : SMS_PHONE_BINDING_TTL_DAYS;
  return now.getTime() - verifiedDate.getTime() > ttlDays * MS_PER_DAY;
}

/** Honest human-readable label describing how a reply's sender/caller was verified. */
export function callerProvenanceLabel(provenance: ReplyCallerProvenance): string {
  switch (provenance.confidence) {
    case 'did_authenticated':
      return 'Verified by Bluesky';
    case 'sms_verified':
      return 'Verified by text';
    case 'carrier_attested':
      return 'Verified by carrier';
    case 'unverified':
      return provenance.stirAttestation === 'failed'
        ? 'Unverified caller ID (attestation failed)'
        : 'Unverified caller ID';
  }
}
