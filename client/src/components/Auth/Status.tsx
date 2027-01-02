import { createContext, useContext, useLayoutEffect } from 'react';
import { Skeleton } from '@librechat/client';
import type { LucideIcon } from 'lucide-react';
import type { ReactNode, Ref } from 'react';
import { cn, manualLoginHref } from '~/utils';
import Logo from '~/components/Brand/Logo';

/** Set by the auth layout: a status screen brings its own mark and title, so while one is shown the
 *  layout drops the logo and heading it would otherwise draw above it. */
export const AuthHeadContext = createContext<((hidden: boolean) => void) | null>(null);

/** Drops the layout's logo and heading for as long as the calling screen is mounted, for a screen
 *  that opens with a head of its own. */
export function useHideAuthHead() {
  const hideHead = useContext(AuthHeadContext);
  useLayoutEffect(() => {
    hideHead?.(true);
    return () => hideHead?.(false);
  }, [hideHead]);
}

/** The round mark a status screen opens with, in place of the logo. */
export function StatusMark({
  icon: Icon,
  tone = 'neutral',
  children,
}: {
  icon?: LucideIcon;
  tone?: 'neutral' | 'success';
  children?: ReactNode;
}) {
  return (
    <div
      aria-hidden="true"
      className={cn(
        'bg-surface-secondary flex size-14 shrink-0 items-center justify-center rounded-full',
        tone === 'success' ? 'text-status-success' : 'text-text-primary',
      )}
    >
      {Icon ? <Icon className="size-6" strokeWidth={1.75} /> : children}
    </div>
  );
}

/** A text link of the auth screens, such as "Back to sign in". */
export function AuthLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a
      href={href}
      className="text-accent-primary hover:text-accent-primary-hover text-sm font-medium underline decoration-transparent underline-offset-2 transition-colors hover:decoration-current focus-visible:decoration-current"
    >
      {children}
    </a>
  );
}

/** Link back to the waiting sign-in page without triggering automatic provider redirect. */
export function SignInLink({ children }: { children: ReactNode }) {
  return <AuthLink href={manualLoginHref()}>{children}</AuthLink>;
}

/** Holds the place of a screen's fields and buttons while the config they depend on loads. */
export function AuthSkeleton({ rows = 4 }: { rows?: number }) {
  return (
    <div className="flex w-full flex-col gap-3" aria-hidden="true">
      {Array.from({ length: rows }, (_, row) => (
        <Skeleton key={row} className="h-12 w-full rounded-xl" />
      ))}
    </div>
  );
}

/** A screen's title and optional one-line description, as every auth screen sets them. */
export function AuthTitle({
  title,
  description,
  live = false,
  titleRef,
}: {
  title: ReactNode;
  description?: ReactNode;
  /** Announce a title that changes in place, such as a verification result. */
  live?: boolean;
  /** For a screen that replaces the page without a navigation and moves focus to its title. */
  titleRef?: Ref<HTMLHeadingElement>;
}) {
  return (
    <div className="flex w-full flex-col items-center gap-2 text-center">
      <h1
        ref={titleRef}
        tabIndex={titleRef ? -1 : undefined}
        aria-live={live ? 'polite' : undefined}
        aria-atomic={live ? true : undefined}
        className="text-text-primary text-2xl leading-8 font-semibold wrap-anywhere focus:outline-none"
      >
        {title}
      </h1>
      {description != null && (
        <p className="text-text-secondary text-1sm leading-5.5 wrap-anywhere">{description}</p>
      )}
    </div>
  );
}

/** Moves focus to a title as it mounts; module-level so its identity never changes. */
const focusOnMount = (node: HTMLHeadingElement | null) => node?.focus();

/**
 * A screen that reports where the user stands (a link sent, a password updated, a link expired)
 * rather than asking for input: a mark, a title, at most one line of description, and its
 * actions. Inside the auth layout it replaces the logo and heading for as long as it is shown.
 */
export default function AuthStatus({
  icon,
  tone,
  mark,
  brand = false,
  title,
  description,
  live,
  announce = false,
  titleRef,
  children,
}: {
  icon?: LucideIcon;
  tone?: 'neutral' | 'success';
  /** Drawn inside the mark instead of an icon, such as a spinner. */
  mark?: ReactNode;
  /** Opens with the deployment's logo instead of a mark, for a step of signing in itself. */
  brand?: boolean;
  title: ReactNode;
  description?: ReactNode;
  live?: boolean;
  /** Replaces a form the user just submitted: the title takes focus and is read out, since the
   *  control that had focus left with the form. */
  announce?: boolean;
  titleRef?: Ref<HTMLHeadingElement>;
  children?: ReactNode;
}) {
  useHideAuthHead();

  return (
    <div className="flex w-full flex-col items-center gap-8">
      <div className="flex w-full flex-col items-center gap-5">
        {brand ? (
          <div className="flex h-10 w-full items-center justify-center">
            <Logo className="h-full w-full" titleFallback />
          </div>
        ) : (
          <StatusMark icon={icon} tone={tone}>
            {mark}
          </StatusMark>
        )}
        <AuthTitle
          title={title}
          description={description}
          live={live || announce}
          titleRef={titleRef ?? (announce ? focusOnMount : undefined)}
        />
      </div>
      {children != null && (
        <div className="flex w-full flex-col items-center gap-2.5">{children}</div>
      )}
    </div>
  );
}
