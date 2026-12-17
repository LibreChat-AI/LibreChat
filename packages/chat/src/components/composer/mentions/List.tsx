import { useEffect, useRef } from 'react';
import { Spinner, useLocalize } from '@librechat/client';
import type { ReactElement } from 'react';
import type { MentionField } from './field';
import MentionItem from '../MentionItem';
import { rowId } from './field';

type MentionListProps = { list: NonNullable<MentionField['list']> };

/** What the sources found, above the field the reader types in. The field keeps the focus and names
 *  the active row. */
export function MentionList({
  list: { id, rows, active, pending, failed, pick },
}: MentionListProps): ReactElement {
  const localize = useLocalize();
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const row = box.current?.querySelector('[aria-selected="true"]');
    row?.scrollIntoView({ behavior: 'instant', block: 'nearest' });
  }, [active, rows]);

  const suggestions = localize('com_ui_mention_suggestions');
  const groups = [...new Set(rows.map(({ source }) => source))];
  const count =
    rows.length === 1
      ? localize('com_ui_search_result_count', { count: 1 })
      : localize('com_ui_search_results_count', { count: rows.length });

  return (
    <div
      ref={box}
      /* The field keeps the focus, so a press on the list does not close it. */
      onMouseDown={(event) => event.preventDefault()}
      className="popover border-border-light bg-surface-tertiary-alt rounded-theme-popover absolute inset-x-0 bottom-full z-10 mb-2 border p-2 shadow-lg"
    >
      <div
        id={id}
        role="listbox"
        aria-label={suggestions}
        hidden={rows.length === 0}
        className="max-h-60 overflow-y-auto"
      >
        {groups.map((source) => (
          <div key={source.id} role="group" aria-label={source.label}>
            {source.label != null && (
              <div aria-hidden="true" className="text-text-secondary px-2 pt-1 pb-0.5 text-xs">
                {source.label}
              </div>
            )}
            {rows.map((row, index) =>
              row.source === source ? (
                <MentionItem
                  key={row.option.id}
                  plain
                  role="option"
                  id={rowId(id, index)}
                  index={index}
                  name={row.option.label}
                  description={row.option.description}
                  icon={source.icon?.(row.option)}
                  isActive={index === active}
                  onClick={() => pick(row)}
                />
              ) : null,
            )}
          </div>
        ))}
      </div>
      {/* Under rows it would move them each time a search starts and ends. */}
      {pending && rows.length === 0 && (
        <div className="text-text-primary flex justify-center p-2">
          <Spinner />
        </div>
      )}
      <div role="status" className="text-text-secondary text-sm">
        {!pending && rows.length > 0 && <span className="sr-only">{count}</span>}
        {!pending && rows.length === 0 && failed.length === 0 && (
          <p className="p-2">{localize('com_ui_no_results_found')}</p>
        )}
        {failed.length > 0 && (
          <p className="p-2">
            {localize('com_ui_mention_load_failed', {
              0: failed.map(({ label }) => label ?? suggestions).join(', '),
            })}
          </p>
        )}
      </div>
    </div>
  );
}
