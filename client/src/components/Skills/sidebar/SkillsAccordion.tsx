import { useSearchParams } from 'react-router-dom';
import { SystemRoles, PermissionTypes, Permissions } from 'librechat-data-provider';
import { useWorkspace } from '~/components/Workspace/presentation';
import { NEW_SKILL } from '~/components/Skills/utils/links';
import { AdminSettings } from '~/components/Skills/buttons';
import { useAuthContext, useHasAccess } from '~/hooks';
import SkillPage from '~/components/Skills/page/Page';
import SkillsSidePanel from './SkillsSidePanel';
import { PanelFooter } from '~/components/ui';

export default function SkillsAccordion() {
  const { user } = useAuthContext();
  const workspace = useWorkspace();
  const [params, setParams] = useSearchParams();
  const canCreate = useHasAccess({
    permissionType: PermissionTypes.SKILLS,
    permission: Permissions.CREATE,
  });
  const selected = params.get('skill');
  /* On a page a skill opens in the section itself, so the list steps aside for it. Making a
     new one needs the create permission, as it does on the route. */
  if (workspace && selected != null && (selected !== NEW_SKILL || canCreate)) {
    return (
      <SkillPage
        key={selected}
        skillId={selected}
        onLeave={() => setParams({})}
        onOpen={(id) => setParams({ skill: id }, { replace: true })}
      />
    );
  }
  return (
    <div className="flex h-full w-full flex-col overflow-hidden">
      <SkillsSidePanel className="min-h-0 flex-1 border-e-0" />
      {user?.role === SystemRoles.ADMIN && !workspace && (
        <PanelFooter>
          <AdminSettings />
        </PanelFooter>
      )}
    </div>
  );
}
