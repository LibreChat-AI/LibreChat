import { useId, useState } from 'react';
import {
  Label,
  Button,
  Spinner,
  OGDialog,
  Textarea,
  OGDialogTemplate,
  useToastContext,
} from '@librechat/client';
import { useReviewDecisionMutation } from '~/data-provider/Marketplace/review';
import { marketplaceErrorKey } from '../Publish/errors';
import { useLocalize } from '~/hooks';

export interface DecisionProps {
  versionId: string;
  name: string;
  decision: 'approve' | 'reject';
  open: boolean;
  onOpenChange: (open: boolean) => void;
  triggerRef?: React.RefObject<HTMLElement | null>;
}

function Form({
  versionId,
  name,
  decision,
  onClose,
}: Omit<DecisionProps, 'open' | 'onOpenChange' | 'triggerRef'> & { onClose: () => void }) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const id = useId();
  const [notes, setNotes] = useState('');
  const reject = decision === 'reject';
  const missing = reject && notes.trim() === '';

  const mutation = useReviewDecisionMutation({
    onSuccess: () => {
      onClose();
      showToast({
        status: 'success',
        message: localize(reject ? 'com_marketplace_rejected' : 'com_marketplace_approved'),
      });
    },
    onError: (error) =>
      showToast({ status: 'error', message: localize(marketplaceErrorKey(error)) }),
  });

  const submit = () => {
    const trimmed = notes.trim();
    mutation.mutate(
      reject
        ? { versionId, decision, notes: trimmed }
        : { versionId, decision, ...(trimmed ? { notes: trimmed } : {}) },
    );
  };

  return (
    <OGDialogTemplate
      title={localize(reject ? 'com_marketplace_reject_title' : 'com_marketplace_approve_title', {
        0: name,
      })}
      description={localize(
        reject ? 'com_marketplace_reject_desc' : 'com_marketplace_approve_desc',
      )}
      className="max-w-md"
      cancelDisabled={mutation.isLoading}
      main={
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={id}>
            {localize(reject ? 'com_marketplace_notes_required' : 'com_marketplace_notes_optional')}
          </Label>
          <Textarea
            id={id}
            value={notes}
            maxLength={4000}
            aria-required={reject}
            onChange={(e) => setNotes(e.target.value)}
          />
        </div>
      }
      selection={
        <Button
          type="button"
          variant={reject ? 'destructive' : 'submit'}
          disabled={missing || mutation.isLoading}
          onClick={submit}
        >
          {mutation.isLoading && <Spinner className="size-4" />}
          {localize(reject ? 'com_ui_reject' : 'com_ui_approve')}
        </Button>
      }
    />
  );
}

/** Confirms an approval (notes optional) or a rejection (notes required, the author sees them). */
export default function Decision({ open, onOpenChange, triggerRef, ...props }: DecisionProps) {
  return (
    <OGDialog open={open} onOpenChange={onOpenChange} triggerRef={triggerRef}>
      <Form {...props} onClose={() => onOpenChange(false)} />
    </OGDialog>
  );
}
