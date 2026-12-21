import { useMemo } from 'react';
import { useRecoilValue } from 'recoil';
import { useLocation, useNavigate } from 'react-router-dom';
import { useUserKeyQuery } from 'librechat-data-provider/react-query';
import { Users, Globe, BarChart3, LibraryBig, MessagesSquare } from 'lucide-react';
import { SystemRoles, getConfigDefaults, getEndpointField } from 'librechat-data-provider';
import type { TEndpointsConfig } from 'librechat-data-provider';
import type { NavLink } from '~/common';
import { useGetEndpointsQuery, useGetStartupConfig, useInsightsAccessQuery } from '~/data-provider';
import ConversationsSection from '~/components/UnifiedSidebar/ConversationsSection';
import { canManageWebDomains } from '~/components/WebSearchDomains/access';
import { KnowledgePanel } from '~/components/SidePanel/TspiKnowledge';
import useSideNavLinks from '~/hooks/Nav/useSideNavLinks';
import { useAuthContext } from '~/hooks';
import store from '~/store';

const defaultInterface = getConfigDefaults().interface;
/** TSPI roles that may add documents to TSPI knowledge (the Brain checks propose_knowledge too). */
const KNOWLEDGE_ROLES = new Set(['clinician', 'reviewer']);

export default function useUnifiedSidebarLinks() {
  const navigate = useNavigate();
  const location = useLocation();
  const { user } = useAuthContext();
  /** Selector instead of the full conversation atom: the links only depend on
   * the endpoint, so parameter edits and other conversation writes stay out. */
  const endpoint = useRecoilValue(store.conversationEndpointByIndex(0)) ?? undefined;
  const { data: startupConfig } = useGetStartupConfig();
  const { data: endpointsConfig = {} as TEndpointsConfig } = useGetEndpointsQuery();

  const interfaceConfig = useMemo(
    () => startupConfig?.interface ?? defaultInterface,
    [startupConfig],
  );
  const insightsFeatureEnabled = startupConfig?.insightsEnabled === true;
  const isInsightsRoute = location.pathname.startsWith('/insights');
  const { data: insightsAccess, isLoading: isInsightsAccessLoading } = useInsightsAccessQuery(
    user?.id,
    {
      enabled: !!user && insightsFeatureEnabled && !isInsightsRoute,
    },
  );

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
  });

  const links = useMemo(() => {
    const conversationLink: NavLink = {
      title: 'com_ui_chat_history',
      label: '',
      icon: MessagesSquare,
      id: 'conversations',
      Component: ConversationsSection,
    };

    /** TSPI: the Users page, for chat admins only (the API refuses everyone else too). */
    const usersLink: NavLink | null =
      user?.role === SystemRoles.ADMIN
        ? {
            title: 'com_tspi_users_navigation',
            label: '',
            icon: Users,
            id: 'users',
            onClick: () => {
              if (!location.pathname.startsWith('/users')) {
                navigate('/users');
              }
            },
          }
        : null;
    /** TSPI (M15): "Add to TSPI knowledge", for doctors and knowledge reviewers. */
    const knowledgeLink: NavLink | null =
      startupConfig?.tspiKnowledgeUploads === true &&
      user?.tspiRole != null &&
      KNOWLEDGE_ROLES.has(user.tspiRole)
        ? {
            title: 'com_tspi_knowledge_title',
            label: '',
            icon: LibraryBig,
            id: 'tspi-knowledge',
            Component: KnowledgePanel,
          }
        : null;
    /** TSPI: the Web search domains page, for doctors and knowledge reviewers. */
    const webDomainsLink: NavLink | null = canManageWebDomains(user?.tspiRole)
      ? {
          title: 'com_tspi_web_domains_navigation',
          label: '',
          icon: Globe,
          id: 'tspi-web-domains',
          onClick: () => {
            if (!location.pathname.startsWith('/web-search-domains')) {
              navigate('/web-search-domains');
            }
          },
        }
      : null;
    const withUsers = (links: NavLink[]) => [
      ...(knowledgeLink ? [knowledgeLink] : []),
      ...(webDomainsLink ? [webDomainsLink] : []),
      ...links,
      ...(usersLink ? [usersLink] : []),
    ];

    if (
      !insightsFeatureEnabled ||
      (!isInsightsRoute && !isInsightsAccessLoading && insightsAccess?.access !== true)
    ) {
      return [conversationLink, ...withUsers(sideNavLinks)];
    }

    const insightsLink: NavLink = {
      title: 'com_insights_navigation',
      label: '',
      icon: BarChart3,
      id: 'insights',
      disabled: !isInsightsRoute && isInsightsAccessLoading,
      onClick: () => {
        if (!location.pathname.startsWith('/insights')) {
          navigate('/insights');
        }
      },
    };
    const mcpIndex = sideNavLinks.findIndex((link) => link.id === 'mcp-builder');
    const nextLinks = [...sideNavLinks];
    nextLinks.splice(mcpIndex >= 0 ? mcpIndex + 1 : nextLinks.length, 0, insightsLink);

    return [conversationLink, ...withUsers(nextLinks)];
  }, [
    user?.role,
    user?.tspiRole,
    startupConfig?.tspiKnowledgeUploads,
    insightsAccess?.access,
    insightsFeatureEnabled,
    isInsightsAccessLoading,
    isInsightsRoute,
    location.pathname,
    navigate,
    sideNavLinks,
  ]);

  return links;
}
