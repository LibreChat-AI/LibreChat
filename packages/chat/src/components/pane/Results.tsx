import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { QueryKeys } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { ToolContentQuery } from '../../react/host';
import type { ChatRootProps } from './Root';
import { ToolContentQueryContext } from '../../react/parts/disclosure';
import { backendId } from './backend';

export function Results({
  backend,
  sessionKey,
  children,
}: Pick<ChatRootProps, 'backend' | 'sessionKey' | 'children'>): ReactNode {
  const id = backendId(backend);
  const query = useMemo(() => {
    if (!backend?.getToolCallPart || sessionKey == null) return undefined;
    const load = backend.getToolCallPart.bind(backend);
    const usePart: ToolContentQuery = (params, options, revision) =>
      useQuery({
        queryKey: [QueryKeys.toolCallPart, id, sessionKey, params, revision],
        queryFn: ({ signal }) => load(params, signal),
        staleTime: Infinity,
        cacheTime: 0,
        ...options,
      });
    return usePart;
  }, [backend, id, sessionKey]);
  return (
    <ToolContentQueryContext.Provider key={JSON.stringify([id, sessionKey])} value={query}>
      {children}
    </ToolContentQueryContext.Provider>
  );
}
