import { useMemo, useRef, useState } from 'react';
import { HistoryIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  EmptyState,
  OGDialog,
  OGDialogTemplate,
  Skeleton,
  useToastContext,
} from '@librechat/client';
import type { TSkill, TSkillRevisionSummary } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import {
  useSkillRevisionsQuery,
  useDeleteSkillRevisionMutation,
  useRestoreSkillRevisionMutation,
} from '~/data-provider';
import { Disclosure } from '~/components/Workspace/Page/Section';
import { ErrorCard } from '~/components/ui';
import { restoreError } from './errors';
import { useLocalize } from '~/hooks';
import Revision from './Revision';

/** The edits an agent made to this skill and the restores since, newest first, each of which can
 *  be read against the skill now, restored or deleted. Folded until asked for, and offered to the
 *  skill's author alone, because revisions keep earlier copies of content only they may read. */
export default function History({ skill, hour12 }: { skill: TSkill; hour12: boolean }) {
  const localize = useLocalize();
  /* Shown whatever the admin's learning setting is now, so a recorded edit can always be read,
     restored or deleted. */
  return (
    <Disclosure title={localize('com_ui_skill_history')}>
      <Revisions skill={skill} hour12={hour12} />
    </Disclosure>
  );
}

function Revisions({ skill, hour12 }: { skill: TSkill; hour12: boolean }) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const { showToast } = useToastContext();
  const query = useSkillRevisionsQuery(skill._id);
  const restore = useRestoreSkillRevisionMutation();
  const remove = useDeleteSkillRevisionMutation();
  const [deleting, setDeleting] = useState<TSkillRevisionSummary | null>(null);
  const trigger = useRef<HTMLElement | null>(null);
  const current = useMemo(
    () => ({
      name: skill.name,
      description: skill.description ?? '',
      body: skill.body,
      frontmatter: skill.frontmatter,
      alwaysApply: skill.alwaysApply,
    }),
    [skill.name, skill.description, skill.body, skill.frontmatter, skill.alwaysApply],
  );
  const clock = useMemo(
    () =>
      new Intl.DateTimeFormat(i18n.language, { dateStyle: 'medium', timeStyle: 'short', hour12 }),
    [i18n.language, hour12],
  );

  const revisions = query.data?.revisions ?? [];
  const newest = revisions[0];
  /* The newest edit can be undone while the skill is still the one it produced, since restoring
     at that version cannot discard anything written after it. */
  const undoId =
    newest?.actor === 'agent' && newest.toVersion === skill.version ? newest._id : null;
  const busy = restore.isLoading || remove.isLoading;

  const when = (iso: string) => {
    const date = new Date(iso);
    return Number.isFinite(date.getTime()) ? clock.format(date) : iso;
  };

  const run = (revision: TSkillRevisionSummary, undo: boolean) =>
    restore.mutate(
      {
        skillId: skill._id,
        revisionId: revision._id,
        expectedVersion: undo ? revision.toVersion : skill.version,
      },
      {
        onSuccess: () =>
          showToast({
            status: 'success',
            message: localize(
              undo ? 'com_ui_skill_revision_undone' : 'com_ui_skill_revision_restored',
            ),
          }),
        onError: (error) => showToast({ status: 'error', message: restoreError(error, localize) }),
      },
    );

  const confirm = () => {
    if (deleting != null) {
      remove.mutate(
        { skillId: skill._id, revisionId: deleting._id },
        {
          onSuccess: () =>
            showToast({ status: 'success', message: localize('com_ui_skill_revision_deleted') }),
          onError: () =>
            showToast({ status: 'error', message: localize('com_ui_skill_revision_delete_error') }),
        },
      );
    }
    setDeleting(null);
  };

  let content: ReactNode;
  if (query.isLoading) {
    content = (
      <div role="status" className="flex flex-col gap-2 py-1">
        <span className="sr-only">{localize('com_ui_loading')}</span>
        <Skeleton className="h-10 w-full rounded-lg" />
        <Skeleton className="h-10 w-full rounded-lg" />
      </div>
    );
  } else if (query.isError && revisions.length === 0) {
    content = (
      <ErrorCard
        message={localize('com_ui_skill_history_error')}
        action={{ label: localize('com_ui_retry'), onClick: () => void query.refetch() }}
      />
    );
  } else if (revisions.length === 0) {
    content = <EmptyState icon={HistoryIcon} title={localize('com_ui_skill_history_empty')} />;
  } else {
    content = (
      <ul className="-mx-2 flex flex-col gap-1 [contain:inline-size]">
        {revisions.map((revision) => (
          <Revision
            key={revision._id}
            skillId={skill._id}
            current={current}
            when={when(revision.createdAt)}
            revision={revision}
            undoable={revision._id === undoId}
            busy={busy}
            onRestore={run}
            onDelete={(target, element) => {
              trigger.current = element;
              setDeleting(target);
            }}
          />
        ))}
      </ul>
    );
  }

  return (
    <>
      {content}
      <OGDialog
        open={deleting != null}
        onOpenChange={(open) => !open && setDeleting(null)}
        triggerRef={trigger}
      >
        <OGDialogTemplate
          showCloseButton={false}
          title={localize('com_ui_delete')}
          className="max-w-[28.125rem]"
          main={
            <p className="text-text-primary text-start text-sm">
              {localize('com_ui_skill_revision_delete_confirm')}
            </p>
          }
          selection={{
            selectHandler: confirm,
            selectClasses:
              'bg-surface-destructive hover:bg-surface-destructive-hover transition-colors duration-200 text-text-on-status',
            selectText: localize('com_ui_delete'),
          }}
        />
      </OGDialog>
    </>
  );
}
