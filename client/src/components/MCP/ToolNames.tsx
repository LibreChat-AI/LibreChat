import { useState } from 'react';
import { Button } from '@librechat/client';
import { ChevronRight } from 'lucide-react';
import type { RunGrantView, ToolEffect } from 'librechat-data-provider';
import { effectOf, readingTools } from './access';
import { grantToolLabel } from './GrantTools';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

/** How many tools that can change something are named before the rest folds away. */
const SHOWN = 6;

/** What tools can do beyond reading, the most first. Nothing said of one means anything. */
const EFFECTS: ReadonlyArray<
  readonly [effect: ToolEffect | undefined, label: 'com_ui_access_deletes' | 'com_ui_access_writes']
> = [
  [undefined, 'com_ui_access_deletes'],
  ['writes', 'com_ui_access_writes'],
];

/**
 * The tools of one choice: each one that can change something by its name, under what it can do,
 * and the ones that only read as a count that opens. `whole` folds none of the first kind away.
 */
export default function ToolNames({
  items,
  tools,
  whole = false,
}: {
  items: readonly string[];
  tools: RunGrantView['tools'];
  whole?: boolean;
}) {
  const localize = useLocalize();
  const [isOpen, setIsOpen] = useState(false);
  const [showsReading, setShowsReading] = useState(false);
  const reading = readingTools(items, tools);
  const changing = EFFECTS.flatMap(([effect]) =>
    items.filter((tool) => effectOf(tool, tools) === effect),
  );
  const shown = whole || isOpen ? changing : changing.slice(0, SHOWN);
  const more = changing.length - shown.length;
  const names = (list: readonly string[]) =>
    list.map((tool) => grantToolLabel(tool, tools, localize, true)).join(', ');
  return (
    <div className="text-xs wrap-anywhere *:me-4">
      {EFFECTS.map(([effect, label]) => {
        const group = shown.filter((tool) => effectOf(tool, tools) === effect);
        return group.length === 0 ? null : (
          <span key={label}>
            <span className="text-status-warning">{localize(label)}</span>
            {': '}
            <span className="text-text-primary">{names(group)}</span>
          </span>
        );
      })}
      {more > 0 && (
        <Button
          type="button"
          size="bare-xs"
          variant="text-action"
          className="pointer-events-auto align-baseline"
          aria-expanded={false}
          onClick={() => setIsOpen(true)}
        >
          {localize('com_ui_access_more', { count: more })}
        </Button>
      )}
      {reading.length > 0 && (
        <Button
          type="button"
          size="bare-xs"
          variant="text-action"
          className="pointer-events-auto align-baseline"
          aria-expanded={showsReading}
          onClick={() => setShowsReading((value) => !value)}
        >
          <ChevronRight
            aria-hidden="true"
            className={cn(
              'size-3.5 transition-transform duration-200 ease-out motion-reduce:transition-none',
              showsReading ? 'rotate-90' : 'rtl:-scale-x-100',
            )}
          />
          {localize('com_ui_access_reading', { count: reading.length })}
        </Button>
      )}
      {showsReading && <p className="text-text-secondary">{names(reading)}</p>}
    </div>
  );
}
