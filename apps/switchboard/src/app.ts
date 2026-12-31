import {
  BindPhoneInputSchema,
  GetCallerVerificationInputSchema,
  getForwardingInstructions,
  GetRoutingInputSchema,
  GetScreeningConfigInputSchema,
  isAllowedDestination,
  IssueCallerVerificationInputSchema,
  LookupPhoneInputSchema,
  parseStirVerstat,
  PlaceCallInputSchema,
  ProvisionNumberInputSchema,
  PutScreeningConfigInputSchema,
  ReleaseNumberInputSchema,
  type ReplyCallerProvenance,
  ResolveOffProtocolIdentityInputSchema,
  SendOtpInputSchema,
  SendSmsInputSchema,
  SWITCHBOARD_METHOD,
  SWITCHBOARD_SERVICE_ID,
  UnbindPhoneInputSchema,
  VerifyCallerTokenInputSchema,
  VerifyOtpInputSchema,
} from '@phonicfactory/switchboard-shared';
import { type Context, Hono } from 'hono';
import { z } from 'zod';
import { deriveLxmFromUrl } from './auth/signing-key';
import { type BouncerChecker, NoopBouncerChecker } from './bouncer';
import { evaluateCallScreening, resolveOffProtocolIdentity } from './identity-service';
import { hashPhone } from './phone-hash';
import { type ScreeningConfigRecord, type SwitchboardStore, toScreeningConfigDto } from './store';
import { isTwilioPlayable } from './twilio/playable-audio';
import type { TwilioRestClient } from './twilio/rest';
import { verifyTwilioSignature } from './twilio/signature';
import { compileCallActionsToTwiml, twimlGatherMenu, twimlReject, twimlSay, twimlSms, twimlVoicemail } from './twilio/twiml';
import { type TwilioVerifyClient, TwilioVerifyError } from './twilio/verify';

export { SWITCHBOARD_SERVICE_ID };

export type CallerVerifier = (req: Request, lxm: string) => Promise<string | null>;

export interface RecordingCompleteEvent {
  ownerDid: string;
  promptPostId: string;
  recordingUrl: string;
  recordingSid?: string;
  callerPhone?: string;
  provenance: ReplyCallerProvenance;
}

