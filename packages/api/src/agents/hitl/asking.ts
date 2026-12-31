import { Constants } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { ToolApprovalAdmissionAgent } from './admission';
import { mayAskQuestions, getMaxQuestionRounds } from '~/mcp/questions';
import { showsApprovalCard } from '~/agents/authority/pause';
import { getReachableToolNames } from './admission';
import { normalizeServerName } from '~/mcp/utils';
import { isToolInputResume } from './input';

type AskingConfig = Pick<AppConfig, 'mcpConfig' | 'mcpSettings'> | undefined;

/** Whether one of the agents, or a subagent of theirs, has a tool of a server that may ask. */
export function hasAskingTools(
  agents: readonly (ToolApprovalAdmissionAgent | null | undefined)[],
  appConfig: AskingConfig,
): boolean {
  if (getMaxQuestionRounds(appConfig?.mcpSettings) === 0) return false;
  const endings = Object.entries(appConfig?.mcpConfig ?? {})
    .filter(([, config]) => mayAskQuestions(config))
    .map(([name]) => `${Constants.mcp_delimiter}${normalizeServerName(name)}`);
  if (endings.length === 0) return false;
  for (const name of getReachableToolNames(agents)) {
    if (endings.some((ending) => name.endsWith(ending))) return true;
  }
  return false;
}

/**
 * Whether the tools of this chat turn may ask the person something: someone follows the run, and
 * its agents have such tools. Only such a run is built to wait for an answer, since that keeps it
 * from starting tools while the model still writes.
 */
export function mayToolsAsk(
  req: Parameters<typeof showsApprovalCard>[0],
  agents: readonly (ToolApprovalAdmissionAgent | null | undefined)[],
  appConfig: AskingConfig,
  /** A run that goes on with an answer was built to wait, and must be built the same again. */
  resumeValue?: unknown,
): boolean {
  if (isToolInputResume(resumeValue)) return true;
  return showsApprovalCard(req) && hasAskingTools(agents, appConfig);
}
