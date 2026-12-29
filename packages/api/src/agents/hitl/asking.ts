import { Constants } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { ToolApprovalAdmissionAgent } from './admission';
import { mayAskQuestions, getMaxQuestionRounds } from '~/mcp/questions';
import { showsApprovalCard } from '~/agents/authority/pause';
import { normalizeServerName } from '~/mcp/utils';
import { isToolInputResume } from './input';

type AskingAgent = Pick<ToolApprovalAdmissionAgent, 'tools' | 'toolRegistry' | 'toolDefinitions'>;

function* getToolNames({ tools, toolRegistry, toolDefinitions }: AskingAgent): Iterable<string> {
  for (const tool of tools ?? []) {
    const name = typeof tool === 'string' ? tool : tool.name;
    if (name) yield name;
  }
  yield* toolRegistry?.keys() ?? [];
  for (const { name } of toolDefinitions ?? []) if (name) yield name;
}

type AskingConfig = Pick<AppConfig, 'mcpConfig' | 'mcpSettings'> | undefined;

/** Whether one of the agents has a tool of a server that can end a call with a question. */
export function hasAskingTools(
  agents: readonly (AskingAgent | null | undefined)[],
  appConfig: AskingConfig,
): boolean {
  if (getMaxQuestionRounds(appConfig?.mcpSettings) === 0) return false;
  const endings = Object.entries(appConfig?.mcpConfig ?? {})
    .filter(([, config]) => mayAskQuestions(config))
    .map(([name]) => `${Constants.mcp_delimiter}${normalizeServerName(name)}`);
  if (endings.length === 0) return false;
  return agents.some((agent) => {
    for (const name of agent ? getToolNames(agent) : []) {
      if (endings.some((ending) => name.endsWith(ending))) return true;
    }
    return false;
  });
}

/**
 * Whether the tools of this chat turn may ask the person something: someone follows the run, and
 * its agents have such tools. Only such a run is built to wait for an answer, since that keeps it
 * from starting tools while the model still writes.
 */
export function mayToolsAsk(
  req: Parameters<typeof showsApprovalCard>[0],
  agents: readonly (AskingAgent | null | undefined)[],
  appConfig: AskingConfig,
  /** A run that goes on with an answer was built to wait, and must be built the same again. */
  resumeValue?: unknown,
): boolean {
  if (isToolInputResume(resumeValue)) return true;
  return showsApprovalCard(req) && hasAskingTools(agents, appConfig);
}
