import {
  BindPhoneInputSchema,
  GetRoutingInputSchema,
  GetScreeningConfigInputSchema,
  IssueCallerVerificationInputSchema,
  parseStirVerstat,
  PutScreeningConfigInputSchema,
  ResolveOffProtocolIdentityInputSchema,
  SWITCHBOARD_METHOD,
  SWITCHBOARD_SERVICE_ID,
  UnbindPhoneInputSchema,
  VerifyCallerTokenInputSchema,
} from '@bbthorson/switchboard-shared';
import { type Context, Hono } from 'hono';
import { z } from 'zod';
import { type BouncerChecker, NoopBouncerChecker } from './bouncer';
import { evaluateCallScreening, resolveOffProtocolIdentity } from './identity-service';
import { hashPhone } from './phone-hash';
import { type ScreeningConfigRecord, type SwitchboardStore, toScreeningConfigDto } from './store';
import { verifyTwilioSignature } from './twilio/signature';
import { twimlReject, twimlSay, twimlSms, twimlVoicemail } from './twilio/twiml';

export { SWITCHBOARD_SERVICE_ID };

export type CallerVerifier = (req: Request, lxm: string) => Promise<string | null>;

export interface AppDeps {
  store: SwitchboardStore;
  verifyCaller: CallerVerifier;
  /** App DIDs allowed on the XRPC plane. Empty = fail closed (403). */
  allowedCallerDids: ReadonlySet<string>;
  /** Subset allowed for privileged mutations & createUnverified=true. Empty = fail closed. */
  provisionCallerDids: ReadonlySet<string>;
  bouncer?: BouncerChecker;
  phoneHashPepper?: string;
  twilioAuthToken?: string;
  publicBaseUrl: string;
  switchboardDid?: string;
  /** Optional `#atproto` ES256 Multikey advertised in `/.well-known/did.json`. */
  publicKeyMultibase?: string;
  now?: () => Date;
}

type Vars = { Variables: { did: string } };

