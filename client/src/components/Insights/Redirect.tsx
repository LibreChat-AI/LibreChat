import { useEffect } from 'react';
import { useSetAtom } from 'jotai';
import { useSetRecoilState } from 'recoil';
import { Navigate, useSearchParams } from 'react-router-dom';
import useWorkspacePresentation from '~/hooks/Nav/useWorkspacePresentation';
import { activePanelAtom } from '~/Providers/ActivePanelContext';
import { insightsFiltersAtom } from './state';
import store from '~/store';

/**
 * The old `/insights` address. Insights is a sidebar section now: in the workspace it is the
 * section's page, and beside the chat it opens the sidebar on its panel.
 */
export default function InsightsRedirect() {
  const workspace = useWorkspacePresentation();
  const setActive = useSetAtom(activePanelAtom);
  const setExpanded = useSetRecoilState(store.sidebarExpanded);
  const setFilters = useSetAtom(insightsFiltersAtom);
  const [params] = useSearchParams();

  useEffect(() => {
    /** An old link's filters carry over: one agent opens on that agent, several on every agent
     *  the viewer reads, since the picker chooses one at a time. */
    const agentIds = [...new Set(params.getAll('agentIds').filter(Boolean))];
    /** The old page ignored agents when the whole deployment was asked for. */
    if (params.get('scope') === 'all') {
      setFilters((current) => ({ ...current, scope: 'all' }));
    } else if (agentIds.length === 1) {
      setFilters((current) => ({ ...current, scope: `agent:${agentIds[0]}` }));
    } else if (agentIds.length > 1 || params.get('scope') === 'agents') {
      setFilters((current) => ({ ...current, scope: 'agents' }));
    }
    if (!workspace) {
      setActive('insights');
      setExpanded(true);
    }
  }, [params, setActive, setExpanded, setFilters, workspace]);

  return <Navigate to={workspace ? '/workspace/insights' : '/c/new'} replace />;
}
