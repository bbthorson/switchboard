import type { CallAction, VoicemailRoutingOption } from '@phonicfactory/switchboard-shared';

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

function renderCallAction(action: CallAction): string {
  switch (action.type) {
    case 'say':
      return `<Say>${escapeXml(action.text)}</Say>`;
    case 'play':
      return `<Play>${escapeXml(action.url)}</Play>`;
    case 'gather': {
      const attrs = ['input="dtmf"', `action="${escapeXml(action.actionUrl)}"`, 'method="POST"'];
      if (action.numDigits !== undefined) attrs.push(`numDigits="${action.numDigits}"`);
      if (action.finishOnKey !== undefined) attrs.push(`finishOnKey="${escapeXml(action.finishOnKey)}"`);
      if (action.timeoutSeconds !== undefined) attrs.push(`timeout="${action.timeoutSeconds}"`);
      const inner = action.actions.map(renderCallAction).join('');
      return `<Gather ${attrs.join(' ')}>${inner}</Gather>`;
    }
    case 'record': {
      const attrs = [`maxLength="${action.maxLengthSeconds}"`, `playBeep="${action.playBeep === false ? 'false' : 'true'}"`];
      if (action.actionUrl) attrs.push(`action="${escapeXml(action.actionUrl)}"`);
      return `<Record ${attrs.join(' ')}/>`;
    }
    case 'dial': {
      const attrs: string[] = [];
      if (action.callerId) attrs.push(`callerId="${escapeXml(action.callerId)}"`);
      if (action.timeoutSeconds !== undefined) attrs.push(`timeout="${action.timeoutSeconds}"`);
      const attrStr = attrs.length > 0 ? ` ${attrs.join(' ')}` : '';
      const target = /^sip:/i.test(action.to.trim())
        ? `<Sip>${escapeXml(action.to)}</Sip>`
        : `<Number>${escapeXml(action.to)}</Number>`;
      return `<Dial${attrStr}>${target}</Dial>`;
    }
    case 'stream': {
      const entries = action.parameters ? Object.entries(action.parameters) : [];
      if (entries.length === 0) {
        return `<Connect><Stream url="${escapeXml(action.url)}"/></Connect>`;
      }
      const params = entries
        .map(([k, v]) => `<Parameter name="${escapeXml(k)}" value="${escapeXml(v)}"/>`)
        .join('');
      return `<Connect><Stream url="${escapeXml(action.url)}">${params}</Stream></Connect>`;
    }
    case 'reject':
      return `<Reject reason="${action.reason === 'busy' ? 'busy' : 'rejected'}"/>`;
    case 'hangup':
      return '<Hangup/>';
  }
}

export function compileCallActionsToTwiml(actions: CallAction[]): string {
  return `<?xml version="1.0" encoding="UTF-8"?><Response>${actions.map(renderCallAction).join('')}</Response>`;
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
