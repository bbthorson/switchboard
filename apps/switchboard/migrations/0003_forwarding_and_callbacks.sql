-- Shared-number ForwardedFrom routing, callback configs, and custom call action DSL fields.
ALTER TABLE screening_configs ADD COLUMN forwarded_phone_hash TEXT;
ALTER TABLE screening_configs ADD COLUMN callback_json TEXT;
ALTER TABLE screening_configs ADD COLUMN allow_bypass_action_json TEXT;
ALTER TABLE screening_configs ADD COLUMN record_max_length_seconds INTEGER;

CREATE INDEX screening_configs_by_forwarded_hash ON screening_configs (forwarded_phone_hash);

-- Track which owner DID issued a caller verification so shared-number SMS YES confirmations
-- know which callback.smsConfirmUrl to notify.
ALTER TABLE caller_verifications ADD COLUMN owner_did TEXT;
