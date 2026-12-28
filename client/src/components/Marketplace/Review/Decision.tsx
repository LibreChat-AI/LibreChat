import { useId, useState } from 'react';
import { Label, Textarea, InfoHoverCard, useToastContext } from '@librechat/client';
import { useReviewDecisionMutation } from '~/data-provider/Marketplace/review';
import { marketplaceErrorKey } from '../Publish/errors';
import { useLocalize } from '~/hooks';

export type Verdict = 'approve' | 'reject';

/**
 * A decision's notes and its submission, one draft per verdict so switching between them keeps
 * each: a rejection needs a reason the author reads, an approval's note stays with moderators.
 */
export function useDecision(versionId: string, onDone: () => void) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const [drafts, setDrafts] = useState<Record<Verdict, string>>({ approve: '', reject: '' });
  const notes = (decision: Verdict) => drafts[decision];
  const setNotes = (decision: Verdict, value: string) =>
    setDrafts((current) => ({ ...current, [decision]: value }));
  const mutation = useReviewDecisionMutation({
    onSuccess: (data, vars) => {
      onDone();
      /** Approved, but the server still runs the previous config until a retry applies it. */
      if (data.activation === 'pending') {
        showToast({ status: 'warning', message: localize('com_marketplace_approved_pending') });
        return;
      }
      if (data.shared === false) {
        showToast({ status: 'warning', message: localize('com_marketplace_approved_unshared') });
        return;
      }
      showToast({
        status: 'success',
        message: localize(
          vars.decision === 'reject' ? 'com_marketplace_rejected' : 'com_marketplace_approved',
        ),
      });
    },
    onError: (error) =>
      showToast({ status: 'error', message: localize(marketplaceErrorKey(error)) }),
  });
  const submit = (decision: Verdict) => {
    const trimmed = drafts[decision].trim();
    mutation.mutate(
      decision === 'reject'
        ? { versionId, decision, notes: trimmed }
        : { versionId, decision, ...(trimmed ? { notes: trimmed } : {}) },
    );
  };
  return { notes, setNotes, submit, pending: mutation.isLoading };
}

/** The note field of a decision: optional and moderator-only for an approval, required for a rejection. */
export function DecisionFields({
  decision,
  notes,
  onChange,
  inputRef,
}: {
  decision: Verdict;
  notes: string;
  onChange: (notes: string) => void;
  /** Takes focus when the form replaces the review. */
  inputRef?: React.Ref<HTMLTextAreaElement>;
}) {
  const localize = useLocalize();
  const id = useId();
  const reject = decision === 'reject';
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center gap-1.5">
        <Label variant="field" htmlFor={id} className="w-fit">
          {localize(reject ? 'com_marketplace_notes_required' : 'com_marketplace_notes_optional')}
        </Label>
        <InfoHoverCard
          icon="info"
          text={localize(reject ? 'com_marketplace_reject_desc' : 'com_marketplace_approve_desc')}
        />
      </div>
      <Textarea
        id={id}
        value={notes}
        maxLength={4000}
        ref={inputRef}
        required={reject}
        aria-required={reject}
        onChange={(e) => onChange(e.target.value)}
      />
    </div>
  );
}
