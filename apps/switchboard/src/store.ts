import type {
  BouncerListRule,
  CallAction,
  LocalPhoneRule,
  PhoneVerificationMethod,
  ScreeningCallbackConfig,
  ScreeningConfig,
  VoicemailRoutingOption,
  VoicemailRoutingTarget,
} from '@phonicfactory/switchboard-shared';

export interface PhoneBindingRecord {
  uid: string;
  did: string | null;
  phoneHash: string;
  phoneVerified: boolean;
  phoneVerifiedAt: number | null; // ms epoch
  phoneVerificationMethod: PhoneVerificationMethod | null;
  status: 'active' | 'merged' | 'disabled';
  mergedIntoUid: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface CallerVerificationRecord {
  token: string;
  phoneHash: string;
  unverifiedUid: string;
  promptPostId: string;
  creatorHandle: string | null;
  replyPostId: string | null;
  ownerDid?: string | null;
  createdAt: number;
  expiresAt: number;
  verifiedAt: number | null;
}

export interface ScreeningConfigRecord {
  ownerDid: string;
  ownerUid: string | null;
  defaultTarget: VoicemailRoutingTarget | null;
  options: VoicemailRoutingOption[];
  bouncerListRules: BouncerListRule[];
  localPhoneRules: LocalPhoneRule[];
  allowBypassAction?: CallAction[] | null;
  recordMaxLengthSeconds?: number | null;
  forwardedPhoneHash?: string | null;
  callback?: ScreeningCallbackConfig | null;
  updatedAt: number;
}

export function isSmsMethod(method: PhoneVerificationMethod | null | undefined): boolean {
  return method === 'sms_otp' || method === 'sms_confirmation' || method === 'legacy_backfill';
}

export function toScreeningConfigDto(record: ScreeningConfigRecord): ScreeningConfig {
  return {
    ownerDid: record.ownerDid,
    ...(record.ownerUid ? { ownerUid: record.ownerUid } : {}),
    defaultTarget: record.defaultTarget,
    options: record.options,
    bouncerListRules: record.bouncerListRules,
    localPhoneRules: record.localPhoneRules,
    ...(record.allowBypassAction ? { allowBypassAction: record.allowBypassAction } : {}),
    ...(record.recordMaxLengthSeconds != null ? { recordMaxLengthSeconds: record.recordMaxLengthSeconds } : {}),
    ...(record.forwardedPhoneHash ? { forwardedPhoneHash: record.forwardedPhoneHash } : {}),
    ...(record.callback ? { callback: record.callback } : {}),
    updatedAt: new Date(record.updatedAt).toISOString(),
  };
}

export interface BindPhoneParams {
  uid: string;
  did?: string | null;
  phoneHash: string;
  method: PhoneVerificationMethod;
  verifiedAt: number;
  now: number;
}

export interface BindPhoneResult {
  record: PhoneBindingRecord;
  downgradePrevented: boolean;
}

export interface DedicatedNumberRecord {
  sid: string;
  ownerDid: string;
  ownerUid: string | null;
  phoneNumber: string;
  phoneHash: string;
  createdAt: number;
}

export interface SwitchboardStore {
  getBindingsByPhoneHash(phoneHash: string): Promise<{ verified: PhoneBindingRecord | null; unverified: PhoneBindingRecord | null }>;
  getBindingByUid(uid: string): Promise<PhoneBindingRecord | null>;
  getBindingByDid(did: string): Promise<PhoneBindingRecord | null>;
  bindPhone(params: BindPhoneParams): Promise<BindPhoneResult>;
  ensureUnverifiedCaller(phoneHash: string, now: number): Promise<{ record: PhoneBindingRecord; created: boolean }>;
  unbindPhone(uid: string): Promise<boolean>;

  isSmsOptedOut(phoneHash: string): Promise<boolean>;
  setSmsOptOut(phoneHash: string, optedOut: boolean, now: number): Promise<void>;

