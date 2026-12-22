import { Alert, useLocalize } from '@librechat/client';
import { ContentTypes, ErrorTypes } from 'librechat-data-provider';
import type { TMessage } from 'librechat-data-provider';
import type { ReactElement } from 'react';
import { classifyErrorText } from '../../core/errors/classify';

/** Finish reasons that indicate a provider content filter stopped the reply. */
const CONTENT_FILTER_FINISH_REASONS: ReadonlySet<string> = new Set([
  'content_filter',
  'content_filtered',
  'refusal',
  'safety',
  'recitation',
  'blocklist',
  'prohibited_content',
  'spii',
  'image_safety',
  'image_prohibited_content',
  'image_recitation',
]);

/** Whether a persisted `finish_reason` indicates the reply was stopped by a content filter. */
export function isContentFilterFinishReason(reason?: string | null): boolean {
  if (typeof reason !== 'string') {
    return false;
  }
  const normalized = reason.trim().toLowerCase();
  return normalized !== '' && CONTENT_FILTER_FINISH_REASONS.has(normalized);
}

function hasRefusalErrorPart(content: TMessage['content']): boolean {
  if (!Array.isArray(content)) {
    return false;
  }
  return content.some((part) => {
    if (part?.type !== ContentTypes.ERROR) {
      return false;
    }
    const raw = part[ContentTypes.ERROR];
    if (typeof raw !== 'string') {
      return false;
    }
    const classified = classifyErrorText(raw);
    return classified.kind === 'payload' && classified.code === ErrorTypes.REFUSAL;
  });
}

/** Whether an assistant message should display the content-filter cutoff notice. */
export function isContentFilteredMessage(message?: TMessage | null): boolean {
  if (message == null || message.isCreatedByUser === true || message.error === true) {
    return false;
  }
  if (!isContentFilterFinishReason(message.finish_reason)) {
    return false;
  }
  if (hasRefusalErrorPart(message.content)) {
    return false;
  }
  return true;
}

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
