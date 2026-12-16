import { useRef, useState } from 'react';
import { Button, OGDialog, OGDialogTemplate, useToastContext } from '@librechat/client';
import { usePublishArtifactMutation } from '~/data-provider/Exhibits';
import useLocalize from '~/hooks/useLocalize';
import { artifactError } from './errors';

/** Says that the version shown is not the newest one, and offers the ways on from there. */
export default function Outdated({
  artifactId,
  version,
  newest,
  canRestore,
  onShow,
  onConflict,
}: {
  artifactId: string;
  version: number;
  newest: number;
  canRestore: boolean;
  onShow: (version: number) => void;
  /** Someone else has published, so `newest` is out of date. */
  onConflict: () => void;
}) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const trigger = useRef<HTMLButtonElement>(null);
  const [isAsking, setAsking] = useState(false);
  const { mutate, isLoading } = usePublishArtifactMutation(artifactId);

  const restore = () =>
    mutate(
      { baseVersion: newest, from: version },
      {
        onSuccess: ({ version: { number } }) => {
          showToast({
            status: 'success',
            message: localize('com_ui_exhibit_restored', { 0: version, 1: number }),
          });
          onShow(number);
        },
        onError: (error) => {
          const isConflict = artifactError(error)?.code === 'version_conflict';
          showToast({
            status: 'error',
            message: localize(
              isConflict ? 'com_ui_exhibit_restore_conflict' : 'com_ui_exhibit_restore_error',
            ),
          });
          if (isConflict) {
            onConflict();
          }
        },
      },
    );

  return (
    <div className="border-border-light bg-surface-primary flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-2 text-sm">
      <p className="text-text-secondary grow basis-56">
        {localize('com_ui_exhibit_outdated', { 0: version, 1: newest })}
      </p>
      {/* One group, so that a narrow panel moves the buttons below the text together. */}
      <div className="flex flex-wrap gap-2">
        {canRestore && (
          <Button
            ref={trigger}
            size="sm"
            type="button"
            variant="outline"
            disabled={isLoading}
            onClick={() => setAsking(true)}
          >
            {localize('com_ui_exhibit_restore')}
          </Button>
        )}
        <Button size="sm" type="button" variant="outline" onClick={() => onShow(newest)}>
          {localize('com_ui_exhibit_newest')}
        </Button>
      </div>
      <OGDialog open={isAsking} onOpenChange={setAsking} triggerRef={trigger}>
        <OGDialogTemplate
          showCloseButton={false}
          className="max-w-[28.125rem]"
          title={localize('com_ui_exhibit_restore_title', { 0: version })}
          description={localize('com_ui_exhibit_restore_info')}
          selection={{
            selectHandler: restore,
            selectText: localize('com_ui_exhibit_restore'),
          }}
        />
      </OGDialog>
    </div>
  );
}
