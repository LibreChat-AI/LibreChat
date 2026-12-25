import { useLocation, useNavigate } from 'react-router-dom';
import { PermissionTypes, Permissions } from 'librechat-data-provider';
import { useWorkspace } from '~/components/Workspace/presentation';
import CreateButton from '~/components/Workspace/CreateButton';
import { NEW_PROMPT, promptHref } from '../utils/links';
import { useHasAccess, useLocalize } from '~/hooks';

export default function CreatePromptButton() {
  const localize = useLocalize();
  const navigate = useNavigate();
  const { search } = useLocation();
  const workspace = useWorkspace();
  const hasCreateAccess = useHasAccess({
    permissionType: PermissionTypes.PROMPTS,
    permission: Permissions.CREATE,
  });

  if (!hasCreateAccess) {
    return null;
  }

  return (
    <CreateButton
      label={localize('com_ui_prompt_new')}
      onClick={() => navigate(promptHref(workspace, NEW_PROMPT, search), { replace: !workspace })}
    />
  );
}
