/**
 * Centralized NSID registry for Switchboard (Jobs 2 + 3: telecom & off-protocol identity).
 * Every XRPC method path and service-auth `lxm` claim originates here.
 */
export const SWITCHBOARD_NS = 'com.phonicfactory.switchboard';

/** Service identifier advertised in `/.well-known/did.json` (`<did>#switchboard`). */
export const SWITCHBOARD_SERVICE_ID = 'switchboard';

/**
 * Switchboard XRPC methods (`/xrpc/<method>`). All endpoints accept POST JSON
 * bodies so phone numbers never appear in URL query strings or access logs.
 */
export const SWITCHBOARD_METHOD = {
  // Job 2: Off-protocol identity
  resolveOffProtocol: `${SWITCHBOARD_NS}.resolveOffProtocol`,
  bindPhone: `${SWITCHBOARD_NS}.bindPhone`,
  unbindPhone: `${SWITCHBOARD_NS}.unbindPhone`,
  issueCallerVerification: `${SWITCHBOARD_NS}.issueCallerVerification`,
  getCallerVerification: `${SWITCHBOARD_NS}.getCallerVerification`,
  verifyCallerToken: `${SWITCHBOARD_NS}.verifyCallerToken`,

  // Job 3: Call screening, routing & telecom
  getRouting: `${SWITCHBOARD_NS}.getRouting`,
  putScreeningConfig: `${SWITCHBOARD_NS}.putScreeningConfig`,
  getScreeningConfig: `${SWITCHBOARD_NS}.getScreeningConfig`,
  lookupPhone: `${SWITCHBOARD_NS}.lookupPhone`,
  sendSms: `${SWITCHBOARD_NS}.sendSms`,
  sendOtp: `${SWITCHBOARD_NS}.sendOtp`,
  verifyOtp: `${SWITCHBOARD_NS}.verifyOtp`,
  provisionNumber: `${SWITCHBOARD_NS}.provisionNumber`,
  releaseNumber: `${SWITCHBOARD_NS}.releaseNumber`,
  placeCall: `${SWITCHBOARD_NS}.placeCall`,
} as const;

export type SwitchboardMethod = (typeof SWITCHBOARD_METHOD)[keyof typeof SWITCHBOARD_METHOD];
