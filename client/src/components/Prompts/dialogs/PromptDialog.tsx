import { useRef, useState } from 'react';
import { FormProvider } from 'react-hook-form';
import { Permissions, PermissionTypes } from 'librechat-data-provider';
import {
  TooltipAnchor,
  Alert,
  Button,
  Radio,
  Skeleton,
  Spinner,
  TrashIcon,
} from '@librechat/client';
import type { TPromptGroup } from 'librechat-data-provider';
import {
  LoadError,
  NotFound,
  useUnopened,
  useRestFocus,
  RETRY_ID,
  CLOSE_ID,
} from '~/components/Workspace/Page/Unopened';
import EditorDialog, { EditorOpener, useEditorFocus } from '~/components/Workspace/Editor/Dialog';
import usePromptGroupPermissions from '~/hooks/Prompts/usePromptGroupPermissions';
import PromptResolvedBody from '~/components/Prompts/display/PromptResolvedBody';
import LangfusePromptMeta from '~/components/Prompts/display/LangfusePromptMeta';
import useCreatePromptForm from '~/components/Prompts/forms/useCreatePromptForm';
import usePromptForm, { PROMPT_FORM_ID } from '~/components/Prompts/page/form';
import Variables from '~/components/Prompts/page/Variables';
import { usePromptsHost } from '~/components/Prompts/host';
import Settings from '~/components/Prompts/page/Settings';
import History from '~/components/Prompts/page/History';
import Replace from '~/components/Prompts/page/Replace';
import Fields from '~/components/Prompts/page/Fields';
import { useGetPromptGroup } from '~/data-provider';
import { useHasAccess, useLocalize } from '~/hooks';
import Body from '~/components/Prompts/page/Body';
import { ErrorCard } from '~/components/ui';
import DeleteGroup from './DeleteGroup';
import SharePrompt from './SharePrompt';

const SIZE = 'w-11/12 md:max-w-2xl';
const FOCUS_ID = 'prompt-name';

interface PromptDialogProps {
  /** A stored prompt group's id; without one the dialog makes a prompt. */
  promptId?: string;
  onClose: () => void;
  /** Called with the id of a prompt that has just been created. */
  onCreated?: (groupId: string) => void;
}

/** A prompt in a dialog, where the sidebar leaves no room for a page: the same fields,
 *  settings and history the page has, stacked in one column. */
export default function PromptDialog({ promptId, onClose, onCreated }: PromptDialogProps) {
  return (
    <EditorOpener>
      {promptId == null ? (
        <PromptCreate onClose={onClose} onCreated={onCreated} />
      ) : (
        <PromptEdit promptId={promptId} onClose={onClose} />
      )}
    </EditorOpener>
  );
}

function PromptCreate({
  onClose,
  onCreated,
}: {
  onClose: () => void;
  onCreated?: (groupId: string) => void;
}) {
  const localize = useLocalize();
  const f = useCreatePromptForm({ onSuccess: onCreated });
  const formId = 'prompt-create-form';
  const title = localize('com_ui_prompt_new');
  useEditorFocus(FOCUS_ID, true);

  if (!f.hasAccess) {
    return null;
  }
  return (
    <EditorDialog
      title={title}
      className={SIZE}
      dirty={f.methods.formState.isDirty && !f.isCreating}
      focusId={FOCUS_ID}
      leaveDescription={localize('com_ui_prompt_leave_desc')}
      onClose={onClose}
      onSaveAndClose={f.saveThen}
      main={
        <FormProvider {...f.methods}>
          <form
            ref={f.formRef}
            id={formId}
            noValidate={true}
            onSubmit={f.submit}
            aria-label={title}
            className="flex flex-col gap-6"
          >
            {/* Off while the prompt is created: the dialog moves on once it lands, so an edit
               typed meanwhile would be lost. */}
            <fieldset disabled={f.isCreating} className="contents">
              <div className="flex flex-col gap-4">
                <Fields readOnly={false} />
                <Body readOnly={false} portal={false} minRows={10} />
              </div>
              <Settings readOnly={false} portal={false} heading={false} />
              <Variables />
            </fieldset>
          </form>
        </FormProvider>
      }
      buttons={
        <Button
          type="submit"
          form={formId}
          variant="submit"
          disabled={f.isCreating || !f.canCreate}
          aria-busy={f.isCreating}
          aria-label={localize('com_ui_create')}
        >
          {f.isCreating ? (
            <Spinner className="size-4" aria-label={localize('com_ui_creating')} />
          ) : (
            localize('com_ui_create')
          )}
        </Button>
      }
    />
  );
}

