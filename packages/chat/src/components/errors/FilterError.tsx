import { useLocalize } from '@librechat/client';
import type { ReactNode } from 'react';
import type { ErrorRendererProps } from './parts';
import { ErrorWithDetail } from './parts';
import { useFinding } from './finding';

/**
 * A turn content protection refused, before it was sent or once its run had started. `useFinding`
 * says what was found.
 */
export default function FilterError({ json }: ErrorRendererProps): ReactNode {
  const localize = useLocalize();
  const detail = useFinding(json);

  return (
    <ErrorWithDetail
      headline={localize(
        json?.started === true
          ? 'com_ui_response_content_filtered'
          : 'com_error_content_filter_block',
      )}
      detail={detail}
      label={localize('com_error_details_filter')}
    />
  );
}
