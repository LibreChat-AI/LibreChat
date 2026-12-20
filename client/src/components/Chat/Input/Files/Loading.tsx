import { Skeleton } from '@librechat/client';
import { useLocalize } from '~/hooks';

export default function Loading() {
  const localize = useLocalize();
  return (
    <div role="status" className="space-y-3">
      <span className="sr-only">{localize('com_ui_loading')}</span>
      <Skeleton className="h-9 w-full" />
      {[1, 2, 3, 4].map((row) => (
        <div key={row} className="flex items-center gap-3 py-2">
          <Skeleton className="size-10" />
          <Skeleton className="h-4 w-2/5" />
        </div>
      ))}
    </div>
  );
}
