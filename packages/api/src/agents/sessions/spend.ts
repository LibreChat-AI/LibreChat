import { ContentTypes } from 'librechat-data-provider';
import type { TMessageContentParts } from 'librechat-data-provider';
import type { GenerationJobManagerClass } from '~/stream/GenerationJobManager';
import type { AssistantConfig } from '~/protection/assistant';
import type { SessionSpendFetch } from './budget';
import type { ServerRequest } from '~/types';
import {
  prepareSessionSpend,
  sessionBudgetFailure,
  sessionBudgetPublisher,
  sessionRunBudgetPolicy,
} from './budget';
import { runAssistantSideEffect } from '~/protection/assistant';
import { isEnabled } from '~/utils/common';

type SpendOptions = {
  req?: Pick<ServerRequest, 'body' | 'user' | 'resolvedConversation'> & {
    _isAgentTrigger?: boolean;
  };
  units?: number;
  agents: Parameters<typeof prepareSessionSpend>[1];
  stream?: string;
  createdAt?: number;
  execution?: string;
  protocol?: number;
  steering?: { terminalHook?: object };
  options: {
    sessionReads?: object;
    sessionSend?: object;
    sessionStart?: object;
    watch?: object;
    subagentTasks?: object;
  };
  actor?: string;
  isCompaction: () => boolean;
  hooks?: { hasHooks: () => boolean };
  moderation?: string;
  grant?: object;
  db: Parameters<typeof prepareSessionSpend>[3];
  jobs: Pick<GenerationJobManagerClass, 'updateMetadata'>;
};

export function prepareSessionRunSpend(input: SpendOptions): SessionSpendFetch | undefined {
  const { req, units, agents, stream, createdAt, execution, options, db, jobs } = input;
  const policy = sessionRunBudgetPolicy(req, units, {
    user: req?.user?.id,
    tenant: req?.user?.tenantId,
    stream,
    createdAt,
    existing: req?.resolvedConversation != null,
  });
  if (!policy) return;
  const hasExtras = Boolean(
    options.sessionReads ||
      options.sessionSend ||
      options.sessionStart ||
      options.watch ||
      options.subagentTasks ||
      input.actor ||
      input.isCompaction() ||
      input.hooks?.hasHooks() ||
      isEnabled(input.moderation) ||
      input.grant,
  );
  const publish = sessionBudgetPublisher(
    jobs,
    stream,
    createdAt,
    execution,
    Boolean(input.steering?.terminalHook && input.protocol === 2),
  );
  return prepareSessionSpend(policy, agents, hasExtras, db, publish);
}

export function runSessionAssistantSideEffect<T>(
  spend: SessionSpendFetch | undefined,
  config: AssistantConfig | null | undefined,
  run: () => T,
): T | undefined {
  if (spend) return;
  return runAssistantSideEffect(config, run);
}

export function handleSessionRunFailure(
  parts: TMessageContentParts[],
  error: unknown,
  fallback: () => void,
): void {
  const failure = sessionBudgetFailure(error);
  if (!failure) return fallback();
  parts.push({ type: ContentTypes.ERROR, error: failure });
}
