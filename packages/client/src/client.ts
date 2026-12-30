import {
  type BindPhoneInput,
  type BindPhoneOutput,
  BindPhoneOutputSchema,
  type GetCallerVerificationInput,
  type GetCallerVerificationOutput,
  GetCallerVerificationOutputSchema,
  type GetRoutingInput,
  type GetRoutingOutput,
  GetRoutingOutputSchema,
  type GetScreeningConfigInput,
  type IssueCallerVerificationInput,
  type IssueCallerVerificationOutput,
  IssueCallerVerificationOutputSchema,
  type LookupPhoneInput,
  type LookupPhoneOutput,
  LookupPhoneOutputSchema,
  type OffProtocolIdentityResolution,
  OffProtocolIdentityResolutionSchema,
  type PlaceCallInput,
  type PlaceCallOutput,
  PlaceCallOutputSchema,
  type ProvisionNumberInput,
  type ProvisionNumberOutput,
  ProvisionNumberOutputSchema,
  type PutScreeningConfigInput,
  type ReleaseNumberInput,
  type ReleaseNumberOutput,
  ReleaseNumberOutputSchema,
  type ResolveOffProtocolIdentityInput,
  type ScreeningConfig,
  ScreeningConfigSchema,
  type SendOtpInput,
  type SendOtpOutput,
  SendOtpOutputSchema,
  type SendSmsInput,
  type SendSmsOutput,
  SendSmsOutputSchema,
  SWITCHBOARD_METHOD,
  type UnbindPhoneInput,
  type UnbindPhoneOutput,
  UnbindPhoneOutputSchema,
  type VerifyCallerTokenInput,
  type VerifyCallerTokenOutput,
  VerifyCallerTokenOutputSchema,
  type VerifyOtpInput,
  type VerifyOtpOutput,
  VerifyOtpOutputSchema,
} from '@phonicfactory/switchboard-shared';
import type { z } from 'zod';
import { parseXrpcError, SwitchboardError, type SwitchboardTransport } from './transport';

export interface SwitchboardClientOptions {
  transport: SwitchboardTransport;
}

export class SwitchboardClient {
  private readonly transport: SwitchboardTransport;

  constructor(opts: SwitchboardClientOptions) {
    this.transport = opts.transport;
  }

  private async post<T>(lxm: string, input: unknown, schema: z.ZodType<T>): Promise<T> {
    const res = await this.transport(lxm, input);
    const body: unknown = await res.json().catch(() => undefined);
    if (!res.ok) {
      const err = parseXrpcError(body, 'SwitchboardError', `HTTP ${res.status}`);
      throw new SwitchboardError(res.status, err.code, err.message, err.providerCode);
    }
    return schema.parse(body);
  }

  resolveOffProtocol(input: ResolveOffProtocolIdentityInput): Promise<OffProtocolIdentityResolution> {
    return this.post(SWITCHBOARD_METHOD.resolveOffProtocol, input, OffProtocolIdentityResolutionSchema);
  }

  bindPhone(input: BindPhoneInput): Promise<BindPhoneOutput> {
    return this.post(SWITCHBOARD_METHOD.bindPhone, input, BindPhoneOutputSchema);
  }

  unbindPhone(input: UnbindPhoneInput): Promise<UnbindPhoneOutput> {
    return this.post(SWITCHBOARD_METHOD.unbindPhone, input, UnbindPhoneOutputSchema);
  }

  getRouting(input: GetRoutingInput): Promise<GetRoutingOutput> {
    return this.post(SWITCHBOARD_METHOD.getRouting, input, GetRoutingOutputSchema);
  }

  putScreeningConfig(input: PutScreeningConfigInput): Promise<ScreeningConfig> {
    return this.post(SWITCHBOARD_METHOD.putScreeningConfig, input, ScreeningConfigSchema);
  }

  getScreeningConfig(input: GetScreeningConfigInput): Promise<ScreeningConfig> {
    return this.post(SWITCHBOARD_METHOD.getScreeningConfig, input, ScreeningConfigSchema);
  }

  issueCallerVerification(input: IssueCallerVerificationInput): Promise<IssueCallerVerificationOutput> {
    return this.post(SWITCHBOARD_METHOD.issueCallerVerification, input, IssueCallerVerificationOutputSchema);
  }

  getCallerVerification(input: GetCallerVerificationInput): Promise<GetCallerVerificationOutput> {
    return this.post(SWITCHBOARD_METHOD.getCallerVerification, input, GetCallerVerificationOutputSchema);
  }

  verifyCallerToken(input: VerifyCallerTokenInput): Promise<VerifyCallerTokenOutput> {
    return this.post(SWITCHBOARD_METHOD.verifyCallerToken, input, VerifyCallerTokenOutputSchema);
  }

  lookupPhone(input: LookupPhoneInput): Promise<LookupPhoneOutput> {
    return this.post(SWITCHBOARD_METHOD.lookupPhone, input, LookupPhoneOutputSchema);
  }

  sendSms(input: SendSmsInput): Promise<SendSmsOutput> {
    return this.post(SWITCHBOARD_METHOD.sendSms, input, SendSmsOutputSchema);
  }

  sendOtp(input: SendOtpInput): Promise<SendOtpOutput> {
    return this.post(SWITCHBOARD_METHOD.sendOtp, input, SendOtpOutputSchema);
  }

  verifyOtp(input: VerifyOtpInput): Promise<VerifyOtpOutput> {
    return this.post(SWITCHBOARD_METHOD.verifyOtp, input, VerifyOtpOutputSchema);
  }

  provisionNumber(input: ProvisionNumberInput): Promise<ProvisionNumberOutput> {
    return this.post(SWITCHBOARD_METHOD.provisionNumber, input, ProvisionNumberOutputSchema);
  }

  releaseNumber(input: ReleaseNumberInput): Promise<ReleaseNumberOutput> {
    return this.post(SWITCHBOARD_METHOD.releaseNumber, input, ReleaseNumberOutputSchema);
  }

  placeCall(input: PlaceCallInput): Promise<PlaceCallOutput> {
    return this.post(SWITCHBOARD_METHOD.placeCall, input, PlaceCallOutputSchema);
  }
}
