import { forwardRef } from 'react';
import { ThemeSelector } from '@librechat/client';
import type { CSSProperties, ReactNode } from 'react';
import { UpdateSignIn } from '~/components/Update';
import { cn } from '~/utils';

/**
 * The page every auth screen sits on: one centered 360px column on the page background, with the
 * theme selector in the corner. Without `top` the column is centered in the viewport; the auth
 * layout passes one so a screen keeps its place while its content loads.
 */
const AuthShell = forwardRef<
  HTMLDivElement,
  { children: ReactNode; top?: string; banner?: ReactNode; footer?: ReactNode }
>(function AuthShell({ children, top, banner, footer }, ref) {
  return (
    <div className="bg-surface-primary relative flex min-h-screen flex-col">
      {banner}
      <UpdateSignIn />
      <main
        className={cn(
          'flex grow flex-col items-center px-6 pb-16',
          top == null ? 'justify-center pt-16' : 'justify-start pt-(--auth-top)',
        )}
        style={top == null ? undefined : ({ '--auth-top': top } as CSSProperties)}
      >
        <div ref={ref} className="flex w-full max-w-90 flex-col items-center gap-8">
          {children}
        </div>
      </main>
      {footer}
      <div className="absolute inset-s-0 bottom-0 md:m-4">
        <ThemeSelector />
      </div>
    </div>
  );
});

export default AuthShell;
