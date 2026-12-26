import { useState } from 'react';
import { useAtomValue } from 'jotai';
import { X, RefreshCw } from 'lucide-react';
import {
  Button,
  Popover,
  TooltipAnchor,
  PopoverPortal,
  PopoverContent,
  PopoverTrigger,
} from '@librechat/client';
import useDirection, { inlineSide } from '~/hooks/Nav/useDirection';
import useUpdateNotice from './useUpdateNotice';
import { changedAtom } from './state';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

interface LineProps {
  className?: string;
}

interface ButtonProps {
  /** The labeled rail: the sentence beside the icon. */
  labels?: boolean;
  /** The chat's top bar on small screens. */
  header?: boolean;
}

function Line({ className }: LineProps) {
  const localize = useLocalize();
  const { visible, title, update, later } = useUpdateNotice();
  if (!visible) {
    return null;
  }
  return (
    <div
      role="group"
      aria-label={title}
      data-testid="update-line"
      className={cn(
        'border-border-light bg-surface-primary flex min-h-11 shrink-0 items-center gap-1 rounded-xl border ps-3 pe-1.5',
        className,
      )}
    >
      <span className="text-text-primary min-w-0 flex-1 truncate text-sm" title={title}>
        {title}
      </span>
      <Button size="sm" variant="outline" onClick={update}>
        {localize('com_ui_update')}
      </Button>
      <Button
        size="icon-button-sm"
        variant="quiet"
        aria-label={localize('com_ui_update_later')}
        onClick={later}
      >
        <X className="size-4" aria-hidden="true" />
      </Button>
    </div>
  );
}

function IconButton({ labels = false, header = false }: ButtonProps) {
  const localize = useLocalize();
  const end = inlineSide(useDirection(), 'end');
  const [open, setOpen] = useState(false);
  const { visible, title, update, later } = useUpdateNotice();
  if (!visible) {
    return null;
  }

  const trigger = (
    <PopoverTrigger asChild>
      <Button
        variant={header ? 'header-action' : 'nav'}
        size={labels ? 'nav-row' : 'icon'}
        aria-label={title}
        data-testid={header ? 'header-update-button' : 'update-button'}
        className={cn('relative shrink-0', labels && 'w-full', !labels && !header && 'size-9')}
      >
        <span className="relative shrink-0">
          <RefreshCw className={header ? 'size-4' : 'size-5'} aria-hidden="true" />
          <span
            className={cn(
              'bg-status-info absolute -inset-e-1 -top-1 size-2 rounded-full ring-2',
              header ? 'ring-surface-primary' : 'ring-surface-sidebar',
            )}
          />
        </span>
        {labels && <span className="min-w-0 truncate">{title}</span>}
      </Button>
    </PopoverTrigger>
  );

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <TooltipAnchor
        side={header ? 'bottom' : end}
        description={title}
        enabled={!labels && !open}
        render={trigger}
      />
      <PopoverPortal>
        <PopoverContent
          side={header ? 'bottom' : end}
          align="end"
          sideOffset={8}
          collisionPadding={12}
          aria-label={title}
          className="w-72 max-w-(--radix-popover-content-available-width)"
        >
          <div className="p-3.5">
            <p className="text-sm font-medium">{title}</p>
            <p className="text-text-secondary mt-0.5 text-sm">
              {localize('com_ui_update_notice_description')}
            </p>
            <div className="mt-3 flex gap-1.5">
              <Button size="sm" variant="outline-tray" onClick={update}>
                {localize('com_ui_update')}
              </Button>
              <Button size="sm" variant="quiet" onClick={later}>
                {localize('com_ui_update_later')}
              </Button>
            </div>
          </div>
        </PopoverContent>
      </PopoverPortal>
    </Popover>
  );
}

function SignIn() {
  const localize = useLocalize();
  const { visible, title, update } = useUpdateNotice();
  if (!visible) {
    return null;
  }
  return (
    <div className="pointer-events-none absolute inset-x-0 top-4 z-10 flex justify-center px-4">
      <p
        data-testid="update-sign-in"
        className="border-border-light bg-surface-primary text-text-secondary pointer-events-auto flex flex-wrap items-center justify-center gap-x-1.5 rounded-2xl border px-4 py-2 text-sm"
      >
        <span>{title}.</span>
        <Button variant="link" size="bare" onClick={update}>
          {localize('com_ui_update_reload_page')}
        </Button>
      </p>
    </div>
  );
}

/** Nothing changed is the usual case, and then none of these reads any other state. */
const useChanged = () => useAtomValue(changedAtom);

/** The notice as one line, for the foot of an open chat list beside the account icon. */
export function UpdateLine(props: LineProps) {
  return useChanged() ? <Line {...props} /> : null;
}

/** The notice as an icon with a dot where a line has no room; it opens the same two choices. */
export function UpdateButton(props: ButtonProps) {
  return useChanged() ? <IconButton {...props} /> : null;
}

/** The notice on the sign-in screens: nothing typed yet, so a link to reload is all it needs. */
export function UpdateSignIn() {
  return useChanged() ? <SignIn /> : null;
}
