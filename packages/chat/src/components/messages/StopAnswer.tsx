import { Square } from 'lucide-react';
import { Button, useLocalize } from '@librechat/client';
import type { ReactNode } from 'react';
import type { AnswerStop } from '../../react/messages/host';

/** Stops the run whose answer the row shows. */
export default function StopAnswer({ run, isPending, isError }: AnswerStop): ReactNode {
  const localize = useLocalize();
  return (
    <Button
      variant="message-action"
      size="xs"
      className="-ms-2"
      aria-busy={isPending}
      disabled={isPending}
      onClick={run}
    >
      <Square className="size-3 fill-current" aria-hidden="true" />
      {localize(isError ? 'com_ui_response_review_stop_retry' : 'com_ui_stop')}
    </Button>
  );
}
