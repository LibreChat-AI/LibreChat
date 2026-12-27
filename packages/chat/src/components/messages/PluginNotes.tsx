import { useId, useMemo, useState } from 'react';
import { cn, useLocalize } from '@librechat/client';
import { ChevronDown, Puzzle, ScrollText } from 'lucide-react';
import type { PluginNote } from 'librechat-data-provider';
import type { ReactElement } from 'react';
import useExpandCollapse from '../parts/useExpandCollapse';

/** Notes per plugin, in the order the model read them. */
const groupNotes = (notes: readonly PluginNote[]): Array<[plugin: string, texts: string[]]> => {
  const groups = new Map<string, string[]>();
  for (const { plugin, text } of notes) {
    const texts = groups.get(plugin);
    if (texts == null) {
      groups.set(plugin, [text]);
    } else {
      texts.push(text);
    }
  }
  return [...groups];
};

function Note({ plugin, texts }: { plugin: string; texts: string[] }): ReactElement {
  const localize = useLocalize();
  const panelId = useId();
  const [open, setOpen] = useState(false);
  const { ref: panelRef } = useExpandCollapse(open);

  return (
    <div className="flex max-w-full min-w-0 flex-col items-end">
      <button
        type="button"
        onClick={() => setOpen((shown) => !shown)}
        aria-expanded={open}
        aria-controls={panelId}
        className="text-text-secondary hover:text-text-primary focus-visible:ring-text-primary flex min-h-8 max-w-full items-center gap-2 rounded-md px-1 text-start text-sm transition-colors focus-visible:ring-2 focus-visible:outline-hidden"
      >
        <Puzzle className="size-4 shrink-0" aria-hidden="true" />
        <span className="min-w-0 wrap-anywhere">
          {localize('com_ui_plugin_added_note', { 0: plugin })}
        </span>
        <ChevronDown
          className={cn(
            'size-4 shrink-0 transition-transform duration-200 ease-out motion-reduce:transition-none',
            open && 'rotate-180',
          )}
          aria-hidden="true"
        />
      </button>
      <div id={panelId} className="part-expand max-w-full" data-expanded={open} aria-hidden={!open}>
        <div ref={panelRef} className="min-w-0 overflow-hidden">
          <div className="border-border-medium text-text-primary mt-1 flex items-start gap-3 rounded-xl border px-4 py-3 text-start text-sm">
            <ScrollText className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <div className="min-w-0">
              <p className="font-semibold">{localize('com_ui_plugin_note_heading')}</p>
              <p className="wrap-anywhere whitespace-pre-wrap">{texts.join('\n\n')}</p>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

/** One quiet line per plugin that added something to a message. It opens to what the model read. */
export default function PluginNotes({
  notes,
  className,
}: {
  notes?: readonly PluginNote[] | null;
  className?: string;
}): ReactElement | null {
  const groups = useMemo(() => groupNotes(notes ?? []), [notes]);
  if (groups.length === 0) {
    return null;
  }
  return (
    <div
      data-testid="plugin-notes"
      className={cn('flex max-w-full min-w-0 flex-col items-end', className)}
    >
      {groups.map(([plugin, texts]) => (
        <Note key={plugin} plugin={plugin} texts={texts} />
      ))}
    </div>
  );
}
