import { useState } from 'react';
import { Building2, User } from 'lucide-react';
import { resolveAppUrl } from 'librechat-data-provider';
import { Alert, Spinner, labelVariants } from '@librechat/client';
import type { ReactNode } from 'react';
import { cn } from '~/utils';

/** When the action needs its own row, reclaim the alert icon and gap below the message. */
export const recovery =
  'contents @max-[10rem]:-ms-7 @max-[10rem]:mt-2 @max-[10rem]:flex @max-[10rem]:justify-end @max-[10rem]:empty:hidden @max-[10rem]:*:h-auto @max-[10rem]:*:min-h-theme-button-sm @max-[10rem]:*:max-w-full @max-[10rem]:*:gap-1 @max-[10rem]:*:p-1 @max-[10rem]:*:wrap-anywhere @max-[10rem]:*:whitespace-normal';

/** A warning card with its label and action on the first row, and any status or error full-width below. */
export function Notice({
  title,
  text,
  action,
  message,
  status,
}: {
  title?: ReactNode;
  text: ReactNode;
  action?: ReactNode;
  message?: ReactNode;
  status?: ReactNode;
}) {
  return (
    <Alert variant="warning" className="@container">
      <div className="flex flex-col gap-1.5">
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <div className="min-w-28 flex-1 wrap-anywhere @max-[10rem]:min-w-0 @max-[10rem]:basis-full">
            {title != null && <div className="font-medium">{title}</div>}
            <span>{text}</span>
          </div>
          {action != null && (
            <div className="shrink-0 empty:hidden @max-[10rem]:w-full">
              <div className={recovery}>{action}</div>
            </div>
          )}
        </div>
        {message != null && (
          <div role="alert" className="wrap-anywhere">
            {message}
          </div>
        )}
        {status != null && (
          <div role="status" className="wrap-anywhere">
            {status}
          </div>
        )}
      </div>
    </Alert>
  );
}

/** One part of a provider's window: what it is, what it does in one line, and what is in it. */
export function Part({
  id,
  title,
  about,
  action,
  children,
}: {
  /** Names the part's own actions, together with their labels. */
  id?: string;
  title: string;
  about?: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-2.5">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3
            id={id}
            className={
              about
                ? 'text-text-primary text-sm font-medium'
                : labelVariants({ variant: 'section' })
            }
          >
            {title}
          </h3>
          {about && <p className="text-text-secondary text-xs">{about}</p>}
        </div>
        {action}
      </div>
      {children}
    </section>
  );
}

/** One account or organization: its picture, its name with what is off about it, its actions. */
export function Line({
  id,
  picture,
  healthy,
  name,
  note,
  muted = false,
  live = false,
  children,
}: {
  /** Names the actions of the line, through `aria-labelledby` or `aria-describedby`. */
  id?: string;
  picture: ReactNode;
  healthy?: boolean;
  name: ReactNode;
  note?: ReactNode;
  /** The name says what is missing rather than who is there. */
  muted?: boolean;
  /** Announces the name and the note as they change. */
  live?: boolean;
  children?: ReactNode;
}) {
  return (
    <div className="flex min-h-9 flex-wrap items-center gap-x-3 gap-y-2">
      <span className="relative shrink-0">
        {picture}
        {healthy != null && (
          <span
            aria-hidden
            className={cn(
              'ring-surface-dialog absolute end-0 bottom-0 size-2.5 rounded-full ring-2',
              healthy ? 'bg-status-success' : 'bg-status-warning',
            )}
          />
        )}
      </span>
      <div className="min-w-24 flex-1" role={live ? 'status' : undefined}>
        <p
          id={id}
          className={cn(
            'text-sm break-words',
            healthy != null && 'font-semibold',
            muted ? 'text-text-secondary' : 'text-text-primary',
          )}
        >
          {name}
        </p>
        {note != null && <p className="text-text-secondary text-xs break-words">{note}</p>}
      </div>
      <span className="ms-auto flex flex-wrap items-center justify-end gap-2">{children}</span>
    </div>
  );
}

const shape = (square: boolean) => (square ? 'rounded-md' : 'rounded-full');

/** The picture of a person (round) or an organization (square), or initials without one. */
export function Picture({
  name,
  avatar,
  square = false,
  dim = false,
}: {
  name: string;
  avatar?: string;
  square?: boolean;
  /** Fades the picture of what is not working. Initials keep their contrast. */
  dim?: boolean;
}) {
  const [failed, setFailed] = useState<string>();
  const src = resolveAppUrl(avatar);
  return (
    <span
      aria-hidden="true"
      className={cn(
        'bg-surface-tertiary text-text-secondary flex size-10 shrink-0 items-center justify-center overflow-hidden text-sm font-semibold uppercase',
        shape(square),
      )}
    >
      {src != null && src !== failed ? (
        <img
          src={src}
          alt=""
          referrerPolicy="no-referrer"
          className={cn('size-full object-cover', dim && 'opacity-50 grayscale')}
          onError={() => setFailed(src)}
        />
      ) : (
        name.replace(/^[@#]/, '').slice(0, 2)
      )}
    </span>
  );
}

/** The place something takes once it is connected. */
export function Blank({ square = false, busy = false }: { square?: boolean; busy?: boolean }) {
  const Icon = square ? Building2 : User;
  return (
    <span
      aria-hidden="true"
      className={cn(
        'border-border-heavy text-text-tertiary flex size-8 shrink-0 items-center justify-center border border-dashed',
        shape(square),
      )}
    >
      {busy ? <Spinner className="size-4" /> : <Icon className="size-4" />}
    </span>
  );
}
