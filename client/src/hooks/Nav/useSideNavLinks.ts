import { useMemo } from 'react';
import { SectionIcons } from '@librechat/client';
import { Bookmark, Workflow, BarChart3, ArrowRightToLine, SlidersHorizontal } from 'lucide-react';
import {
  SystemRoles,
  Permissions,
  EModelEndpoint,
  PermissionTypes,
  isParamEndpoint,
  isAgentsEndpoint,
} from 'librechat-data-provider';
import type { TInterfaceConfig, TEndpointsConfig } from 'librechat-data-provider';
import type { NavLink } from '~/common';
import {
  useAuthContext,
  useAgentCapabilities,
  useMCPServerManager,
  useGetAgentsConfig,
  useHasAccess,
} from '~/hooks';
import { schedulesEnabled } from '~/components/SidePanel/Schedules/enabled';
import PromptsPanel from '~/components/SidePanel/Prompts/Panel';
import { useGetStartupConfig } from '~/data-provider';
import { SkillsAccordion } from '~/components/Skills';
import { lazyWithRecovery } from '~/lib/assets/lazy';

/** No panel renders until its tab is opened, so none of them belongs in the boot bundle. */
const MCPBuilderPanel = lazyWithRecovery(
  () => import('~/components/SidePanel/MCPBuilder/MCPBuilderPanel'),
);
const AgentPanelSwitch = lazyWithRecovery(
  () => import('~/components/SidePanel/Agents/AgentPanelSwitch'),
);
const BookmarkPanel = lazyWithRecovery(
  () => import('~/components/SidePanel/Bookmarks/BookmarkPanel'),
);
const Parameters = lazyWithRecovery(() => import('~/components/SidePanel/Parameters/Panel'));
const AutomationsPanel = lazyWithRecovery(() => import('~/components/Automations/Panel'));
const UsagePanel = lazyWithRecovery(() => import('~/components/SidePanel/Usage/UsagePanel'));

