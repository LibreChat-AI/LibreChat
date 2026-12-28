import type { TranslationKeys } from '~/hooks/useLocalize';
import type { BuiltinId } from './types';

export const builtinNames = {
  execute_code: 'com_ui_run_code',
  web_search: 'com_ui_web_search',
  file_search: 'com_ui_tool_name_file_search',
  artifacts: 'com_ui_artifacts',
  memory: 'com_ui_memory',
  ask_user_question: 'com_ui_ask_user',
  agent_builder: 'com_ui_agent_builder',
  artifact_tools: 'com_ui_artifact_library',
  schedule: 'com_agents_schedule',
  subscribe: 'com_agents_subscribe',
  handoffs: 'com_ui_agent_handoffs',
  subagents: 'com_ui_agent_subagents',
  subagent_graphs: 'com_ui_agent_graphs',
} satisfies Partial<Record<BuiltinId, TranslationKeys>>;

export const builtinName = (id: string): TranslationKeys | undefined =>
  Object.hasOwn(builtinNames, id) ? builtinNames[id as keyof typeof builtinNames] : undefined;
