import { useId, useRef, useState } from 'react';
import { BookUp } from 'lucide-react';
import { Link } from 'react-router-dom';
import {
  Input,
  Label,
  Button,
  Spinner,
  OGDialog,
  Textarea,
  TooltipAnchor,
  OGDialogTemplate,
  useToastContext,
} from '@librechat/client';
import {
  LibraryErrorCodes,
  toLibraryArtifactType,
  LIBRARY_TITLE_MAX_LENGTH,
  LIBRARY_DESCRIPTION_MAX_LENGTH,
} from 'librechat-data-provider';
import type { LibraryErrorCode, PublishedArtifactDetail } from 'librechat-data-provider';
import type { FormEvent } from 'react';
import type { Artifact } from '~/common';
import { getResponseErrorCode } from '~/utils/errors';
import { usePublishArtifact } from '~/data-provider';
import { PUBLISH_ERRORS } from './labels';
import { useLocalize } from '~/hooks';

const kilobytes = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });

/** The `maxBytes` a refused publish names, in kilobytes, for its message. */
function sizeLimit(error: unknown): string {
  const data = (error as { response?: { data?: { maxBytes?: unknown } } })?.response?.data;
  return typeof data?.maxBytes === 'number' ? kilobytes.format(data.maxBytes / 1024) : '';
}

/**
 * Publish, in the artifact panel's header. The host decides whether it is offered (`canPublish`);
 * the control also stays away from artifacts the library does not take. Publishing sends only
 * the message and the keys the panel identifies the artifact by: the server copies the content
 * from the stored message.
 */
export default function Publish({ artifact }: { artifact: Artifact }) {
  const localize = useLocalize();
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const [open, setOpen] = useState(false);

  if (!artifact.messageId || toLibraryArtifactType(artifact.type) == null) {
    return null;
  }

  const label = localize('com_ui_library_publish');
  return (
    <>
      <TooltipAnchor
        description={label}
        side="bottom"
        render={
          <Button
            ref={triggerRef}
            size="icon"
            variant="ghost"
            className="h-9 w-9"
            onClick={() => setOpen(true)}
            aria-label={label}
            data-testid="artifact-publish-button"
          >
            <BookUp className="size-4" aria-hidden="true" />
          </Button>
        }
      />
      <PublishDialog
        key={artifact.id}
        open={open}
        onOpenChange={setOpen}
        artifact={artifact}
        triggerRef={triggerRef}
      />
    </>
  );
}

export function PublishDialog({
  open,
  onOpenChange,
  artifact,
  triggerRef,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  artifact: Artifact;
  triggerRef?: React.MutableRefObject<HTMLButtonElement | null>;
}) {
  const localize = useLocalize();
  const formId = useId();
  const { showToast } = useToastContext();
  const publish = usePublishArtifact();
  const [title, setTitle] = useState((artifact.title ?? '').slice(0, LIBRARY_TITLE_MAX_LENGTH));
  const [description, setDescription] = useState('');
  const [published, setPublished] = useState<PublishedArtifactDetail | null>(null);

  const handleOpenChange = (next: boolean) => {
    if (publish.isLoading) {
      return;
    }
    if (!next) {
      setPublished(null);
    }
    onOpenChange(next);
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!title.trim() || publish.isLoading || !artifact.messageId) {
      return;
    }
    publish.mutate(
      {
        messageId: artifact.messageId,
        artifact: {
          identifier: artifact.identifier ?? 'lc-no-identifier',
          type: artifact.type ?? 'unknown',
          title: artifact.title ?? 'untitled',
        },
        title: title.trim(),
        ...(description.trim() ? { description: description.trim() } : {}),
      },
      {
        onSuccess: (item) => setPublished(item),
        onError: (error) => {
          const code = getResponseErrorCode<LibraryErrorCode>(error);
          const key = (code && PUBLISH_ERRORS[code]) || 'com_ui_library_publish_error';
          showToast({
            status: 'error',
            message:
              code === LibraryErrorCodes.tooLarge
                ? localize(key, { 0: sizeLimit(error) })
                : localize(key),
          });
        },
      },
    );
  };

  if (published) {
    return (
      <OGDialog open={open} onOpenChange={handleOpenChange} triggerRef={triggerRef}>
        <OGDialogTemplate
          title={localize('com_ui_library_published')}
          description={localize('com_ui_library_published_help')}
          showCloseButton={false}
          showCancelButton={false}
          className="w-11/12 max-w-md"
          buttons={
            <>
              <Button type="button" variant="outline" onClick={() => handleOpenChange(false)}>
                {localize('com_ui_done')}
              </Button>
              <Button asChild variant="submit">
                <Link to={`/artifacts/${encodeURIComponent(published.id)}`}>
                  {localize('com_ui_library_open')}
                </Link>
              </Button>
            </>
          }
        />
      </OGDialog>
    );
  }

  return (
    <OGDialog open={open} onOpenChange={handleOpenChange} triggerRef={triggerRef}>
      <OGDialogTemplate
        title={localize('com_ui_library_publish_title')}
        description={localize('com_ui_library_publish_help')}
        showCloseButton={false}
        className="w-11/12 max-w-md"
        main={
          <form id={formId} onSubmit={handleSubmit} className="flex flex-col gap-4">
            <div className="space-y-2">
              <Label htmlFor={`${formId}-title`} className="text-sm font-medium">
                {localize('com_ui_library_field_title')}
              </Label>
              <Input
                id={`${formId}-title`}
                value={title}
                onChange={(event) => setTitle(event.target.value)}
                maxLength={LIBRARY_TITLE_MAX_LENGTH}
                autoComplete="off"
                className="w-full"
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor={`${formId}-description`} className="text-sm font-medium">
                {localize('com_ui_description')}{' '}
                <span className="text-text-secondary font-normal">
                  {localize('com_ui_optional')}
                </span>
              </Label>
              <Textarea
                id={`${formId}-description`}
                value={description}
                onChange={(event) => setDescription(event.target.value)}
                rows={3}
                maxLength={LIBRARY_DESCRIPTION_MAX_LENGTH}
                className="min-h-[4.5rem]"
              />
            </div>
          </form>
        }
        buttons={
          <Button
            type="submit"
            form={formId}
            variant="submit"
            disabled={!title.trim() || publish.isLoading}
            aria-busy={publish.isLoading}
            data-testid="artifact-publish-submit"
          >
            {publish.isLoading ? (
              <Spinner className="size-4" aria-hidden="true" />
            ) : (
              localize('com_ui_library_publish')
            )}
          </Button>
        }
      />
    </OGDialog>
  );
}
