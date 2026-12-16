import { lazy, Suspense } from 'react';
import { useRecoilValue } from 'recoil';
import { useSearchParams } from 'react-router-dom';
import { PermissionTypes, Permissions } from 'librechat-data-provider';
import { PromptsHostContext } from '~/components/Prompts/host';
import { NEW_PROMPT } from '~/components/Prompts/utils/links';
import { NEW_SKILL } from '~/components/Skills/utils/links';
import { EDITOR_PARAMS } from './params';
import { useHasAccess } from '~/hooks';
import store from '~/store';

const SkillDialog = lazy(() => import('~/components/Skills/dialogs/SkillDialog'));
const PromptDialog = lazy(() => import('~/components/Prompts/dialogs/PromptDialog'));

/** Opens a skill or a prompt in a dialog over whatever the person is looking at, from the
 *  `?skill=` and `?promptId=` search params, so the chat stays where it is and the editor can be
 *  linked to and survives a reload. `?skill=new` makes a skill and `?promptId=new` a prompt;
 *  `?file=` opens one of a skill's files. A workspace page opens the same items in its own section instead. */
export default function EditorHost() {
  const [params, setParams] = useSearchParams();
  const skillId = params.get('skill');
  const promptId = params.get('promptId');
  const canUseSkills = useHasAccess({
    permissionType: PermissionTypes.SKILLS,
    permission: Permissions.USE,
  });
  const canCreateSkills = useHasAccess({
    permissionType: PermissionTypes.SKILLS,
    permission: Permissions.CREATE,
  });
  const canUsePrompts = useHasAccess({
    permissionType: PermissionTypes.PROMPTS,
    permission: Permissions.USE,
  });
  const canCreatePrompts = useHasAccess({
    permissionType: PermissionTypes.PROMPTS,
    permission: Permissions.CREATE,
  });
  /* An app-wide preference the prompt editor reads; the host passes it in. */
  const alwaysMakeProd = useRecoilValue(store.alwaysMakeProd);

  const close = () =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        for (const key of EDITOR_PARAMS) {
          next.delete(key);
        }
        return next;
      },
      { replace: true },
    );

  if (
    skillId != null &&
    skillId !== '' &&
    canUseSkills &&
    (skillId !== NEW_SKILL || canCreateSkills)
  ) {
    return (
      <Suspense fallback={null}>
        <SkillDialog
          skillId={skillId}
          onClose={close}
          onOpen={(id) =>
            setParams(
              (prev) => {
                const next = new URLSearchParams(prev);
                next.set('skill', id);
                next.delete('file');
                return next;
              },
              { replace: true },
            )
          }
        />
      </Suspense>
    );
  }

  if (
    promptId != null &&
    promptId !== '' &&
    canUsePrompts &&
    (promptId !== NEW_PROMPT || canCreatePrompts)
  ) {
    const isNew = promptId === NEW_PROMPT;
    return (
      <Suspense fallback={null}>
        <PromptsHostContext.Provider value={{ alwaysMakeProd }}>
          <PromptDialog
            promptId={isNew ? undefined : promptId}
            onClose={close}
            onCreated={(id) =>
              setParams(
                (prev) => {
                  const next = new URLSearchParams(prev);
                  next.set('promptId', id);
                  return next;
                },
                { replace: true },
              )
            }
          />
        </PromptsHostContext.Provider>
      </Suspense>
    );
  }

  return null;
}
