import { useEffect, useRef } from 'react';
import { ThemeSelector } from '@librechat/client';
import type { ReactNode } from 'react';

export default function SetupPage({ title, children }: { title: string; children: ReactNode }) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    heading.current?.focus();
  }, []);
  return (
    <main className="bg-surface-primary text-text-primary flex min-h-screen items-center justify-center px-4 py-8">
      <div className="flex w-full max-w-lg flex-col items-start gap-4">
        <h1 ref={heading} tabIndex={-1} className="text-2xl font-semibold tracking-tight">
          {title}
        </h1>
        {children}
        <ThemeSelector returnThemeOnly />
      </div>
    </main>
  );
}
