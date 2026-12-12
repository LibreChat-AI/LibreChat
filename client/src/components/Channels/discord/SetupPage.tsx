import { useEffect, useRef } from 'react';
import { ThemeSelector } from '@librechat/client';
import type { ReactNode } from 'react';
import { useGetStartupConfig } from '~/data-provider';
import Logo from '~/components/Brand/Logo';

/** The Discord install and result pages, in the same branded card as the account link page. */
export default function SetupPage({
  title,
  children,
  actions,
}: {
  title: string;
  children: ReactNode;
  /** One row of buttons under the content, the primary action last. */
  actions?: ReactNode;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const { data: config } = useGetStartupConfig();
  useEffect(() => {
    heading.current?.focus();
  }, []);
  return (
    <main className="bg-surface-primary text-text-primary flex min-h-screen flex-col items-center justify-center px-4 py-8">
      <div className="w-full max-w-lg">
        <div className="mb-6 flex items-center justify-center gap-2.5">
          <Logo className="size-7" alt="" />
          <span className="text-lg font-semibold">{config?.appTitle}</span>
        </div>
        <section
          aria-labelledby="discord-setup-title"
          className="border-border-light bg-surface-secondary flex flex-col gap-5 rounded-2xl border p-6 shadow-sm sm:p-7"
        >
          <h1
            id="discord-setup-title"
            ref={heading}
            tabIndex={-1}
            className="text-2xl font-semibold tracking-tight text-balance focus:outline-none"
          >
            {title}
          </h1>
          {children}
          {actions != null && (
            <div className="flex flex-wrap items-center justify-end gap-2 pt-1 empty:hidden">
              {actions}
            </div>
          )}
        </section>
        <div className="mt-6 flex justify-center">
          <ThemeSelector returnThemeOnly />
        </div>
      </div>
    </main>
  );
}
