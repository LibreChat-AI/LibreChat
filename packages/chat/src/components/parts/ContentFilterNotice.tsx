import { Alert, useLocalize } from '@librechat/client';
import type { TMessage } from 'librechat-data-provider';
import type { ReactElement } from 'react';
import { isContentFilteredMessage } from '../../core/parts/contentFilter';

export {
  isContentFilteredMessage,
  isContentFilterFinishReason,
} from '../../core/parts/contentFilter';

/** Minimal notice shown under an assistant message whose reply was cut short by a content filter. */
export default function ContentFilterNotice({
  message,
}: {
  message: TMessage;
}): ReactElement | null {
  const localize = useLocalize();
  if (!isContentFilteredMessage(message)) {
    return null;
  }
  return (
    <Alert variant="warning" className="my-2 max-w-full wrap-anywhere">
      {localize('com_ui_response_content_filtered')}
    </Alert>
  );
}
