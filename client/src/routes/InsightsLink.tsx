import { useEffect } from 'react';
import { useSetAtom } from 'jotai';
import { useSetRecoilState } from 'recoil';
import { Navigate, useSearchParams } from 'react-router-dom';
import useWorkspacePresentation from '~/hooks/Nav/useWorkspacePresentation';
import { useApplyInsightsLink } from '~/components/Insights/state';
import { activePanelAtom } from '~/Providers/ActivePanelContext';
import store from '~/store';

/**
 * An Insights address opened beside the chat, or the old `/insights` one: its filters carry
 * over, and the shell opens Insights where the presentation shows it, the workspace page or the
 * sidebar panel over a new chat. The shell owns the sidebar, so this lives with the routes.
 */
export default function InsightsLink() {
  const workspace = useWorkspacePresentation();
  const setActive = useSetAtom(activePanelAtom);
  const setExpanded = useSetRecoilState(store.sidebarExpanded);
  const applyLink = useApplyInsightsLink();
  const [params] = useSearchParams();

  useEffect(() => {
    applyLink(params);
    if (!workspace) {
      setActive('insights');
      setExpanded(true);
    }
  }, [applyLink, params, setActive, setExpanded, workspace]);

  return <Navigate to={workspace ? '/workspace/insights' : '/c/new'} replace />;
}
