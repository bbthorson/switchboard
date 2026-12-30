import { describe, expect, it } from 'vitest';
import {
  callerProvenanceLabel,
  CARRIER_PHONE_BINDING_TTL_DAYS,
  getForwardingInstructions,
  GetRoutingInputSchema,
  isAllowedDestination,
  isPhoneBindingStale,
  maskPhoneNumber,
  meetsConfidence,
  normalizeE164,
  parseStirVerstat,
  SMS_PHONE_BINDING_TTL_DAYS,
  SWITCHBOARD_METHOD,
  SWITCHBOARD_NS,
} from './index';

describe('switchboard shared', () => {
  it('uses org.phonicfactory.switchboard.* root for all methods', () => {
    expect(SWITCHBOARD_NS).toBe('org.phonicfactory.switchboard');
    for (const method of Object.values(SWITCHBOARD_METHOD)) {
      expect(method.startsWith(`${SWITCHBOARD_NS}.`)).toBe(true);
    }
  });

  it('normalizes phone numbers to E.164', () => {
    expect(normalizeE164('(555) 123-4567')).toBe('+15551234567');
    expect(normalizeE164('1-555-123-4567')).toBe('+15551234567');
    expect(normalizeE164('+44 20 7946 0958')).toBe('+442079460958');
    expect(normalizeE164('123')).toBeNull();
  });

  it('parses STIR/SHAKEN StirVerstat headers', () => {
    expect(parseStirVerstat('TN-Validation-Passed-A')).toBe('passed_a');
    expect(parseStirVerstat('TN-Validation-Passed-B')).toBe('passed_b');
    expect(parseStirVerstat('TN-Validation-Passed-C')).toBe('passed_c');
    expect(parseStirVerstat('TN-Validation-Failed')).toBe('failed');
    expect(parseStirVerstat('TN-Validation-Failed-No-Cert')).toBe('failed');
    expect(parseStirVerstat('No-TN-Validation')).toBe('none');
    expect(parseStirVerstat(undefined)).toBe('none');
  });

  it('orders the confidence ladder properly', () => {
    expect(meetsConfidence('carrier_attested', 'unverified')).toBe(true);
    expect(meetsConfidence('sms_verified', 'carrier_attested')).toBe(true);
    expect(meetsConfidence('sms_verified', 'did_authenticated')).toBe(false);
    expect(meetsConfidence('did_authenticated', 'did_authenticated')).toBe(true);
  });

  it('applies 90-day carrier TTL and 180-day SMS TTL', () => {
    const now = new Date('2026-12-30T00:00:00.000Z');
    const dayMs = 24 * 60 * 60 * 1000;
    expect(CARRIER_PHONE_BINDING_TTL_DAYS).toBe(90);
    expect(SMS_PHONE_BINDING_TTL_DAYS).toBe(180);

    expect(isPhoneBindingStale(new Date(now.getTime() - 89 * dayMs), 'carrier_stir_a', now)).toBe(false);
    expect(isPhoneBindingStale(new Date(now.getTime() - 91 * dayMs), 'carrier_stir_a', now)).toBe(true);
    expect(isPhoneBindingStale(new Date(now.getTime() - 179 * dayMs), 'sms_otp', now)).toBe(false);
    expect(isPhoneBindingStale(new Date(now.getTime() - 181 * dayMs), 'sms_otp', now)).toBe(true);
    expect(isPhoneBindingStale(null, 'sms_otp', now)).toBe(true);
  });

  it('returns honest caller provenance labels', () => {
    expect(callerProvenanceLabel({ channel: 'phone', confidence: 'did_authenticated' })).toBe('Verified by Bluesky');
    expect(callerProvenanceLabel({ channel: 'phone', confidence: 'sms_verified' })).toBe('Verified by text');
    expect(callerProvenanceLabel({ channel: 'phone', confidence: 'carrier_attested' })).toBe('Verified by carrier');
    expect(callerProvenanceLabel({ channel: 'phone', confidence: 'unverified', stirAttestation: 'failed' })).toBe(
      'Unverified caller ID (attestation failed)',
    );
  });

  it('requires exactly one of did or uid in GetRoutingInputSchema', () => {
    expect(GetRoutingInputSchema.safeParse({ did: 'did:plc:alice1234567890abcdef1234' }).success).toBe(true);
    expect(GetRoutingInputSchema.safeParse({ uid: 'u1' }).success).toBe(true);
    expect(GetRoutingInputSchema.safeParse({}).success).toBe(false);
    expect(GetRoutingInputSchema.safeParse({ did: 'did:plc:alice1234567890abcdef1234', uid: 'u1' }).success).toBe(false);
  });

  it('masks phone numbers and enforces geo-permissions defaulting to NANP', () => {
    expect(maskPhoneNumber('+15551234567')).toBe('***4567');
    expect(maskPhoneNumber('12')).toBe('***12');
    expect(maskPhoneNumber('')).toBe('***');

    expect(isAllowedDestination('+15551234567')).toBe(true);
    expect(isAllowedDestination('+442079460958')).toBe(false);
    expect(isAllowedDestination('+442079460958', '1,44')).toBe(true);
    expect(isAllowedDestination('5551234567')).toBe(false);
    expect(isAllowedDestination(undefined)).toBe(false);
  });

  it('returns carrier forwarding instructions with neutral fallback', () => {
    const vz = getForwardingInstructions('Verizon Wireless', '+15550001111', 'Dialer');
    expect(vz.isKnownCarrier).toBe(true);
    expect(vz.carrier?.id).toBe('verizon');
    expect(vz.steps.some((s) => s.includes('*71+15550001111'))).toBe(true);

    const att = getForwardingInstructions('AT&T Mobility', '+15550001111');
    expect(att.carrier?.id).toBe('att');

    const tmo = getForwardingInstructions('Metro by T-Mobile', '+15550001111');
    expect(tmo.carrier?.id).toBe('tmobile');

    const usc = getForwardingInstructions('U.S. Cellular', '+15550001111');
    expect(usc.carrier?.id).toBe('uscellular');

    const unknown = getForwardingInstructions('Obscure MVNO', '+15550001111');
    expect(unknown.isKnownCarrier).toBe(false);
    expect(unknown.carrier).toBeNull();
  });
});
