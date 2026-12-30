import { SubagentNotice } from 'librechat-data-provider';
import type { TranslationKeys } from '@librechat/client';

/** Wake-ups carry the task result. Stored failures also have the host's failure prefix. */
export function localizeTaskResult(
  text: string,
  localize: (key: TranslationKeys) => string,
): string {
  if (
    text === SubagentNotice.detached ||
    text === `Subagent task failed: ${SubagentNotice.detached}`
  ) {
    return localize('com_ui_subagent_task_edited');
  }
  if (text.endsWith(`\n\n${SubagentNotice.skipped}`)) {
    return `${text.slice(0, -SubagentNotice.skipped.length)}${localize('com_ui_subagent_team_skipped')}`;
  }
  return text;
}
