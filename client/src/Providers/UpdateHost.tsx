import { useMemo } from 'react';
import { useRecoilValue } from 'recoil';
import type { ReactNode } from 'react';
import { UpdateHostContext, UpdateWatch } from '~/components/Update';
import store from '~/store';

/** Gives the update notice the app's own state, and starts listening for updates. */
export default function UpdateHost({ children }: { children: ReactNode }) {
  const userId = useRecoilValue(store.user)?.id;
  const saveDrafts = useRecoilValue(store.saveDrafts);
  const host = useMemo(() => ({ userId, saveDrafts }), [userId, saveDrafts]);
  return (
    <UpdateHostContext.Provider value={host}>
      <UpdateWatch />
      {children}
    </UpdateHostContext.Provider>
  );
}
