import { useLocalize } from '@librechat/client';
import type { ReactNode } from 'react';
import type { ErrorRendererProps } from './parts';
import { readPluginRefusal } from '../../core/errors';
import { getUnsentText } from './unsent';
import { ErrorBody } from './parts';

/** A turn nobody wrote in the box just now, such as a scheduled one, that a plugin kept back. */
export default function PluginError({ json }: ErrorRendererProps): ReactNode {
  const localize = useLocalize();
  const refusal = readPluginRefusal(json);
  return (
    <ErrorBody>
      <p>{refusal == null ? localize('com_ui_error') : getUnsentText(localize, refusal)}</p>
    </ErrorBody>
  );
}
