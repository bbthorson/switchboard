import { D1ReplayGuard } from '@phonicfactory/atproto-cf-auth/service-auth';
import { createApp, SWITCHBOARD_SERVICE_ID } from './app';
import { createServiceAuthVerifier, parseDidSet } from './auth/service-auth';
import { loadSigningKey } from './auth/signing-key';
import { createHttpBouncerChecker, NoopBouncerChecker } from './bouncer';
import { D1Store } from './d1-store';
import { createRecordingHandoffHandler } from './twilio/recording-handoff';
import { createTwilioRestClient } from './twilio/rest';
import { createTwilioVerifyClient } from './twilio/verify';

export interface Env {
  DB: D1Database;
  PUBLIC_BASE_URL: string;
  SWITCHBOARD_DID: string;
  /** Comma-separated app DIDs allowed on the XRPC plane. Empty = fail closed. */
  ALLOWED_CALLER_DIDS?: string;
  /** Comma-separated subset allowed for privileged mutations & createUnverified=true. */
  PROVISION_CALLER_DIDS?: string;
  /** Comma-separated E.164 calling codes allowed for outbound voice/SMS. Defaults to "1" (NANP). */
  TELEPHONY_ALLOWED_CALLING_CODES?: string;
  BOUNCER_BASE_URL?: string;
  BOUNCER_DID?: string;
  PHONE_HASH_PEPPER?: string;
  TWILIO_ACCOUNT_SID?: string;
  TWILIO_AUTH_TOKEN?: string;
  TWILIO_PHONE_NUMBER?: string;
  TWILIO_VERIFY_SERVICE_SID?: string;
  /** Optional ES256 private JWK for signing outbound Bouncer & callback service-auth JWTs. */
  SWITCHBOARD_SIGNING_JWK?: string;
  /** Local dev only: trust `x-dev-did`. Never set in production. */
  DEV_AUTH?: string;
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext) {
    const store = new D1Store(env.DB);
    const verify = createServiceAuthVerifier({
      audience: env.SWITCHBOARD_DID,
      serviceId: SWITCHBOARD_SERVICE_ID,
      replay: new D1ReplayGuard(env.DB, { createTable: false }),
    });

    const signing = env.SWITCHBOARD_SIGNING_JWK
      ? await loadSigningKey({
          jwkJson: env.SWITCHBOARD_SIGNING_JWK,
          iss: env.SWITCHBOARD_DID,
          ...(env.BOUNCER_DID ? { aud: env.BOUNCER_DID } : {}),
        })
      : null;

    const bouncer =
      signing && env.BOUNCER_DID && env.BOUNCER_BASE_URL
        ? createHttpBouncerChecker({
            baseUrl: env.BOUNCER_BASE_URL,
            getToken: (lxm) => signing.signer({ lxm }),
          })
        : new NoopBouncerChecker();

    const twilioClient =
      env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN
        ? createTwilioRestClient({
            accountSid: env.TWILIO_ACCOUNT_SID,
            authToken: env.TWILIO_AUTH_TOKEN,
            fromNumber: env.TWILIO_PHONE_NUMBER,
          })
        : undefined;

    const verifyClient =
      env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN && env.TWILIO_VERIFY_SERVICE_SID
        ? createTwilioVerifyClient({
            accountSid: env.TWILIO_ACCOUNT_SID,
            authToken: env.TWILIO_AUTH_TOKEN,
            serviceSid: env.TWILIO_VERIFY_SERVICE_SID,
          })
        : undefined;

    const signCallback = signing
      ? ({ audienceDid, lxm }: { audienceDid: string; lxm?: string }) => signing.signForAudience(audienceDid, lxm)
      : undefined;

    const onRecordingComplete =
      env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN && signCallback
        ? createRecordingHandoffHandler({
            store,
            accountSid: env.TWILIO_ACCOUNT_SID,
            authToken: env.TWILIO_AUTH_TOKEN,
            phoneHashPepper: env.PHONE_HASH_PEPPER,
            signCallback,
          })
        : undefined;

    const app = createApp({
      store,
      allowedCallerDids: parseDidSet(env.ALLOWED_CALLER_DIDS),
      provisionCallerDids: parseDidSet(env.PROVISION_CALLER_DIDS),
      allowedCallingCodes: env.TELEPHONY_ALLOWED_CALLING_CODES,
      bouncer,
      twilioClient,
      verifyClient,
      signCallback,
      onRecordingComplete,
      phoneHashPepper: env.PHONE_HASH_PEPPER,
      twilioAuthToken: env.TWILIO_AUTH_TOKEN,
      publicBaseUrl: env.PUBLIC_BASE_URL,
      switchboardDid: env.SWITCHBOARD_DID,
      publicKeyMultibase: signing?.publicKeyMultibase,
      verifyCaller: async (r, lxm) => {
        if (env.DEV_AUTH === 'true') return r.headers.get('x-dev-did');
        const result = await verify(r.headers.get('authorization'), lxm);
        return result.ok ? result.did : null;
      },
    });
    return app.fetch(req, env, ctx);
  },

  async scheduled(_event: ScheduledController, env: Env) {
    const store = new D1Store(env.DB);
    await Promise.all([
      new D1ReplayGuard(env.DB, { createTable: false }).sweep(),
      store.sweepExpiredVerifications(Date.now()),
    ]);
  },
} satisfies ExportedHandler<Env>;
