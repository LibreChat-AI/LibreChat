import { z } from 'zod';
import type { AllMethods } from '@librechat/data-schemas';
import type { Router } from 'express';
import type { AuthorizeBinding } from '../responses/authority';
import type { RunAnswers, RunAsker } from './question';
import type { RunBindingQuestion } from './context';
import { getRunSecrets } from './context';
import { runQuestion } from './question';

/** Where the web process says whether a key made for one message may still run its agent. */
export const RUN_BINDING_PATH = '/api/agents/host/binding';

const bindingRequest = runQuestion.extend({
  keyId: z.string().min(1),
  agentId: z.string().min(1),
});
const allowedSchema = z.object({ allowed: z.boolean() });

/** The run process's side, for one run. */
export const createRunBinding =
  (ask: RunAsker) =>
  async (question: RunBindingQuestion): Promise<boolean> =>
    allowedSchema.parse(await ask(RUN_BINDING_PATH, question)).allowed;

/**
 * Checks a key that was made for one message, such as one in Slack. That reads the channel and who
 * is linked to it, which hold credentials, so a run has the web process check it.
 */
export function createBindingAuthority(authorize: AuthorizeBinding): AuthorizeBinding {
  return async (binding, keyId, owner, agentId) => {
    const ask = getRunSecrets()?.binding;
    return ask ? ask({ keyId, agentId }) : authorize(binding, keyId, owner, agentId);
  };
}

export interface RunBindingDependencies {
  db: Pick<AllMethods, 'getAgentApiKeyById'>;
  authorizeBinding: AuthorizeBinding;
}

/** The web side. What the key is for is read here, and only from keys of the run's user. */
export function addRunBindingCall(
  router: Router,
  answer: RunAnswers,
  { db, authorizeBinding }: RunBindingDependencies,
): void {
  router.post(
    '/binding',
    answer(bindingRequest, async ({ run: { userId, tenantId } }, { keyId, agentId }) => {
      const key = await db.getAgentApiKeyById(keyId, userId);
      if (!key?.binding) return { allowed: false };
      return {
        allowed: await authorizeBinding(key.binding, keyId, { userId, tenantId }, agentId),
      };
    }),
  );
}
