import type { VoicemailRoutingOption } from '@bbthorson/switchboard-shared';

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function spellDigits(extension: string): string {
  return extension.split('').join(' ');
}

export function twimlReject(): string {
  return '<?xml version="1.0" encoding="UTF-8"?><Response><Reject reason="rejected"/></Response>';
}

export function twimlVoicemail(opts: {
  audioUrl?: string;
  message?: string;
  recordActionUrl?: string;
  maxLengthSeconds?: number;
}): string {
  const parts: string[] = [];
  if (opts.audioUrl) {
    parts.push(`<Play>${escapeXml(opts.audioUrl)}</Play>`);
  } else {
    parts.push(`<Say>${escapeXml(opts.message ?? 'Please leave a message after the tone.')}</Say>`);
  }
  const maxLen = opts.maxLengthSeconds ?? 180;
  const actionAttr = opts.recordActionUrl ? ` action="${escapeXml(opts.recordActionUrl)}"` : '';
  parts.push(`<Record maxLength="${maxLen}" playBeep="true"${actionAttr}/>`);
  parts.push('<Hangup/>');
  return `<?xml version="1.0" encoding="UTF-8"?><Response>${parts.join('')}</Response>`;
}

export function twimlGatherMenu(opts: {
  greetingAudioUrl?: string;
  greetingText?: string;
  options: VoicemailRoutingOption[];
  actionUrl: string;
  recordActionUrl?: string;
  maxLengthSeconds?: number;
}): string {
  const menuLines = opts.options
    .map((o) => `Press ${spellDigits(o.extension)} for ${o.title}.`)
    .join(' ');
  const prompt: string[] = [];
  if (opts.greetingAudioUrl) {
    prompt.push(`<Play>${escapeXml(opts.greetingAudioUrl)}</Play>`);
  } else if (opts.greetingText) {
    prompt.push(`<Say>${escapeXml(opts.greetingText)}</Say>`);
  }
  prompt.push(`<Say>${escapeXml(menuLines)}</Say>`);

  const maxDigits = Math.max(1, ...opts.options.map((o) => o.extension.length));
  const maxLen = opts.maxLengthSeconds ?? 180;
  const recAttr = opts.recordActionUrl ? ` action="${escapeXml(opts.recordActionUrl)}"` : '';
  return (
    `<?xml version="1.0" encoding="UTF-8"?><Response>` +
    `<Gather input="dtmf" numDigits="${maxDigits}" timeout="5" action="${escapeXml(opts.actionUrl)}" method="POST">` +
    `${prompt.join('')}` +
    `</Gather>` +
    `<Say>Please leave a message after the tone.</Say>` +
    `<Record maxLength="${maxLen}" playBeep="true"${recAttr}/>` +
    `<Hangup/></Response>`
  );
}

export function twimlSms(body?: string): string {
  if (!body) return '<?xml version="1.0" encoding="UTF-8"?><Response/>';
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Message>${escapeXml(body)}</Message></Response>`;
}

export function twimlSay(message: string, hangup = false): string {
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Say>${escapeXml(message)}</Say>${hangup ? '<Hangup/>' : ''}</Response>`;
}
