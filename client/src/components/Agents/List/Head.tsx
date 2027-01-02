import type { Layout } from './types';
import { columns, WIDE } from './columns';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

/** The names of the columns. Every row says them to a screen reader itself. */
export default function Head({ layout }: { layout: Layout }) {
  const localize = useLocalize();
  return (
    <div
      aria-hidden="true"
      className={cn(
        columns(layout),
        /* The line is as wide as the search above it; the rows' hover reaches past both. */
        'border-border-light text-text-primary mx-2 hidden h-10 items-center border-b px-0 text-sm font-medium @xl:grid',
      )}
    >
      <span className="truncate">{localize('com_ui_name')}</span>
      <span className={WIDE}>{localize('com_ui_description')}</span>
      <span className={WIDE}>{localize('com_agents_list_creator')}</span>
      <span className={WIDE}>{localize('com_ui_category')}</span>
      {layout === 'all' && (
        <span className="truncate">{localize('com_marketplace_kind_filter')}</span>
      )}
      <span className="truncate">
        {localize(
          layout === 'agents' ? 'com_marketplace_capabilities' : 'com_marketplace_installs_label',
        )}
      </span>
      <span className="truncate">{localize('com_ui_sort_updated')}</span>
    </div>
  );
}
