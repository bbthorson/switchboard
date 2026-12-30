import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { D1Store } from './d1-store';

const here = dirname(fileURLToPath(import.meta.url));
const migrationSql =
  readFileSync(join(here, '../migrations/0001_init.sql'), 'utf8') +
  '\n' +
  readFileSync(join(here, '../migrations/0002_telephony_parity.sql'), 'utf8') +
  '\n' +
  readFileSync(join(here, '../migrations/0003_forwarding_and_callbacks.sql'), 'utf8');

function toSqlInput(value: unknown): SQLInputValue {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'bigint' ||
    value instanceof Uint8Array
  ) {
    return value;
  }
  return String(value);
}

function createSqliteD1(): D1Database {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(migrationSql);

  const makeStmt = (sql: string, params: SQLInputValue[] = []) => ({
    bind(...values: unknown[]) {
      return makeStmt(sql, values.map(toSqlInput));
    },
    async first<T = unknown>() {
      return (db.prepare(sql).get(...params) ?? null) as T | null;
    },
    async all<T = unknown>() {
      return { results: db.prepare(sql).all(...params) as T[], success: true, meta: {} as D1Meta };
    },
    async run() {
      const info = db.prepare(sql).run(...params);
      return {
        results: [],
        success: true,
        meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) } as D1Meta,
      };
    },
  });

  return {
    prepare(sql: string) {
      return makeStmt(sql) as unknown as D1PreparedStatement;
    },
    async batch(stmts: D1PreparedStatement[]) {
      db.exec('BEGIN');
      try {
        const out = [];
        for (const s of stmts) out.push(await s.run());
        db.exec('COMMIT');
        return out;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
  } as unknown as D1Database;
}

describe('Switchboard D1Store (node:sqlite)', () => {
  it('supports verified + unverified rows per phone_hash and prevents sms downgrade', async () => {
    const store = new D1Store(createSqliteD1());
    const now = 1_700_000_000_000;

    await store.bindPhone({
      uid: 'u_owner',
      did: 'did:plc:owner1234567890abcdef1234',
      phoneHash: 'hash_1',
      method: 'sms_otp',
      verifiedAt: now,
      now,
    });
    const unv = await store.ensureUnverifiedCaller('hash_1', now);
    expect(unv.created).toBe(true);

    const both = await store.getBindingsByPhoneHash('hash_1');
    expect(both.verified?.uid).toBe('u_owner');
    expect(both.unverified?.uid).toBe(unv.record.uid);

    // carrier_stir_a must not downgrade sms_otp
    const res = await store.bindPhone({
      uid: 'u_owner',
      phoneHash: 'hash_1',
      method: 'carrier_stir_a',
      verifiedAt: now + 1000,
      now: now + 1000,
    });
    expect(res.downgradePrevented).toBe(true);
    expect(res.record.phoneVerificationMethod).toBe('sms_otp');
  });

  it('persists screening configs, SMS opt-outs, and sweeps expired verifications', async () => {
    const store = new D1Store(createSqliteD1());
    const now = 1_700_000_000_000;

    await store.putScreeningConfig({
      ownerDid: 'did:plc:alice1234567890abcdef1234',
      ownerUid: 'u_alice',
      defaultTarget: { postId: 'p1', title: 'Alice' },
      options: [],
      bouncerListRules: [{ id: 'r1', action: 'allow', listKeys: ['kinship:support'] }],
      localPhoneRules: [],
      updatedAt: now,
    });
    expect((await store.getScreeningConfigByUid('u_alice'))?.bouncerListRules).toEqual([
      { id: 'r1', action: 'allow', listKeys: ['kinship:support'] },
    ]);

    await store.setSmsOptOut('hash_x', true, now);
    expect(await store.isSmsOptedOut('hash_x')).toBe(true);
    await store.setSmsOptOut('hash_x', false, now + 10);
    expect(await store.isSmsOptedOut('hash_x')).toBe(false);

    await store.putCallerVerification({
      token: 'tok_exp',
      phoneHash: 'hash_x',
      unverifiedUid: 'unv_1',
      promptPostId: 'p1',
      creatorHandle: null,
      replyPostId: null,
      createdAt: now,
      expiresAt: now + 5000,
      verifiedAt: null,
    });
    await store.sweepExpiredVerifications(now + 6000);
    expect(await store.getCallerVerification('tok_exp')).toBeNull();
  });

  it('persists and deletes dedicated_numbers', async () => {
    const store = new D1Store(createSqliteD1());
    const now = 1_700_000_000_000;

    await store.putDedicatedNumber({
      sid: 'PN_1',
      ownerDid: 'did:plc:alice1234567890abcdef1234',
      ownerUid: 'u_alice',
      phoneNumber: '+15552223333',
      phoneHash: 'hash_num_1',
      createdAt: now,
    });
    expect((await store.getDedicatedNumberByPhoneHash('hash_num_1'))?.sid).toBe('PN_1');
    expect((await store.listDedicatedNumbersByOwner('did:plc:alice1234567890abcdef1234'))).toHaveLength(1);
    expect(await store.deleteDedicatedNumber('PN_1')).toBe(true);
    expect(await store.getDedicatedNumberBySid('PN_1')).toBeNull();
  });

  it('persists forwarding, callbacks, custom bypass actions, and pending caller verifications', async () => {
    const store = new D1Store(createSqliteD1());
    const now = 1_700_000_000_000;

    await store.putScreeningConfig({
      ownerDid: 'did:plc:alice1234567890abcdef1234',
      ownerUid: 'u_alice',
      defaultTarget: { postId: 'p1', title: 'Alice' },
      options: [],
      bouncerListRules: [],
      localPhoneRules: [],
      allowBypassAction: [{ type: 'dial', to: '+15550001111' }],
      recordMaxLengthSeconds: 120,
      forwardedPhoneHash: 'fwd_hash_1',
      callback: {
        audienceDid: 'did:web:did.voxpop.audio',
        recordingUrl: 'https://voxpop.audio/xrpc/audio.voxpop.ingestRecording',
        verificationUrl: 'https://voxpop.audio/api/verify',
        smsConfirmUrl: 'https://voxpop.audio/api/sms',
        includeCallerE164: true,
      },
      updatedAt: now,
    });

    const found = await store.getScreeningConfigByForwardedPhoneHash('fwd_hash_1');
    expect(found?.ownerDid).toBe('did:plc:alice1234567890abcdef1234');
    expect(found?.allowBypassAction).toEqual([{ type: 'dial', to: '+15550001111' }]);
    expect(found?.recordMaxLengthSeconds).toBe(120);
    expect(found?.callback?.includeCallerE164).toBe(true);

    await store.putCallerVerification({
      token: 'tok_pending',
      phoneHash: 'hash_v',
      unverifiedUid: 'unv_v',
      promptPostId: 'p1',
      creatorHandle: 'alice.bsky.social',
      replyPostId: 'r1',
      ownerDid: 'did:plc:alice1234567890abcdef1234',
      createdAt: now,
      expiresAt: now + 60_000,
      verifiedAt: null,
    });
    await store.putCallerVerification({
      token: 'tok_expired',
      phoneHash: 'hash_v',
      unverifiedUid: 'unv_v',
      promptPostId: 'p2',
      creatorHandle: null,
      replyPostId: null,
      ownerDid: 'did:plc:alice1234567890abcdef1234',
      createdAt: now - 10_000,
      expiresAt: now - 1,
      verifiedAt: null,
    });

    const pending = await store.findPendingCallerVerificationsByPhoneHash('hash_v', now);
    expect(pending).toHaveLength(1);
    expect(pending[0]?.token).toBe('tok_pending');
    expect(pending[0]?.ownerDid).toBe('did:plc:alice1234567890abcdef1234');
  });
});