function PromptEdit({ promptId, onClose }: { promptId: string; onClose: () => void }) {
  const localize = useLocalize();
  const hasAccess = useHasAccess({
    permissionType: PermissionTypes.PROMPTS,
    permission: Permissions.USE,
  });
  const query = useGetPromptGroup(promptId, { enabled: hasAccess && promptId !== '' });
  const permissions = usePromptGroupPermissions(query.data);
  const group = query.data;
  const unopened = useUnopened(query, promptId);
  const loading = !unopened.settled && (query.isLoading || permissions.isLoading);
  const missing = !loading && (group == null || group._id == null);
  const target = unopened.failed ? RETRY_ID : CLOSE_ID;
  useRestFocus(missing ? target : undefined, !unopened.retry.busy);

  if (loading) {
    return (
      <EditorDialog
        title={localize('com_ui_prompt')}
        className={SIZE}
        dirty={false}
        focusId={FOCUS_ID}
        onClose={onClose}
        main={
          <div className="flex flex-col gap-4" aria-hidden="true">
            <Skeleton className="h-10 w-full rounded-lg" />
            <Skeleton className="h-10 w-full rounded-lg" />
            <Skeleton className="h-60 w-full rounded-lg" />
          </div>
        }
      />
    );
  }
  /* A refresh that fails over a prompt already on screen keeps the editor and its edits. */
  if (group == null || group._id == null) {
    return (
      <EditorDialog
        title={localize(unopened.failed ? 'com_ui_prompt' : 'com_ui_prompt_not_found')}
        className={SIZE}
        dirty={false}
        focusId={target}
        readOnly={true}
        onClose={onClose}
        main={
          unopened.failed ? (
            <LoadError message={localize('com_ui_prompt_load_error')} retry={unopened.retry} />
          ) : (
            <NotFound />
          )
        }
      />
    );
  }
  return (
    <PromptEditForm key={promptId} group={group} permissions={permissions} onClose={onClose} />
  );
}

