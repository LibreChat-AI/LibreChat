import { useEffect, useMemo, useRef } from 'react';
import { QueryKeys } from 'librechat-data-provider';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import type { ToolContentQuery } from '../../react/host';
import type { ChatRootProps } from './Root';
import { ToolContentQueryContext, ToolContentScopeContext } from '../../react/parts/disclosure';
import { backendId } from './backend';

export function Results({
  backend,
  sessionKey,
  children,
}: Pick<ChatRootProps, 'backend' | 'sessionKey' | 'children'>): ReactNode {
  const id = backendId(backend);
  const client = useQueryClient();
  const scope = useMemo(() => [QueryKeys.toolCallPart, id, sessionKey], [id, sessionKey]);
  const previous = useRef(scope);
  useEffect(() => {
    if (previous.current === scope) return;
    client.removeQueries({ queryKey: previous.current });
    previous.current = scope;
  }, [client, scope]);

  const query = useMemo(() => {
    if (!backend?.getToolCallPart || sessionKey == null) return undefined;
    const load = backend.getToolCallPart.bind(backend);
    const usePart: ToolContentQuery = (params, options, revision) =>
      useQuery({
        queryKey: [...scope, params, revision],
        queryFn: ({ signal }) => load(params, signal),
        staleTime: Infinity,
        ...options,
      });
    return usePart;
  }, [backend, scope, sessionKey]);
  return (
    <ToolContentScopeContext.Provider value={JSON.stringify([id, sessionKey])}>
      <ToolContentQueryContext.Provider value={query}>{children}</ToolContentQueryContext.Provider>
    </ToolContentScopeContext.Provider>
  );
}
