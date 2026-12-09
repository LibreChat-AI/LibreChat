import { useEffect } from 'react';
import { useSetAtom } from 'jotai';
import { useSetRecoilState } from 'recoil';
import { Navigate } from 'react-router-dom';
import useWorkspacePresentation from '~/hooks/Nav/useWorkspacePresentation';
import { activePanelAtom } from '~/Providers/ActivePanelContext';
import store from '~/store';

/**
 * The old `/insights` address. Insights is a sidebar section now: in the workspace it is the
 * section's page, and beside the chat it opens the sidebar on its panel.
 */
export default function InsightsRedirect() {
  const workspace = useWorkspacePresentation();
  const setActive = useSetAtom(activePanelAtom);
  const setExpanded = useSetRecoilState(store.sidebarExpanded);

  useEffect(() => {
    if (!workspace) {
      setActive('insights');
      setExpanded(true);
    }
  }, [setActive, setExpanded, workspace]);

  return <Navigate to={workspace ? '/workspace/insights' : '/c/new'} replace />;
}
