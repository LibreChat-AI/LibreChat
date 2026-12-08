import { Plus, KeyRound } from 'lucide-react';
import { Button, Spinner } from '@librechat/client';
import { useGetAgentApiKeysQuery } from 'librechat-data-provider/react-query';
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
      <div className="border-border-light flex min-w-0 flex-col items-center gap-3 rounded-xl border px-4 py-10 text-center sm:px-6">
        <p role="alert" className="text-text-secondary text-sm wrap-anywhere">
          {localize('com_ui_api_keys_load_error')}
        </p>
        <Button variant="outline" size="sm" onClick={() => refetch()} disabled={isFetching}>
          {localize('com_ui_retry')}
        </Button>
      </div>
    );
  }

  const keys = data?.keys ?? [];

  if (keys.length === 0) {
    return (
      <div className="border-border-light flex min-w-0 flex-col items-center gap-3 rounded-xl border px-4 py-10 text-center sm:px-6 sm:py-12">
        <span className="bg-surface-secondary text-text-secondary flex h-12 w-12 items-center justify-center rounded-full">
          <KeyRound className="h-5 w-5" aria-hidden="true" />
        </span>
        <div className="min-w-0 space-y-1">
          <h3 className="text-text-primary text-sm font-medium wrap-anywhere">
            {localize('com_ui_api_keys_empty_title')}
          </h3>
          <p className="text-text-secondary mx-auto max-w-xs text-sm wrap-anywhere">
            {localize('com_ui_api_keys_empty_text')}
          </p>
        </div>
        <Button
          size="sm"
          className="mt-1 h-auto min-h-9 max-w-full text-center whitespace-normal"
          onClick={onCreate}
        >
          <Plus className="size-theme-icon shrink-0" aria-hidden="true" />
          <span className="py-1.5">{localize('com_ui_create_api_key')}</span>
        </Button>
      </div>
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
