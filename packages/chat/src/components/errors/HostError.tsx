import { useLocalize } from '@librechat/client';
import type { ReactNode } from 'react';
import type { ErrorRendererProps } from './parts';
import { readString } from '../../core/errors';
import { ErrorWithDetail } from './parts';

/** The code of a turn refused for its own files, which has copy of its own. */
const ATTACHMENT_LIMIT = 'AGENT_ATTACHMENT_LIMIT_EXCEEDED';

/**
 * A failure LibreChat raised itself, so no model provider is named for it. The server sends its
 * words in `message`, or in `error` where the turn never started, and neither while a content
 * policy withholds them. A code with copy of its own is drawn as that copy before this is reached.
 */
export default function HostError({ json }: Pick<ErrorRendererProps, 'json'>): ReactNode {
  const localize = useLocalize();
  const overLimit = readString(json, 'code') === ATTACHMENT_LIMIT;

  return (
    <ErrorWithDetail
      headline={localize(overLimit ? 'com_error_attachment_limit' : 'com_error_host')}
      detail={readString(json, 'message') ?? readString(json, 'error')}
      label={localize(overLimit ? 'com_error_details_attachment' : 'com_ui_details')}
    />
  );
}
