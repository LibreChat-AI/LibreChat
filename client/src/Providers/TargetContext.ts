import { createContext, useContext } from 'react';
import type useTarget from '~/hooks/Chat/target';

type TargetReadiness = Pick<
  ReturnType<typeof useTarget>,
  'ready' | 'pending' | 'failed' | 'denied' | 'missing' | 'retry'
>;

type PrimaryTargetState = Pick<TargetReadiness, 'pending' | 'failed' | 'denied' | 'missing'>;

export const TargetContext = createContext<TargetReadiness & { primary?: PrimaryTargetState }>({
  ready: false,
  pending: true,
  failed: false,
  denied: false,
  missing: false,
  retry: () => {},
});

export const useTargetContext = () => useContext(TargetContext);
