import { useAtomValue } from 'jotai';
import { useParams, Navigate } from 'react-router-dom';
import { PermissionTypes, Permissions } from 'librechat-data-provider';
import { sidebarPresentationAtom, resolveSidebarPresentation } from '~/store/sidebarPresentation';
import { useGetStartupConfig } from '~/data-provider';
import { promptHref } from '../utils/links';
import { useHasAccess } from '~/hooks';

/**
 * The prompt deep link `/prompts/:promptId`. Beside the sidebar it opens the prompt in the
 * editor dialog over a new chat, and on a workspace page inside the Prompts section instead.
 */
export default function InlinePromptsView() {
  const { promptId } = useParams();
  const preference = useAtomValue(sidebarPresentationAtom);
  const { data: config } = useGetStartupConfig();

  const hasAccess = useHasAccess({
    permissionType: PermissionTypes.PROMPTS,
    permission: Permissions.USE,
  });

  if (!hasAccess || !promptId) {
    return <Navigate to="/c/new" replace />;
  }

  if (
    resolveSidebarPresentation(preference, config?.interface?.sidebarPresentation) === 'workspace'
  ) {
    return <Navigate to={promptHref(true, promptId)} replace />;
  }

  return <Navigate to={`/c/new${promptHref(false, promptId)}`} replace />;
}