  putCallerVerification(record: CallerVerificationRecord): Promise<void>;
  getCallerVerification(token: string): Promise<CallerVerificationRecord | null>;
  findPendingCallerVerificationsByPhoneHash(phoneHash: string, now: number): Promise<CallerVerificationRecord[]>;
  markCallerVerificationVerified(token: string, verifiedAt: number, did?: string): Promise<void>;
  sweepExpiredVerifications(now: number): Promise<void>;

  putScreeningConfig(record: ScreeningConfigRecord): Promise<ScreeningConfigRecord>;
  getScreeningConfigByDid(ownerDid: string): Promise<ScreeningConfigRecord | null>;
  getScreeningConfigByUid(ownerUid: string): Promise<ScreeningConfigRecord | null>;
  getScreeningConfigByForwardedPhoneHash(forwardedPhoneHash: string): Promise<ScreeningConfigRecord | null>;

  putDedicatedNumber(record: DedicatedNumberRecord): Promise<DedicatedNumberRecord>;
  getDedicatedNumberBySid(sid: string): Promise<DedicatedNumberRecord | null>;
  getDedicatedNumberByPhoneHash(phoneHash: string): Promise<DedicatedNumberRecord | null>;
  listDedicatedNumbersByOwner(ownerDid: string): Promise<DedicatedNumberRecord[]>;
  deleteDedicatedNumber(sid: string): Promise<boolean>;
}

export class MemoryStore implements SwitchboardStore {
  private bindings = new Map<string, PhoneBindingRecord>();
  private optOuts = new Map<string, number>();
  private verifications = new Map<string, CallerVerificationRecord>();
  private configs = new Map<string, ScreeningConfigRecord>();
  private numbers = new Map<string, DedicatedNumberRecord>();

  async getBindingsByPhoneHash(phoneHash: string) {
    let verified: PhoneBindingRecord | null = null;
    let unverified: PhoneBindingRecord | null = null;
    for (const b of this.bindings.values()) {
      if (b.phoneHash !== phoneHash) continue;
      if (b.phoneVerified) verified = { ...b };
      else unverified = { ...b };
    }
    return { verified, unverified };
  }

  async getBindingByUid(uid: string) {
    const found = this.bindings.get(uid);
    return found ? { ...found } : null;
  }

  async getBindingByDid(did: string) {
    for (const b of this.bindings.values()) {
      if (b.did === did && b.status === 'active') return { ...b };
    }
    return null;
  }

  async bindPhone(params: BindPhoneParams): Promise<BindPhoneResult> {
    const existingByUid = this.bindings.get(params.uid);
    const { verified: existingByHash } = await this.getBindingsByPhoneHash(params.phoneHash);
    const existing = existingByUid ?? (existingByHash?.uid === params.uid ? existingByHash : null);

    // Clear any other verified row holding the same phone hash.
    if (existingByHash && existingByHash.uid !== params.uid) {
      this.bindings.delete(existingByHash.uid);
    }

    // Invariant: carrier_stir_a NEVER downgrades an existing sms_otp / sms_confirmation binding.
    if (existing && params.method === 'carrier_stir_a' && isSmsMethod(existing.phoneVerificationMethod)) {
      const updated: PhoneBindingRecord = {
        ...existing,
        did: params.did !== undefined ? params.did : existing.did,
        phoneHash: params.phoneHash,
        phoneVerified: true,
        updatedAt: params.now,
      };
      this.bindings.set(updated.uid, updated);
      return { record: { ...updated }, downgradePrevented: true };
    }

    const record: PhoneBindingRecord = {
      uid: params.uid,
      did: params.did !== undefined ? params.did : (existing?.did ?? null),
      phoneHash: params.phoneHash,
      phoneVerified: true,
      phoneVerifiedAt: params.verifiedAt,
      phoneVerificationMethod: params.method,
      status: 'active',
      mergedIntoUid: null,
      createdAt: existing?.createdAt ?? params.now,
      updatedAt: params.now,
    };
    this.bindings.set(record.uid, record);
    return { record: { ...record }, downgradePrevented: false };
  }

