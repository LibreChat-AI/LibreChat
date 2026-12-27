import { useLocalize } from '@librechat/client';
import { alwaysReasons } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { ErrorRendererProps } from './parts';
import { useAgentRemedy, useErrorEndpoint } from '../../react/errors';
import { ErrorBody } from './parts';

/**
 * Tools refused on Chat Completions because the model reasons. Two settings get past it, and the
 * copy names only the ones offered where this reader can change them; everyone else is told whom
 * to ask, with both.
 */
export default function ReasoningError({ message }: ErrorRendererProps): ReactNode {
  const localize = useLocalize();
  const endpoint = useErrorEndpoint(message);
  const { canEdit, contactName } = useAgentRemedy(endpoint);
  const { agent, model, droppedParams, parametersAvailable } = endpoint;

  const settings = [
    {
      key: 'useResponsesApi',
      copy: localize('com_error_reasoning_tools_responses', {
        0: localize('com_endpoint_use_responses_api'),
      }),
    },
    {
      key: 'reasoning_effort',
      copy: localize('com_error_reasoning_tools_effort', {
        0: localize('com_endpoint_reasoning_effort'),
        1: localize('com_ui_none'),
      }),
    },
  ].filter(({ key }) => key !== 'reasoning_effort' || !alwaysReasons(model));
  const offered = settings.filter(({ key }) => !droppedParams.includes(key));

  const getGuidance = (): string => {
    if (offered.length > 0 && canEdit) {
      return localize('com_error_reasoning_tools_editable');
    }
    if (offered.length > 0 && parametersAvailable) {
      return localize('com_error_reasoning_tools_parameters', {
        0: localize('com_sidepanel_parameters'),
      });
    }
    return offered.length > 0 && agent != null && contactName !== ''
      ? localize('com_error_reasoning_tools_owner', { 0: contactName })
      : localize('com_error_reasoning_tools_admin');
  };

  return (
    <ErrorBody>
      <p>{localize('com_error_reasoning_tools')}</p>
      <div>
        <p>{getGuidance()}</p>
        <ul className="list-disc ps-5">
          {(offered.length > 0 ? offered : settings).map(({ key, copy }) => (
            <li key={key}>{copy}</li>
          ))}
        </ul>
      </div>
    </ErrorBody>
  );
}
