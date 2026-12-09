import { useId, useState } from 'react';
import { LISTING_REPORT_REASONS } from 'librechat-data-provider';
import {
  Button,
  Dropdown,
  Label,
  OGDialog,
  OGDialogTemplate,
  Textarea,
  useToastContext,
} from '@librechat/client';
import type { ListingReportReason } from 'librechat-data-provider';
import { useReportListingMutation } from '~/data-provider';
import { REASON_LABELS } from './meta';
import { useLocalize } from '~/hooks';

interface Props {
  id: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/** Reports a listing: one reason from the list and an optional note. */
export default function ReportDialog({ id, open, onOpenChange }: Props) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const field = useId();
  const [reason, setReason] = useState<ListingReportReason>('malicious');
  const [note, setNote] = useState('');
  const report = useReportListingMutation();

  const submit = () =>
    report.mutate(
      { id, reason, note: note.trim() || undefined },
      {
        onSuccess: () => {
          showToast({ message: localize('com_marketplace_report_sent'), status: 'success' });
          setNote('');
          onOpenChange(false);
        },
      },
    );

  return (
    <OGDialog open={open} onOpenChange={onOpenChange}>
      <OGDialogTemplate
        className="max-w-md"
        title={localize('com_marketplace_report')}
        description={localize('com_marketplace_report_description')}
        showCancelButton
        main={
          <div className="flex flex-col gap-3">
            <div className="flex flex-col gap-1.5">
              <Label id={`${field}-reason`}>{localize('com_marketplace_report_reason')}</Label>
              <Dropdown
                value={reason}
                onChange={(value) => setReason(value as ListingReportReason)}
                options={LISTING_REPORT_REASONS.map((value) => ({
                  value,
                  label: localize(REASON_LABELS[value]),
                }))}
                portal={false}
                variant="field"
                aria-labelledby={`${field}-reason`}
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={`${field}-note`}>{localize('com_marketplace_report_note')}</Label>
              <Textarea
                id={`${field}-note`}
                value={note}
                maxLength={2000}
                onChange={(event) => setNote(event.target.value)}
              />
            </div>
            {report.isError && (
              <p role="alert" className="text-text-destructive text-sm">
                {localize('com_marketplace_error_generic')}
              </p>
            )}
          </div>
        }
        selection={
          <Button variant="submit" disabled={report.isLoading} onClick={submit}>
            {localize(report.isLoading ? 'com_ui_loading' : 'com_ui_submit')}
          </Button>
        }
      />
    </OGDialog>
  );
}
