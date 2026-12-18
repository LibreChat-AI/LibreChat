import { Navigate } from 'react-router-dom';
import WorkspaceShell from '~/components/Workspace/Shell';
import { useGetStartupConfig } from '~/data-provider';
import { PublicLinksContext } from '../public/offer';
import useLocalize from '~/hooks/useLocalize';
import useLibraryAccess from './access';
import Library from './Library';

/** `/workspace/artifacts`. Without access there is no page and no request, only a new chat. */
export default function Gate() {
  const localize = useLocalize();
  const { loaded, canUse } = useLibraryAccess();
  const { data: startup } = useGetStartupConfig();
  if (!loaded) {
    return null;
  }
  if (!canUse) {
    return <Navigate to="/c/new" replace />;
  }
  return (
    <WorkspaceShell section="artifacts" title={localize('com_ui_exhibits')}>
      <PublicLinksContext.Provider value={startup?.exhibitsPublicLinks === true}>
        <Library />
      </PublicLinksContext.Provider>
    </WorkspaceShell>
  );
}
