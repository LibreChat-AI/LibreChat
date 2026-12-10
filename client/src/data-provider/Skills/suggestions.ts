import { QueryKeys, dataService } from 'librechat-data-provider';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { QueryObserverResult, UseMutationResult } from '@tanstack/react-query';
import type * as t from 'librechat-data-provider';
import { replaceSkillInCachedLists } from './mutations';

type TSuggestionVariables = { skillId: string; suggestionId: string };

/** The edits an agent queued for the skill's author in automatic mode, newest first. */
export const useSkillSuggestionsQuery = (
  skillId: string | null | undefined,
): QueryObserverResult<t.TSkillSuggestionsResponse> =>
  useQuery<t.TSkillSuggestionsResponse>(
    [QueryKeys.skillSuggestions, skillId],
    () => dataService.listSkillSuggestions(skillId as string),
    {
      refetchOnWindowFocus: false,
      retry: false,
      enabled: !!skillId,
    },
  );

/** One suggestion with the content approving it would write. */
export const useSkillSuggestionQuery = (
  skillId: string | null | undefined,
  suggestionId: string | null | undefined,
): QueryObserverResult<t.TSkillSuggestionRecord> =>
  useQuery<t.TSkillSuggestionRecord>(
    [QueryKeys.skillSuggestion, skillId, suggestionId],
    () => dataService.getSkillSuggestion(skillId as string, suggestionId as string),
    {
      refetchOnWindowFocus: false,
      retry: false,
      enabled: !!skillId && !!suggestionId,
    },
  );

/** Reloads what a suggestion's fate may have changed: the suggestions, the revisions, the skill
 *  and its file tree with any open SKILL.md. */
function invalidate(queryClient: ReturnType<typeof useQueryClient>, skillId: string) {
  void queryClient.invalidateQueries([QueryKeys.skillSuggestions, skillId]);
  void queryClient.invalidateQueries([QueryKeys.skillRevisions, skillId]);
  void queryClient.invalidateQueries([QueryKeys.skill, skillId]);
  void queryClient.invalidateQueries([QueryKeys.skillTree, skillId]);
  void queryClient.invalidateQueries([QueryKeys.skillNodeContent, skillId]);
}

/**
 * Applies a suggestion. The skill the server answers with replaces the cached one. A stale
 * suggestion is discarded by the server, so the lists reload on failure too.
 */
export const useApproveSkillSuggestionMutation = (): UseMutationResult<
  t.TUpdateSkillResponse,
  unknown,
  TSuggestionVariables
> => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ skillId, suggestionId }: TSuggestionVariables) =>
      dataService.approveSkillSuggestion(skillId, suggestionId),
    onMutate: async ({ skillId }) => {
      await queryClient.cancelQueries([QueryKeys.skill, skillId]);
      await queryClient.cancelQueries([QueryKeys.skills]);
    },
    onSuccess: (skill) => {
      queryClient.setQueryData<t.TSkill>([QueryKeys.skill, skill._id], skill);
      replaceSkillInCachedLists(queryClient, skill);
    },
    onSettled: (_result, _error, { skillId }) => invalidate(queryClient, skillId),
  });
};

/** Dismisses a suggestion. */
export const useDismissSkillSuggestionMutation = (): UseMutationResult<
  void,
  unknown,
  TSuggestionVariables
> => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ skillId, suggestionId }: TSuggestionVariables) =>
      dataService.dismissSkillSuggestion(skillId, suggestionId),
    onSuccess: (_result, { skillId, suggestionId }) => {
      queryClient.removeQueries([QueryKeys.skillSuggestion, skillId, suggestionId]);
    },
    onSettled: (_result, _error, { skillId }) => invalidate(queryClient, skillId),
  });
};
