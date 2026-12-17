import axios from 'axios';
import type { AppConfig } from '@librechat/data-schemas';
import { getOutboundTimeoutMs, outboundRequestBudget } from '~/utils/timeouts';
import { isEnabled } from '~/utils/common';

const MODERATION_URL = 'https://api.openai.com/v1/moderations';

export interface ModerationEnv {
  OPENAI_MODERATION?: string;
  OPENAI_MODERATION_API_KEY?: string;
  OPENAI_MODERATION_REVERSE_PROXY?: string;
}

export const isModerationEnabled = (env: ModerationEnv): boolean =>
  isEnabled(env.OPENAI_MODERATION);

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
