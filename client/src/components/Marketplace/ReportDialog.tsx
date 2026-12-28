import { useEffect, useId, useRef, useState } from 'react';
import { LISTING_REPORT_REASONS } from 'librechat-data-provider';
import {
  Alert,
  Button,
  Dropdown,
  InfoHoverCard,
  Label,
  OGDialog,
  Textarea,
  useToastContext,
} from '@librechat/client';
import type { ListingReportReason } from 'librechat-data-provider';
import { useReportListingMutation } from '~/data-provider';
import { marketplaceErrorKey } from './Publish/errors';
import { REASON_LABELS } from './meta';
import { useLocalize } from '~/hooks';
import Dialog from './Dialog';

interface Props {
  id: string;
  /** The listing's name, for the title. */
  name?: string;
  /** The approved version shown when the dialog opens. */
  versionId?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/** Reports a listing: one reason from the list and an optional note. */
export default function ReportDialog({ id, name, versionId, open, onOpenChange }: Props) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const field = useId();
  const [reason, setReason] = useState<ListingReportReason | ''>('');
  const [note, setNote] = useState('');
  const [viewedVersionId, setViewedVersionId] = useState(versionId);
  const [wasOpen, setWasOpen] = useState(open);
  const report = useReportListingMutation();
  /* A new report starts blank and keeps the version shown when opened; a failed send keeps its draft. */
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setReason('');
      setNote('');
      setViewedVersionId(versionId);
    }
  }
  const { reset } = report;
  /** Counts openings, so a send from an earlier opening cannot close the report open now. */
  const opening = useRef(0);
  useEffect(() => {
    if (open) {
      opening.current += 1;
      reset();
    }
  }, [open, reset]);

  const submit = () => {
    if (reason === '') {
      return;
    }
    const sent = opening.current;
    report.mutate(
      {
        id,
        reason,
        note: note.trim() || undefined,
        ...(viewedVersionId ? { versionId: viewedVersionId } : {}),
      },
      {
        onSuccess: () => {
          showToast({ message: localize('com_marketplace_report_sent'), status: 'success' });
          if (sent === opening.current) {
            onOpenChange(false);
          }
        },
      },
    );
  };

  return (
    <OGDialog open={open} onOpenChange={onOpenChange}>
      <Dialog
        width="confirm"
        title={
          name
            ? localize('com_marketplace_report_title', { 0: name })
            : localize('com_marketplace_report')
        }
        showCancelButton
        main={
          <div className="flex flex-col gap-4">
            <div className="flex flex-col gap-1.5">
              <div className="flex items-center gap-1.5">
                <Label variant="field" id={`${field}-reason`} className="w-fit">
                  {localize('com_marketplace_report_reason')}
                </Label>
                <InfoHoverCard icon="info" text={localize('com_marketplace_report_description')} />
              </div>
              <Dropdown
                value={reason}
                placeholder={localize('com_marketplace_report_choose')}
                onChange={(value) => setReason(value as ListingReportReason)}
                options={LISTING_REPORT_REASONS.map((value) => ({
                  value,
                  label: localize(REASON_LABELS[value]),
                }))}
                variant="field"
                sameWidth
                portal={false}
                aria-labelledby={`${field}-reason`}
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label variant="field" htmlFor={`${field}-note`} className="w-fit">
                {localize('com_marketplace_report_note')}
              </Label>
              <Textarea
                id={`${field}-note`}
                value={note}
                maxLength={2000}
                onChange={(event) => setNote(event.target.value)}
              />
            </div>
            {report.isError && (
              <Alert variant="error">{localize(marketplaceErrorKey(report.error))}</Alert>
            )}
          </div>
        }
        selection={
          <Button variant="submit" disabled={reason === '' || report.isLoading} onClick={submit}>
            {localize('com_marketplace_report_send')}
          </Button>
        }
      />
    </OGDialog>
  );
}