  async ensureUnverifiedCaller(phoneHash: string, now: number) {
    const { unverified } = await this.getBindingsByPhoneHash(phoneHash);
    if (unverified) return { record: unverified, created: false };
    const record: PhoneBindingRecord = {
      uid: `unv_${crypto.randomUUID()}`,
      did: null,
      phoneHash,
      phoneVerified: false,
      phoneVerifiedAt: null,
      phoneVerificationMethod: null,
      status: 'active',
      mergedIntoUid: null,
      createdAt: now,
      updatedAt: now,
    };
    this.bindings.set(record.uid, record);
    return { record: { ...record }, created: true };
  }

  async unbindPhone(uid: string) {
    return this.bindings.delete(uid);
  }

  async isSmsOptedOut(phoneHash: string) {
    return this.optOuts.has(phoneHash);
  }

  async setSmsOptOut(phoneHash: string, optedOut: boolean, now: number) {
    if (optedOut) this.optOuts.set(phoneHash, now);
    else this.optOuts.delete(phoneHash);
  }

  async putCallerVerification(record: CallerVerificationRecord) {
    this.verifications.set(record.token, { ...record });
  }

  async getCallerVerification(token: string) {
    const found = this.verifications.get(token);
    return found ? { ...found } : null;
  }

  async findPendingCallerVerificationsByPhoneHash(phoneHash: string, now: number) {
    return [...this.verifications.values()]
      .filter((v) => v.phoneHash === phoneHash && v.verifiedAt === null && v.expiresAt > now)
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((v) => ({ ...v }));
  }

  async markCallerVerificationVerified(token: string, verifiedAt: number, did?: string) {
    const v = this.verifications.get(token);
    if (!v) return;
    v.verifiedAt = verifiedAt;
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
    for (const [token, v] of this.verifications) {
      if (v.expiresAt <= now && v.verifiedAt === null) {
        this.verifications.delete(token);
      }
    }
  }

  async putScreeningConfig(record: ScreeningConfigRecord) {
    const copy: ScreeningConfigRecord = {
      ...record,
      defaultTarget: record.defaultTarget ? { ...record.defaultTarget } : null,
      options: record.options.map((o) => ({ ...o })),
      bouncerListRules: record.bouncerListRules.map((r) => ({ ...r, listKeys: [...r.listKeys] })),
      localPhoneRules: record.localPhoneRules.map((r) => ({ ...r })),
      allowBypassAction: record.allowBypassAction ? record.allowBypassAction.map((a) => ({ ...a })) : null,
      recordMaxLengthSeconds: record.recordMaxLengthSeconds ?? null,
      forwardedPhoneHash: record.forwardedPhoneHash ?? null,
      callback: record.callback ? { ...record.callback } : null,
    };
    this.configs.set(record.ownerDid, copy);
    return copy;
  }

  async getScreeningConfigByDid(ownerDid: string) {
    const found = this.configs.get(ownerDid);
    return found ? { ...found } : null;
  }

  async getScreeningConfigByUid(ownerUid: string) {
    for (const c of this.configs.values()) {
      if (c.ownerUid === ownerUid) return { ...c };
    }
    return null;
  }

  async getScreeningConfigByForwardedPhoneHash(forwardedPhoneHash: string) {
    for (const c of this.configs.values()) {
      if (c.forwardedPhoneHash === forwardedPhoneHash) return { ...c };
    }
    return null;
  }

  async putDedicatedNumber(record: DedicatedNumberRecord) {
    this.numbers.set(record.sid, { ...record });
    return { ...record };
  }

  async getDedicatedNumberBySid(sid: string) {
    const found = this.numbers.get(sid);
    return found ? { ...found } : null;
  }

  async getDedicatedNumberByPhoneHash(phoneHash: string) {
    for (const n of this.numbers.values()) {
      if (n.phoneHash === phoneHash) return { ...n };
    }
    return null;
  }

  async listDedicatedNumbersByOwner(ownerDid: string) {
    return [...this.numbers.values()].filter((n) => n.ownerDid === ownerDid).map((n) => ({ ...n }));
  }

  async deleteDedicatedNumber(sid: string) {
    return this.numbers.delete(sid);
  }
}
