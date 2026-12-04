import { useMemo, useState } from 'react';
import * as Ariakit from '@ariakit/react';
import { Plus, PenLine, Upload } from 'lucide-react';
import { useLocation, useNavigate } from 'react-router-dom';
import { DropdownPopup, TooltipAnchor } from '@librechat/client';
import type { MenuItemProps } from '@librechat/client';
import { NEW_SKILL, skillHref } from '~/components/Skills/utils/links';
import { useWorkspace } from '~/components/Workspace/presentation';
import { UploadSkillDialog } from '../dialogs';
import { useLocalize } from '~/hooks';

export default function CreateSkillMenu() {
  const localize = useLocalize();
  const navigate = useNavigate();
  const { search } = useLocation();
  const workspace = useWorkspace();
  const [isOpen, setIsOpen] = useState(false);
  const [uploadOpen, setUploadOpen] = useState(false);

  const createLabel = localize('com_ui_create_skill');

  const items: MenuItemProps[] = useMemo(
    () => [
      {
        label: localize('com_ui_skill_new'),
        onClick: () =>
          navigate(skillHref(workspace, NEW_SKILL, null, search), { replace: !workspace }),
        icon: <PenLine className="icon-md" aria-hidden="true" />,
      },
      {
        label: localize('com_ui_skill_upload'),
        onClick: () => setUploadOpen(true),
        icon: <Upload className="icon-md" aria-hidden="true" />,
      },
    ],
    [localize, navigate, search, workspace],
  );

  return (
    <>
      <DropdownPopup
        gutter={2}
        menuId="create-skill-menu"
        isOpen={isOpen}
        setIsOpen={setIsOpen}
        unmountOnHide={true}
        trigger={
          <TooltipAnchor
            description={createLabel}
            side="bottom"
            render={
              <Ariakit.MenuButton
                aria-label={createLabel}
                className="text-text-primary hover:bg-surface-hover focus-visible:ring-text-primary inline-flex size-8 shrink-0 items-center justify-center rounded-lg transition-colors focus:outline-hidden focus-visible:ring-2"
              >
                <Plus className="size-4" aria-hidden="true" />
              </Ariakit.MenuButton>
            }
          />
        }
        items={items}
      />
      <UploadSkillDialog isOpen={uploadOpen} setIsOpen={setUploadOpen} />
    </>
  );
}
