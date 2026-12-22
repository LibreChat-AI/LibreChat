import { QueryKeys, dataService } from 'librechat-data-provider';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { QueryObserverResult, UseMutationResult } from '@tanstack/react-query';
import type * as t from 'librechat-data-provider';
import { replaceSkillInCachedLists } from './mutations';

type TDeleteSkillRevisionVariables = { skillId: string; revisionId: string };

/** The edits recorded on a skill, newest first. Only the skill's author can read them. */
export const useSkillRevisionsQuery = (
  skillId: string | null | undefined,
): QueryObserverResult<t.TSkillRevisionsResponse> =>
  useQuery<t.TSkillRevisionsResponse>(
    [QueryKeys.skillRevisions, skillId],
    () => dataService.listSkillRevisions(skillId as string),
    {
      /* The list belongs to the open section: opening it again shows what was recorded since. */
      refetchOnMount: 'always',
      refetchOnWindowFocus: false,
      retry: false,
      enabled: !!skillId,
    },
  );

/** One revision with the content it preserves. A committed revision never changes. */
export const useSkillRevisionQuery = (
  skillId: string | null | undefined,
  revisionId: string | null | undefined,
): QueryObserverResult<t.TSkillRevision> =>
  useQuery<t.TSkillRevision>(
    [QueryKeys.skillRevision, skillId, revisionId],
    () => dataService.getSkillRevision(skillId as string, revisionId as string),
    {
      staleTime: Infinity,
      refetchOnWindowFocus: false,
      retry: false,
      enabled: !!skillId && !!revisionId,
    },
  );

/**
 * Writes a revision's content back to the skill. The skill the server answers with replaces the
 * cached one, and the revision list is reloaded because a restore is recorded as a revision of its
 * own. A failure may mean the page shows an older skill, so the skill is reloaded too.
 */
export const useRestoreSkillRevisionMutation = (): UseMutationResult<
  t.TUpdateSkillResponse,
  unknown,
  t.TRestoreSkillRevisionVariables
> => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (variables: t.TRestoreSkillRevisionVariables) =>
      dataService.restoreSkillRevision(variables),
    onMutate: async ({ skillId }) => {
      /* A refetch that started before the restore must not bring the old skill back. */
      await queryClient.cancelQueries([QueryKeys.skill, skillId]);
      await queryClient.cancelQueries([QueryKeys.skills]);
    },
    onSuccess: (skill) => {
      queryClient.setQueryData<t.TSkill>([QueryKeys.skill, skill._id], skill);
      replaceSkillInCachedLists(queryClient, skill);
    },
    onError: (_error, { skillId }) => {
      void queryClient.invalidateQueries([QueryKeys.skill, skillId]);
    },
    onSettled: (_skill, _error, { skillId }) => {
      void queryClient.invalidateQueries([QueryKeys.skillRevisions, skillId]);
      /* The file tree and an open SKILL.md hold the content the restore replaced. */
      void queryClient.invalidateQueries([QueryKeys.skillTree, skillId]);
      void queryClient.invalidateQueries([QueryKeys.skillNodeContent, skillId]);
    },
  });
};

/** Deletes one revision, which purges the content it kept. */
export const useDeleteSkillRevisionMutation = (): UseMutationResult<
  void,
  unknown,
  TDeleteSkillRevisionVariables
> => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ skillId, revisionId }: TDeleteSkillRevisionVariables) =>
      dataService.deleteSkillRevision(skillId, revisionId),
    onSuccess: (_result, { skillId, revisionId }) => {
      queryClient.removeQueries([QueryKeys.skillRevision, skillId, revisionId]);
      queryClient.setQueryData<t.TSkillRevisionsResponse>(
        [QueryKeys.skillRevisions, skillId],
        (list) =>
          list && { revisions: list.revisions.filter((revision) => revision._id !== revisionId) },
      );
    },
    onSettled: (_result, _error, { skillId }) => {
      void queryClient.invalidateQueries([QueryKeys.skillRevisions, skillId]);
    },
  });
};
