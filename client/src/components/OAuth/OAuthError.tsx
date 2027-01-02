import React, { useEffect } from 'react';
import { Chip } from '@librechat/client';
import { CircleX, Unplug } from 'lucide-react';
import { useSearchParams } from 'react-router-dom';
import { useIntegrationMismatchQuery } from '~/data-provider/Integrations';
import { announceOAuthSettled } from '~/data-provider';
import { oauthErrorKey } from './reason';
import { useLocalize } from '~/hooks';
import Shell from './Shell';

export default function OAuthError() {
  const localize = useLocalize();
  const [searchParams] = useSearchParams();
  const error = searchParams.get('error') || 'unknown_error';
  const serverName = searchParams.get('serverName');
  const flowId = searchParams.get('flow') ?? undefined;

  // A bound integration callback names its flow. MCP refusals have no flow id.
  const cancelled = error === 'access_denied' && !!flowId && !serverName;
  const mismatch = error === 'account_mismatch' && !!flowId && !serverName;
  const mismatchQuery = useIntegrationMismatchQuery(flowId, mismatch);
  const pending = mismatch && mismatchQuery.isLoading;
  const expected = mismatch ? (mismatchQuery.data ?? null) : null;

  useEffect(() => {
    /** Ends the watch on this sign-in in the window that started it, which no longer polls. */
    announceOAuthSettled({ outcome: 'failed', flowId, error });
    if (cancelled) window.close();
  }, [flowId, error, cancelled]);

  if (cancelled) {
    return (
      <Shell icon={Unplug} tone="neutral" title={localize('com_ui_oauth_cancelled_title')}>
        <p className="text-text-secondary text-sm">
          {localize('com_ui_oauth_cancelled_description')}
        </p>
      </Shell>
    );
  }

  return (
    <Shell icon={CircleX} tone="error" title={localize('com_ui_oauth_error_title')}>
      {serverName && (
        <Chip tone="surface" className="mb-3">
          <span className="text-text-primary">{serverName}</span>
        </Chip>
      )}
      {!pending && (
        <p className="text-text-secondary text-sm">
          {mismatch && expected
            ? localize('com_ui_oauth_error_account_mismatch_named', { 0: expected })
            : localize(oauthErrorKey(error))}
        </p>
      )}
    </Shell>
  );
}
