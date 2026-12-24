import { Navigate } from 'react-router-dom';
import ShareView from '~/components/Share/ShareView';
import { useProjectsAccess } from '~/hooks';
import '~/components/Chat/Messages/hosts';

/** A chat a member shared with a project, read only. The server decides who may open it. */
export default function ProjectChatRoute() {
  const { loaded, canUse } = useProjectsAccess();
  if (!loaded) {
    return null;
  }
  return canUse ? <ShareView /> : <Navigate to="/c/new" replace={true} />;
}
