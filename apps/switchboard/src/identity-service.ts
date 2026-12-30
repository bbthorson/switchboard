import {
  isPhoneBindingStale,
  meetsConfidence,
  type OffProtocolIdentityResolution,
  parseStirVerstat,
  type ResolveOffProtocolIdentityInput,
  type ScreeningDecision,
} from '@phonicfactory/switchboard-shared';
import type { BouncerChecker } from './bouncer';
import { hashPhone } from './phone-hash';
import type { ScreeningConfigRecord, SwitchboardStore } from './store';

export interface IdentityDeps {
  store: SwitchboardStore;
  bouncer: BouncerChecker;
  pepper?: string;
  now?: () => Date;
}

/**
 * Resolves an off-protocol identifier (`phone` or `email`) to a confidence-tiered
 * identity resolution. Preserves all vox-pop invariants:
 * - Case A: `TN-Validation-Failed*` never attributes to a verified owner/DID.
 * - Case B: `TN-Validation-Passed-A` resolves `carrier_attested` (+ freshness check).
 * - Case C: `passed_b`, `passed_c`, or `none` never attributes via voice alone;
 *   explicit fresh `smsVerifiedAt` evidence yields `sms_verified`.
 */
export async function resolveOffProtocolIdentity(
  deps: IdentityDeps,
  input: ResolveOffProtocolIdentityInput,
): Promise<OffProtocolIdentityResolution> {
  const now = deps.now ? deps.now() : new Date();
  const nowMs = now.getTime();
  const createUnverified = input.createUnverified ?? false;

  if (input.channel === 'email') {
    return {
      confidence: 'unverified',
      stale: false,
    };
  }

  const stirAttestation = parseStirVerstat(input.evidence?.stirVerstat);
  const forwarded = input.evidence?.forwarded;
  const phoneHash = await hashPhone(input.identifier, deps.pepper);
  const bindings = await deps.store.getBindingsByPhoneHash(phoneHash);
  const liveVerified = bindings.verified && bindings.verified.status === 'active' ? bindings.verified : null;

  // Case A: Explicit STIR/SHAKEN failure — never attribute to a verified owner or DID.
  if (stirAttestation === 'failed') {
    if (!createUnverified) {
      return {
        ...(bindings.unverified ? { uid: bindings.unverified.uid } : {}),
        confidence: 'unverified',
        stirAttestation: 'failed',
        ...(forwarded !== undefined ? { forwarded } : {}),
        stale: false,
      };
    }
    const ensured = await deps.store.ensureUnverifiedCaller(phoneHash, nowMs);
    return {
      uid: ensured.record.uid,
      confidence: 'unverified',
      stirAttestation: 'failed',
      ...(forwarded !== undefined ? { forwarded } : {}),
      stale: false,
      created: ensured.created,
    };
  }

  // Case B: Full STIR/SHAKEN A attestation.
  if (stirAttestation === 'passed_a') {
    if (liveVerified) {
      const verifiedAtDate = liveVerified.phoneVerifiedAt !== null ? new Date(liveVerified.phoneVerifiedAt) : null;
      const stale = isPhoneBindingStale(verifiedAtDate, liveVerified.phoneVerificationMethod, now);
      return {
        uid: liveVerified.uid,
        ...(liveVerified.did ? { did: liveVerified.did } : {}),
        confidence: 'carrier_attested',
        stirAttestation: 'passed_a',
        ...(forwarded !== undefined ? { forwarded } : {}),
        ...(verifiedAtDate ? { verifiedAt: verifiedAtDate.toISOString() } : {}),
        ...(liveVerified.phoneVerificationMethod ? { verificationMethod: liveVerified.phoneVerificationMethod } : {}),
        stale,
        created: false,
      };
    }

    if (!createUnverified) {
      return {
        confidence: 'carrier_attested',
        stirAttestation: 'passed_a',
        ...(forwarded !== undefined ? { forwarded } : {}),
        stale: false,
      };
    }

    const uid = `usr_${crypto.randomUUID()}`;
    const bound = await deps.store.bindPhone({
      uid,
      phoneHash,
      method: 'carrier_stir_a',
      verifiedAt: nowMs,
      now: nowMs,
    });
    return {
      uid: bound.record.uid,
      ...(bound.record.did ? { did: bound.record.did } : {}),
      confidence: 'carrier_attested',
      stirAttestation: 'passed_a',
      ...(forwarded !== undefined ? { forwarded } : {}),
      verifiedAt: new Date(bound.record.phoneVerifiedAt ?? nowMs).toISOString(),
      verificationMethod: 'carrier_stir_a',
      stale: false,
      created: true,
    };
  }

  // Case C: passed_b, passed_c, or none (including forwarded calls where STIR was stripped).
  if (input.evidence?.smsVerifiedAt && liveVerified) {
    const smsStale = isPhoneBindingStale(input.evidence.smsVerifiedAt, 'sms_otp', now);
    return {
      uid: liveVerified.uid,
      ...(liveVerified.did ? { did: liveVerified.did } : {}),
      confidence: smsStale ? 'unverified' : 'sms_verified',
      stirAttestation,
      ...(forwarded !== undefined ? { forwarded } : {}),
      verifiedAt: input.evidence.smsVerifiedAt,
      verificationMethod: liveVerified.phoneVerificationMethod ?? 'sms_otp',
      stale: smsStale,
      created: false,
    };
  }

  if (!createUnverified) {
    return {
      ...(bindings.unverified ? { uid: bindings.unverified.uid } : {}),
      confidence: 'unverified',
      stirAttestation,
      ...(forwarded !== undefined ? { forwarded } : {}),
      stale: false,
    };
  }

  const ensured = await deps.store.ensureUnverifiedCaller(phoneHash, nowMs);
  return {
    uid: ensured.record.uid,
    confidence: 'unverified',
    stirAttestation,
    ...(forwarded !== undefined ? { forwarded } : {}),
    stale: false,
    created: ensured.created,
  };
}

