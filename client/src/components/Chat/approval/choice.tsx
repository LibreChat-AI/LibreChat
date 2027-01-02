import { lazy, Suspense, useLayoutEffect } from 'react';
import { Spinner } from '@librechat/client';
import type { FollowChoiceProps } from '@librechat/chat/react';

const FollowChoice = lazy(() => import('./Follow'));

function Loading({ onReady }: Pick<FollowChoiceProps, 'onReady'>) {
  useLayoutEffect(() => {
    onReady?.(false);
  }, [onReady]);
  return <Spinner />;
}

/** Few chats follow anything, so what asks for it loads with the first card that does. */
export const renderFollowChoice = (props: FollowChoiceProps) => (
  <Suspense fallback={<Loading onReady={props.onReady} />}>
    <FollowChoice {...props} />
  </Suspense>
);
