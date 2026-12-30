import {
  BouncerListRuleSchema,
  CallActionSchema,
  LocalPhoneRuleSchema,
  PhoneVerificationMethodSchema,
  ScreeningCallbackConfigSchema,
  VoicemailRoutingOptionSchema,
  VoicemailRoutingTargetSchema,
} from '@phonicfactory/switchboard-shared';
import { z } from 'zod';
import {
  type BindPhoneParams,
  type BindPhoneResult,
  type CallerVerificationRecord,
  type DedicatedNumberRecord,
  isSmsMethod,
  type PhoneBindingRecord,
  type ScreeningConfigRecord,
  type SwitchboardStore,
} from './store';

const DedicatedNumberRow = z.object({
  sid: z.string(),
  owner_did: z.string(),
  owner_uid: z.string().nullable(),
  phone_number: z.string(),
  phone_hash: z.string(),
  created_at: z.number(),
});

function toDedicatedNumber(row: unknown): DedicatedNumberRecord {
  const r = DedicatedNumberRow.parse(row);
  return {
    sid: r.sid,
    ownerDid: r.owner_did,
    ownerUid: r.owner_uid,
    phoneNumber: r.phone_number,
    phoneHash: r.phone_hash,
    createdAt: r.created_at,
  };
}

const BindingRow = z.object({
  uid: z.string(),
  did: z.string().nullable(),
  phone_hash: z.string(),
  phone_verified: z.number(),
  phone_verified_at: z.number().nullable(),
  phone_verification_method: PhoneVerificationMethodSchema.nullable(),
  status: z.enum(['active', 'merged', 'disabled']),
  merged_into_uid: z.string().nullable(),
  created_at: z.number(),
  updated_at: z.number(),
});

const VerificationRow = z.object({
  token: z.string(),
  phone_hash: z.string(),
  unverified_uid: z.string(),
  prompt_post_id: z.string(),
  creator_handle: z.string().nullable(),
  reply_post_id: z.string().nullable(),
  owner_did: z.string().nullable().optional(),
  created_at: z.number(),
  expires_at: z.number(),
  verified_at: z.number().nullable(),
});

const ScreeningRow = z.object({
  owner_did: z.string(),
  owner_uid: z.string().nullable(),
  default_target_json: z.string().nullable(),
  options_json: z.string(),
  bouncer_list_rules_json: z.string(),
  local_phone_rules_json: z.string(),
  allow_bypass_action_json: z.string().nullable().optional(),
  record_max_length_seconds: z.number().nullable().optional(),
  forwarded_phone_hash: z.string().nullable().optional(),
  callback_json: z.string().nullable().optional(),
  updated_at: z.number(),
});

