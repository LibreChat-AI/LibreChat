import { EmptyState } from '@librechat/client';
import type { ComponentProps, ReactNode } from 'react';

/** The shared empty message with a dialog's own add button centered under it. */
export default function Empty({
  action,
  ...state
}: ComponentProps<typeof EmptyState> & { action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center">
      <EmptyState {...state} />
      {action}
    </div>
  );
}