export default function useSideNavLinks({
  hidePanel,
  keyProvided,
  endpoint,
  endpointType,
  interfaceConfig,
  endpointsConfig,
  includeHidePanel = true,
  workspace = false,
}: {
  hidePanel?: () => void;
  keyProvided: boolean;
  endpoint?: EModelEndpoint | null;
  endpointType?: EModelEndpoint | null;
  interfaceConfig: Partial<TInterfaceConfig>;
  endpointsConfig: TEndpointsConfig;
  includeHidePanel?: boolean;
  workspace?: boolean;
}) {
  const { user } = useAuthContext();
  const hasAccessToUsage = user?.role === SystemRoles.ADMIN;
  const hasAccessToPrompts = useHasAccess({
    permissionType: PermissionTypes.PROMPTS,
    permission: Permissions.USE,
  });
  const hasAccessToSkills = useHasAccess({
    permissionType: PermissionTypes.SKILLS,
    permission: Permissions.USE,
  });
  const hasAccessToBookmarks = useHasAccess({
    permissionType: PermissionTypes.BOOKMARKS,
    permission: Permissions.USE,
  });
  const hasAccessToAgents = useHasAccess({
    permissionType: PermissionTypes.AGENTS,
    permission: Permissions.USE,
  });
  const hasAccessToCreateAgents = useHasAccess({
    permissionType: PermissionTypes.AGENTS,
    permission: Permissions.CREATE,
  });
  const hasAccessToUseMCPSettings = useHasAccess({
    permissionType: PermissionTypes.MCP_SERVERS,
    permission: Permissions.USE,
  });
  const hasAccessToCreateMCP = useHasAccess({
    permissionType: PermissionTypes.MCP_SERVERS,
    permission: Permissions.CREATE,
  });
  const hasAccessToSchedules = useHasAccess({
    permissionType: PermissionTypes.SCHEDULES,
    permission: Permissions.USE,
  });
  const hasAccessToEvents = useHasAccess({
    permissionType: PermissionTypes.AGENT_EVENTS,
    permission: Permissions.USE,
  });
  const { data: startupConfig } = useGetStartupConfig();
  const eventsEnabled = startupConfig?.agentEventsEnabled === true;
  const { availableMCPServers, loadError } = useMCPServerManager();
  /** A list that could not be loaded keeps its link, which leads to the failed state. */
  const mcpFailed = loadError != null;

  const { agentsConfig } = useGetAgentsConfig({ endpointsConfig });
  const { skillsEnabled } = useAgentCapabilities(agentsConfig?.capabilities);

  const Links = useMemo(() => {
    const links: NavLink[] = [];

    if (
      endpointsConfig?.[EModelEndpoint.agents] &&
      hasAccessToAgents &&
      (hasAccessToCreateAgents || workspace) &&
      endpointsConfig[EModelEndpoint.agents].disableBuilder !== true
    ) {
      links.push({
        title: 'com_sidepanel_agent_builder',
        label: '',
        icon: SectionIcons.agents,
        id: EModelEndpoint.agents,
        Component: AgentPanelSwitch,
      });
    }

    if (hasAccessToSkills && skillsEnabled) {
      links.push({
        title: 'com_ui_skills',
        label: '',
        icon: SectionIcons.skills,
        id: 'skills',
        Component: SkillsAccordion,
      });
    }

    // Schedules and event subscriptions live in the Automations side panel (and /workspace/automations).
    // Scheduled chats are default-OFF: `schedulesEnabled` mirrors the server's getLimits, so the entry
    // never offers what the backend rejects. Events count only where the deployment turned them on.
    if (
      (hasAccessToSchedules && schedulesEnabled(interfaceConfig.schedules)) ||
      (hasAccessToEvents && eventsEnabled)
    ) {
      links.push({
        title: 'com_ui_automations',
        label: '',
        icon: Workflow,
        id: 'automations',
        Component: AutomationsPanel,
      });
    }

    if (hasAccessToPrompts) {
      links.push({
        title: 'com_ui_prompts',
        label: '',
        icon: SectionIcons.prompts,
        id: 'prompts',
        Component: PromptsPanel,
      });
    }

    if (hasAccessToBookmarks) {
      links.push({
        title: 'com_sidepanel_conversation_tags',
        label: '',
        icon: Bookmark,
        id: 'bookmarks',
        Component: BookmarkPanel,
      });
    }

    if (
      interfaceConfig.parameters === true &&
      isParamEndpoint(endpoint ?? '', endpointType ?? '') === true &&
      !isAgentsEndpoint(endpoint) &&
      keyProvided
    ) {
      links.push({
        title: 'com_sidepanel_parameters',
        label: '',
        icon: SlidersHorizontal,
        id: 'parameters',
        Component: Parameters,
        bar: false,
      });
    }

    if (
      (hasAccessToUseMCPSettings && (availableMCPServers.length > 0 || mcpFailed)) ||
      hasAccessToCreateMCP
    ) {
      links.push({
        title: 'com_ui_mcp_servers',
        label: '',
        icon: SectionIcons.mcp,
        id: 'mcp-builder',
        Component: MCPBuilderPanel,
      });
    }

    if (hasAccessToUsage) {
      links.push({
        title: 'com_ui_admin_usage',
        label: '',
        icon: BarChart3,
        id: 'usage',
        Component: UsagePanel,
      });
    }

    if (includeHidePanel && hidePanel) {
      links.push({
        title: 'com_sidepanel_hide_panel',
        label: '',
        icon: ArrowRightToLine,
        onClick: hidePanel,
        id: 'hide-panel',
      });
    }

    return links;
  }, [
    endpoint,
    endpointsConfig,
    keyProvided,
    hasAccessToAgents,
    hasAccessToCreateAgents,
    workspace,
    hasAccessToPrompts,
    hasAccessToSkills,
    skillsEnabled,
    hasAccessToSchedules,
    hasAccessToEvents,
    eventsEnabled,
    interfaceConfig.schedules,
    interfaceConfig.parameters,
    endpointType,
    hasAccessToBookmarks,
    availableMCPServers,
    mcpFailed,
    hasAccessToUseMCPSettings,
    hasAccessToCreateMCP,
    hasAccessToUsage,
    includeHidePanel,
    hidePanel,
  ]);

  return Links;
}