function toBinding(row: unknown): PhoneBindingRecord {
  const r = BindingRow.parse(row);
  return {
    uid: r.uid,
    did: r.did,
    phoneHash: r.phone_hash,
    phoneVerified: r.phone_verified === 1,
    phoneVerifiedAt: r.phone_verified_at,
    phoneVerificationMethod: r.phone_verification_method,
    status: r.status,
    mergedIntoUid: r.merged_into_uid,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function toVerification(row: unknown): CallerVerificationRecord {
  const r = VerificationRow.parse(row);
  return {
    token: r.token,
    phoneHash: r.phone_hash,
    unverifiedUid: r.unverified_uid,
    promptPostId: r.prompt_post_id,
    creatorHandle: r.creator_handle,
    replyPostId: r.reply_post_id,
    ownerDid: r.owner_did ?? null,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    verifiedAt: r.verified_at,
  };
}

function toConfig(row: unknown): ScreeningConfigRecord {
  const r = ScreeningRow.parse(row);
  return {
    ownerDid: r.owner_did,
    ownerUid: r.owner_uid,
    defaultTarget: r.default_target_json ? VoicemailRoutingTargetSchema.parse(JSON.parse(r.default_target_json)) : null,
    options: z.array(VoicemailRoutingOptionSchema).parse(JSON.parse(r.options_json)),
    bouncerListRules: z.array(BouncerListRuleSchema).parse(JSON.parse(r.bouncer_list_rules_json)),
    localPhoneRules: z.array(LocalPhoneRuleSchema).parse(JSON.parse(r.local_phone_rules_json)),
    allowBypassAction: r.allow_bypass_action_json
      ? z.array(CallActionSchema).parse(JSON.parse(r.allow_bypass_action_json))
      : null,
    recordMaxLengthSeconds: r.record_max_length_seconds ?? null,
    forwardedPhoneHash: r.forwarded_phone_hash ?? null,
    callback: r.callback_json ? ScreeningCallbackConfigSchema.parse(JSON.parse(r.callback_json)) : null,
    updatedAt: r.updated_at,
  };
}

export class D1Store implements SwitchboardStore {
  constructor(private db: D1Database) {}

  async getBindingsByPhoneHash(phoneHash: string) {
    const { results } = await this.db
      .prepare('SELECT * FROM phone_bindings WHERE phone_hash = ?')
      .bind(phoneHash)
      .all();
    let verified: PhoneBindingRecord | null = null;
    let unverified: PhoneBindingRecord | null = null;
    for (const row of results) {
      const b = toBinding(row);
      if (b.phoneVerified) verified = b;
      else unverified = b;
    }
    return { verified, unverified };
  }

  async getBindingByUid(uid: string) {
    const row = await this.db.prepare('SELECT * FROM phone_bindings WHERE uid = ?').bind(uid).first();
    return row ? toBinding(row) : null;
  }

  async getBindingByDid(did: string) {
    const row = await this.db
      .prepare("SELECT * FROM phone_bindings WHERE did = ? AND status = 'active' LIMIT 1")
      .bind(did)
      .first();
    return row ? toBinding(row) : null;
  }

  async bindPhone(params: BindPhoneParams): Promise<BindPhoneResult> {
    const existing = await this.getBindingByUid(params.uid);
    const { verified: existingByHash } = await this.getBindingsByPhoneHash(params.phoneHash);

    // Clear any stale verified row holding the same hash for a different uid.
    if (existingByHash && existingByHash.uid !== params.uid) {
      await this.db.prepare('DELETE FROM phone_bindings WHERE uid = ?').bind(existingByHash.uid).run();
    }

    // Invariant: carrier_stir_a NEVER downgrades an existing sms_otp / sms_confirmation binding.
    if (existing && params.method === 'carrier_stir_a' && isSmsMethod(existing.phoneVerificationMethod)) {
      const nextDid = params.did !== undefined ? params.did : existing.did;
      await this.db
        .prepare('UPDATE phone_bindings SET did = ?, phone_hash = ?, phone_verified = 1, updated_at = ? WHERE uid = ?')
        .bind(nextDid, params.phoneHash, params.now, params.uid)
        .run();
      const updated = (await this.getBindingByUid(params.uid))!;
      return { record: updated, downgradePrevented: true };
    }

    const nextDid = params.did !== undefined ? params.did : (existing?.did ?? null);
    await this.db
      .prepare(
        `INSERT INTO phone_bindings (uid, did, phone_hash, phone_verified, phone_verified_at, phone_verification_method, status, merged_into_uid, created_at, updated_at)
         VALUES (?, ?, ?, 1, ?, ?, 'active', NULL, ?, ?)
         ON CONFLICT (uid) DO UPDATE SET
           did = excluded.did,
           phone_hash = excluded.phone_hash,
           phone_verified = 1,
           phone_verified_at = excluded.phone_verified_at,
           phone_verification_method = excluded.phone_verification_method,
           status = 'active',
           merged_into_uid = NULL,
           updated_at = excluded.updated_at`,
      )
      .bind(params.uid, nextDid, params.phoneHash, params.verifiedAt, params.method, existing?.createdAt ?? params.now, params.now)
      .run();
    const record = (await this.getBindingByUid(params.uid))!;
    return { record, downgradePrevented: false };
  }

  async ensureUnverifiedCaller(phoneHash: string, now: number) {
    const { unverified } = await this.getBindingsByPhoneHash(phoneHash);
    if (unverified) return { record: unverified, created: false };
    const uid = `unv_${crypto.randomUUID()}`;
    await this.db
      .prepare(
        `INSERT OR IGNORE INTO phone_bindings (uid, did, phone_hash, phone_verified, phone_verified_at, phone_verification_method, status, merged_into_uid, created_at, updated_at)
         VALUES (?, NULL, ?, 0, NULL, NULL, 'active', NULL, ?, ?)`,
      )
      .bind(uid, phoneHash, now, now)
      .run();
    const row = await this.db
      .prepare('SELECT * FROM phone_bindings WHERE phone_hash = ? AND phone_verified = 0')
      .bind(phoneHash)
      .first();
    const record = toBinding(row);
    return { record, created: record.uid === uid };
  }

  async unbindPhone(uid: string) {
    const res = await this.db.prepare('DELETE FROM phone_bindings WHERE uid = ?').bind(uid).run();
    return (res.meta.changes ?? 0) > 0;
  }

  async isSmsOptedOut(phoneHash: string) {
    const row = await this.db.prepare('SELECT 1 AS ok FROM sms_opt_outs WHERE phone_hash = ?').bind(phoneHash).first();
    return row !== null;
  }

  async setSmsOptOut(phoneHash: string, optedOut: boolean, now: number) {
    if (optedOut) {
      await this.db
        .prepare(
          'INSERT INTO sms_opt_outs (phone_hash, opted_out_at) VALUES (?, ?) ON CONFLICT (phone_hash) DO UPDATE SET opted_out_at = excluded.opted_out_at',
        )
        .bind(phoneHash, now)
        .run();
    } else {
      await this.db.prepare('DELETE FROM sms_opt_outs WHERE phone_hash = ?').bind(phoneHash).run();
    }
  }

  async putCallerVerification(r: CallerVerificationRecord) {
    await this.db
      .prepare(
        `INSERT INTO caller_verifications (token, phone_hash, unverified_uid, prompt_post_id, creator_handle, reply_post_id, owner_did, created_at, expires_at, verified_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        r.token,
        r.phoneHash,
        r.unverifiedUid,
        r.promptPostId,
        r.creatorHandle,
        r.replyPostId,
        r.ownerDid ?? null,
        r.createdAt,
        r.expiresAt,
        r.verifiedAt,
      )
      .run();
  }

  async getCallerVerification(token: string) {
    const row = await this.db.prepare('SELECT * FROM caller_verifications WHERE token = ?').bind(token).first();
    return row ? toVerification(row) : null;
  }

  async findPendingCallerVerificationsByPhoneHash(phoneHash: string, now: number) {
    const { results } = await this.db
      .prepare(
        'SELECT * FROM caller_verifications WHERE phone_hash = ? AND verified_at IS NULL AND expires_at > ? ORDER BY created_at DESC',
      )
      .bind(phoneHash, now)
      .all();
    return results.map(toVerification);
  }

  async markCallerVerificationVerified(token: string, verifiedAt: number, did?: string) {
    const v = await this.getCallerVerification(token);
    if (!v) return;
    await this.db.prepare('UPDATE caller_verifications SET verified_at = ? WHERE token = ?').bind(verifiedAt, token).run();
    await this.bindPhone({
      uid: v.unverifiedUid,
      ...(did ? { did } : {}),
      phoneHash: v.phoneHash,
      method: 'sms_confirmation',
      verifiedAt,
      now: verifiedAt,
    });
  }

  async sweepExpiredVerifications(now: number) {
    await this.db.prepare('DELETE FROM caller_verifications WHERE expires_at <= ? AND verified_at IS NULL').bind(now).run();
  }

  async putScreeningConfig(record: ScreeningConfigRecord) {
    await this.db
      .prepare(
        `INSERT INTO screening_configs (
           owner_did, owner_uid, default_target_json, options_json, bouncer_list_rules_json, local_phone_rules_json,
           allow_bypass_action_json, record_max_length_seconds, forwarded_phone_hash, callback_json, updated_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (owner_did) DO UPDATE SET
           owner_uid = excluded.owner_uid,
           default_target_json = excluded.default_target_json,
           options_json = excluded.options_json,
           bouncer_list_rules_json = excluded.bouncer_list_rules_json,
           local_phone_rules_json = excluded.local_phone_rules_json,
           allow_bypass_action_json = excluded.allow_bypass_action_json,
           record_max_length_seconds = excluded.record_max_length_seconds,
           forwarded_phone_hash = excluded.forwarded_phone_hash,
           callback_json = excluded.callback_json,
           updated_at = excluded.updated_at`,
      )
      .bind(
        record.ownerDid,
        record.ownerUid,
        record.defaultTarget ? JSON.stringify(record.defaultTarget) : null,
        JSON.stringify(record.options),
        JSON.stringify(record.bouncerListRules),
        JSON.stringify(record.localPhoneRules),
        record.allowBypassAction ? JSON.stringify(record.allowBypassAction) : null,
        record.recordMaxLengthSeconds ?? null,
        record.forwardedPhoneHash ?? null,
        record.callback ? JSON.stringify(record.callback) : null,
        record.updatedAt,
      )
      .run();
    return record;
  }

  async getScreeningConfigByDid(ownerDid: string) {
    const row = await this.db.prepare('SELECT * FROM screening_configs WHERE owner_did = ?').bind(ownerDid).first();
    return row ? toConfig(row) : null;
  }

  async getScreeningConfigByUid(ownerUid: string) {
    const row = await this.db.prepare('SELECT * FROM screening_configs WHERE owner_uid = ? LIMIT 1').bind(ownerUid).first();
    return row ? toConfig(row) : null;
  }

  async getScreeningConfigByForwardedPhoneHash(forwardedPhoneHash: string) {
    const row = await this.db
      .prepare('SELECT * FROM screening_configs WHERE forwarded_phone_hash = ? LIMIT 1')
      .bind(forwardedPhoneHash)
      .first();
    return row ? toConfig(row) : null;
  }

  async putDedicatedNumber(r: DedicatedNumberRecord) {
    await this.db
      .prepare(
        `INSERT INTO dedicated_numbers (sid, owner_did, owner_uid, phone_number, phone_hash, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (sid) DO UPDATE SET
           owner_did = excluded.owner_did,
           owner_uid = excluded.owner_uid,
           phone_number = excluded.phone_number,
           phone_hash = excluded.phone_hash`,
      )
      .bind(r.sid, r.ownerDid, r.ownerUid, r.phoneNumber, r.phoneHash, r.createdAt)
      .run();
    return r;
  }

  async getDedicatedNumberBySid(sid: string) {
    const row = await this.db.prepare('SELECT * FROM dedicated_numbers WHERE sid = ?').bind(sid).first();
    return row ? toDedicatedNumber(row) : null;
  }

  async getDedicatedNumberByPhoneHash(phoneHash: string) {
    const row = await this.db.prepare('SELECT * FROM dedicated_numbers WHERE phone_hash = ? LIMIT 1').bind(phoneHash).first();
    return row ? toDedicatedNumber(row) : null;
  }

  async listDedicatedNumbersByOwner(ownerDid: string) {
    const { results } = await this.db
      .prepare('SELECT * FROM dedicated_numbers WHERE owner_did = ? ORDER BY created_at ASC')
      .bind(ownerDid)
      .all();
    return results.map(toDedicatedNumber);
  }

  async deleteDedicatedNumber(sid: string) {
    const res = await this.db.prepare('DELETE FROM dedicated_numbers WHERE sid = ?').bind(sid).run();
    return (res.meta.changes ?? 0) > 0;
  }
}
