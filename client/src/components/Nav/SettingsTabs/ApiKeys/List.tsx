import { KeyRound } from 'lucide-react';
import { EmptyState, ErrorCard, Spinner } from '@librechat/client';
import { useGetAgentApiKeysQuery } from 'librechat-data-provider/react-query';
import useLoadFailure, { retryAction } from '~/hooks/useLoadFailure';
import { useLocalize } from '~/hooks';
import Item from './Item';

type ListProps = {
  headingId?: string;
};

export default function List({ headingId }: ListProps) {
  const localize = useLocalize();
  const query = useGetAgentApiKeysQuery();
  const failure = useLoadFailure(query);
  const { data, isLoading } = query;

  if (isLoading && failure == null) {
    return (
      <div
        role="status"
        data-testid="api-keys-loading"
        className="border-border-light flex min-w-0 items-center justify-center rounded-xl border py-12"
      >
        <Spinner tone="secondary" size={24} className="size-6" />
        <span className="sr-only">{localize('com_ui_loading')}</span>
      </div>
    );
  }

  if (failure != null) {
    return (
      <ErrorCard
        message={localize('com_ui_api_keys_load_error')}
        manualRetryFailed={failure.manualRetryFailed}
        action={retryAction(failure, localize('com_ui_retry'))}
      />
    );
  }

  const keys = data?.keys ?? [];

  if (keys.length === 0) {
    return (
      <EmptyState
        icon={KeyRound}
        title={localize('com_ui_api_keys_empty_title')}
        description={localize('com_ui_api_keys_empty_text')}
      />
    );
  }

  return (
    <ul
      className="divide-border-light border-border-light min-w-0 divide-y overflow-hidden rounded-xl border"
      aria-labelledby={headingId}
      aria-label={headingId == null ? localize('com_ui_agent_api_keys') : undefined}
    >
      {keys.map((apiKey) => (
        <Item key={apiKey.id} apiKey={apiKey} grants={data?.grants === true} />
      ))}
    </ul>
  );
}
