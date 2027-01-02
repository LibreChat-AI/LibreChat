import { SectionIcons } from '@librechat/client';
import {
  Puzzle,
  Wrench,
  Code,
  Globe,
  Server,
  Network,
  FileSearch,
  Shapes,
  Workflow,
} from 'lucide-react';
import type { AgentAbility as Ability } from 'librechat-data-provider';
import type { LucideIcon } from 'lucide-react';
import type { TranslationKeys } from '~/hooks';

export type { Ability };

/** In the order they are drawn, so one ability has the same place in every row. */
export const ABILITIES: Record<
  Ability,
  { icon: LucideIcon; name: TranslationKeys; info: TranslationKeys }
> = {
  plugins: { icon: Puzzle, name: 'com_agents_list_plugins', info: 'com_agents_list_plugins_info' },
  tools: { icon: Wrench, name: 'com_ui_tools', info: 'com_agents_list_tools_info' },
  code: { icon: Code, name: 'com_ui_run_code', info: 'com_agents_list_code_info' },
  web: { icon: Globe, name: 'com_ui_web_search', info: 'com_agents_list_web_info' },
  files: {
    icon: FileSearch,
    name: 'com_ui_tool_name_file_search',
    info: 'com_agents_list_files_info',
  },
  artifacts: { icon: Shapes, name: 'com_ui_artifacts', info: 'com_agents_list_artifacts_info' },
  servers: { icon: Server, name: 'com_ui_tools_kind_mcp', info: 'com_agents_list_servers_info' },
  actions: {
    icon: Workflow,
    name: 'com_ui_tools_kind_actions',
    info: 'com_agents_list_actions_info',
  },
  skills: { icon: SectionIcons.skills, name: 'com_ui_skills', info: 'com_agents_list_skills_info' },
  subagents: {
    icon: Network,
    name: 'com_ui_agent_subagents',
    info: 'com_agents_list_subagents_info',
  },
};

export const ABILITY_IDS = Object.keys(ABILITIES) as Ability[];
