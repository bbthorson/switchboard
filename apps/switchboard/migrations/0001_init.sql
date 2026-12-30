-- Switchboard state (Jobs 2 + 3: off-protocol identity & call screening).
-- Phone numbers are stored strictly as keyed HMAC-SHA-256 hashes (never plaintext).

CREATE TABLE phone_bindings (
  uid                       TEXT PRIMARY KEY,
  did                       TEXT,
  phone_hash                TEXT NOT NULL,
  phone_verified            INTEGER NOT NULL DEFAULT 1, -- 1 = verified owner row, 0 = unverified caller row
  phone_verified_at         INTEGER,                    -- ms epoch
  phone_verification_method TEXT CHECK (phone_verification_method IS NULL OR phone_verification_method IN ('sms_otp', 'sms_confirmation', 'carrier_stir_a', 'legacy_backfill')),
  status                    TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'merged', 'disabled')),
  merged_into_uid           TEXT,
  created_at                INTEGER NOT NULL,
  updated_at                INTEGER NOT NULL,
  UNIQUE (phone_hash, phone_verified)
);
CREATE INDEX phone_bindings_by_did ON phone_bindings (did);
CREATE INDEX phone_bindings_by_hash ON phone_bindings (phone_hash);

CREATE TABLE sms_opt_outs (
  phone_hash   TEXT PRIMARY KEY,
  opted_out_at INTEGER NOT NULL
);

CREATE TABLE caller_verifications (
  token          TEXT PRIMARY KEY,
  phone_hash     TEXT NOT NULL,
  unverified_uid TEXT NOT NULL,
  prompt_post_id TEXT NOT NULL,
  creator_handle TEXT,
  reply_post_id  TEXT,
  created_at     INTEGER NOT NULL,
  expires_at     INTEGER NOT NULL,
  verified_at    INTEGER
);
CREATE INDEX caller_verifications_by_hash ON caller_verifications (phone_hash, created_at DESC);
CREATE INDEX caller_verifications_by_uid ON caller_verifications (unverified_uid, created_at DESC);
CREATE INDEX caller_verifications_expiry ON caller_verifications (expires_at);

CREATE TABLE screening_configs (
  owner_did               TEXT PRIMARY KEY,
  owner_uid               TEXT,
  default_target_json     TEXT,
  options_json            TEXT NOT NULL DEFAULT '[]',
  bouncer_list_rules_json TEXT NOT NULL DEFAULT '[]',
  local_phone_rules_json  TEXT NOT NULL DEFAULT '[]',
  updated_at              INTEGER NOT NULL
);
CREATE INDEX screening_configs_by_uid ON screening_configs (owner_uid);

CREATE TABLE seen_tokens (
  id         TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL -- seconds epoch
);
CREATE INDEX seen_tokens_expiry ON seen_tokens (expires_at);
