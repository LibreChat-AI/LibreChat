import { resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { Constants } from '@librechat/agents';
import { AgentCapabilities, EToolResources, Tools } from 'librechat-data-provider';
import {
  CREATE_FILE_TOOL_NAME,
  EDIT_FILE_TOOL_NAME,
  LIST_WORKSPACE_FILES_TOOL_NAME,
  SEARCH_WORKSPACE_TOOL_NAME,
} from '~/agents/tools';
import { LIST_RUN_FILES_TOOL, PUBLISH_ARTIFACT_TOOL } from '~/agents/files/runtime';
import { DELETE_MEMORY_TOOL_NAME, SET_MEMORY_TOOL_NAME } from '~/agents/memory';
import { SEND_MESSAGE, START_SESSION } from '~/agents/sessions/contract';
import { getToolAccess, hasOwnTools, toolAccess } from './access';
import { WORKTREE_LIFECYCLE_TOOLS } from '~/code/worktree-tools';
import { CHECK_BACKGROUND_TASK_NAME } from '~/agents/background';
import { AGENT_BUILDER_TOOL_NAMES } from '~/agents/builder';
import { ARTIFACT_TOOL_NAMES } from '~/exhibit/tools/names';
import { MARKER_CAPABILITY_GATES } from '~/agents/markers';
import { toolRolePermissions } from './rolePermissions';
import { SCHEDULE_TOOL_NAMES } from '~/schedules/names';
import { WATCH_TOOLS } from '~/agents/events/controls';
import { toolkitExpansion } from './toolkits/mapping';
import { toolDefinitions } from './registry';

interface CatalogTool {
  pluginKey: string;
  authConfig?: object[];
}
const catalog: CatalogTool[] = JSON.parse(
  readFileSync(resolve(__dirname, '../../../../api/app/clients/tools/manifest.json'), 'utf8'),
);

const registered = new Set<string>([
  ...catalog.map(({ pluginKey }) => pluginKey),
  ...Object.keys(toolDefinitions),
  ...Object.keys(toolkitExpansion),
  ...Object.values(toolkitExpansion).flat(),
  ...Object.keys(toolRolePermissions),
  ...Object.keys(MARKER_CAPABILITY_GATES),
  ...Object.values(Tools),
  ...Object.values(EToolResources),
  ...Object.values(AgentCapabilities),
  ...AGENT_BUILDER_TOOL_NAMES,
  ...ARTIFACT_TOOL_NAMES,
  ...SCHEDULE_TOOL_NAMES,
  ...WORKTREE_LIFECYCLE_TOOLS,
  ...WATCH_TOOLS,
  SET_MEMORY_TOOL_NAME,
  DELETE_MEMORY_TOOL_NAME,
  LIST_RUN_FILES_TOOL,
  PUBLISH_ARTIFACT_TOOL,
  CREATE_FILE_TOOL_NAME,
  EDIT_FILE_TOOL_NAME,
  SEARCH_WORKSPACE_TOOL_NAME,
  LIST_WORKSPACE_FILES_TOOL_NAME,
  CHECK_BACKGROUND_TASK_NAME,
  START_SESSION,
  SEND_MESSAGE,
  Constants.TOOL_SEARCH,
  Constants.PROGRAMMATIC_TOOL_CALLING,
  Constants.BASH_PROGRAMMATIC_TOOL_CALLING,
  Constants.SKILL_TOOL,
  Constants.READ_FILE,
  Constants.BASH_TOOL,
  Constants.SUBAGENT,
]);

describe('what a tool gives a run of the person who asks', () => {
  it('is decided for every tool the app registers, by its own name or its toolkit', () => {
    const parents = new Map(
      Object.entries(toolkitExpansion).flatMap(([parent, children]) =>
        children.map((child): [string, string] => [child, parent]),
      ),
    );
    const undecided = [...registered].filter(
      (name) => !toolAccess.has(name) && !toolAccess.has(parents.get(name) ?? ''),
    );
    expect(undecided).toEqual([]);
  });

  it('is a saved key for every tool of the catalog that takes one, and for its toolkit', () => {
    const keyed = catalog.filter(({ authConfig }) => authConfig?.length);
    expect(keyed.filter(({ pluginKey }) => getToolAccess(pluginKey) !== 'keys')).toEqual([]);
    expect(getToolAccess('image_edit_oai')).toBe('keys');
  });

  it("counts a tool nobody decided about as the person's own, also when it is only loaded", () => {
    expect(getToolAccess('brand_new_tool')).toBe('own');
    expect(hasOwnTools([{ name: 'calculator' }, { name: 'brand_new_tool' }])).toBe(true);
    expect(hasOwnTools([{ name: 'calculator' }, { name: 'web_search' }])).toBe(false);
    expect(hasOwnTools([{ name: 'mail_mcp_server' }, { name: 'mail', serverName: 'x' }])).toBe(
      false,
    );
  });
});