const DidSchema = z.string().regex(/^did:[a-z]+:[a-zA-Z0-9._:%-]+$/);
const STOP_WORDS = new Set(['STOP', 'STOPALL', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT']);
const START_WORDS = new Set(['START', 'YES', 'UNSTOP']);

const xrpcFail = (c: Context, status: 400 | 401 | 403 | 404 | 409 | 501, error: string, message: string) =>
  c.json({ error, message }, status);

function newVerificationToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function parseFormParams(req: Request): Promise<Record<string, string>> {
  const text = await req.text();
  const params: Record<string, string> = {};
  const sp = new URLSearchParams(text);
  for (const [k, v] of sp.entries()) params[k] = v;
  return params;
}

export function createApp(deps: AppDeps) {
  const now = deps.now ?? (() => new Date());
  const bouncer = deps.bouncer ?? new NoopBouncerChecker();
  const identityDeps = { store: deps.store, bouncer, pepper: deps.phoneHashPepper, now };

  const app = new Hono<Vars>();

  const requireAllowedApp = (lxm: string, requireProvision = false) => async (c: Context<Vars>, next: () => Promise<void>) => {
    const did = await deps.verifyCaller(c.req.raw, lxm);
    if (!did || !DidSchema.safeParse(did).success) return xrpcFail(c, 401, 'AuthRequired', 'authentication required');
    if (deps.allowedCallerDids.size === 0 || !deps.allowedCallerDids.has(did)) {
      return xrpcFail(c, 403, 'CallerNotAllowed', 'caller DID is not authorized');
    }
    if (requireProvision && (deps.provisionCallerDids.size === 0 || !deps.provisionCallerDids.has(did))) {
      return xrpcFail(c, 403, 'Forbidden', 'caller DID lacks provision role');
    }
    c.set('did', did);
    await next();
  };

  app.get('/health', (c) => c.json({ ok: true, service: 'switchboard' }));

  app.get('/.well-known/did.json', (c) => {
    if (!deps.switchboardDid) return c.json({ error: 'NotFound', message: 'no DID configured' }, 404);
    const keyId = `${deps.switchboardDid}#atproto`;
    return c.json({
      '@context': ['https://www.w3.org/ns/did/v1'],
      id: deps.switchboardDid,
      ...(deps.publicKeyMultibase
        ? {
            verificationMethod: [
              {
                id: keyId,
                type: 'Multikey',
                controller: deps.switchboardDid,
                publicKeyMultibase: deps.publicKeyMultibase,
              },
            ],
            authentication: [keyId],
          }
        : {}),
      service: [{ id: `#${SWITCHBOARD_SERVICE_ID}`, type: 'SwitchboardService', serviceEndpoint: deps.publicBaseUrl }],
    });
  });

  // --- Job 2: Off-protocol identity resolution & bindings (POST JSON only) ---

  app.post(`/xrpc/${SWITCHBOARD_METHOD.resolveOffProtocol}`, requireAllowedApp(SWITCHBOARD_METHOD.resolveOffProtocol), async (c) => {
    const parsed = ResolveOffProtocolIdentityInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return xrpcFail(c, 400, 'InvalidRequest', parsed.error.message);

    const callerDid = c.get('did');
    if (parsed.data.createUnverified === true && !deps.provisionCallerDids.has(callerDid)) {
      return xrpcFail(c, 403, 'Forbidden', 'caller is not permitted to create unverified identity rows');
    }

    const resolution = await resolveOffProtocolIdentity(identityDeps, {
      ...parsed.data,
      createUnverified: parsed.data.createUnverified ?? false,
    });
    return c.json(resolution, 200);
  });

  app.post(`/xrpc/${SWITCHBOARD_METHOD.bindPhone}`, requireAllowedApp(SWITCHBOARD_METHOD.bindPhone, true), async (c) => {
    const parsed = BindPhoneInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return xrpcFail(c, 400, 'InvalidRequest', parsed.error.message);

    const ts = now().getTime();
    const verifiedAt = parsed.data.verifiedAt ? new Date(parsed.data.verifiedAt).getTime() : ts;
    const phoneHash = await hashPhone(parsed.data.phone, deps.phoneHashPepper);
    const result = await deps.store.bindPhone({
      uid: parsed.data.uid,
      did: parsed.data.did,
      phoneHash,
      method: parsed.data.method,
      verifiedAt,
      now: ts,
    });
    return c.json({
      uid: result.record.uid,
      ...(result.record.did ? { did: result.record.did } : {}),
      verificationMethod: result.record.phoneVerificationMethod ?? parsed.data.method,
      verifiedAt: new Date(result.record.phoneVerifiedAt ?? verifiedAt).toISOString(),
      downgradePrevented: result.downgradePrevented,
    });
  });

  app.post(`/xrpc/${SWITCHBOARD_METHOD.unbindPhone}`, requireAllowedApp(SWITCHBOARD_METHOD.unbindPhone, true), async (c) => {
    const parsed = UnbindPhoneInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return xrpcFail(c, 400, 'InvalidRequest', parsed.error.message);
    return c.json({ cleared: await deps.store.unbindPhone(parsed.data.uid) });
  });

  app.post(
    `/xrpc/${SWITCHBOARD_METHOD.issueCallerVerification}`,
    requireAllowedApp(SWITCHBOARD_METHOD.issueCallerVerification, true),
    async (c) => {
      const parsed = IssueCallerVerificationInputSchema.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) return xrpcFail(c, 400, 'InvalidRequest', parsed.error.message);

      // Invariant: TN-Validation-Failed* suppresses confirmation SMS.
      if (parseStirVerstat(parsed.data.stirVerstat) === 'failed') {
        return c.json({ suppressed: true, reason: 'stir_failed' as const });
      }

      const phoneHash = await hashPhone(parsed.data.phone, deps.phoneHashPepper);
      if (await deps.store.isSmsOptedOut(phoneHash)) {
        return c.json({ suppressed: true, reason: 'sms_opted_out' as const });
      }

      const createdAt = now().getTime();
      const expiresAt = createdAt + (parsed.data.ttlSeconds ?? 24 * 60 * 60) * 1000;
      const token = newVerificationToken();
      await deps.store.putCallerVerification({
        token,
        phoneHash,
        unverifiedUid: parsed.data.unverifiedUid,
        promptPostId: parsed.data.promptPostId,
        creatorHandle: parsed.data.creatorHandle ?? null,
        replyPostId: parsed.data.replyPostId ?? null,
        createdAt,
        expiresAt,
        verifiedAt: null,
      });
      return c.json({ suppressed: false, token, expiresAt: new Date(expiresAt).toISOString() });
    },
  );

  app.post(
    `/xrpc/${SWITCHBOARD_METHOD.verifyCallerToken}`,
    requireAllowedApp(SWITCHBOARD_METHOD.verifyCallerToken, true),
    async (c) => {
      const parsed = VerifyCallerTokenInputSchema.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) return xrpcFail(c, 400, 'InvalidRequest', parsed.error.message);

      const record = await deps.store.getCallerVerification(parsed.data.token);
      if (!record) return c.json({ verified: false, reason: 'not_found' as const });
      if (record.verifiedAt !== null) return c.json({ verified: false, reason: 'already_verified' as const });
      const ts = now().getTime();
      if (record.expiresAt <= ts) return c.json({ verified: false, reason: 'expired' as const });

      await deps.store.markCallerVerificationVerified(record.token, ts, parsed.data.did);
      return c.json({
        verified: true,
        uid: record.unverifiedUid,
        promptPostId: record.promptPostId,
        ...(record.replyPostId ? { replyPostId: record.replyPostId } : {}),
      });
    },
  );

  // --- Job 3: Call screening & voicemail routing ---

  app.post(`/xrpc/${SWITCHBOARD_METHOD.putScreeningConfig}`, requireAllowedApp(SWITCHBOARD_METHOD.putScreeningConfig), async (c) => {
    const parsed = PutScreeningConfigInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return xrpcFail(c, 400, 'InvalidRequest', parsed.error.message);

    const localPhoneRules = await Promise.all(
      parsed.data.localPhoneRules.map(async (r) => ({
        id: r.id,
        action: r.action,
        phoneHash: r.phoneHash ?? (await hashPhone(r.e164!, deps.phoneHashPepper)),
      })),
    );

    const saved = await deps.store.putScreeningConfig({
      ownerDid: parsed.data.ownerDid,
      ownerUid: parsed.data.ownerUid ?? null,
      defaultTarget: parsed.data.defaultTarget,
      options: parsed.data.options,
      bouncerListRules: parsed.data.bouncerListRules,
      localPhoneRules,
      updatedAt: now().getTime(),
    });
    return c.json(toScreeningConfigDto(saved), 200);
  });

  app.post(`/xrpc/${SWITCHBOARD_METHOD.getScreeningConfig}`, requireAllowedApp(SWITCHBOARD_METHOD.getScreeningConfig), async (c) => {
    const parsed = GetScreeningConfigInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return xrpcFail(c, 400, 'InvalidRequest', parsed.error.message);

    const config = parsed.data.ownerDid
      ? await deps.store.getScreeningConfigByDid(parsed.data.ownerDid)
      : await deps.store.getScreeningConfigByUid(parsed.data.ownerUid!);
    if (!config) return xrpcFail(c, 404, 'NotFound', 'screening config not found');
    return c.json(toScreeningConfigDto(config), 200);
  });

  app.post(`/xrpc/${SWITCHBOARD_METHOD.getRouting}`, requireAllowedApp(SWITCHBOARD_METHOD.getRouting), async (c) => {
    const parsed = GetRoutingInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return xrpcFail(c, 400, 'InvalidRequest', parsed.error.message);

    let config: ScreeningConfigRecord | null = null;
    if (parsed.data.did) {
      config = await deps.store.getScreeningConfigByDid(parsed.data.did);
      if (!config) {
        const binding = await deps.store.getBindingByDid(parsed.data.did);
        if (binding) config = await deps.store.getScreeningConfigByUid(binding.uid);
      }
    } else {
      config = await deps.store.getScreeningConfigByUid(parsed.data.uid!);
      if (!config) {
        const binding = await deps.store.getBindingByUid(parsed.data.uid!);
        if (binding?.did) config = await deps.store.getScreeningConfigByDid(binding.did);
      }
    }

    if (!config) return xrpcFail(c, 404, 'NotFound', 'no routing config for that account');

    if (parsed.data.callerPhone !== undefined) {
      const screening = await evaluateCallScreening(identityDeps, {
        config,
        callerPhone: parsed.data.callerPhone,
        stirVerstat: parsed.data.stirVerstat,
        forwarded: parsed.data.forwarded,
      });
      return c.json({ default: config.defaultTarget, options: config.options, screening }, 200);
    }

    return c.json({ default: config.defaultTarget, options: config.options }, 200);
  });

  // --- Twilio inbound webhooks (HTTP plane, signature-verified when configured) ---

  const verifyTwilio = async (c: Context, params: Record<string, string>): Promise<boolean> => {
    if (!deps.twilioAuthToken) return true;
    const url = `${deps.publicBaseUrl.replace(/\/+$/, '')}${new URL(c.req.url).pathname}`;
    return verifyTwilioSignature({
      authToken: deps.twilioAuthToken,
      signature: c.req.header('x-twilio-signature'),
      url,
      params,
    });
  };

  app.post('/webhooks/twilio/voice', async (c) => {
    const params = await parseFormParams(c.req.raw);
    if (!(await verifyTwilio(c, params))) {
      return c.text('Invalid Twilio signature', 403);
    }

    const ownerDid = c.req.query('ownerDid');
    const callerPhone = params.From;
    const stirVerstat = params.StirVerstat;
    const forwarded = Boolean(params.ForwardedFrom || params.Diversion);

    c.header('content-type', 'text/xml; charset=utf-8');
    if (!ownerDid) {
      return c.body(twimlVoicemail({}), 200);
    }

    const config = await deps.store.getScreeningConfigByDid(ownerDid);
    if (!config) {
      return c.body(twimlVoicemail({}), 200);
    }

    const decision = await evaluateCallScreening(identityDeps, {
      config,
      callerPhone,
      stirVerstat,
      forwarded,
    });

    if (decision.action === 'block') {
      return c.body(twimlReject(), 200);
    }
    if (decision.action === 'allow_bypass') {
      return c.body(twimlSay('Connecting your call.'), 200);
    }
    return c.body(
      twimlVoicemail({
        audioUrl: config.defaultTarget?.audioUrl,
        message: config.defaultTarget?.title ? `Please leave a message for ${config.defaultTarget.title}.` : undefined,
      }),
      200,
    );
  });

  app.post('/webhooks/twilio/sms', async (c) => {
    const params = await parseFormParams(c.req.raw);
    if (!(await verifyTwilio(c, params))) {
      return c.text('Invalid Twilio signature', 403);
    }

    const from = params.From;
    const bodyWord = (params.Body ?? '').trim().toUpperCase();
    c.header('content-type', 'text/xml; charset=utf-8');

    if (from) {
      const phoneHash = await hashPhone(from, deps.phoneHashPepper);
      const ts = now().getTime();
      if (STOP_WORDS.has(bodyWord)) {
        await deps.store.setSmsOptOut(phoneHash, true, ts);
        return c.body(twimlSms('You have been unsubscribed from messages.'), 200);
      }
      if (START_WORDS.has(bodyWord)) {
        await deps.store.setSmsOptOut(phoneHash, false, ts);
        return c.body(twimlSms('You have been resubscribed to messages.'), 200);
      }
    }
    return c.body(twimlSms(), 200);
  });

  app.all('/xrpc/*', (c) => xrpcFail(c, 501, 'MethodNotImplemented', 'method not implemented'));

  return app;
}
