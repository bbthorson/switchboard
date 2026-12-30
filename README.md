# Switchboard

Shared **Telecom & Off-Protocol Identity Bridge** (Jobs 2 + 3) for the Phonic Factory AT Protocol stack.

## Layout

- `packages/shared` (`@phonicfactory/switchboard-shared`) — Centralized `com.phonicfactory.switchboard.*` NSIDs, confidence/STIR/screening Zod schemas, and pure helpers (`parseStirVerstat`, `meetsConfidence`, `isPhoneBindingStale`, `callerProvenanceLabel`, `normalizeE164`).
- `packages/client` (`@phonicfactory/switchboard-client`) — Typed XRPC client with `service-auth` transport (`POST` JSON bodies only — phone numbers never appear in URL query strings).
- `apps/switchboard` (`@switchboard/worker`) — Cloudflare Worker + D1 service handling phone bindings, post-call SMS verification tokens, Twilio Voice/SMS webhooks, and **Bouncer-backed cross-app call screening**.

## Trust-Tier Invariants

- Confidence ladder: `unverified` (0) < `carrier_attested` (1, 90-day TTL) < `sms_verified` (2, 180-day TTL) < `did_authenticated` (3).
- `carrier_stir_a` never downgrades an existing `sms_otp` or `sms_confirmation` binding.
- `TN-Validation-Failed*` never attributes to a verified owner/DID and suppresses confirmation SMS.
- Raw caller ID or SMS OTP never satisfies `did_authenticated` access.
- All phone numbers are stored strictly as keyed HMAC-SHA-256 hashes (`phone_hash`) and never logged in plaintext.

## Cross-App Screening via Bouncer

When an inbound call arrives with a fresh `carrier_attested` (STIR A) or higher binding and a resolved `did`, Switchboard queries **Bouncer** (`com.phonicfactory.bouncer.checkListMembership`) against the callee's configured `bouncerListRules` (for example, `kinship:support`, `voxpop:vip-callers`, or `dialer:blocked`). Block rules are evaluated before allow rules; non-DID callers stay on local phone-hash rules.

## Auth Planes

- **App-to-service XRPC (`/xrpc/com.phonicfactory.switchboard.*`)**: static DID allowlist via `@phonicfactory/atproto-cf-auth/service-auth` (`ALLOWED_CALLER_DIDS`, **fail closed** when empty). Privileged mutations (`bindPhone`, `unbindPhone`, `createUnverified: true`, `issueCallerVerification`, `verifyCallerToken`) additionally require membership in `PROVISION_CALLER_DIDS`.
- **Twilio webhooks (`/webhooks/twilio/*`)**: standard HTTP validated with HMAC-SHA1 `X-Twilio-Signature` when `TWILIO_AUTH_TOKEN` is set.

## Development

```bash
npm install
npm run build
npm run typecheck
npm test
```
