import { lazy, Suspense } from 'react';
import { Spinner } from '@librechat/client';
import type { FollowChoiceProps } from '@librechat/chat/react';

const FollowChoice = lazy(() => import('./Follow'));

/** Few chats follow anything, so what asks for it loads with the first card that does. */
export const renderFollowChoice = (props: FollowChoiceProps) => (
  <Suspense fallback={<Spinner />}>
    <FollowChoice {...props} />
  </Suspense>
);
