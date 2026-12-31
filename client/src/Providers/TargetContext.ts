import { createContext, useContext } from 'react';
import type { LoadFailure } from '~/hooks/useLoadFailure';
import type useTarget from '~/hooks/Chat/target';

type Target = ReturnType<typeof useTarget>;

interface TargetContextValue
  extends Pick<Target, 'ready' | 'pending' | 'failed' | 'denied' | 'missing' | 'retry'> {
  /** Combined load failure for shared error cards; omitted by legacy stubs. */
  failure?: LoadFailure | null;
  /** The target of the chat itself. The other fields also cover a response added beside it. */
  selected?: Pick<Target, 'pending' | 'denied' | 'missing'>;
}

export const TargetContext = createContext<TargetContextValue>({
  ready: false,
  pending: true,
  failed: false,
  denied: false,
  missing: false,
  retry: () => {},
});

export const useTargetContext = () => useContext(TargetContext);
