import { Label } from '@librechat/client';
import { cn } from '~/utils';

const labelClass = 'text-sm font-medium';

/** Marks a field the page cannot be saved without. The input carries the same fact for
 *  assistive technology, so the mark itself is decoration. */
export function Required() {
  return (
    <span className="text-status-error ms-1" aria-hidden="true">
      *
    </span>
  );
}

/** A page field's label line. Its validation message shares the line, on the end side,
 *  so showing or clearing it never moves the field or anything below. */
export function FieldLabel({
  htmlFor,
  id,
  label,
  required = false,
  error,
  errorId,
}: {
  htmlFor: string;
  id?: string;
  label: string;
  required?: boolean;
  error?: string;
  errorId?: string;
}) {
  return (
    <div className="flex min-w-0 items-baseline justify-between gap-3">
      <Label id={id} htmlFor={htmlFor} className={cn(labelClass, 'min-w-0')}>
        {label}
        {required && <Required />}
      </Label>
      {error != null && (
        <span
          id={errorId}
          role="alert"
          title={error}
          className="text-status-error max-w-[70%] shrink-0 truncate text-xs"
        >
          {error}
        </span>
      )}
    </div>
  );
}
