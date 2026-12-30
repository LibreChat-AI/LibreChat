import { AccessRoleIds, ResourceType, apiBaseUrl } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';

/** The `useLocalize()` function, passed in so a config can resolve translated copy. */
export type ResourceLocalize = (key: TranslationKeys) => string;

export interface ResourceConfig {
  resourceType: ResourceType;
  defaultViewerRoleId: AccessRoleIds;
  defaultEditorRoleId: AccessRoleIds;
  defaultOwnerRoleId: AccessRoleIds;
  /** Sharing names no owner: the server decides who may share, and the list may be empty. */
  ownerless?: boolean;
  getResourceUrl?: (resourceId: string) => string;
  getResourceName: (resourceName?: string, localize?: ResourceLocalize) => string;
  getShareMessage: (resourceName?: string, localize?: ResourceLocalize) => string;
  getManageMessage: (resourceName?: string, localize?: ResourceLocalize) => string;
  getCopyUrlMessage: (localize?: ResourceLocalize) => string;
}

const buildUrl = (path: string): string => {
  const base = apiBaseUrl().replace(/\/+$/, '');
  return new URL(`${base}${path}`, window.location.origin).toString();
};

export const RESOURCE_CONFIGS: Partial<Record<ResourceType, ResourceConfig>> = {
  [ResourceType.AGENT]: {
    resourceType: ResourceType.AGENT,
    defaultViewerRoleId: AccessRoleIds.AGENT_VIEWER,
    defaultEditorRoleId: AccessRoleIds.AGENT_EDITOR,
    defaultOwnerRoleId: AccessRoleIds.AGENT_OWNER,
    getResourceUrl: (agentId: string) => buildUrl(`/c/new?agent_id=${encodeURIComponent(agentId)}`),
    getResourceName: (name?: string) => (name && name !== '' ? name : 'agent'),
    getShareMessage: (name?: string) => (name && name !== '' ? name : 'agent'),
    getManageMessage: (name?: string) =>
      `Manage permissions for ${name && name !== '' ? name : 'agent'}`,
    getCopyUrlMessage: () => 'Agent URL copied',
  },
  [ResourceType.PROMPTGROUP]: {
    resourceType: ResourceType.PROMPTGROUP,
    defaultViewerRoleId: AccessRoleIds.PROMPTGROUP_VIEWER,
    defaultEditorRoleId: AccessRoleIds.PROMPTGROUP_EDITOR,
    defaultOwnerRoleId: AccessRoleIds.PROMPTGROUP_OWNER,
    getResourceName: (name?: string) => (name && name !== '' ? name : 'prompt'),
    getShareMessage: (name?: string) => (name && name !== '' ? name : 'prompt'),
    getManageMessage: (name?: string) =>
      `Manage permissions for ${name && name !== '' ? name : 'prompt'}`,
    getCopyUrlMessage: () => 'Prompt URL copied',
  },
  [ResourceType.MCPSERVER]: {
    resourceType: ResourceType.MCPSERVER,
    defaultViewerRoleId: AccessRoleIds.MCPSERVER_VIEWER,
    defaultEditorRoleId: AccessRoleIds.MCPSERVER_EDITOR,
    defaultOwnerRoleId: AccessRoleIds.MCPSERVER_OWNER,
    getResourceName: (name?: string) => (name && name !== '' ? name : 'MCP server'),
    getShareMessage: (name?: string) => (name && name !== '' ? name : 'MCP server'),
    getManageMessage: (name?: string) =>
      `Manage permissions for ${name && name !== '' ? name : 'MCP server'}`,
    getCopyUrlMessage: () => 'MCP Server URL copied',
  },
  [ResourceType.REMOTE_AGENT]: {
    resourceType: ResourceType.REMOTE_AGENT,
    defaultViewerRoleId: AccessRoleIds.REMOTE_AGENT_VIEWER,
    defaultEditorRoleId: AccessRoleIds.REMOTE_AGENT_EDITOR,
    defaultOwnerRoleId: AccessRoleIds.REMOTE_AGENT_OWNER,
    getResourceUrl: () => buildUrl('/api/agents/v1/responses'),
    getResourceName: (name?: string) => (name && name !== '' ? `"${name}"` : 'remote agent'),
    getShareMessage: (name?: string) =>
      name && name !== '' ? `"${name}" (API Access)` : 'remote agent access',
    getManageMessage: (name?: string) =>
      `Manage API access for ${name && name !== '' ? `"${name}"` : 'agent'}`,
    getCopyUrlMessage: () => 'API endpoint copied',
  },
  [ResourceType.SKILL]: {
    resourceType: ResourceType.SKILL,
    defaultViewerRoleId: AccessRoleIds.SKILL_VIEWER,
    defaultEditorRoleId: AccessRoleIds.SKILL_EDITOR,
    defaultOwnerRoleId: AccessRoleIds.SKILL_OWNER,
    getResourceName: (name?: string) => (name && name !== '' ? name : 'skill'),
    getShareMessage: (name?: string) => (name && name !== '' ? name : 'skill'),
    getManageMessage: (name?: string) =>
      `Manage permissions for ${name && name !== '' ? name : 'skill'}`,
    getCopyUrlMessage: () => 'Skill URL copied',
  },
  [ResourceType.ARTIFACT]: {
    resourceType: ResourceType.ARTIFACT,
    defaultViewerRoleId: AccessRoleIds.ARTIFACT_VIEWER,
    defaultEditorRoleId: AccessRoleIds.ARTIFACT_EDITOR,
    defaultOwnerRoleId: AccessRoleIds.ARTIFACT_OWNER,
    getResourceName: (name?: string) => (name && name !== '' ? name : 'library artifact'),
    getShareMessage: (name?: string) => (name && name !== '' ? name : 'library artifact'),
    getManageMessage: (name?: string) =>
      `Manage permissions for ${name && name !== '' ? name : 'library artifact'}`,
    getCopyUrlMessage: () => 'Artifact URL copied',
  },
  [ResourceType.PROJECT]: {
    resourceType: ResourceType.PROJECT,
    defaultViewerRoleId: AccessRoleIds.PROJECT_VIEWER,
    defaultEditorRoleId: AccessRoleIds.PROJECT_EDITOR,
    defaultOwnerRoleId: AccessRoleIds.PROJECT_OWNER,
    getResourceName: (name, localize) => name || localize?.('com_ui_project') || '',
    getShareMessage: (name, localize) => name || localize?.('com_ui_project') || '',
    getManageMessage: (name, localize) => name || localize?.('com_ui_project') || '',
    getCopyUrlMessage: () => '',
  },
  [ResourceType.PLUGIN]: {
    resourceType: ResourceType.PLUGIN,
    defaultViewerRoleId: AccessRoleIds.PLUGIN_VIEWER,
    defaultEditorRoleId: AccessRoleIds.PLUGIN_EDITOR,
    defaultOwnerRoleId: AccessRoleIds.PLUGIN_OWNER,
    getResourceName: (name) => name ?? '',
    getShareMessage: (name) => name ?? '',
    getManageMessage: (name) => name ?? '',
    getCopyUrlMessage: () => '',
  },
  [ResourceType.LISTING]: {
    resourceType: ResourceType.LISTING,
    defaultViewerRoleId: AccessRoleIds.LISTING_VIEWER,
    defaultEditorRoleId: AccessRoleIds.LISTING_EDITOR,
    defaultOwnerRoleId: AccessRoleIds.LISTING_OWNER,
    getResourceName: (name, localize) =>
      name || localize?.('com_marketplace_listing_default') || '',
    getShareMessage: (name, localize) =>
      name || localize?.('com_marketplace_listing_default') || '',
    getManageMessage: (name, localize) =>
      `${localize?.('com_marketplace_listing_manage') ?? ''} ${name || localize?.('com_marketplace_listing_default') || ''}`.trim(),
    getCopyUrlMessage: (localize) => localize?.('com_marketplace_listing_url_copied') ?? '',
  },
  [ResourceType.SLACK_BOT]: {
    resourceType: ResourceType.SLACK_BOT,
    defaultViewerRoleId: AccessRoleIds.SLACK_BOT_MANAGER,
    defaultEditorRoleId: AccessRoleIds.SLACK_BOT_MANAGER,
    defaultOwnerRoleId: AccessRoleIds.SLACK_BOT_MANAGER,
    ownerless: true,
    getResourceName: (name?: string) => name || 'Slack',
    getShareMessage: (name?: string) => name || 'Slack',
    getManageMessage: (name?: string) => `Manage access for ${name || 'Slack'}`,
    getCopyUrlMessage: () => '',
  },
  [ResourceType.EVENT_CONNECTION]: {
    resourceType: ResourceType.EVENT_CONNECTION,
    defaultViewerRoleId: AccessRoleIds.EVENT_CONNECTION_VIEWER,
    defaultEditorRoleId: AccessRoleIds.EVENT_CONNECTION_EDITOR,
    defaultOwnerRoleId: AccessRoleIds.EVENT_CONNECTION_OWNER,
    getResourceName: (name?: string) => name || 'event connection',
    getShareMessage: (name?: string) => name || 'event connection',
    getManageMessage: (name?: string) => `Manage access for ${name || 'event connection'}`,
    getCopyUrlMessage: () => 'Connection copied',
  },
  [ResourceType.SHARED_LINK]: {
    resourceType: ResourceType.SHARED_LINK,
    defaultViewerRoleId: AccessRoleIds.SHARED_LINK_VIEWER,
    defaultEditorRoleId: AccessRoleIds.SHARED_LINK_VIEWER,
    defaultOwnerRoleId: AccessRoleIds.SHARED_LINK_OWNER,
    getResourceName: (name?: string) => name || 'shared link',
    getShareMessage: (name?: string) => name || 'shared link',
    getManageMessage: (name?: string) => `Manage access for ${name || 'shared link'}`,
    getCopyUrlMessage: () => 'Share link copied',
  },
};

export const getResourceConfig = (resourceType: ResourceType): ResourceConfig | undefined => {
  return RESOURCE_CONFIGS[resourceType];
};
