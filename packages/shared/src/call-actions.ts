import { z } from 'zod';

export type SayCallAction = {
  type: 'say';
  text: string;
};

export type PlayCallAction = {
  type: 'play';
  url: string;
};

export type GatherCallAction = {
  type: 'gather';
  actionUrl: string;
  actions: CallAction[];
  numDigits?: number;
  finishOnKey?: string;
  timeoutSeconds?: number;
};

export type RecordCallAction = {
  type: 'record';
  actionUrl?: string;
  maxLengthSeconds: number;
  playBeep?: boolean;
};

export type DialCallAction = {
  type: 'dial';
  to: string;
  callerId?: string;
  timeoutSeconds?: number;
};

export type StreamCallAction = {
  type: 'stream';
  url: string;
  parameters?: Record<string, string>;
};

export type RejectCallAction = {
  type: 'reject';
  reason?: 'rejected' | 'busy';
};

export type HangupCallAction = {
  type: 'hangup';
};

export type CallAction =
  | SayCallAction
  | PlayCallAction
  | GatherCallAction
  | RecordCallAction
  | DialCallAction
  | StreamCallAction
  | RejectCallAction
  | HangupCallAction;

export const CallActionSchema: z.ZodType<CallAction> = z.lazy(() =>
  z.discriminatedUnion('type', [
    z.object({
      type: z.literal('say'),
      text: z.string().min(1).max(4000),
    }),
    z.object({
      type: z.literal('play'),
      url: z.string().url(),
    }),
    z.object({
      type: z.literal('gather'),
      actionUrl: z.string().min(1),
      actions: z.array(CallActionSchema),
      numDigits: z.number().int().min(1).max(32).optional(),
      finishOnKey: z.string().max(1).optional(),
      timeoutSeconds: z.number().int().min(1).max(60).optional(),
    }),
    z.object({
      type: z.literal('record'),
      actionUrl: z.string().min(1).optional(),
      maxLengthSeconds: z.number().int().min(1).max(3600),
      playBeep: z.boolean().optional(),
    }),
    z.object({
      type: z.literal('dial'),
      to: z.string().min(1).max(256),
      callerId: z.string().min(1).max(64).optional(),
      timeoutSeconds: z.number().int().min(1).max(600).optional(),
    }),
    z.object({
      type: z.literal('stream'),
      url: z.string().min(1),
      parameters: z.record(z.string(), z.string()).optional(),
    }),
    z.object({
      type: z.literal('reject'),
      reason: z.enum(['rejected', 'busy']).optional(),
    }),
    z.object({
      type: z.literal('hangup'),
    }),
  ]),
);
