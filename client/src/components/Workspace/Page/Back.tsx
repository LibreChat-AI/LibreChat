import { useRef, useState } from 'react';
import { Button } from '@librechat/client';
import { ChevronLeft } from 'lucide-react';
import { WorkspaceSearch } from '~/components/Workspace/presentation';
import { useUnloadGuard } from './guard';
import Leave from './Leave';

/** The way back to the list, naming the item being edited. It asks before dropping
 *  unsaved edits. */
export default function Back({
  parent,
  backLabel,
  name,
  unsaved,
  onLeave,
  onSaveAndLeave,
  description,
}: {
  /** What the list is called, shown beside the arrow. */
  parent: string;
  /** What the back control says to a screen reader. */
  backLabel: string;
  /** The item's name, already falling back to a placeholder when it has none. */
  name: string;
  unsaved: boolean;
  onLeave: () => void;
  /** Saves, then calls back once the save has landed. */
  onSaveAndLeave: (leave: () => void) => void;
  /** What is lost by leaving, when it is not an agent's edits. */
  description?: string;
}) {
  useUnloadGuard(unsaved);
  const [asking, setAsking] = useState(false);
  const backRef = useRef<HTMLButtonElement>(null);
  return (
    <>
      <WorkspaceSearch>
        <nav aria-label={parent} className="flex min-w-0 items-center gap-2">
          <Button
            ref={backRef}
            type="button"
            variant="ghost"
            size="sm"
            className="shrink-0"
            aria-label={backLabel}
            onClick={() => (unsaved ? setAsking(true) : onLeave())}
          >
            <ChevronLeft className="size-4 rtl:-scale-x-100" aria-hidden="true" />
            <span className="max-md:sr-only">{parent}</span>
          </Button>
          <span className="text-text-secondary max-md:hidden" aria-hidden="true">
            /
          </span>
          <span
            aria-current="page"
            className="text-text-secondary max-md:text-text-primary truncate text-sm font-medium max-md:text-base max-md:font-semibold"
          >
            {name}
          </span>
        </nav>
      </WorkspaceSearch>
      <Leave
        open={asking}
        onOpenChange={setAsking}
        triggerRef={backRef}
        description={description}
        onDiscard={() => {
          setAsking(false);
          onLeave();
        }}
        onSave={() => {
          setAsking(false);
          onSaveAndLeave(onLeave);
        }}
      />
    </>
  );
}
