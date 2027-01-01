import { useState } from 'react';
import { Button } from '@librechat/client';
import type { RunGrantView } from 'librechat-data-provider';
import { effectOf, readingTools } from './access';
import { grantToolLabel } from './GrantTools';
import EffectLabel from './EffectLabel';
import { useLocalize } from '~/hooks';

/** How many tools that can change something are named before the rest folds away. */
const SHOWN = 6;

/**
 * The tools of one choice: each one that can change something by its name, and the ones that only
 * read as a count that opens. `whole` folds none of the first kind away.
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
  const changing = items.filter((tool) => effectOf(tool, tools) !== 'reads');
  const shown = whole || isOpen ? changing : changing.slice(0, SHOWN);
  const more = changing.length - shown.length;
  const name = (tool: string) => grantToolLabel(tool, tools, localize);
  return (
    <div className="flex flex-col items-start gap-1 text-xs">
      {shown.length > 0 && (
        <ul className="flex flex-col gap-1">
          {shown.map((tool) => (
            <li key={tool} className="flex flex-wrap gap-x-2 wrap-anywhere">
              <span className="text-text-primary">{name(tool)}</span>
              <EffectLabel tool={tool} tools={tools} />
            </li>
          ))}
        </ul>
      )}
      {more > 0 && (
        <Button
          type="button"
          size="bare-xs"
          variant="text-action"
          className="pointer-events-auto"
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
          className="pointer-events-auto"
          aria-expanded={showsReading}
          onClick={() => setShowsReading((value) => !value)}
        >
          {localize('com_ui_access_reading', { count: reading.length })}
        </Button>
      )}
      {showsReading && (
        <p className="text-text-secondary wrap-anywhere">{reading.map(name).join(', ')}</p>
      )}
    </div>
  );
}
