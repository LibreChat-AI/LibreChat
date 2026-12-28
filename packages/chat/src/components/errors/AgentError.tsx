import { useLocalize } from '@librechat/client';
import type { TranslationKeys } from '@librechat/client';
import type { ReactNode } from 'react';
import type { ErrorRendererProps } from './parts';
import { useAgentRemedy, useErrorEndpoint } from '../../react/errors';
import { getProviderName, readString } from '../../core/errors';
import { ErrorActions, ErrorBody } from './parts';

export default function AgentError({ json, message }: ErrorRendererProps): ReactNode {
  const localize = useLocalize();
  const endpoint = useErrorEndpoint(message);
  const { canEdit, contactName, supportEmail } = useAgentRemedy(endpoint);

  const info = readString(json, 'info');
  const providerName = info != null ? getProviderName(info, localize) : endpoint.provider;

  const guidanceKey: TranslationKeys = canEdit
    ? 'com_error_invalid_agent_provider_editable'
    : 'com_error_invalid_agent_provider_admin';
  const guidance =
    !canEdit && contactName !== ''
      ? localize('com_error_invalid_agent_provider_owner', { 0: contactName })
      : localize(guidanceKey);

  return (
    <ErrorBody>
      {providerName ? (
        <div>{localize('com_error_invalid_agent_provider', { 0: providerName })}</div>
      ) : null}
      <div>{guidance}</div>
      {supportEmail ? (
        <ErrorActions>
          <a
            href={`mailto:${supportEmail}`}
            className="text-link max-w-full wrap-anywhere hover:underline"
          >
            {localize('com_error_agent_contact_email', { 0: supportEmail })}
          </a>
        </ErrorActions>
      ) : null}
    </ErrorBody>
  );
}
