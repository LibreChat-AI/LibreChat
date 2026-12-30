import type { AccessRoleIds } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks/useLocalize';

type RoleKeys = { name: TranslationKeys; description: TranslationKeys };

/**
 * The name and description of every role a share dialog can show. A role id added to
 * `AccessRoleIds` fails the type check here until it has them, instead of showing "Unknown".
 */
export const ROLE_LOCALIZATIONS: Record<AccessRoleIds, RoleKeys> = {
  agent_viewer: {
    name: 'com_ui_role_viewer',
    description: 'com_ui_role_viewer_desc',
  },
  agent_editor: {
    name: 'com_ui_role_editor',
    description: 'com_ui_role_editor_desc',
  },
  agent_owner: {
    name: 'com_ui_role_owner',
    description: 'com_ui_role_owner_desc',
  },
  // PromptGroup roles
  promptGroup_viewer: {
    name: 'com_ui_role_viewer',
    description: 'com_ui_role_viewer_desc',
  },
  promptGroup_editor: {
    name: 'com_ui_role_editor',
    description: 'com_ui_role_editor_desc',
  },
  promptGroup_owner: {
    name: 'com_ui_role_owner',
    description: 'com_ui_role_owner_desc',
  },
  plugin_viewer: {
    name: 'com_ui_role_viewer',
    description: 'com_ui_role_viewer_desc',
  },
  plugin_editor: {
    name: 'com_ui_role_editor',
    description: 'com_ui_role_editor_desc',
  },
  plugin_owner: {
    name: 'com_ui_role_owner',
    description: 'com_ui_role_owner_desc',
  },
  // MCPServer roles
  mcpServer_viewer: {
    name: 'com_ui_mcp_server_role_viewer',
    description: 'com_ui_mcp_server_role_viewer_desc',
  },
  mcpServer_editor: {
    name: 'com_ui_mcp_server_role_editor',
    description: 'com_ui_mcp_server_role_editor_desc',
  },
  mcpServer_owner: {
    name: 'com_ui_mcp_server_role_owner',
    description: 'com_ui_mcp_server_role_owner_desc',
  },
  remoteAgent_viewer: {
    name: 'com_ui_remote_agent_role_viewer',
    description: 'com_ui_remote_agent_role_viewer_desc',
  },
  remoteAgent_editor: {
    name: 'com_ui_remote_agent_role_editor',
    description: 'com_ui_remote_agent_role_editor_desc',
  },
  remoteAgent_owner: {
    name: 'com_ui_remote_agent_role_owner',
    description: 'com_ui_remote_agent_role_owner_desc',
  },
  // Skill roles — reuse the generic role names; descriptions are skill-specific.
  skill_viewer: {
    name: 'com_ui_role_viewer',
    description: 'com_ui_skill_role_viewer_desc',
  },
  skill_editor: {
    name: 'com_ui_role_editor',
    description: 'com_ui_skill_role_editor_desc',
  },
  skill_owner: {
    name: 'com_ui_role_owner',
    description: 'com_ui_skill_role_owner_desc',
  },
  artifact_viewer: {
    name: 'com_ui_role_viewer',
    description: 'com_ui_artifact_role_viewer_desc',
  },
  artifact_commenter: {
    name: 'com_ui_role_commenter',
    description: 'com_ui_artifact_role_commenter_desc',
  },
  artifact_contributor: {
    name: 'com_ui_artifact_role_contributor',
    description: 'com_ui_artifact_role_contributor_desc',
  },
  artifact_editor: {
    name: 'com_ui_role_editor',
    description: 'com_ui_artifact_role_editor_desc',
  },
  artifact_owner: {
    name: 'com_ui_role_owner',
    description: 'com_ui_artifact_role_owner_desc',
  },
  codeEnvironment_viewer: {
    name: 'com_ui_role_viewer',
    description: 'com_ui_code_environment_role_viewer_desc',
  },
  codeEnvironment_editor: {
    name: 'com_ui_role_editor',
    description: 'com_ui_code_environment_role_editor_desc',
  },
  codeEnvironment_owner: {
    name: 'com_ui_role_owner',
    description: 'com_ui_code_environment_role_owner_desc',
  },
  slackBot_manager: {
    name: 'com_ui_slack_bot_role_manager',
    description: 'com_ui_slack_bot_role_manager_desc',
  },
  eventConnection_viewer: {
    name: 'com_ui_role_viewer',
    description: 'com_ui_events_connection_role_viewer_desc',
  },
  eventConnection_editor: {
    name: 'com_ui_role_editor',
    description: 'com_ui_events_connection_role_editor_desc',
  },
  eventConnection_owner: {
    name: 'com_ui_role_owner',
    description: 'com_ui_events_connection_role_owner_desc',
  },
  project_viewer: {
    name: 'com_ui_role_viewer',
    description: 'com_ui_project_role_viewer_desc',
  },
  project_editor: {
    name: 'com_ui_role_editor',
    description: 'com_ui_project_role_editor_desc',
  },
  project_owner: {
    name: 'com_ui_role_owner',
    description: 'com_ui_project_role_owner_desc',
  },
  // Marketplace listing roles
  listing_viewer: {
    name: 'com_ui_role_viewer',
    description: 'com_ui_listing_role_viewer_desc',
  },
  listing_editor: {
    name: 'com_ui_role_editor',
    description: 'com_ui_listing_role_editor_desc',
  },
  listing_owner: {
    name: 'com_ui_role_owner',
    description: 'com_ui_listing_role_owner_desc',
  },
  // Shared link roles
  sharedLink_viewer: {
    name: 'com_ui_role_viewer',
    description: 'com_ui_role_viewer_desc',
  },
  sharedLink_owner: {
    name: 'com_ui_role_owner',
    description: 'com_ui_role_owner_desc',
  },
};

/**
 * Get localization keys for a given role ID
 * @param roleId - The role ID to get localization keys for
 * @returns Object with name and description localization keys, or unknown keys if not found
 */
export const getRoleLocalizationKeys = (roleId: AccessRoleIds): RoleKeys => {
  const keys: Partial<Record<AccessRoleIds, RoleKeys>> = ROLE_LOCALIZATIONS;
  return keys[roleId] ?? { name: 'com_ui_unknown', description: 'com_ui_unknown' };
};
