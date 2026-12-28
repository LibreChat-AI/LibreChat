import { logger } from '@librechat/data-schemas';
import { Tools, reasoningOverrideSchema } from 'librechat-data-provider';
import type { TReasoningOverride } from 'librechat-data-provider';
import { getSafeErrorMetadata } from '~/utils/errors';

/** Built-in upload capabilities consumed by chat when it loads the basic agent summary. */
export function getAgentUploadTools(tools?: readonly string[] | null): string[] {
  return tools?.filter((tool) => tool === Tools.file_search || tool === Tools.execute_code) ?? [];
}

interface AgentServerDeps {
  canUseServers: (user: { id: string; role?: string }) => Promise<boolean>;
  /** The resolution behind the person's own server list. */
  getAccessibleMCPServers: (userId: string, role?: string) => Promise<Record<string, unknown>>;
}

/**
 * The agent's MCP servers that this person has in their own server list. An agent without servers
 * costs no lookup. Undefined if the list could not be read: the names only support a hint in the
 * chat, so the agent itself still loads.
 */
export async function getVisibleAgentServers(
  names: readonly string[] | null | undefined,
  user: { id: string; role?: string },
  deps: AgentServerDeps,
): Promise<string[] | undefined> {
  if (!names?.length) {
    return [];
  }
  try {
    const [allowed, servers] = await Promise.all([
      deps.canUseServers(user),
      deps.getAccessibleMCPServers(user.id, user.role),
    ]);
    const own = new Set(Object.keys(servers));
    return allowed ? names.filter((name) => own.has(name)) : [];
  } catch (error) {
    logger.warn('[Agents] Could not read the MCP servers of a person', getSafeErrorMetadata(error));
    return undefined;
  }
}

const flags = ['useResponsesApi', 'web_search', 'thinking'] as const;
const reasoning = ['reasoning_effort', 'effort', 'thinkingLevel', 'thinkingBudget'] as const;

type ChatParameters = Partial<
  Record<(typeof flags)[number], boolean> &
    Record<TReasoningOverride['key'], TReasoningOverride['value']> & {
      maxContextTokens: number;
    }
>;

/** Allowlist the scalar settings used by upload routing and chat controls. */
export function getAgentChatParameters(
  parameters?: Record<string, unknown> | null,
): ChatParameters {
  const result: ChatParameters = {};
  if (!parameters) {
    return result;
  }
  for (const flag of flags) {
    const value = parameters[flag];
    if (typeof value === 'boolean') {
      result[flag] = value;
    }
  }
  for (const key of reasoning) {
    const parsed = reasoningOverrideSchema.safeParse({ key, value: parameters[key] });
    if (parsed.success) {
      result[key] = parsed.data.value;
    }
  }
  const limit = parameters.maxContextTokens;
  if (typeof limit === 'number' && Number.isSafeInteger(limit) && limit > 0) {
    result.maxContextTokens = limit;
  }
  return result;
}
