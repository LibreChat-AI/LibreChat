import { z } from 'zod';
import type { Router } from 'express';
import type { AutomationCall } from '../automations/call';
import type { RunAnswers, RunAsker } from './question';
import type { ServerRequest } from '~/types';
import { runQuestion } from './question';

/** Where the web process executes a run's calls of the tools for schedules and subscriptions. */
export const RUN_AUTOMATION_PATH = '/api/agents/host/automation';

const text = z.string().min(1);
const limit = z.number().optional();
const automationCall: z.ZodType<AutomationCall> = z.object({
  tool: text,
  args: z.record(z.string(), z.unknown()),
  agentId: text,
  conversationId: text.optional(),
  key: text.optional(),
  toolCallId: text.optional(),
  limits: z.object({
    maxPerChat: limit,
    minIntervalMinutes: limit,
    maxDays: limit,
    maxPerHour: limit,
  }),
  noCreate: z.object({ code: z.string(), message: z.string() }).optional(),
  timezone: z.string().optional(),
  scheduleId: z.string().optional(),
  isKept: z.boolean().optional(),
  savesChat: z.boolean().optional(),
  isShared: z.boolean(),
  inChannel: z.boolean(),
});
const automationRequest = runQuestion.extend({ call: automationCall });
const reply = z.record(z.string(), z.unknown());

/** The run process's side. It gets what the model is told, and nothing of a sign-in. */
export const createRunAutomation =
  (ask: RunAsker) =>
  async (call: AutomationCall, signal?: AbortSignal): Promise<Record<string, unknown>> =>
    reply.parse(await ask(RUN_AUTOMATION_PATH, { call }, signal));

export interface RunAutomationDependencies {
  /** Executes a call for this person, within their role and the limits of this deployment. */
  automate: (user: NonNullable<ServerRequest['user']>, call: AutomationCall) => Promise<object>;
}

export function addRunAutomationCall(
  router: Router,
  answer: RunAnswers,
  { automate }: RunAutomationDependencies,
): void {
  router.post(
    '/automation',
    answer(automationRequest, ({ user }, { call }) => automate(user, call)),
  );
}
