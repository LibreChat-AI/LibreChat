import { Fragment, useRef, useState } from 'react';
import { Button, OGDialog, OGDialogTemplate } from '@librechat/client';
import type { TArtifactRecord } from 'librechat-data-provider';
import type { Proposal } from './proposal';
import useLocalize from '~/hooks/useLocalize';
import reveal from '../live/reveal';

function Fields({ values }: Pick<TArtifactRecord, 'values'>) {
  return (
    <dl className="grid grid-cols-[minmax(0,1fr)_minmax(0,2fr)] gap-x-4 gap-y-1 text-sm wrap-anywhere">
      {Object.entries(values).map(([key, value]) => (
        <Fragment key={key}>
          <dt className="text-text-secondary">{key}</dt>
          <dd className="whitespace-pre-wrap">
            <bdi>{reveal(JSON.stringify(value))}</bdi>
          </dd>
        </Fragment>
      ))}
    </dl>
  );
}

const titles = {
  add: 'com_ui_exhibit_record_add',
  remove: 'com_ui_exhibit_record_remove',
  replace: 'com_ui_exhibit_record_replace',
} as const;

/** The frame cannot open a modal on its own or choose which values the confirmation shows. */
export default function Review({
  proposal: { change, before },
  onSave,
  onCancel,
  saving,
  disabled,
  problem,
  onClosed,
}: {
  proposal: Proposal;
  onSave: () => void;
  onCancel: () => void;
  saving: boolean;
  disabled: boolean;
  problem?: string;
  onClosed: () => void;
}) {
  const localize = useLocalize();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const summary = useRef<HTMLDivElement>(null);
  const remove = change.action === 'remove';
  const action = remove ? 'com_ui_delete' : 'com_ui_save';
  return (
    <>
      <Button
        size="sm"
        variant="outline"
        ref={trigger}
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      >
        {localize('com_ui_exhibit_record_review')}
      </Button>
      <Button size="sm" variant="ghost" disabled={saving} onClick={onCancel}>
        {localize('com_ui_cancel')}
      </Button>
      <OGDialog
        open={open}
        triggerRef={trigger}
        onOpenChange={(next) => !next && !saving && onCancel()}
      >
        <OGDialogTemplate
          title={localize(titles[change.action])}
          description={localize('com_ui_exhibit_record_audience')}
          cancelDisabled={saving}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            onClosed();
          }}
          className="max-w-lg"
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            summary.current?.focus();
          }}
          main={
            <div
              ref={summary}
              tabIndex={-1}
              className="flex max-h-72 flex-col gap-2 overflow-y-auto focus-visible:outline-hidden"
            >
              {before && (
                <>
                  <h4 className="font-medium">{localize('com_ui_exhibit_record_current')}</h4>
                  <Fields values={before.values} />
                </>
              )}
              {!remove && (
                <>
                  <h4 className="font-medium">{localize('com_ui_exhibit_record_proposed')}</h4>
                  <Fields values={change.values} />
                </>
              )}
              {problem && (
                <p role="alert" className="text-text-warning text-sm">
                  {problem}
                </p>
              )}
            </div>
          }
          selection={
            <Button
              disabled={saving || disabled}
              variant={remove ? 'destructive' : 'default'}
              onClick={onSave}
            >
              {localize(saving ? 'com_ui_saving' : action)}
            </Button>
          }
        />
      </OGDialog>
    </>
  );
}
