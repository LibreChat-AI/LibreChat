import { useEffect, useId, useRef } from 'react';
import { X } from 'lucide-react';
import { Button } from '@librechat/client';
import type { TArtifactKind } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { TranslationKeys } from '~/hooks/useLocalize';
import useLocalize from '~/hooks/useLocalize';
import { cn } from '~/utils';

const KINDS: Record<TArtifactKind, TranslationKeys> = {
  html: 'com_ui_artifact_format_html',
  react: 'com_ui_artifact_format_react',
  document: 'com_ui_artifact_format_document',
  diagram: 'com_ui_artifact_format_diagram',
};

export interface ShellProps {
  title: string;
  kind?: TArtifactKind;
  /** Left out where this is a page of its own: there is then nothing to go back to. */
  onClose?: () => void;
  /** Leaves the focus where it is. Set where the panel opened without being asked for. */
  quiet?: boolean;
  /** Between the title and the close button. */
  actions?: ReactNode;
  /** Before the title. */
  lead?: ReactNode;
  children: ReactNode;
}

/** The panel around an artifact: its title, the way to close it, and where the focus goes. */
export default function Shell({
  title,
  kind,
  onClose,
  quiet = false,
  actions,
  lead,
  children,
}: ShellProps) {
  const localize = useLocalize();
  const heading = useRef<HTMLHeadingElement>(null);
  const headingId = useId();
  const Heading = onClose ? 'h2' : 'h1';
  const Section = onClose ? 'section' : 'main';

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
    <Section
      aria-labelledby={headingId}
      onKeyDown={(event) => {
        /** Keys pressed in a menu or dialog of the panel arrive here too, from outside of it. */
        const isInside = event.target instanceof Node && event.currentTarget.contains(event.target);
        if (event.key === 'Escape' && isInside && !event.defaultPrevented) {
          onClose?.();
        }
      }}
      className="bg-surface-primary text-text-primary @container/exhibit flex h-full w-full flex-col overflow-hidden"
    >
      <header
        className={cn(
          'border-border-light bg-surface-primary-alt flex h-13 shrink-0 items-center gap-3 border-b px-3',
          /** On a phone, a page has a second row, so that the title is not lost between buttons. */
          !onClose && '@max-md/exhibit:h-auto @max-md/exhibit:flex-wrap @max-md/exhibit:gap-y-0',
        )}
      >
        {lead}
        <Heading
          id={headingId}
          ref={heading}
          tabIndex={-1}
          className={cn(
            'min-w-0 truncate text-sm font-semibold focus-visible:outline-hidden',
            !onClose && '@max-md/exhibit:flex-1 @max-md/exhibit:py-3',
          )}
        >
          {title}
        </Heading>
        {kind && (
          <span className="text-text-secondary shrink-0 text-xs @max-md/exhibit:hidden">
            {localize(KINDS[kind])}
          </span>
        )}
        <div
          className={cn(
            'ms-auto flex shrink-0 items-center gap-1',
            !onClose && '@max-md/exhibit:basis-full @max-md/exhibit:justify-end',
          )}
        >
          {/* A panel beside a narrow chat can get so small that only the way out fits. */}
          <div className="flex items-center gap-1 @max-3xs/exhibit:hidden">{actions}</div>
          {onClose && (
            <Button
              size="icon"
              variant="ghost"
              onClick={onClose}
              className="size-9"
              aria-label={localize('com_ui_artifact_close')}
            >
              <X className="size-4" aria-hidden="true" />
            </Button>
          )}
        </div>
      </header>
      {children}
    </Section>
  );
}
