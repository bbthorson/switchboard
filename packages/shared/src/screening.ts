import { z } from 'zod';
import { CallActionSchema } from './call-actions';
import { DidSchema } from './identity';

export const LIST_KEY_RE = /^[a-z][a-z0-9-]{0,31}:[a-z0-9][a-z0-9._-]{0,63}$/;
export const ListKeySchema = z.string().regex(LIST_KEY_RE, 'listKey must match "<namespace>:<name>"');

export const ScreeningDecisionReasonSchema = z.enum([
  'no_matching_rule',
  'bouncer_list_attested',
  'bouncer_list_blocked',
  'allowlist_attested',
  'allowlist_requires_stir_a',
  'allowlist_forwarded_stripped',
  'allowlist_stir_failed',
  'allowlist_binding_stale',
  'blocklist_matched',
  'blocklist_stir_failed',
]);
export type ScreeningDecisionReason = z.infer<typeof ScreeningDecisionReasonSchema>;

export const ScreeningDecisionActionSchema = z.enum([
  'allow_bypass',
  'screen',
  'voicemail_only',
  'block',
  'none',
]);
export type ScreeningDecisionAction = z.infer<typeof ScreeningDecisionActionSchema>;

export const ScreeningDecisionSchema = z.object({
  action: ScreeningDecisionActionSchema,
  matchedRuleId: z.string().optional(),
  matchedLists: z.array(ListKeySchema).optional(),
  reason: ScreeningDecisionReasonSchema,
});
export type ScreeningDecision = z.infer<typeof ScreeningDecisionSchema>;

export const BouncerListRuleSchema = z.object({
  id: z.string().min(1).max(64),
  action: z.enum(['allow', 'block']),
  listKeys: z
    .array(ListKeySchema)
    .min(1)
    .max(16)
    .transform((keys) => [...new Set(keys)]),
});
export type BouncerListRule = z.infer<typeof BouncerListRuleSchema>;

export const LocalPhoneRuleSchema = z.object({
  id: z.string().min(1).max(64),
  action: z.enum(['allow', 'screen', 'block']),
  phoneHash: z.string().min(1).max(128),
});
export type LocalPhoneRule = z.infer<typeof LocalPhoneRuleSchema>;

export const LocalPhoneRuleInputSchema = z
  .object({
    id: z.string().min(1).max(64),
    action: z.enum(['allow', 'screen', 'block']),
    /** Plaintext E.164 number hashed server-side before persistence. */
    e164: z.string().min(1).max(64).optional(),
    /** Pre-hashed phone identifier. */
    phoneHash: z.string().min(1).max(128).optional(),
  })
  .refine((v) => Boolean(v.e164) !== Boolean(v.phoneHash), {
    message: 'Exactly one of e164 or phoneHash must be provided',
  });
export type LocalPhoneRuleInput = z.infer<typeof LocalPhoneRuleInputSchema>;

export const VoicemailRoutingTargetSchema = z.object({
  postId: z.string().min(1),
  title: z.string(),
  audioUrl: z.string().optional(),
  orgName: z.string().optional(),
});
export type VoicemailRoutingTarget = z.infer<typeof VoicemailRoutingTargetSchema>;

export const VoicemailRoutingOptionSchema = VoicemailRoutingTargetSchema.extend({
  extension: z.string().min(1),
});
export type VoicemailRoutingOption = z.infer<typeof VoicemailRoutingOptionSchema>;

const HttpsUrlSchema = z.string().url().refine((u) => u.startsWith('https://'), 'URL must use https://');

export const ScreeningCallbackConfigSchema = z.object({
  audienceDid: DidSchema,
  recordingUrl: HttpsUrlSchema.optional(),
  verificationUrl: HttpsUrlSchema.optional(),
  smsConfirmUrl: HttpsUrlSchema.optional(),
  includeCallerE164: z.boolean().optional(),
});
export type ScreeningCallbackConfig = z.infer<typeof ScreeningCallbackConfigSchema>;

export const ScreeningConfigSchema = z.object({
  ownerDid: DidSchema,
  ownerUid: z.string().min(1).max(128).optional(),
  defaultTarget: VoicemailRoutingTargetSchema.nullable(),
  options: z.array(VoicemailRoutingOptionSchema),
  bouncerListRules: z.array(BouncerListRuleSchema),
  localPhoneRules: z.array(LocalPhoneRuleSchema),
  allowBypassAction: z.array(CallActionSchema).optional(),
  recordMaxLengthSeconds: z.number().int().min(1).max(3600).optional(),
  forwardedPhoneHash: z.string().min(1).max(128).optional(),
  callback: ScreeningCallbackConfigSchema.optional(),
  updatedAt: z.iso.datetime({ offset: true }),
});
export type ScreeningConfig = z.infer<typeof ScreeningConfigSchema>;

export const PutScreeningConfigInputSchema = z.object({
  ownerDid: DidSchema,
  ownerUid: z.string().min(1).max(128).optional(),
  defaultTarget: VoicemailRoutingTargetSchema.nullable().default(null),
  options: z.array(VoicemailRoutingOptionSchema).max(32).default([]),
  bouncerListRules: z.array(BouncerListRuleSchema).max(32).default([]),
  localPhoneRules: z.array(LocalPhoneRuleInputSchema).max(256).default([]),
  allowBypassAction: z.array(CallActionSchema).max(16).optional(),
  recordMaxLengthSeconds: z.number().int().min(1).max(3600).optional(),
  forwardedPhone: z.string().min(1).max(64).optional(),
  forwardedPhoneHash: z.string().min(1).max(128).optional(),
  callback: ScreeningCallbackConfigSchema.optional(),
});
export type PutScreeningConfigInput = z.infer<typeof PutScreeningConfigInputSchema>;

export const GetScreeningConfigInputSchema = z
  .object({
    ownerDid: DidSchema.optional(),
    ownerUid: z.string().min(1).max(128).optional(),
  })
  .refine((v) => Boolean(v.ownerDid) !== Boolean(v.ownerUid), {
    message: 'Exactly one of ownerDid or ownerUid must be provided',
  });
export type GetScreeningConfigInput = z.infer<typeof GetScreeningConfigInputSchema>;

export const GetRoutingInputSchema = z
  .object({
    did: DidSchema.optional(),
    uid: z.string().min(1).max(128).optional(),
    callerPhone: z.string().min(1).max(64).optional(),
    stirVerstat: z.string().optional(),
    forwarded: z.boolean().optional(),
  })
  .refine((v) => Boolean(v.did) !== Boolean(v.uid), {
    message: 'Exactly one of did or uid must be provided',
  });
export type GetRoutingInput = z.infer<typeof GetRoutingInputSchema>;

export const GetRoutingOutputSchema = z.object({
  default: VoicemailRoutingTargetSchema.nullable(),
  options: z.array(VoicemailRoutingOptionSchema),
  screening: ScreeningDecisionSchema.optional(),
});
export type GetRoutingOutput = z.infer<typeof GetRoutingOutputSchema>;
