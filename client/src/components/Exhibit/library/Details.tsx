import { useId, useState } from 'react';
import {
  Alert,
  Input,
  Label,
  Button,
  Textarea,
  OGDialog,
  OGDialogTemplate,
  useToastContext,
} from '@librechat/client';
import type { TArtifact } from 'librechat-data-provider';
import type { RefObject } from 'react';
import {
  artifactError,
  useArtifactSourceQuery,
  useUpdateArtifactMutation,
} from '~/data-provider/Exhibits';
import GuardedLink from '~/components/Workspace/Page/GuardedLink';
import useLocalize from '~/hooks/useLocalize';
import { artifactPath } from '../links';

/** As on the server. */
const MAX_TITLE = 200;
const MAX_DESCRIPTION = 2_000;

/** Changes the title and the description. What someone else changed meanwhile is not lost silently. */
export default function Details({
  artifact,
  onClose,
  triggerRef,
}: {
  artifact: TArtifact;
  onClose: () => void;
  triggerRef?: RefObject<HTMLElement | null>;
}) {
  const localize = useLocalize();
  const id = useId();
  const { showToast } = useToastContext();
  const [title, setTitle] = useState(artifact.title);
  const [description, setDescription] = useState(artifact.description ?? '');
  /** What the person's text is compared with: as the dialog opened, or as a conflict reported. */
  const [seen, setSeen] = useState(artifact);
  const [hasConflict, setConflict] = useState(false);
  const { mutate, isLoading } = useUpdateArtifactMutation(artifact.artifactId);
  const { data: source } = useArtifactSourceQuery(artifact.artifactId);
  const name = title.trim();
  const isChanged = name !== seen.title || description.trim() !== (seen.description ?? '');

  const save = () => {
    if (name === '' || isLoading) {
      return;
    }
    if (!isChanged) {
      onClose();
      return;
    }
    mutate(
      { expectedRevision: seen.revision, title: name, description: description.trim() },
      {
        onSuccess: onClose,
        onError: (error) => {
          const failure = artifactError(error);
          if (failure?.code === 'revision_conflict' && failure.current) {
            setSeen(failure.current.artifact);
            setConflict(true);
            return;
          }
          showToast({ status: 'error', message: localize('com_ui_exhibit_edit_error') });
        },
      },
    );
  };

  return (
    <OGDialog open onOpenChange={(open) => !open && onClose()} triggerRef={triggerRef}>
      <OGDialogTemplate
        showCloseButton={false}
        className="max-w-[28.125rem]"
        title={localize('com_ui_exhibit_edit')}
        main={
          <form
            id={id}
            className="flex flex-col gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              save();
            }}
          >
            {hasConflict && (
              <Alert>{localize('com_ui_exhibit_edit_conflict', { 0: seen.title })}</Alert>
            )}
            <div className="flex flex-col gap-2">
              <Label variant="field" htmlFor={`${id}-title`}>
                {localize('com_ui_exhibit_title')}
              </Label>
              <Input
                required
                value={title}
                id={`${id}-title`}
                maxLength={MAX_TITLE}
                onChange={(event) => setTitle(event.target.value)}
              />
            </div>
            <div className="flex flex-col gap-2">
              <Label variant="field" htmlFor={`${id}-description`}>
                {localize('com_ui_exhibit_description')}
              </Label>
              <Textarea
                rows={3}
                value={description}
                id={`${id}-description`}
                maxLength={MAX_DESCRIPTION}
                onChange={(event) => setDescription(event.target.value)}
              />
            </div>
            {source && (
              <GuardedLink
                to={artifactPath(source.artifactId)}
                className="text-text-secondary hover:text-text-primary truncate text-sm underline"
              >
                {localize('com_ui_exhibit_copied_from', { 0: source.title })}
              </GuardedLink>
            )}
          </form>
        }
        buttons={
          <Button
            type="submit"
            variant="submit"
            form={id}
            disabled={name === '' || isLoading}
            aria-busy={isLoading}
          >
            {localize('com_ui_save')}
          </Button>
        }
      />
    </OGDialog>
  );
}
