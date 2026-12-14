import { useLocalize } from '@librechat/client';
import type { ReactNode } from 'react';
import type { ErrorRendererProps } from './parts';
import { readString } from '../../core/errors';
import { ErrorWithDetail } from './parts';

/** A turn content protection refused; the server's `message` says why (a matched rule's label, or a protection failure). */
export default function FilterError({ json }: ErrorRendererProps): ReactNode {
  const localize = useLocalize();
  return (
    <ErrorWithDetail
      headline={localize('com_error_content_filter_block')}
      detail={readString(json, 'message')}
      label={localize('com_error_details_filter')}
    />
  );
}
