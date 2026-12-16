import { Spinner } from '@librechat/client';
import type { ReactNode } from 'react';
import useLocalize from '~/hooks/useLocalize';

/** Says that an artifact is on its way, over what can be shown of it in the meantime if anything. */
export default function Loading({ cover }: { cover?: ReactNode }) {
  const localize = useLocalize();
  if (cover) {
    return (
      <>
        <span role="status" className="sr-only">
          {localize('com_ui_exhibit_loading')}
        </span>
        {cover}
      </>
    );
  }
  return (
    <div
      role="status"
      className="text-text-secondary flex min-h-0 flex-1 items-center justify-center gap-2 text-sm"
    >
      <Spinner className="size-4" aria-hidden="true" />
      {localize('com_ui_exhibit_loading')}
    </div>
  );
}
