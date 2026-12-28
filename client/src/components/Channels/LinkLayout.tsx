import { ThemeSelector } from '@librechat/client';
import type { ReactNode } from 'react';
import { useGetStartupConfig } from '~/data-provider';
import Logo from '~/components/Brand/Logo';

export default function LinkLayout({
  children,
  titleId,
  appTitle,
}: {
  children: ReactNode;
  titleId?: string;
  appTitle?: string;
}) {
  const { data } = useGetStartupConfig();
  return (
    <main
      className="bg-surface-primary text-text-primary relative flex min-h-screen flex-col items-center justify-center px-6 py-16"
      aria-labelledby={titleId}
    >
      <div className="w-full max-w-lg">
        <div className="mb-6 flex items-center justify-center gap-2.5">
          <Logo className="size-7" alt="" />
          <span className="text-lg font-semibold">{appTitle ?? data?.appTitle ?? 'LibreChat'}</span>
        </div>
        <section className="text-sm leading-6">{children}</section>
      </div>
      <div className="absolute inset-s-0 bottom-0 md:m-4">
        <ThemeSelector />
      </div>
    </main>
  );
}