function PromptEditForm({
  group,
  permissions,
  onClose,
}: {
  group: TPromptGroup;
  permissions: ReturnType<typeof usePromptGroupPermissions>;
  onClose: () => void;
}) {
  const localize = useLocalize();
  const [deleting, setDeleting] = useState(false);
  /* The history is its own view: the form stays one column of what the prompt is, and the
     versions get the whole body when asked for. */
  const [view, setView] = useState<'prompt' | 'versions'>('prompt');
  const viewLabelId = 'prompt-dialog-view';
  const deleteRef = useRef<HTMLButtonElement>(null);
  const { alwaysMakeProd } = usePromptsHost();
  const f = usePromptForm({ group, permissions, alwaysMakeProd });
  const { readOnly, prompts, content, saving, failed } = f;
  const showHistory = !readOnly;
  /* Without the history, as when edit access is lost, the prompt is the only view to show. */
  const shown = showHistory ? view : 'prompt';
  const canDelete = permissions.canDelete && !permissions.isExternal;
  const title = localize('com_ui_prompt_edit_title');
  const resolving = readOnly && (content.isLoading || content.error != null);
  useEditorFocus(FOCUS_ID, !readOnly);

  return (
    <EditorDialog
      title={title}
      className={SIZE}
      dirty={f.isDirty && !readOnly}
      focusId={FOCUS_ID}
      leaveDescription={localize('com_ui_prompt_leave_desc')}
      readOnly={readOnly}
      onClose={onClose}
      onSaveAndClose={f.saveThen}
      main={
        <FormProvider {...f.methods}>
          <form
            ref={f.formRef}
            id={PROMPT_FORM_ID}
            noValidate={true}
            onSubmit={f.submit}
            aria-label={title}
            className="flex flex-col gap-6"
          >
            {failed && (
              <ErrorCard
                message={localize('com_agents_editor_save_failed')}
                action={{ label: localize('com_ui_retry'), type: 'submit', form: PROMPT_FORM_ID }}
                onDismiss={f.dismissFailed}
              />
            )}
            {permissions.isExternal && (
              <Alert variant="warning">
                <p role="note" className="text-sm">
                  {localize('com_ui_prompt_langfuse_read_only', {
                    0: group.sourcePromptName ?? '',
                  })}
                </p>
              </Alert>
            )}
            {showHistory && (
              <div className="flex flex-col gap-2">
                <span id={viewLabelId} className="sr-only">
                  {localize('com_ui_prompt_view')}
                </span>
                <Radio
                  aria-labelledby={viewLabelId}
                  fullWidth={true}
                  value={shown}
                  onChange={(value) => setView(value === 'versions' ? 'versions' : 'prompt')}
                  options={[
                    { value: 'prompt', label: localize('com_ui_prompt') },
                    { value: 'versions', label: localize('com_ui_versions') },
                  ]}
                />
              </div>
            )}
            <div hidden={shown !== 'prompt'} className="flex flex-col gap-6">
              <div className="flex flex-col gap-4">
                <Fields readOnly={readOnly} />
                {resolving && (
                  <PromptResolvedBody
                    mainText=""
                    isLoading={content.isLoading}
                    error={content.error}
                    onRetry={content.refetch}
                  />
                )}
                {!resolving && f.loadingText && (
                  <Skeleton className="h-60 w-full rounded-lg" aria-hidden="true" />
                )}
                {!resolving && !f.loadingText && f.versionsFailed && (
                  <ErrorCard
                    message={localize('com_ui_prompt_versions_load_error')}
                    action={{
                      label: localize('com_ui_retry'),
                      onClick: () => void f.promptsQuery.refetch(),
                    }}
                  />
                )}
                {!resolving && !f.loadingText && !f.versionsFailed && (
                  <Body readOnly={readOnly} portal={false} minRows={10} />
                )}
                {content.resolved?.source === 'langfuse' && (
                  <LangfusePromptMeta resolved={content.resolved} />
                )}
              </div>
              <Settings readOnly={readOnly} portal={false} heading={false} />
              <Variables />
            </div>
            {shown === 'versions' && (
              <History
                group={group}
                prompts={prompts}
                loading={f.promptsQuery.isLoading}
                selectionIndex={f.selectionIndex}
                canEdit={permissions.canEdit}
                onSelect={(index) => {
                  /* Picking a version opens it: back to the form with its text loaded. */
                  f.onSelect(index);
                  setView('prompt');
                }}
                onDeploy={f.deployByHand}
                canDelete={canDelete}
                onDeleted={() => f.setSelectionIndex(0)}
              />
            )}
          </form>
          <Replace
            open={f.replace.open}
            onConfirm={f.replace.confirm}
            onCancel={f.replace.cancel}
          />
        </FormProvider>
      }
      headerAction={<SharePrompt group={group} disabled={false} />}
      leftButtons={
        canDelete ? (
          <>
            <TooltipAnchor
              description={localize('com_ui_prompt_delete')}
              render={
                <Button
                  ref={deleteRef}
                  type="button"
                  variant="destructive-soft"
                  size="icon"
                  aria-label={localize('com_ui_prompt_delete')}
                  onClick={() => setDeleting(true)}
                  disabled={saving}
                >
                  <TrashIcon aria-hidden="true" />
                </Button>
              }
            />
            {/* Inside the editor, so the confirm stacks above it and dims it. */}
            <DeleteGroup
              open={deleting}
              onOpenChange={setDeleting}
              triggerRef={deleteRef}
              groupId={f.groupId}
              groupName={group.name}
              onDelete={onClose}
            />
          </>
        ) : null
      }
      buttons={
        <Button
          type="submit"
          form={PROMPT_FORM_ID}
          variant="submit"
          disabled={saving || !f.isDirty || !f.valid}
          aria-busy={saving}
          aria-label={localize('com_ui_save')}
          aria-keyshortcuts="Control+S Meta+S"
        >
          {saving ? (
            <Spinner className="size-4" aria-label={localize('com_ui_saving')} />
          ) : (
            localize('com_ui_save')
          )}
        </Button>
      }
    />
  );
}
