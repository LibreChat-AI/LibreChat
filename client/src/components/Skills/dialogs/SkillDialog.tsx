import { useRef, useState } from 'react';
import { FormProvider } from 'react-hook-form';
import { Alert, Button, Skeleton, Spinner, TrashIcon } from '@librechat/client';
import { ResourceType, isUserEditableSkillSource } from 'librechat-data-provider';
import type { TSkill } from 'librechat-data-provider';
import EditorDialog, { EditorOpener, useEditorFocus } from '~/components/Workspace/Editor/Dialog';
import useSkillForm, { SKILL_FORM_ID } from '~/components/Skills/page/form';
import { useLocalize, useClockFormat, useSkillPermissions } from '~/hooks';
import SkillState from '~/components/Skills/display/SkillState';
import { GenericGrantAccessDialog } from '~/components/Sharing';
import Suggestions from '~/components/Skills/page/Suggestions';
import { NEW_SKILL } from '~/components/Skills/utils/links';
import Settings from '~/components/Skills/page/Settings';
import Learned from '~/components/Skills/page/Learned';
import Details from '~/components/Skills/page/Details';
import History from '~/components/Skills/page/History';
import Fields from '~/components/Skills/page/Fields';
import { useGetSkillQuery } from '~/data-provider';
import Body from '~/components/Skills/page/Body';
import File from '~/components/Skills/page/File';
import { ErrorCard } from '~/components/ui';
import DeleteSkill from './DeleteSkill';

const SIZE = 'w-11/12 md:max-w-3xl';

interface SkillDialogProps {
  /** A stored skill's id, or `new` for one that is not stored yet. */
  skillId: string;
  onClose: () => void;
  /** Called with the id of a skill that has just been created, to show it in place of the
   *  empty form. */
  onOpen: (id: string) => void;
}

/** A skill in a dialog, where the sidebar leaves no room for a page: the same fields and
 *  settings the page has, stacked in one column. */
export default function SkillDialog(props: SkillDialogProps) {
  return (
    <EditorOpener>
      <SkillDialogLoader {...props} />
    </EditorOpener>
  );
}

function SkillDialogLoader({ skillId, onClose, onOpen }: SkillDialogProps) {
  const localize = useLocalize();
  const isNew = skillId === NEW_SKILL;
  const query = useGetSkillQuery(isNew ? null : skillId);
  const permissions = useSkillPermissions(query.data);

  if (!isNew && (query.isLoading || permissions.isLoading)) {
    return (
      <EditorDialog
        title={localize('com_ui_skill')}
        className={SIZE}
        dirty={false}
        focusId="skill-name"
        onClose={onClose}
        main={
          <div className="flex flex-col gap-4" aria-hidden="true">
            <Skeleton className="h-10 w-full rounded-lg" />
            <Skeleton className="h-20 w-full rounded-lg" />
            <Skeleton className="h-60 w-full rounded-lg" />
          </div>
        }
      />
    );
  }
  /* A refresh that fails over a skill already on screen keeps the editor and its edits. */
  if (!isNew && !query.data) {
    return (
      <EditorDialog
        title={localize('com_ui_skill_not_found')}
        className={SIZE}
        dirty={false}
        focusId="skill-name"
        readOnly={true}
        onClose={onClose}
        main={
          <SkillState
            variant="error"
            title={localize('com_ui_skill_not_found')}
            description={localize('com_ui_skill_not_found_description')}
          />
        }
      />
    );
  }
  return (
    <SkillDialogForm
      key={isNew ? NEW_SKILL : skillId}
      skill={query.data}
      permissions={permissions}
      onClose={onClose}
      onOpen={onOpen}
      onRefetch={() => void query.refetch()}
    />
  );
}

