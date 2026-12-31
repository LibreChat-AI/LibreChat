import { useLocalize } from '@librechat/client';
import { ErrorTypes } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { ErrorRendererProps } from './parts';
import { formatNumber, readNumber, readString } from '../../core/errors';
import { ErrorBody } from './parts';

/** An answer that stopped at the output limit, with what went into thinking where that is known. */
export default function LengthError({ json }: ErrorRendererProps): ReactNode {
  const localize = useLocalize();
  const thinking = readNumber(json, 'reasoningTokens');
  const written = readNumber(json, 'outputTokens');
  const isKnown = thinking != null && written != null && thinking > 0 && thinking <= written;
  return (
    <ErrorBody>
      <p>
        {localize(
          readString(json, 'type') === ErrorTypes.TOOL_CALL_TRUNCATED
            ? 'com_error_tool_call_truncated'
            : 'com_error_output_budget_exhausted',
        )}
      </p>
      {isKnown && (
        <p>
          {localize('com_error_thinking_share', {
            0: formatNumber(thinking),
            1: formatNumber(written),
          })}
        </p>
      )}
    </ErrorBody>
  );
}
