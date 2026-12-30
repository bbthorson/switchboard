-- Dedicated Twilio phone numbers provisioned per owner DID.
CREATE TABLE dedicated_numbers (
  sid          TEXT PRIMARY KEY,
  owner_did    TEXT NOT NULL,
  owner_uid    TEXT,
  phone_number TEXT NOT NULL UNIQUE,
  phone_hash   TEXT NOT NULL,
  created_at   INTEGER NOT NULL
);
CREATE INDEX dedicated_numbers_by_owner ON dedicated_numbers (owner_did);
CREATE INDEX dedicated_numbers_by_hash ON dedicated_numbers (phone_hash);
