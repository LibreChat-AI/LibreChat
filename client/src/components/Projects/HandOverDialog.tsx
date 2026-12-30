import { useState } from 'react';
import { LogOut, Pencil } from 'lucide-react';
import {
  Alert,
  Button,
  Spinner,
  OGDialog,
  ChoiceCards,
  OGDialogClose,
  OGDialogTitle,
  OGDialogFooter,
  OGDialogHeader,
  OGDialogContent,
  useToastContext,
  OGDialogDescription,
} from '@librechat/client';
import type { HandOverErrorCode, TChatProject, TPrincipal } from 'librechat-data-provider';
import type { RefObject } from 'react';
import type { TranslationKeys } from '~/hooks';
import { useHandOverProjectMutation, useProjectFilesQuery } from '~/data-provider';
import { getResponseErrorCode } from '~/utils/errors';
import { useLocalize } from '~/hooks';

/** File names shown before the rest is only counted. */
const LISTED_FILES = 5;

const ERROR_KEYS: Record<HandOverErrorCode, TranslationKeys> = {
  not_found: 'com_ui_project_owner_changed',
  forbidden: 'com_ui_project_owner_changed',
  not_member: 'com_ui_project_owner_not_member',
  self: 'com_ui_project_owner_error',
  no_projects: 'com_ui_project_owner_no_projects',
  shared_around: 'com_ui_project_owner_shared_around',
  limit: 'com_ui_project_owner_limit',
  busy: 'com_ui_project_owner_busy',
};

interface HandOverDialogProps {
  project: TChatProject;
  /** Who becomes the owner; the dialog is open while there is one. */
  member: TPrincipal | null;
  /** What opened it and gets focus back. */
  triggerRef?: RefObject<HTMLElement>;
  onClose: () => void;
  onDone: (left: boolean) => void;
}

function HandOverForm({
  project,
  member,
  onClose,
  onDone,
}: HandOverDialogProps & { member: TPrincipal }) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const [choice, setChoice] = useState<'stay' | 'leave'>('stay');
  const { data: files } = useProjectFilesQuery(project._id);
  const handOver = useHandOverProjectMutation();
  const name = member.name?.trim() || member.email?.trim() || localize('com_ui_unknown');
  /** The answer names who added a file, unless it was the person asking. */
  const own = (files ?? []).filter((file) => !file.addedBy);
  const more = own.length - LISTED_FILES;
  const code = getResponseErrorCode<HandOverErrorCode>(handOver.error);

  const confirm = () => {
    if (!member.id) {
      return;
    }
    const leave = choice === 'leave';
    handOver.mutate(
      { projectId: project._id, userId: member.id, leave },
      {
        onSuccess: () => {
          showToast({
            message: localize('com_ui_project_owner_done', { name }),
            status: 'success',
          });
          onDone(leave);
        },
      },
    );
  };

  return (
    <OGDialogContent
      className="flex max-h-[90dvh] w-11/12 max-w-lg flex-col"
      showCloseButton={false}
      onEscapeKeyDown={(event) => handOver.isLoading && event.preventDefault()}
      onInteractOutside={(event) => handOver.isLoading && event.preventDefault()}
    >
      <OGDialogHeader className="shrink-0">
        <OGDialogTitle className="wrap-anywhere">
          {localize('com_ui_project_owner_title', { name })}
        </OGDialogTitle>
        <OGDialogDescription className="wrap-anywhere">
          {localize('com_ui_project_owner_body', { name, project: project.name })}
        </OGDialogDescription>
      </OGDialogHeader>
      <div className="-mx-1 min-h-0 flex-1 space-y-4 overflow-y-auto px-1 py-1">
        <ChoiceCards
          aria-label={localize('com_ui_project_owner_choice')}
          value={choice}
          disabled={handOver.isLoading}
          onChange={(value) => setChoice(value === 'leave' ? 'leave' : 'stay')}
          options={[
            {
              value: 'stay',
              icon: <Pencil className="size-4" aria-hidden="true" />,
              label: localize('com_ui_project_owner_stay'),
              description: localize('com_ui_project_owner_stay_desc'),
            },
            {
              value: 'leave',
              icon: <LogOut className="size-4" aria-hidden="true" />,
              label: localize('com_ui_project_owner_leave'),
              description: localize('com_ui_project_owner_leave_desc'),
            },
          ]}
        />
        {own.length > 0 && (
          <div className="text-text-secondary text-sm">
            <p>{localize('com_ui_project_owner_files', { name })}</p>
            <ul className="text-text-primary mt-2 space-y-1">
              {own.slice(0, LISTED_FILES).map((file) => (
                <li key={file.file_id} dir="auto" className="truncate">
                  {file.filename || localize('com_files_unnamed')}
                </li>
              ))}
              {more > 0 && (
                <li className="text-text-secondary">
                  {localize('com_ui_project_owner_files_more', { count: more })}
                </li>
              )}
            </ul>
          </div>
        )}
        {handOver.isError && (
          <Alert variant="error">
            {localize((code && ERROR_KEYS[code]) || 'com_ui_project_owner_error', { name })}
          </Alert>
        )}
      </div>
      <OGDialogFooter className="shrink-0">
        <OGDialogClose asChild>
          <Button type="button" variant="outline" disabled={handOver.isLoading} onClick={onClose}>
            {localize('com_ui_cancel')}
          </Button>
        </OGDialogClose>
        <Button
          type="button"
          variant="submit"
          onClick={confirm}
          disabled={handOver.isLoading}
          aria-busy={handOver.isLoading || undefined}
        >
          {handOver.isLoading && <Spinner className="size-4" />}
          {localize('com_ui_project_make_owner')}
        </Button>
      </OGDialogFooter>
    </OGDialogContent>
  );
}

/** Asks before a member becomes the owner of a project, and what the old owner does then. */
export default function HandOverDialog(props: HandOverDialogProps) {
  const { member, triggerRef, onClose } = props;
  return (
    <OGDialog
      open={member != null}
      triggerRef={triggerRef}
      onOpenChange={(open) => !open && onClose()}
    >
      {member && <HandOverForm key={member.id} {...props} member={member} />}
    </OGDialog>
  );
}
