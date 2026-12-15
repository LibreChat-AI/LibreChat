import { useEffect, useId, useRef } from 'react';
import { X } from 'lucide-react';
import { Button, Spinner } from '@librechat/client';
import type { TArtifactKind } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks/useLocalize';
import useLocalize from '~/hooks/useLocalize';
import Notice from './Notice';
import Frame from './Frame';

const KINDS: Record<TArtifactKind, TranslationKeys> = {
  html: 'com_ui_artifact_format_html',
  react: 'com_ui_artifact_format_react',
  document: 'com_ui_artifact_format_document',
  diagram: 'com_ui_artifact_format_diagram',
};

/** Where the version can be seen. `gone` covers no access too: the server does not say which. */
export type ArtifactAddress =
  | { status: 'loading' }
  | { status: 'ready'; url: string; expiresAt: number }
  | { status: 'gone' }
  | { status: 'error' };

export interface ViewerProps {
  artifactId: string;
  version: number;
  title: string;
  kind: TArtifactKind;
  address: ArtifactAddress;
  /** Asks for the address again. Resolves once `address` holds the answer. */
  onRenew: () => Promise<unknown>;
  onClose: () => void;
}

/** The panel that shows one version of a standalone artifact, read-only. */
export default function Viewer({
  artifactId,
  version,
  title,
  kind,
  address,
  onRenew,
  onClose,
}: ViewerProps) {
  const localize = useLocalize();
  const heading = useRef<HTMLHeadingElement>(null);
  const headingId = useId();

  useEffect(() => {
    const opener = document.activeElement;
    heading.current?.focus();
    return () => {
      if (opener instanceof HTMLElement && opener.isConnected) {
        opener.focus();
      }
    };
  }, []);

  return (
    <section
      aria-labelledby={headingId}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !event.defaultPrevented) {
          onClose();
        }
      }}
      className="bg-surface-primary text-text-primary flex h-full w-full flex-col overflow-hidden"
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
        <span className="text-text-secondary shrink-0 text-xs">{localize(KINDS[kind])}</span>
        <Button
          size="icon"
          variant="ghost"
          onClick={onClose}
          className="ms-auto size-9 shrink-0"
          aria-label={localize('com_ui_artifact_close')}
        >
          <X className="size-4" aria-hidden="true" />
        </Button>
      </header>
      {address.status === 'ready' ? (
        <Frame
          key={`${artifactId}:${version}`}
          title={title}
          url={address.url}
          expiresAt={address.expiresAt}
          onRenew={onRenew}
        />
      ) : (
        <div className="min-h-0 flex-1">
          {address.status === 'loading' && (
            <div
              role="status"
              className="text-text-secondary flex h-full items-center justify-center gap-2 text-sm"
            >
              <Spinner className="size-4" aria-hidden="true" />
              {localize('com_ui_exhibit_loading')}
            </div>
          )}
          {address.status === 'gone' && <Notice reason="gone" />}
          {address.status === 'error' && <Notice reason="error" onRetry={() => void onRenew()} />}
        </div>
      )}
    </section>
  );
}
