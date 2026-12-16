import { useEffect, useId, useRef } from 'react';
import { X } from 'lucide-react';
import { Button } from '@librechat/client';
import type { TArtifactKind } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { TranslationKeys } from '~/hooks/useLocalize';
import useLocalize from '~/hooks/useLocalize';

const KINDS: Record<TArtifactKind, TranslationKeys> = {
  html: 'com_ui_artifact_format_html',
  react: 'com_ui_artifact_format_react',
  document: 'com_ui_artifact_format_document',
  diagram: 'com_ui_artifact_format_diagram',
};

export interface ShellProps {
  title: string;
  kind?: TArtifactKind;
  onClose: () => void;
  /** Leaves the focus where it is. Set where the panel opened without being asked for. */
  quiet?: boolean;
  /** Between the title and the close button. */
  actions?: ReactNode;
  children: ReactNode;
}

/** The panel around an artifact: its title, the way to close it, and where the focus goes. */
export default function Shell({
  title,
  kind,
  onClose,
  quiet = false,
  actions,
  children,
}: ShellProps) {
  const localize = useLocalize();
  const heading = useRef<HTMLHeadingElement>(null);
  const headingId = useId();

  /** Read when the panel opens. What changes later is not another opening. */
  const isQuiet = useRef(quiet);
  useEffect(() => {
    const opener = document.activeElement;
    if (!isQuiet.current) {
      heading.current?.focus();
    }
    return () => {
      /** Only the focus that went away with the panel. A person who is elsewhere stays there. */
      const isLost = document.activeElement === null || document.activeElement === document.body;
      if (isLost && opener instanceof HTMLElement && opener.isConnected) {
        opener.focus();
      }
    };
  }, []);

  return (
    <section
      aria-labelledby={headingId}
      onKeyDown={(event) => {
        /** Keys pressed in a menu or dialog of the panel arrive here too, from outside of it. */
        const isInside = event.target instanceof Node && event.currentTarget.contains(event.target);
        if (event.key === 'Escape' && isInside && !event.defaultPrevented) {
          onClose();
        }
      }}
      className="bg-surface-primary text-text-primary @container/exhibit flex h-full w-full flex-col overflow-hidden"
    >
      <header className="border-border-light bg-surface-primary-alt flex h-13 shrink-0 items-center gap-3 border-b px-3">
        <h2
          id={headingId}
          ref={heading}
          tabIndex={-1}
          className="min-w-0 truncate text-sm font-semibold focus-visible:outline-hidden"
        >
          {title}
        </h2>
        {kind && (
          <span className="text-text-secondary shrink-0 text-xs @max-sm/exhibit:hidden">
            {localize(KINDS[kind])}
          </span>
        )}
        <div className="ms-auto flex shrink-0 items-center gap-1">
          {/* A panel beside a narrow chat can get so small that only the way out fits. */}
          <div className="flex items-center gap-1 @max-3xs/exhibit:hidden">{actions}</div>
          <Button
            size="icon"
            variant="ghost"
            onClick={onClose}
            className="size-9"
            aria-label={localize('com_ui_artifact_close')}
          >
            <X className="size-4" aria-hidden="true" />
          </Button>
        </div>
      </header>
      {children}
    </section>
  );
}
