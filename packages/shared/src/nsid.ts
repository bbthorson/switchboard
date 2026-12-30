/**
 * Centralized NSID registry for Switchboard (Jobs 2 + 3: telecom & off-protocol identity).
 * Every XRPC method path and service-auth `lxm` claim originates here.
 */
export const SWITCHBOARD_NS = 'org.phonicfactory.switchboard';

/** Service identifier advertised in `/.well-known/did.json` (`<did>#switchboard`). */
export const SWITCHBOARD_SERVICE_ID = 'switchboard';

/**
 * Switchboard XRPC methods (`/xrpc/<method>`). All endpoints accept POST JSON
 * bodies so phone numbers never appear in URL query strings or access logs.
 */
export const SWITCHBOARD_METHOD = {
  resolveOffProtocol: `${SWITCHBOARD_NS}.resolveOffProtocol`,
  bindPhone: `${SWITCHBOARD_NS}.bindPhone`,
  unbindPhone: `${SWITCHBOARD_NS}.unbindPhone`,
  getRouting: `${SWITCHBOARD_NS}.getRouting`,
  putScreeningConfig: `${SWITCHBOARD_NS}.putScreeningConfig`,
  getScreeningConfig: `${SWITCHBOARD_NS}.getScreeningConfig`,
  issueCallerVerification: `${SWITCHBOARD_NS}.issueCallerVerification`,
  verifyCallerToken: `${SWITCHBOARD_NS}.verifyCallerToken`,
} as const;

export type SwitchboardMethod = (typeof SWITCHBOARD_METHOD)[keyof typeof SWITCHBOARD_METHOD];
