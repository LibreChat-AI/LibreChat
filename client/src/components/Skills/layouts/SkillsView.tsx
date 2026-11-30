import { useAtomValue } from 'jotai';
import { Spinner } from '@librechat/client';
import { PermissionTypes, Permissions } from 'librechat-data-provider';
import { Navigate, useParams, useLocation, useSearchParams } from 'react-router-dom';
import { sidebarPresentationAtom, resolveSidebarPresentation } from '~/store/sidebarPresentation';
import { NEW_SKILL, skillHref, skillsListHref } from '~/components/Skills/utils/links';
import { useHasAccess, useAuthContext, useLocalize } from '~/hooks';
import { useGetStartupConfig } from '~/data-provider';

/**
 * The skill routes: `/skills/:skillId`, `/skills/new` and the old `/skills/:skillId/edit`.
 * They are deep links. Beside the sidebar they open the skill in the editor dialog over a new
 * chat, and on a workspace page inside the Skills section instead.
 */
export default function SkillsView() {
  const { skillId } = useParams();
  const location = useLocation();
  const [params] = useSearchParams();
  const localize = useLocalize();
  const { user, roles } = useAuthContext();
  const preference = useAtomValue(sidebarPresentationAtom);
  const { data: config } = useGetStartupConfig();

  const hasAccess = useHasAccess({
    permissionType: PermissionTypes.SKILLS,
    permission: Permissions.USE,
  });
  const hasCreateAccess = useHasAccess({
    permissionType: PermissionTypes.SKILLS,
    permission: Permissions.CREATE,
  });

  const isCreate = location.pathname.endsWith('/new');

  const rolesLoaded = user?.role != null && roles?.[user.role] != null;
  if (!rolesLoaded) {
    return (
      <div className="bg-surface-primary-alt flex h-full w-full items-center justify-center">
        <Spinner tone="secondary" aria-label={localize('com_ui_loading')} />
      </div>
    );
  }

  if (!hasAccess) {
    return <Navigate to="/c/new" replace />;
  }

  if (isCreate && !hasCreateAccess) {
    return <Navigate to="/skills" replace />;
  }

  if (
    resolveSidebarPresentation(preference, config?.interface?.sidebarPresentation) === 'workspace'
  ) {
    const target =
      isCreate || skillId
        ? skillHref(true, isCreate ? NEW_SKILL : skillId!, params.get('file'))
        : skillsListHref(true);
    return <Navigate to={target} replace />;
  }

  /* Beside the sidebar the skill opens in the editor dialog over the chat, so the old routes
     are links that land there. */
  if (!isCreate && !skillId) {
    return <Navigate to="/c/new" replace />;
  }
  return (
    <Navigate
      to={`/c/new${skillHref(false, isCreate ? NEW_SKILL : (skillId as string), params.get('file'))}`}
      replace
    />
  );
}
