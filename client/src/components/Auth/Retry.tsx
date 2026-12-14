import { useRef, useEffect } from 'react';
import { Button } from '@librechat/client';
import useLocalize from '~/hooks/useLocalize';

function Retry({
  onRetry,
  onSignInAgain,
  isRetrying = false,
}: {
  onRetry: () => void;
  onSignInAgain: () => void;
  isRetrying?: boolean;
}) {
  const localize = useLocalize();
  const headingRef = useRef<HTMLHeadingElement>(null);

  /** The screen replaces the page without a navigation, so move focus to it to have it read. */
  useEffect(() => {
    headingRef.current?.focus();
  }, []);

  return (
    <div className="bg-surface-primary flex min-h-screen flex-col items-center justify-center p-6 text-center">
      <h1
        ref={headingRef}
        tabIndex={-1}
        className="text-text-primary mb-2 text-xl font-semibold focus:outline-none"
      >
        {localize('com_auth_session_check_unavailable_title')}
      </h1>
      <p className="text-text-secondary mb-6 max-w-sm text-sm">
        {localize('com_auth_session_check_unavailable_body')}
      </p>
      <div className="flex flex-col items-center gap-3">
        <Button type="button" variant="submit" onClick={onRetry} disabled={isRetrying}>
          {isRetrying
            ? localize('com_auth_session_check_retrying')
            : localize('com_auth_session_check_retry')}
        </Button>
        <Button type="button" variant="outline" onClick={onSignInAgain}>
          {localize('com_auth_session_check_sign_in_again')}
        </Button>
      </div>
      {/* Always rendered, so a screen reader announces the change when a retry starts. */}
      <div role="status" className="sr-only">
        {isRetrying ? localize('com_auth_session_check_retrying') : ''}
      </div>
    </div>
  );
}

export default Retry;
