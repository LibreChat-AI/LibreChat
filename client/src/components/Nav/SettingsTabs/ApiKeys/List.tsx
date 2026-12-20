import { Plus, KeyRound } from 'lucide-react';
import { Button, EmptyState, Spinner } from '@librechat/client';
import { useGetAgentApiKeysQuery } from 'librechat-data-provider/react-query';
import { ErrorCard } from '~/components/ui';
import { useLocalize } from '~/hooks';
import Item from './Item';

type ListProps = {
  onCreate: () => void;
  headingId?: string;
};

export default function List({ onCreate, headingId }: ListProps) {
  const localize = useLocalize();
  const { data, isLoading, isError, isFetching, refetch } = useGetAgentApiKeysQuery();

  if (isLoading) {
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

  if (isError && data == null) {
    return (
      <ErrorCard
        message={localize('com_ui_api_keys_load_error')}
        action={{
          label: localize('com_ui_retry'),
          onClick: () => void refetch(),
          disabled: isFetching,
        }}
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
        action={
          <Button
            size="sm"
            className="h-auto min-h-9 max-w-full text-center whitespace-normal"
            onClick={onCreate}
          >
            <Plus className="size-theme-icon shrink-0" aria-hidden="true" />
            <span className="py-1.5">{localize('com_ui_create_api_key')}</span>
          </Button>
        }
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