/**
 * Evaluates inbound call screening:
 * 1. If the caller has a fresh `carrier_attested` (STIR A) or higher binding with a
 *    resolved `did`, check the callee's Bouncer list rules (`block` before `allow`).
 * 2. Otherwise (non-DID, stale, failed, or unattested callers), evaluate local
 *    `phone_hash`-based screening rules.
 */
export async function evaluateCallScreening(
  deps: IdentityDeps,
  input: {
    config: ScreeningConfigRecord;
    callerPhone?: string;
    stirVerstat?: string;
    forwarded?: boolean;
  },
): Promise<ScreeningDecision> {
  if (!input.callerPhone) {
    return { action: 'none', reason: 'no_matching_rule' };
  }

  const stirAttestation = parseStirVerstat(input.stirVerstat);
  const resolution = await resolveOffProtocolIdentity(deps, {
    channel: 'phone',
    identifier: input.callerPhone,
    evidence: { stirVerstat: input.stirVerstat, forwarded: input.forwarded },
    createUnverified: false,
  });

  // Phase 2 Step 2: cross-app screening via Bouncer for fresh STIR A+ callers with a resolved DID.
  if (
    resolution.did &&
    !resolution.stale &&
    meetsConfidence(resolution.confidence, 'carrier_attested') &&
    input.config.bouncerListRules.length > 0
  ) {
    const orderedRules = [
      ...input.config.bouncerListRules.filter((r) => r.action === 'block'),
      ...input.config.bouncerListRules.filter((r) => r.action === 'allow'),
    ];
    for (const rule of orderedRules) {
      const check = await deps.bouncer.checkListMembership({
        ownerDid: input.config.ownerDid,
        memberDid: resolution.did,
        listKeys: rule.listKeys,
      });
      if (check.matched) {
        return rule.action === 'block'
          ? { action: 'block', matchedRuleId: rule.id, matchedLists: check.matchedLists, reason: 'bouncer_list_blocked' }
          : { action: 'allow_bypass', matchedRuleId: rule.id, matchedLists: check.matchedLists, reason: 'bouncer_list_attested' };
      }
    }
  }

  // Local phone-hash rules fallback.
  if (input.config.localPhoneRules.length === 0) {
    return { action: 'none', reason: 'no_matching_rule' };
  }

  const callerHash = await hashPhone(input.callerPhone, deps.pepper);
  const matched = input.config.localPhoneRules.find((r) => r.phoneHash === callerHash);
  if (!matched) {
    return { action: 'none', reason: 'no_matching_rule' };
  }

  if (matched.action === 'block') {
    return {
      action: 'block',
      matchedRuleId: matched.id,
      reason: stirAttestation === 'failed' ? 'blocklist_stir_failed' : 'blocklist_matched',
    };
  }

  if (matched.action === 'screen') {
    return {
      action: 'screen',
      matchedRuleId: matched.id,
      reason:
        stirAttestation === 'failed'
          ? 'allowlist_stir_failed'
          : input.forwarded && stirAttestation === 'none'
            ? 'allowlist_forwarded_stripped'
            : 'allowlist_requires_stir_a',
    };
  }

  // Local `allow` rule: ring-through bypass requires STIR A + fresh binding (if bound).
  if (stirAttestation === 'failed') {
    return { action: 'voicemail_only', matchedRuleId: matched.id, reason: 'allowlist_stir_failed' };
  }
  if (stirAttestation !== 'passed_a') {
    return {
      action: 'voicemail_only',
      matchedRuleId: matched.id,
      reason: input.forwarded ? 'allowlist_forwarded_stripped' : 'allowlist_requires_stir_a',
    };
  }
  if (resolution.uid && resolution.stale) {
    return { action: 'voicemail_only', matchedRuleId: matched.id, reason: 'allowlist_binding_stale' };
  }
  return { action: 'allow_bypass', matchedRuleId: matched.id, reason: 'allowlist_attested' };
}
