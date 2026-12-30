import {
  type BindPhoneInput,
  type BindPhoneOutput,
  BindPhoneOutputSchema,
  type GetRoutingInput,
  type GetRoutingOutput,
  GetRoutingOutputSchema,
  type GetScreeningConfigInput,
  type IssueCallerVerificationInput,
  type IssueCallerVerificationOutput,
  IssueCallerVerificationOutputSchema,
  type OffProtocolIdentityResolution,
  OffProtocolIdentityResolutionSchema,
  type PutScreeningConfigInput,
  type ResolveOffProtocolIdentityInput,
  type ScreeningConfig,
  ScreeningConfigSchema,
  SWITCHBOARD_METHOD,
  type UnbindPhoneInput,
  type UnbindPhoneOutput,
  UnbindPhoneOutputSchema,
  type VerifyCallerTokenInput,
  type VerifyCallerTokenOutput,
  VerifyCallerTokenOutputSchema,
} from '@bbthorson/switchboard-shared';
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
      throw new SwitchboardError(res.status, err.code, err.message);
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

  verifyCallerToken(input: VerifyCallerTokenInput): Promise<VerifyCallerTokenOutput> {
    return this.post(SWITCHBOARD_METHOD.verifyCallerToken, input, VerifyCallerTokenOutputSchema);
  }
}
