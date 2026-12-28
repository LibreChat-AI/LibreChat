import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { dataService, QueryKeys } from 'librechat-data-provider';
import { getResponseStatus, isNotFoundError } from '~/utils/errors';

/** What a member's requests about a project answer once it is gone or their role has changed. */
const isAccessAnswer = (error: unknown): boolean => {
  const status = getResponseStatus(error);
  return status === 403 || status === 404;
};

/**
 * Asks for an open project again when another request about it is refused, so the page learns
 * that it was deleted, or that the person was removed or made a viewer. The project's own lookup
 * decides what that means; a server or network failure changes nothing.
 */
export default function useProjectRecheck(projectId: string): void {
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!projectId) {
      return;
    }
    const recheck = () => {
      /* A missing project stays missing, so only other failures are worth asking again. */
      queryClient
        .fetchQuery([QueryKeys.project, projectId], () => dataService.getProjectById(projectId), {
          staleTime: 0,
          retry: (failures, error) => !isNotFoundError(error) && failures < 3,
        })
        .catch(() => undefined);
    };
    const scoped: unknown[] = [
      QueryKeys.projectChats,
      QueryKeys.projectFiles,
      QueryKeys.projectAvailableFiles,
    ];
    const stopQueries = queryClient.getQueryCache().subscribe((event) => {
      if (event.type !== 'updated' || event.action.type !== 'error') {
        return;
      }
      const [key, id] = event.query.queryKey;
      if (scoped.includes(key) && id === projectId && isAccessAnswer(event.action.error)) {
        recheck();
      }
    });
    const stopMutations = queryClient.getMutationCache().subscribe((event) => {
      if (event?.type !== 'updated' || event.action.type !== 'error') {
        return;
      }
      const { variables } = event.mutation.state;
      const target =
        typeof variables === 'string'
          ? variables
          : (variables as { projectId?: string } | undefined)?.projectId;
      if (target === projectId && isAccessAnswer(event.action.error)) {
        recheck();
      }
    });
    return () => {
      stopQueries();
      stopMutations();
    };
  }, [projectId, queryClient]);
}
