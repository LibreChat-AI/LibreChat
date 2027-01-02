import { useCallback, useRef, useState } from 'react';
import { Button } from '@librechat/client';
import { ChevronLeft } from 'lucide-react';
import {
  useAskOtherLeaveGuards,
  LeaveHistoryGuard,
  useRegisterLeaveGuard,
  useUnloadGuard,
} from './guard';
import { WorkspaceSearch } from '~/components/Workspace/presentation';
import { cn } from '~/utils';
import Leave from './Leave';

/** The way back to the list, naming the item being edited. It asks before dropping
 *  unsaved edits. */
export default function Back({
  parent,
  backLabel,
  name,
  unsaved,
  sending,
  onLeave,
  onSaveAndLeave,
  canSave,
  isSaving,
  description,
  within,
  centered = false,
}: {
  /** What the list is called, shown beside the arrow. */
  parent: string;
  /** What the back control says to a screen reader. */
  backLabel: string;
  /** The item's name, already falling back to a placeholder when it has none. */
  name: string;
  unsaved: boolean;
  /** A running save holds all of the edits. */
  sending?: boolean;
  onLeave: () => void;
  /** Saves, then calls back once the save has landed. */
  onSaveAndLeave: (leave: () => void, onCancel?: () => void) => void;
  canSave?: boolean;
  isSaving?: boolean;
  /** What is lost by leaving, when it is not an agent's edits. */
  description?: string;
  /** A page inside the item. The way back leads to the item, whose edits stay as they are. */
  within?: { name: string; backLabel: string; onBack: () => void };
  /** Puts the slash in the middle between the two names, without the back button's own room. */
  centered?: boolean;
}) {
  const [asking, setAsking] = useState(false);
  /** Where leaving goes: back to the list, or a move asked for from outside the editor. */
  const [target, setTarget] = useState<{
    go: () => void;
    cancel?: () => void;
    reason?: 'restore';
  } | null>(null);
  const guard = useCallback((go: () => void, onCancel?: () => void, reason?: 'restore') => {
    setTarget({ go, cancel: onCancel, reason });
    setAsking(true);
  }, []);
  /* Registered while unsaved, so a route change from the sidebar or browser history asks here. */
  const guardId = useRegisterLeaveGuard(unsaved, guard, { sending });
  useUnloadGuard(unsaved, guardId);
  const askOthers = useAskOtherLeaveGuards(guardId);
  const leave = target?.go ?? onLeave;
  const backRef = useRef<HTMLButtonElement>(null);
  return (
    <>
      <WorkspaceSearch>
        <nav
          data-workspace-back=""
          aria-label={within ? name : parent}
          className="flex min-w-0 items-center gap-2"
        >
          <Button
            ref={backRef}
            type="button"
            variant="ghost"
            size="sm"
            className={cn('shrink-0', centered && 'md:-me-2')}
            aria-label={within?.backLabel ?? backLabel}
            onClick={() => {
              if (within != null) {
                within.onBack();
                return;
              }
              askOthers(() => {
                if (unsaved) {
                  guard(onLeave);
                } else {
                  onLeave();
                }
              });
            }}
          >
            <ChevronLeft className="size-4 rtl:-scale-x-100" aria-hidden="true" />
            <span className="max-w-48 truncate max-md:sr-only">{within ? name : parent}</span>
          </Button>
          <span
            className={cn('text-text-secondary max-md:hidden', centered && 'me-1')}
            aria-hidden="true"
          >
            /
          </span>
          <span
            aria-current="page"
            className="text-text-secondary max-md:text-text-primary truncate text-sm font-medium max-md:text-base max-md:font-semibold"
          >
            {within?.name ?? name}
          </span>
        </nav>
      </WorkspaceSearch>
      <LeaveHistoryGuard guardId={guardId} />
      <Leave
        keepEditing
        canSave={canSave}
        isSaving={isSaving}
        open={asking}
        onOpenChange={(open) => {
          setAsking(open);
          if (!open) {
            target?.cancel?.();
            setTarget(null);
          }
        }}
        triggerRef={backRef}
        restoring={target?.reason === 'restore'}
        description={description}
        onDiscard={() => {
          setAsking(false);
          const next = leave;
          setTarget(null);
          next();
        }}
        onSave={() => {
          setAsking(false);
          const next = leave;
          const cancel = target?.cancel;
          setTarget(null);
          if (cancel != null) {
            onSaveAndLeave(next, cancel);
          } else {
            onSaveAndLeave(next);
          }
        }}
      />
    </>
  );
}
