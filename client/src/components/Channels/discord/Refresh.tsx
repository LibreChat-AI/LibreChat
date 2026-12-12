import { RefreshCw } from 'lucide-react';
import { cn } from '~/utils';

/** A Refresh or Retry button's icon, turning while its request runs (the trace viewer's refresh). */
export default function Refresh({ spinning }: { spinning: boolean }) {
  return (
    <RefreshCw
      aria-hidden="true"
      className={cn('size-4 shrink-0', spinning && 'animate-spin motion-reduce:animate-none')}
    />
  );
}