function SkillDialogForm({
  skill,
  permissions,
  onClose,
  onOpen,
  onRefetch,
}: {
  skill?: TSkill;
  permissions: ReturnType<typeof useSkillPermissions>;
  onClose: () => void;
  onOpen: (id: string) => void;
  onRefetch: () => void;
}) {
  const localize = useLocalize();
  const hour12 = useClockFormat();
  const [deleting, setDeleting] = useState(false);
  const deleteRef = useRef<HTMLButtonElement>(null);
  const f = useSkillForm({ skill, permissions, onOpen, onRefetch });
  const { isNew, readOnly, openFile, saving, failed, warnings } = f;
  useEditorFocus('skill-name', !readOnly);

  const title = localize(isNew ? 'com_ui_skill_new' : 'com_ui_skill_edit_title');
  const footerActions = skill != null && (permissions.canDelete || f.canShare);

  return (
    <EditorDialog
      title={title}
      className={SIZE}
      dirty={f.isDirty && !readOnly}
      focusId="skill-name"
      leaveDescription={localize('com_ui_skill_leave_desc')}
      readOnly={readOnly}
      onClose={onClose}
      onSaveAndClose={f.saveThen}
      main={
        <FormProvider {...f.methods}>
          <form
            ref={f.formRef}
            id={SKILL_FORM_ID}
            noValidate={true}
            onSubmit={f.submit}
            aria-label={title}
            className="flex flex-col gap-6"
          >
            {failed && (
              <ErrorCard
                message={localize('com_agents_editor_save_failed')}
                action={{ label: localize('com_ui_retry'), type: 'submit', form: SKILL_FORM_ID }}
                onDismiss={f.dismissFailed}
              />
            )}
            {warnings != null && warnings.length > 0 && (
              <Alert variant="warning">
                <div role="alert" className="flex flex-col gap-1">
                  <p className="font-semibold">{localize('com_ui_skill_warnings')}</p>
                  <ul className="ms-4 list-disc">
                    {warnings.map((warning) => (
                      <li key={`${warning.field}:${warning.code}`}>{warning.message}</li>
                    ))}
                  </ul>
                </div>
              </Alert>
            )}
            <div className="flex flex-col gap-4">
              <Fields readOnly={f.locked} />
              {/* A file opens in the instructions' place; its back control returns. */}
              {openFile != null && skill != null ? (
                <File
                  key={openFile}
                  skillId={skill._id}
                  path={openFile}
                  canEdit={permissions.canEdit && isUserEditableSkillSource(skill.source)}
                  onBack={() => f.setFile(null)}
                />
              ) : (
                <Body skillId={skill?._id ?? ''} readOnly={f.locked} minRows={10} />
              )}
            </div>
            <Settings skill={skill} readOnly={f.locked} portal={false} divided={false} />
            {skill != null && <Details skill={skill} collapsible={true} />}
            {skill != null && permissions.isOwner && !readOnly && (
              <>
                <Suggestions skill={skill} hour12={hour12} />
                <History skill={skill} hour12={hour12} />
              </>
            )}
          </form>
        </FormProvider>
      }
      leftButtons={
        footerActions ? (
          <div className="flex items-center gap-2">
            {permissions.canDelete && (
              <Button
                ref={deleteRef}
                type="button"
                variant="destructive-soft"
                size="icon"
                aria-label={localize('com_ui_delete')}
                onClick={() => setDeleting(true)}
                disabled={saving}
              >
                <TrashIcon aria-hidden="true" />
              </Button>
            )}
            {/* Inside the editor, so the confirm stacks above it and dims it. */}
            {skill != null && permissions.canDelete && (
              <DeleteSkill
                open={deleting}
                onOpenChange={setDeleting}
                triggerRef={deleteRef}
                skillId={skill._id}
                skillName={skill.name}
                onDelete={onClose}
              />
            )}
            {f.canShare && (
              <GenericGrantAccessDialog
                resourceDbId={skill._id}
                resourceName={skill.name}
                resourceType={ResourceType.SKILL}
                notice={<Learned skill={skill} />}
                buttonClassName="h-theme-button"
              />
            )}
          </div>
        ) : null
      }
      buttons={
        <Button
          type="submit"
          form={SKILL_FORM_ID}
          variant="submit"
          disabled={saving || f.saveDisabled || !f.valid}
          aria-busy={saving}
          aria-label={f.saveLabel}
          aria-keyshortcuts="Control+S Meta+S"
        >
          {saving ? (
            <Spinner className="size-4" aria-label={localize('com_ui_saving')} />
          ) : (
            f.saveLabel
          )}
        </Button>
      }
    />
  );
}
