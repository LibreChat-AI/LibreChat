import { useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { QueryKeys, dataService } from 'librechat-data-provider';
import type { SkillUndo } from '@librechat/chat/react';
import { useRestoreSkillRevisionMutation } from '~/data-provider';

/**
 * Undoes an automatic skill edit from the chat: finds the revision the edit recorded and restores
 * it at the version the edit produced, so the server refuses (409) once the skill has moved on.
 */
export default function useSkillUndo(): SkillUndo {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { mutateAsync } = useRestoreSkillRevisionMutation();
  return useMemo(
    () => ({
      open: (skillId) => navigate(`/skills/${encodeURIComponent(skillId)}`),
      undo: async ({ skillId, toVersion }) => {
        try {
          const list = await queryClient.fetchQuery(
            [QueryKeys.skillRevisions, skillId],
            () => dataService.listSkillRevisions(skillId),
            { staleTime: 0 },
          );
          const revision = list.revisions.find(
            (item) => item.actor === 'agent' && item.toVersion === toVersion,
          );
          if (revision == null) {
            return 'failed';
          }
          await mutateAsync({ skillId, revisionId: revision._id, expectedVersion: toVersion });
          void queryClient.invalidateQueries([QueryKeys.skill, skillId]);
          return 'done';
        } catch (error) {
          const status = (error as { response?: { status?: number } })?.response?.status;
          return status === 409 ? 'conflict' : 'failed';
        }
      },
    }),
    [navigate, queryClient, mutateAsync],
  );
}
