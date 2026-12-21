import { useRef, useEffect } from 'react';
import { CloudOff } from 'lucide-react';
import { Button } from '@librechat/client';
import useLocalize from '~/hooks/useLocalize';
import AuthStatus from './Status';
import AuthShell from './Shell';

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
    <AuthShell>
      <AuthStatus
        icon={CloudOff}
        titleRef={headingRef}
        title={localize('com_auth_session_check_unavailable_title')}
        description={localize('com_auth_try_again_moment')}
      >
        <Button
          type="button"
          variant="submit"
          shape="soft"
          size="auth"
          className="w-full"
          onClick={onRetry}
          disabled={isRetrying}
        >
          {isRetrying
            ? localize('com_auth_session_check_retrying')
            : localize('com_auth_session_check_retry')}
        </Button>
        <Button
          type="button"
          variant="outline"
          shape="soft"
          size="auth"
          className="w-full"
          onClick={onSignInAgain}
        >
          {localize('com_auth_session_check_sign_in_again')}
        </Button>
      </AuthStatus>
      {/* Always rendered, so a screen reader announces the change when a retry starts. */}
      <div role="status" className="sr-only">
        {isRetrying ? localize('com_auth_session_check_retrying') : ''}
      </div>
    </AuthShell>
  );
}

export default Retry;
