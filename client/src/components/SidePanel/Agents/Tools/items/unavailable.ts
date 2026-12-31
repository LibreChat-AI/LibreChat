import {
  Constants,
  isActionTool,
  AgentCapabilities,
  isAgentToolResourceKey,
} from 'librechat-data-provider';
import type useLocalize from '~/hooks/useLocalize';
import type { MCPServerInfo } from '~/common';
import type { AgentItem } from './types';
import { builtinName } from './names';

/** Persisted regular or ask-user tools missing from the live catalog (for example admin-hidden). */
export function findUnavailableToolIds({
  tools,
  catalog,
  mcpServersMap,
  capabilities,
}: {
  tools: readonly string[];
  catalog: readonly AgentItem[];
  mcpServersMap?: ReadonlyMap<string, MCPServerInfo>;
  capabilities?: readonly string[];
}): string[] {
  const toolsOn = capabilities?.includes(AgentCapabilities.tools) === true;
  const askOn = capabilities?.includes(AgentCapabilities.ask_user_question) === true;
  if (!toolsOn && !askOn) return [];

  const known = new Set(catalog.map((item) => item.id));
  const seen = new Set<string>();
  const unavailable: string[] = [];
  for (const id of tools) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    if (known.has(id) || (id === 'image_edit_oai' && known.has('image_gen_oai'))) continue;
    if (
      isActionTool(id) ||
      isAgentToolResourceKey(id) ||
      id === 'ocr' ||
      mcpServersMap?.has(id) === true ||
      id.includes(Constants.mcp_delimiter) ||
      id.startsWith('mcp_')
    ) {
      continue;
    }
    if (id === 'ask_user_question') {
      if (askOn) unavailable.push(id);
      continue;
    }
    if (!builtinName(id) && toolsOn) unavailable.push(id);
  }
  return unavailable;
}

export function nameUnavailableTools(
  ids: readonly string[],
  localize: ReturnType<typeof useLocalize>,
) {
  let number = 0;
  return ids.map((id) => ({
    id,
    name:
      id === 'ask_user_question'
        ? localize('com_ui_ask_user')
        : localize('com_ui_tools_unavailable', { number: ++number }),
  }));
}
