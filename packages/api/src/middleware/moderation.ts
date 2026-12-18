import axios from 'axios';
import { logger } from '@librechat/data-schemas';
import type { AppConfig } from '@librechat/data-schemas';
import { getOutboundTimeout, getOutboundTimeoutMs, outboundRequestBudget } from '~/utils/timeouts';
import { isEnabled } from '~/utils/common';

const MODERATION_URL = 'https://api.openai.com/v1/moderations';

export interface ModerationEnv {
  OPENAI_MODERATION?: string;
  OPENAI_MODERATION_API_KEY?: string;
  OPENAI_MODERATION_REVERSE_PROXY?: string;
}

export const isModerationEnabled = (env: ModerationEnv): boolean =>
  isEnabled(env.OPENAI_MODERATION);

/**
 * Logs why a check gave no verdict: the status and the error's message, nothing else. The service's
 * answer and the request can repeat the text that was checked.
 */
export function logModerationFailure(error: unknown): void {
  const reason = getOutboundTimeout(error) ?? error;
  const message = reason instanceof Error ? reason.message : 'Unknown error';
  const status = axios.isAxiosError(error) ? error.response?.status : undefined;
  logger.error(`Error in moderateText: ${message}`, { status });
}

/** Whether the moderation service flags any of `texts`. Throws when it gives no verdict. */
export async function isTextFlagged({
  texts,
  env,
  config,
}: {
  texts: string[];
  env: ModerationEnv;
  config?: Pick<AppConfig, 'timeouts'> | null;
}): Promise<boolean> {
  const { data } = await axios.post<{ results: Array<{ flagged: boolean }> }>(
    env.OPENAI_MODERATION_REVERSE_PROXY || MODERATION_URL,
    { input: texts.length > 1 ? texts : texts[0] },
    {
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${env.OPENAI_MODERATION_API_KEY}`,
      },
      ...outboundRequestBudget(getOutboundTimeoutMs(config, 'moderationMs'), 'moderationMs'),
    },
  );
  return data.results.some((result) => result.flagged);
}
