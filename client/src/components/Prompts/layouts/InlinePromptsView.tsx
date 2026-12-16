import { Button, Spinner } from '@librechat/client';
import { useParams, useLocation, Navigate } from 'react-router-dom';
import { PermissionTypes, Permissions } from 'librechat-data-provider';
import { useHasAccess, useAuthContext, useLocalize } from '~/hooks';
import { NEW_PROMPT, promptHref } from '../utils/links';
import { useGetRole } from '~/data-provider';
import { isNotFoundError } from '~/utils';

/**
 * The prompt deep link `/prompts/:promptId`. Beside the sidebar it opens the prompt in the
 * editor dialog over a new chat, and on a workspace page inside the Prompts section instead. The
 * host says which.
 */
export default function InlinePromptsView({ workspace }: { workspace: boolean }) {
  const params = useParams();
  const { pathname } = useLocation();
  /* `/prompts/new` has no id of its own: it is the route that makes a prompt. */
  const isCreate = pathname.endsWith('/prompts/new');
  const promptId = isCreate ? NEW_PROMPT : params.promptId;
  const localize = useLocalize();
  const { user, roles } = useAuthContext();

  const hasAccess = useHasAccess({
    permissionType: PermissionTypes.PROMPTS,
    permission: Permissions.USE,
  });
  const hasCreateAccess = useHasAccess({
    permissionType: PermissionTypes.PROMPTS,
    permission: Permissions.CREATE,
  });

  // Shares the auth context's role query, which keeps no error of its own.
  const roleQuery = useGetRole(user?.role ?? '_', { enabled: user?.role != null });

  // On a fresh page load the roles arrive after the first render; redirect only once they are known.
  const rolesLoaded = user?.role != null && roles?.[user.role] != null;
  // A role that no longer exists grants nothing, so it redirects as a missing permission does.
  if (!rolesLoaded && roleQuery.isError && isNotFoundError(roleQuery.error)) {
    return <Navigate to="/c/new" replace />;
  }
  if (!rolesLoaded && roleQuery.isError) {
    return (
      <div className="bg-surface-primary-alt text-text-secondary flex h-full w-full flex-col items-center justify-center gap-2 text-sm">
        <span role="alert">{localize('com_ui_prompt_permissions_load_error')}</span>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={roleQuery.isFetching}
          onClick={() => void roleQuery.refetch()}
        >
          {localize('com_ui_retry')}
        </Button>
      </div>
    );
  }
  if (!rolesLoaded) {
    return (
      <div className="bg-surface-primary-alt flex h-full w-full items-center justify-center">
        <Spinner tone="secondary" aria-label={localize('com_ui_loading')} />
      </div>
    );
  }

  if (!hasAccess || !promptId) {
    return <Navigate to="/c/new" replace />;
  }

  if (promptId === NEW_PROMPT && !hasCreateAccess) {
    return <Navigate to={workspace ? '/workspace/prompts' : '/c/new'} replace />;
  }

  if (workspace) {
    return <Navigate to={promptHref(true, promptId)} replace />;
  }

  return <Navigate to={`/c/new${promptHref(false, promptId)}`} replace />;
}
