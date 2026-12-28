import { useLocation } from 'react-router-dom';
import type { MouseEvent, RefObject } from 'react';
import { mainTextareaId } from '~/common';
import { useLocalize } from '~/hooks';

/** The first stop of the keyboard: past the whole sidebar, straight to the composer in a chat and
 *  to the page anywhere else. Drawn only while it has focus. */
export default function SkipLink({ paneRef }: { paneRef: RefObject<HTMLElement> }) {
  const localize = useLocalize();
  const { pathname } = useLocation();
  const isChat = pathname.startsWith('/c/');

  const skip = (event: MouseEvent) => {
    event.preventDefault();
    /** A chat the reader cannot continue has no composer. */
    const composer = isChat ? document.getElementById(mainTextareaId) : null;
    (composer ?? paneRef.current)?.focus();
  };

  return (
    <a
      href={isChat ? `#${mainTextareaId}` : '#main-content'}
      onClick={skip}
      className="border-border-medium bg-surface-primary text-text-primary focus:ring-text-primary sr-only z-50 rounded-lg border text-sm font-medium shadow-lg outline-hidden focus:not-sr-only focus:fixed focus:start-2 focus:top-2 focus:px-3 focus:py-2 focus:ring-2"
    >
      {localize(isChat ? 'com_nav_skip_to_composer' : 'com_nav_skip_to_content')}
    </a>
  );
}
