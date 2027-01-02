import { useMemo, useState, useRef } from 'react';
import * as Ariakit from '@ariakit/react';
import { DropdownPopup } from '@librechat/client';
import { PenLine, Upload, Github } from 'lucide-react';
import { useLocation, useNavigate } from 'react-router-dom';
import { isGitHubSkillImportEnabled } from 'librechat-data-provider';
import type { MenuItemProps } from '@librechat/client';
import { NEW_SKILL, skillHref } from '~/components/Skills/utils/links';
import { useWorkspace } from '~/components/Workspace/presentation';
import CreateButton from '~/components/Workspace/CreateButton';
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
  const createRef = useRef<HTMLButtonElement>(null);
  const githubRef = useRef<HTMLButtonElement>(null);
  const [githubOpen, setGithubOpen] = useState(false);

  const items: MenuItemProps[] = useMemo(() => {
    const actions: MenuItemProps[] = [
      {
        label: localize('com_ui_skill_new'),
        onClick: () =>
          navigate(skillHref(workspace, NEW_SKILL, null, search), { replace: !workspace }),
        icon: <PenLine className="size-4" aria-hidden="true" />,
      },
      {
        label: localize('com_ui_skill_upload'),
        onClick: () => setUploadOpen(true),
        icon: <Upload className="size-4" aria-hidden="true" />,
      },
    ];
    if (enabled) {
      actions.push({
        label: localize('com_ui_skill_github'),
        onClick: () => setGithubOpen(true),
        icon: <Github className="size-4" aria-hidden="true" />,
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
        className={githubOpen ? 'invisible' : undefined}
        isOpen={isOpen}
        setIsOpen={setIsOpen}
        unmountOnHide={true}
        trigger={
          <Ariakit.MenuButton
            ref={createRef}
            render={<CreateButton label={localize('com_ui_skill_new')} />}
          />
        }
        items={items}
      />
      {enabled && githubOpen && (
        <GitHubSkillDialog
          triggerRef={githubRef}
          onOpenChange={(open) => {
            setGithubOpen(open);
            if (!open) {
              setIsOpen(false);
              requestAnimationFrame(() => createRef.current?.focus());
            }
          }}
        />
      )}
      <UploadSkillDialog triggerRef={createRef} isOpen={uploadOpen} setIsOpen={setUploadOpen} />
    </>
  );
}
