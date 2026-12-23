import { Button, Spinner } from '@librechat/client';
import type { ReactNode } from 'react';
import { cn } from '~/utils';

/** Save, or Create for something not stored yet. The label and the spinner swap in place,
 *  so the button keeps its width while it works. In the bar it hides on a phone, where the
 *  same button sits within reach of the thumb. */
export function SaveButton({
  label,
  formId,
  saving,
  thumb = false,
  disabled = false,
}: {
  label: string;
  formId?: string;
  saving: boolean;
  thumb?: boolean;
  disabled?: boolean;
}) {
  /* With nothing to save the button rests as a quiet outline: a dimmed green reads as a
     muddy label on a dark page. It turns green as soon as there is something to save. */
  const idle = disabled && !saving;
  return (
    <Button
      variant={idle ? 'outline' : 'submit'}
      size="sm"
      className={thumb ? 'h-11 w-28' : 'min-w-20 max-sm:hidden'}
      type="submit"
      form={formId}
      disabled={saving || disabled}
      aria-busy={saving}
      aria-label={label}
      aria-keyshortcuts="Control+S Meta+S"
    >
      <span className="t-icon-swap" data-state={saving ? 'b' : 'a'} aria-hidden={false}>
        <span className="t-icon" data-icon="a">
          {label}
        </span>
        <span className="t-icon" data-icon="b">
          <Spinner className="icon-md" aria-hidden="true" />
        </span>
      </span>
    </Button>
  );
}

/** A phone keeps Save within reach of the thumb; the bar above keeps the rest. */
export function SaveBar({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div
      className={cn(
        'border-border-light bg-surface-primary-alt sticky bottom-0 z-10 flex items-center justify-end gap-3 border-t px-4 py-2 sm:hidden',
        className,
      )}
    >
      {children}
    </div>
  );
}
