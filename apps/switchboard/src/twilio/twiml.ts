function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function twimlReject(): string {
  return '<?xml version="1.0" encoding="UTF-8"?><Response><Reject reason="rejected"/></Response>';
}

export function twimlVoicemail(opts: { audioUrl?: string; message?: string; maxLengthSeconds?: number }): string {
  const parts: string[] = [];
  if (opts.audioUrl) {
    parts.push(`<Play>${escapeXml(opts.audioUrl)}</Play>`);
  } else {
    parts.push(`<Say>${escapeXml(opts.message ?? 'Please leave a message after the tone.')}</Say>`);
  }
  const maxLen = opts.maxLengthSeconds ?? 180;
  parts.push(`<Record maxLength="${maxLen}" playBeep="true"/>`);
  return `<?xml version="1.0" encoding="UTF-8"?><Response>${parts.join('')}</Response>`;
}

export function twimlSms(body?: string): string {
  if (!body) return '<?xml version="1.0" encoding="UTF-8"?><Response/>';
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Message>${escapeXml(body)}</Message></Response>`;
}

export function twimlSay(message: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Say>${escapeXml(message)}</Say></Response>`;
}
