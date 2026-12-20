import { useMemo } from 'react';
import { useAtomValue } from 'jotai';
import { Shapes } from 'lucide-react';
import { useRecoilValue } from 'recoil';
import { SectionIcons } from '@librechat/client';
import { useLocation, useNavigate } from 'react-router-dom';
import { useUserKeyQuery } from 'librechat-data-provider/react-query';
import { getConfigDefaults, getEndpointField } from 'librechat-data-provider';
import type { TEndpointsConfig } from 'librechat-data-provider';
import type { NavLink } from '~/common';
import {
  sidebarPresentationAtom,
  resolveSidebarPresentation,
  resolveConfiguredSidebarPresentation,
} from '~/store/sidebarPresentation';
import { useGetEndpointsQuery, useGetStartupConfig, useInsightsAccessQuery } from '~/data-provider';
import useLibraryAccess, { LIBRARY_PATH } from '~/components/Exhibit/library/access';
import ConversationsSection from '~/components/UnifiedSidebar/ConversationsSection';
import { insightsAvailable } from '~/components/Insights/available';
import { leaveGuardAtom } from '~/components/Workspace/Page/guard';
import { toPanelLinks, toWorkspaceLinks } from './workspaceLinks';
import { useAuthContext, useProjectsAccess } from '~/hooks';
import useSideNavLinks from '~/hooks/Nav/useSideNavLinks';
import { ProjectIcon } from '~/components/Projects/icon';
import { lazyWithRecovery } from '~/lib/assets/lazy';
import store from '~/store';

const WorkspaceChats = lazyWithRecovery(() => import('~/components/Workspace/Chats'));
const WorkspaceAgents = lazyWithRecovery(() => import('~/components/Workspace/Agents'));
/** One component for both presentations: tiles on its page, a compact list in the panel. */
const ProjectsPanel = lazyWithRecovery(() => import('~/components/Projects/ProjectsView'));
const Insights = lazyWithRecovery(() => import('~/components/Insights'));
const workspaceTitles: Record<string, NavLink['title']> = {
  agents: 'com_ui_agents',
};

const defaultInterface = getConfigDefaults().interface;

export default function useUnifiedSidebarLinks() {
  const navigate = useNavigate();
  const presentationPreference = useAtomValue(sidebarPresentationAtom);
  const location = useLocation();
  const guard = useAtomValue(leaveGuardAtom);
  const { user } = useAuthContext();
  const { canUse: canUseProjects } = useProjectsAccess();
  const { canUse: canUseLibrary } = useLibraryAccess();
  /** Selector instead of the full conversation atom: the links only depend on
   * the endpoint, so parameter edits and other conversation writes stay out. */
  const endpoint = useRecoilValue(store.conversationEndpointByIndex(0)) ?? undefined;
  const { data: startupConfig, isSuccess: isStartupConfigReady } = useGetStartupConfig();
  const { data: endpointsConfig = {} as TEndpointsConfig } = useGetEndpointsQuery();

  const interfaceConfig = useMemo(
    () => startupConfig?.interface ?? defaultInterface,
    [startupConfig],
  );
  const configuredPresentation = resolveConfiguredSidebarPresentation(
    startupConfig?.interface?.sidebarPresentation,
    isStartupConfigReady || startupConfig != null,
  );
  const presentation = resolveSidebarPresentation(presentationPreference, configuredPresentation);
  const insightsFeatureEnabled = insightsAvailable(startupConfig, user?.role);
  const {
    data: insightsAccess,
    error: insightsAccessError,
    isLoading: isInsightsAccessLoading,
    isError: isInsightsAccessError,
  } = useInsightsAccessQuery(user?.id, {
    enabled: !!user && insightsFeatureEnabled,
  });

  const endpointType = useMemo(
    () => getEndpointField(endpointsConfig, endpoint, 'type'),
    [endpoint, endpointsConfig],
  );

  const userProvidesKey = useMemo(
    () => !!(endpointsConfig?.[endpoint ?? '']?.userProvide ?? false),
    [endpointsConfig, endpoint],
  );

  const { data: keyExpiry = { expiresAt: undefined } } = useUserKeyQuery(endpoint ?? '');

  const keyProvided = useMemo(
    () => (userProvidesKey ? !!(keyExpiry.expiresAt ?? '') : true),
    [keyExpiry.expiresAt, userProvidesKey],
  );

  const sideNavLinks = useSideNavLinks({
    keyProvided,
    endpoint,
    endpointType,
    interfaceConfig,
    endpointsConfig,
    includeHidePanel: false,
    workspace: presentation === 'workspace',
  });
  const links = useMemo(() => {
    const conversationLink: NavLink = {
      title: 'com_ui_chats',
      label: '',
      icon: SectionIcons.chats,
      id: 'conversations',
      Component: presentation === 'workspace' ? WorkspaceChats : ConversationsSection,
    };
    /** Projects sit beside Chats. On a page the link opens `/workspace/projects`, which
     *  serves the same component in either presentation. */
    const leading: NavLink[] = canUseProjects
      ? [
          conversationLink,
          {
            title: 'com_ui_projects',
            label: '',
            icon: ProjectIcon,
            id: 'projects',
            Component: ProjectsPanel,
          },
        ]
      : [conversationLink];
    if (canUseLibrary) {
      /** A page in either presentation: its tab and search are in the address. */
      leading.push({
        title: 'com_ui_exhibits',
        label: '',
        icon: Shapes,
        id: 'artifacts',
        navigates: true,
        onClick: () => navigate(LIBRARY_PATH),
      });
    }

    /** An answer that grants nothing, or a 403 or 404, removes the section; any other failed
     *  lookup keeps it, and Insights itself offers the retry. */
    const status = (insightsAccessError as { response?: { status?: number } } | null)?.response
      ?.status;
    const refused =
      !isInsightsAccessLoading &&
      (isInsightsAccessError ? status === 403 || status === 404 : insightsAccess?.access !== true);
    if (!insightsFeatureEnabled || refused) {
      return [...leading, ...sideNavLinks];
    }

    const insightsLink: NavLink = {
      title: 'com_insights_navigation',
      label: '',
      icon: SectionIcons.insights,
      id: 'insights',
      disabled: isInsightsAccessLoading,
      Component: Insights,
    };
    const mcpIndex = sideNavLinks.findIndex((link) => link.id === 'mcp-builder');
    const nextLinks = [...sideNavLinks];
    nextLinks.splice(mcpIndex >= 0 ? mcpIndex + 1 : nextLinks.length, 0, insightsLink);

    return [...leading, ...nextLinks];
  }, [
    canUseProjects,
    canUseLibrary,
    navigate,
    insightsAccess?.access,
    insightsFeatureEnabled,
    isInsightsAccessLoading,
    isInsightsAccessError,
    insightsAccessError,
    sideNavLinks,
    presentation,
  ]);

  return useMemo(() => {
    if (presentation !== 'workspace') {
      return toPanelLinks(links, guard);
    }
    return toWorkspaceLinks(links, {
      guard,
      pathname: location.pathname,
      search: location.search,
      navigate,
      section: (link) => ({
        ...link,
        title: workspaceTitles[link.id] ?? link.title,
        Component: link.id === 'agents' ? WorkspaceAgents : link.Component,
      }),
    });
  }, [guard, links, presentation, location.pathname, location.search, navigate]);
}