export interface AppDeps {
  store: SwitchboardStore;
  verifyCaller: CallerVerifier;
  /** App DIDs allowed on the XRPC plane. Empty = fail closed (403). */
  allowedCallerDids: ReadonlySet<string>;
  /** Subset allowed for privileged mutations & createUnverified=true. Empty = fail closed. */
  provisionCallerDids: ReadonlySet<string>;
  bouncer?: BouncerChecker;
  twilioClient?: TwilioRestClient;
  verifyClient?: TwilioVerifyClient;
  signCallback?: (opts: { audienceDid: string; lxm?: string }) => Promise<string>;
  callbackFetch?: typeof globalThis.fetch;
  /** Comma-separated E.164 calling codes allowed for outbound voice/SMS. Defaults to `"1"` (NANP). */
  allowedCallingCodes?: string;
  probePlayableAudio?: (url: string) => Promise<boolean>;
  onRecordingComplete?: (event: RecordingCompleteEvent) => Promise<void>;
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
const START_WORDS = new Set(['START', 'UNSTOP']);
const CONFIRM_WORDS = new Set(['YES', 'Y', 'CONFIRM']);

const xrpcFail = (
  c: Context,
  status: 400 | 401 | 403 | 404 | 409 | 429 | 501 | 502 | 503,
  error: string,
  message: string,
  providerCode?: number,
) => c.json({ error, message, ...(providerCode !== undefined ? { providerCode } : {}) }, status);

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

function buildRecordActionUrl(opts: {
  ownerDid: string;
  promptPostId: string;
  stirVerstat?: string;
  forwarded?: boolean;
}): string {
  const qs = new URLSearchParams({ ownerDid: opts.ownerDid, promptPostId: opts.promptPostId });
  if (opts.stirVerstat) qs.set('stirVerstat', opts.stirVerstat);
  if (opts.forwarded) qs.set('forwarded', '1');
  return `/webhooks/twilio/record?${qs.toString()}`;
}

export function createApp(deps: AppDeps) {
  const now = deps.now ?? (() => new Date());
  const bouncer = deps.bouncer ?? new NoopBouncerChecker();
  const probePlayable = deps.probePlayableAudio ?? ((url: string) => isTwilioPlayable(url));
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

  // Someone opening the bare address in a browser gets the docs.
  app.get('/', (c) => c.redirect('https://phonicfactory.com/parts/switchboard/'));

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
        ownerDid: parsed.data.ownerDid ?? null,
        createdAt,
        expiresAt,
        verifiedAt: null,
      });
      return c.json({ suppressed: false, token, expiresAt: new Date(expiresAt).toISOString() });
    },
  );

  app.post(
    `/xrpc/${SWITCHBOARD_METHOD.getCallerVerification}`,
    requireAllowedApp(SWITCHBOARD_METHOD.getCallerVerification),
    async (c) => {
      const parsed = GetCallerVerificationInputSchema.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) return xrpcFail(c, 400, 'InvalidRequest', parsed.error.message);

      const record = await deps.store.getCallerVerification(parsed.data.token);
      if (!record) return c.json({ status: 'not_found' as const });

      const ts = now().getTime();
      const status =
        record.verifiedAt !== null
          ? ('verified' as const)
          : record.expiresAt <= ts
            ? ('expired' as const)
            : ('pending' as const);

      return c.json({
        status,
        ...(record.creatorHandle ? { creatorHandle: record.creatorHandle } : {}),
        promptPostId: record.promptPostId,
        ...(record.replyPostId ? { replyPostId: record.replyPostId } : {}),
      });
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

  // --- Job 3: Call screening, routing & telecom ---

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
    const forwardedPhoneHash = parsed.data.forwardedPhone
      ? await hashPhone(parsed.data.forwardedPhone, deps.phoneHashPepper)
      : (parsed.data.forwardedPhoneHash ?? null);

    const saved = await deps.store.putScreeningConfig({
      ownerDid: parsed.data.ownerDid,
      ownerUid: parsed.data.ownerUid ?? null,
      defaultTarget: parsed.data.defaultTarget,
      options: parsed.data.options,
      bouncerListRules: parsed.data.bouncerListRules,
      localPhoneRules,
      allowBypassAction: parsed.data.allowBypassAction ?? null,
      recordMaxLengthSeconds: parsed.data.recordMaxLengthSeconds ?? null,
      forwardedPhoneHash,
      callback: parsed.data.callback ?? null,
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

  app.post(`/xrpc/${SWITCHBOARD_METHOD.lookupPhone}`, requireAllowedApp(SWITCHBOARD_METHOD.lookupPhone), async (c) => {
    const parsed = LookupPhoneInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return xrpcFail(c, 400, 'InvalidRequest', parsed.error.message);

    if (!deps.twilioClient) {
      return xrpcFail(c, 503, 'NotConfigured', 'Twilio Lookup is not configured');
    }
    const result = await deps.twilioClient.lookupLineType(parsed.data.phone);
    const forwardingInstructions = parsed.data.forwardingNumber
      ? getForwardingInstructions(result.carrier, parsed.data.forwardingNumber, parsed.data.appName)
      : undefined;
    return c.json({ ...result, ...(forwardingInstructions ? { forwardingInstructions } : {}) }, 200);
  });

  app.post(`/xrpc/${SWITCHBOARD_METHOD.sendSms}`, requireAllowedApp(SWITCHBOARD_METHOD.sendSms, true), async (c) => {
    const parsed = SendSmsInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return xrpcFail(c, 400, 'InvalidRequest', parsed.error.message);

    if (parseStirVerstat(parsed.data.stirVerstat) === 'failed') {
      return c.json({ sent: false, suppressedReason: 'stir_failed' as const });
    }
    const phoneHash = await hashPhone(parsed.data.to, deps.phoneHashPepper);
    if (await deps.store.isSmsOptedOut(phoneHash)) {
      return c.json({ sent: false, suppressedReason: 'sms_opted_out' as const });
    }
    if (!isAllowedDestination(parsed.data.to, deps.allowedCallingCodes)) {
      return c.json({ sent: false, suppressedReason: 'geo_blocked' as const });
    }
    if (!deps.twilioClient) {
      return c.json({ sent: false, suppressedReason: 'not_configured' as const });
    }
    const ok = await deps.twilioClient.sendSms({ to: parsed.data.to, body: parsed.data.body });
    return c.json(ok ? { sent: true } : { sent: false, suppressedReason: 'provider_error' as const });
  });

  app.post(`/xrpc/${SWITCHBOARD_METHOD.sendOtp}`, requireAllowedApp(SWITCHBOARD_METHOD.sendOtp, true), async (c) => {
    const parsed = SendOtpInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return xrpcFail(c, 400, 'InvalidRequest', parsed.error.message);
    if (!isAllowedDestination(parsed.data.to, deps.allowedCallingCodes)) {
      return xrpcFail(c, 403, 'GeoBlocked', 'destination calling code is not allowed');
    }
    if (!deps.verifyClient) {
      return xrpcFail(c, 503, 'NotConfigured', 'Twilio Verify is not configured');
    }
    try {
      const result = await deps.verifyClient.sendVerification({ to: parsed.data.to, channel: parsed.data.channel });
      return c.json({ status: result.status }, 200);
    } catch (err) {
      if (err instanceof TwilioVerifyError) {
        const status = err.httpStatus === 429 ? 429 : err.httpStatus >= 400 && err.httpStatus < 500 ? 400 : 502;
        return xrpcFail(c, status, 'VerifyError', err.message, err.providerCode);
      }
      return xrpcFail(c, 502, 'VerifyError', 'Twilio Verify request failed');
    }
  });

  app.post(`/xrpc/${SWITCHBOARD_METHOD.verifyOtp}`, requireAllowedApp(SWITCHBOARD_METHOD.verifyOtp, true), async (c) => {
    const parsed = VerifyOtpInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return xrpcFail(c, 400, 'InvalidRequest', parsed.error.message);
    if (!deps.verifyClient) {
      return xrpcFail(c, 503, 'NotConfigured', 'Twilio Verify is not configured');
    }
    let result: { approved: boolean; status: string };
    try {
      result = await deps.verifyClient.checkVerification({ to: parsed.data.to, code: parsed.data.code });
    } catch (err) {
      if (err instanceof TwilioVerifyError) {
        const status = err.httpStatus === 429 ? 429 : err.httpStatus >= 400 && err.httpStatus < 500 ? 400 : 502;
        return xrpcFail(c, status, 'VerifyError', err.message, err.providerCode);
      }
      return xrpcFail(c, 502, 'VerifyError', 'Twilio Verify request failed');
    }

    if (result.approved && parsed.data.bind) {
      const ts = now().getTime();
      const phoneHash = await hashPhone(parsed.data.to, deps.phoneHashPepper);
      const bound = await deps.store.bindPhone({
        uid: parsed.data.bind.uid,
        did: parsed.data.bind.did,
        phoneHash,
        method: 'sms_otp',
        verifiedAt: ts,
        now: ts,
      });
      return c.json({
        approved: true,
        status: result.status,
        binding: {
          uid: bound.record.uid,
          ...(bound.record.did ? { did: bound.record.did } : {}),
          verificationMethod: bound.record.phoneVerificationMethod ?? 'sms_otp',
          verifiedAt: new Date(bound.record.phoneVerifiedAt ?? ts).toISOString(),
          downgradePrevented: bound.downgradePrevented,
        },
      });
    }

    return c.json({ approved: result.approved, status: result.status }, 200);
  });

  app.post(`/xrpc/${SWITCHBOARD_METHOD.provisionNumber}`, requireAllowedApp(SWITCHBOARD_METHOD.provisionNumber, true), async (c) => {
    const parsed = ProvisionNumberInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return xrpcFail(c, 400, 'InvalidRequest', parsed.error.message);
    if (!deps.twilioClient) {
      return xrpcFail(c, 503, 'NotConfigured', 'Twilio credentials are not configured');
    }

    const ownerTag = parsed.data.ownerUid ?? parsed.data.ownerDid;
    const voiceUrl = `${deps.publicBaseUrl.replace(/\/+$/, '')}/webhooks/twilio/voice`;
    const purchased = await deps.twilioClient.provisionNumber({
      ownerTag,
      voiceUrl,
      country: parsed.data.country,
    });
    const phoneHash = await hashPhone(purchased.phoneNumber, deps.phoneHashPepper);
    await deps.store.putDedicatedNumber({
      sid: purchased.sid,
      ownerDid: parsed.data.ownerDid,
      ownerUid: parsed.data.ownerUid ?? null,
      phoneNumber: purchased.phoneNumber,
      phoneHash,
      createdAt: now().getTime(),
    });
    return c.json({ sid: purchased.sid, phoneNumber: purchased.phoneNumber, ownerDid: parsed.data.ownerDid }, 200);
  });

  app.post(`/xrpc/${SWITCHBOARD_METHOD.releaseNumber}`, requireAllowedApp(SWITCHBOARD_METHOD.releaseNumber, true), async (c) => {
    const parsed = ReleaseNumberInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return xrpcFail(c, 400, 'InvalidRequest', parsed.error.message);
    if (!deps.twilioClient) {
      return xrpcFail(c, 503, 'NotConfigured', 'Twilio credentials are not configured');
    }

    const existing = await deps.store.getDedicatedNumberBySid(parsed.data.sid);
    if (existing && existing.ownerDid !== parsed.data.ownerDid) {
      return xrpcFail(c, 403, 'Forbidden', 'number does not belong to ownerDid');
    }
    const expectedOwnerTag = parsed.data.ownerUid ?? existing?.ownerUid ?? parsed.data.ownerDid;
    try {
      await deps.twilioClient.releaseNumber({ sid: parsed.data.sid, expectedOwnerTag });
    } catch (err) {
      return xrpcFail(c, 403, 'Forbidden', err instanceof Error ? err.message : 'refused to release number');
    }
    await deps.store.deleteDedicatedNumber(parsed.data.sid);
    return c.json({ released: true }, 200);
  });

  app.post(`/xrpc/${SWITCHBOARD_METHOD.placeCall}`, requireAllowedApp(SWITCHBOARD_METHOD.placeCall, true), async (c) => {
    const parsed = PlaceCallInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return xrpcFail(c, 400, 'InvalidRequest', parsed.error.message);
    if (!isAllowedDestination(parsed.data.to, deps.allowedCallingCodes)) {
      return xrpcFail(c, 403, 'GeoBlocked', 'destination calling code is not allowed');
    }
    if (!deps.twilioClient) {
      return xrpcFail(c, 503, 'NotConfigured', 'Twilio credentials are not configured');
    }
    const result = await deps.twilioClient.placeCall({
      to: parsed.data.to,
      from: parsed.data.from,
      url: parsed.data.callbackUrl,
    });
    return c.json(result, 200);
  });

  // --- Twilio inbound webhooks (HTTP plane, signature-verified when configured) ---

  const verifyTwilio = async (c: Context, params: Record<string, string>): Promise<boolean> => {
    if (!deps.twilioAuthToken) return true;
    // Twilio signs the full URL, query included. Leaving the query out rejects
    // every recording, keypad and verification webhook.
    const { pathname, search } = new URL(c.req.url);
    const url = `${deps.publicBaseUrl.replace(/\/+$/, '')}${pathname}${search}`;
    return verifyTwilioSignature({
      authToken: deps.twilioAuthToken,
      signature: c.req.header('x-twilio-signature'),
      url,
      params,
    });
  };

  const resolvePlayableUrl = async (audioUrl: string | undefined): Promise<string | undefined> => {
    if (!audioUrl) return undefined;
    return (await probePlayable(audioUrl)) ? audioUrl : undefined;
  };

  const callbackFetch = deps.callbackFetch ?? globalThis.fetch;

  const postSignedCallback = async (opts: {
    url: string;
    audienceDid: string;
    body: unknown;
    eventName: string;
  }): Promise<void> => {
    if (!deps.signCallback) return;
    try {
      const lxm = deriveLxmFromUrl(opts.url);
      const jwt = await deps.signCallback({
        audienceDid: opts.audienceDid,
        ...(lxm ? { lxm } : {}),
      });
      const res = await callbackFetch(opts.url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${jwt}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(opts.body),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {
        console.warn(JSON.stringify({ event: `${opts.eventName}_failed`, status: res.status }));
      }
    } catch (err) {
      console.warn(JSON.stringify({ event: `${opts.eventName}_error`, error: String(err) }));
    }
  };

  const resolveOwnerConfig = async (params: Record<string, string>, queryOwnerDid?: string): Promise<ScreeningConfigRecord | null> => {
    if (queryOwnerDid) {
      return deps.store.getScreeningConfigByDid(queryOwnerDid);
    }
    const toNumber = params.To ?? params.Called;
    if (toNumber) {
      const toHash = await hashPhone(toNumber, deps.phoneHashPepper);
      const dedicated = await deps.store.getDedicatedNumberByPhoneHash(toHash);
      if (dedicated?.ownerDid) {
        return deps.store.getScreeningConfigByDid(dedicated.ownerDid);
      }
    }
    if (params.ForwardedFrom) {
      const fwdHash = await hashPhone(params.ForwardedFrom, deps.phoneHashPepper);
      const shared = await deps.store.getScreeningConfigByForwardedPhoneHash(fwdHash);
      if (shared) return shared;
    }
    return null;
  };

  const handleIncomingVoice = async (c: Context) => {
    const params = await parseFormParams(c.req.raw);
    if (!(await verifyTwilio(c, params))) {
      return c.text('Invalid Twilio signature', 403);
    }

    const callerPhone = params.From;
    const stirVerstat = params.StirVerstat;
    const forwarded = Boolean(params.ForwardedFrom || params.Diversion);

    c.header('content-type', 'text/xml; charset=utf-8');
    const config = await resolveOwnerConfig(params, c.req.query('ownerDid') ?? undefined);
    if (!config) {
      return c.body(twimlVoicemail({}), 200);
    }
    const ownerDid = config.ownerDid;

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
      if (config.allowBypassAction && config.allowBypassAction.length > 0) {
        return c.body(compileCallActionsToTwiml(config.allowBypassAction), 200);
      }
      return c.body(twimlSay('Connecting your call.'), 200);
    }

    const playableUrl = await resolvePlayableUrl(config.defaultTarget?.audioUrl);
    const maxLengthSeconds = config.recordMaxLengthSeconds ?? undefined;
    if (config.options.length > 0) {
      const handleQs = new URLSearchParams({ ownerDid });
      if (stirVerstat) handleQs.set('stirVerstat', stirVerstat);
      if (forwarded) handleQs.set('forwarded', '1');
      const recUrl = config.defaultTarget
        ? buildRecordActionUrl({ ownerDid, promptPostId: config.defaultTarget.postId, stirVerstat, forwarded })
        : undefined;
      return c.body(
        twimlGatherMenu({
          greetingAudioUrl: playableUrl,
          greetingText: config.defaultTarget?.title ? `You have reached ${config.defaultTarget.title}.` : undefined,
          options: config.options,
          actionUrl: `/webhooks/twilio/handle-input?${handleQs.toString()}`,
          recordActionUrl: recUrl,
          maxLengthSeconds,
        }),
        200,
      );
    }

    const recUrl = config.defaultTarget
      ? buildRecordActionUrl({ ownerDid, promptPostId: config.defaultTarget.postId, stirVerstat, forwarded })
      : undefined;
    return c.body(
      twimlVoicemail({
        audioUrl: playableUrl,
        message: config.defaultTarget?.title ? `Please leave a message for ${config.defaultTarget.title}.` : undefined,
        recordActionUrl: recUrl,
        maxLengthSeconds,
      }),
      200,
    );
  };

  app.post('/webhooks/twilio/voice', handleIncomingVoice);
  app.post('/webhooks/sip', handleIncomingVoice);

  app.post('/webhooks/twilio/handle-input', async (c) => {
    const params = await parseFormParams(c.req.raw);
    if (!(await verifyTwilio(c, params))) {
      return c.text('Invalid Twilio signature', 403);
    }

    const ownerDid = c.req.query('ownerDid') ?? '';
    const digits = (params.Digits ?? '').trim();
    const stirVerstat = params.StirVerstat ?? c.req.query('stirVerstat') ?? undefined;
    const forwarded = c.req.query('forwarded') === '1' ? true : undefined;

    c.header('content-type', 'text/xml; charset=utf-8');
    const config = ownerDid ? await deps.store.getScreeningConfigByDid(ownerDid) : null;
    if (!config) {
      return c.body(twimlSay('This voicemail box is not configured.', true), 200);
    }

    const matched = config.options.find((o) => o.extension === digits);
    const target = matched ?? config.defaultTarget;
    if (!target) {
      return c.body(twimlSay('No voicemail target is configured.', true), 200);
    }

    const playableUrl = await resolvePlayableUrl(target.audioUrl);
    const fallbackNotice = matched
      ? `Please leave a message for ${target.title}.`
      : `That extension was not recognized. Please leave a message for ${target.title}.`;
    return c.body(
      twimlVoicemail({
        audioUrl: playableUrl,
        message: fallbackNotice,
        recordActionUrl: buildRecordActionUrl({ ownerDid, promptPostId: target.postId, stirVerstat, forwarded }),
        maxLengthSeconds: config.recordMaxLengthSeconds ?? undefined,
      }),
      200,
    );
  });

  app.post('/webhooks/twilio/record', async (c) => {
    const params = await parseFormParams(c.req.raw);
    if (!(await verifyTwilio(c, params))) {
      return c.text('Invalid Twilio signature', 403);
    }

    const ownerDid = c.req.query('ownerDid') ?? '';
    const promptPostId = c.req.query('promptPostId') ?? '';
    const stirVerstat = params.StirVerstat ?? c.req.query('stirVerstat') ?? undefined;
    const forwarded = c.req.query('forwarded') === '1' ? true : undefined;
    const recordingUrl = params.RecordingUrl;
    const recordingSid = params.RecordingSid;
    const callerPhone = params.From;

    c.header('content-type', 'text/xml; charset=utf-8');
    if (!ownerDid || !promptPostId || !recordingUrl) {
      return c.body(twimlSay('Error saving recording.', true), 200);
    }

    const resolution = await resolveOffProtocolIdentity(identityDeps, {
      channel: 'phone',
      identifier: callerPhone ?? '',
      evidence: { stirVerstat, forwarded },
      createUnverified: false,
    });
    const provenance: ReplyCallerProvenance = {
      channel: 'phone',
      confidence: resolution.confidence,
      ...(resolution.stirAttestation ? { stirAttestation: resolution.stirAttestation } : {}),
      ...(forwarded !== undefined ? { forwarded } : {}),
      ...(resolution.verifiedAt ? { verifiedAt: resolution.verifiedAt } : {}),
    };

    if (deps.onRecordingComplete) {
      try {
        await deps.onRecordingComplete({ ownerDid, promptPostId, recordingUrl, recordingSid, callerPhone, provenance });
      } catch (err) {
        console.error(JSON.stringify({ event: 'recording_complete_error', error: String(err) }));
        return c.body(twimlSay('An error occurred while saving your message.', true), 200);
      }
    }

    return c.body(twimlSay('Thank you. Your message has been delivered.', true), 200);
  });

  app.post('/webhooks/twilio/verify-callback', async (c) => {
    const params = await parseFormParams(c.req.raw);
    if (!(await verifyTwilio(c, params))) {
      return c.text('Invalid Twilio signature', 403);
    }

    const config = await resolveOwnerConfig(params, c.req.query('ownerDid') ?? undefined);
    if (config?.callback?.verificationUrl) {
      let verified = false;
      let failureReason: string | undefined;

      const calledNumber = params.Called ?? params.To;
      if (calledNumber) {
        const calledHash = await hashPhone(calledNumber, deps.phoneHashPepper);
        const dedicated = await deps.store.getDedicatedNumberByPhoneHash(calledHash);
        if (dedicated && dedicated.ownerDid === config.ownerDid) {
          verified = true;
        }
      }

      if (!verified) {
        if (params.ForwardedFrom && config.forwardedPhoneHash) {
          const fwdHash = await hashPhone(params.ForwardedFrom, deps.phoneHashPepper);
          if (fwdHash === config.forwardedPhoneHash) {
            verified = true;
          } else {
            failureReason = 'forwarded_from_mismatch';
          }
        } else if (!params.ForwardedFrom && config.forwardedPhoneHash) {
          failureReason = 'missing_forwarded_from';
        } else {
          failureReason = 'number_mismatch';
        }
      }

      await postSignedCallback({
        url: config.callback.verificationUrl,
        audienceDid: config.callback.audienceDid,
        body: {
          ownerDid: config.ownerDid,
          ...(config.ownerUid ? { ownerUid: config.ownerUid } : {}),
          verified,
          ...(failureReason ? { failureReason } : {}),
        },
        eventName: 'verify_callback',
      });
    }

    c.header('content-type', 'text/xml; charset=utf-8');
    return c.body(twimlSay('Call forwarding verification complete.', true), 200);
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
      if (CONFIRM_WORDS.has(bodyWord)) {
        const pending = await deps.store.findPendingCallerVerificationsByPhoneHash(phoneHash, ts);
        if (pending.length > 0) {
          const verifiedAtIso = new Date(ts).toISOString();
          for (const row of pending) {
            await deps.store.markCallerVerificationVerified(row.token, ts);
            const rowConfig = await resolveOwnerConfig(params, row.ownerDid ?? c.req.query('ownerDid') ?? undefined);
            if (rowConfig?.callback?.smsConfirmUrl) {
              await postSignedCallback({
                url: rowConfig.callback.smsConfirmUrl,
                audienceDid: rowConfig.callback.audienceDid,
                body: {
                  uid: row.unverifiedUid,
                  promptPostId: row.promptPostId,
                  ...(row.replyPostId ? { replyPostId: row.replyPostId } : {}),
                  verifiedAt: verifiedAtIso,
                },
                eventName: 'sms_confirm_callback',
              });
            }
          }
          return c.body(twimlSms('Thank you! Your phone number has been verified.'), 200);
        }
        if (bodyWord === 'YES' && (await deps.store.isSmsOptedOut(phoneHash))) {
          await deps.store.setSmsOptOut(phoneHash, false, ts);
          return c.body(twimlSms('You have been resubscribed to messages.'), 200);
        }
        return c.body(twimlSms('No pending verification was found for this number.'), 200);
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
