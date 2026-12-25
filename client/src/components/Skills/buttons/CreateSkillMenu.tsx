import { useMemo, useState, useRef } from 'react';
import * as Ariakit from '@ariakit/react';
import { useLocation, useNavigate } from 'react-router-dom';
import { Plus, PenLine, Upload, Github } from 'lucide-react';
import { isGitHubSkillImportEnabled } from 'librechat-data-provider';
import { Button, DropdownPopup, TooltipAnchor } from '@librechat/client';
import type { MenuItemProps } from '@librechat/client';
import { NEW_SKILL, skillHref } from '~/components/Skills/utils/links';
import { useWorkspace } from '~/components/Workspace/presentation';
import GitHubSkillDialog from '../dialogs/GitHubSkillDialog';
import { useGetStartupConfig } from '~/data-provider';
import { UploadSkillDialog } from '../dialogs';
import { useLocalize } from '~/hooks';

export default function CreateSkillMenu() {
  const localize = useLocalize();
  const navigate = useNavigate();
  const { search } = useLocation();
  const workspace = useWorkspace();
  const [isOpen, setIsOpen] = useState(false);
  const [uploadOpen, setUploadOpen] = useState(false);

  const { data } = useGetStartupConfig();
  /* On unless configured off, so wait for the config before offering it. */
  const enabled = data != null && isGitHubSkillImportEnabled(data.interface?.skills);
  const githubRef = useRef<HTMLButtonElement>(null);
  const [githubOpen, setGithubOpen] = useState(false);

  const createLabel = localize('com_ui_create_skill');

  const items: MenuItemProps[] = useMemo(() => {
    const actions: MenuItemProps[] = [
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
    ];
    if (enabled) {
      actions.push({
        label: localize('com_ui_skill_github'),
        onClick: () => setGithubOpen(true),
        icon: <Github className="icon-md" aria-hidden="true" />,
        hideOnClick: false,
        ref: githubRef,
        render: (props) => <button {...props} />,
      });
    }
    return actions;
  }, [enabled, localize, navigate, search, workspace]);

  return (
    <>
      <DropdownPopup
        portal={true}
        focusLoop={true}
        gutter={2}
        placement="bottom-end"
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
                render={
                  <Button type="button" variant="ghost" size="icon" className="size-8 shrink-0" />
                }
              >
                <Plus className="size-4" aria-hidden="true" />
              </Ariakit.MenuButton>
            }
          />
        }
        items={items}
      />
      {enabled && githubOpen && (
        <GitHubSkillDialog triggerRef={githubRef} onOpenChange={setGithubOpen} />
      )}
      <UploadSkillDialog isOpen={uploadOpen} setIsOpen={setUploadOpen} />
    </>
  );
}
