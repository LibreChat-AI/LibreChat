import { useMutation, useQueryClient } from '@tanstack/react-query';
import { MutationKeys, QueryKeys, dataService } from 'librechat-data-provider';
import type {
  TSkill,
  TSkillFile,
  TSkillImportFailedResponse,
  TCreateSkill,
  TUpdateSkillVariables,
  TUpdateSkillResponse,
  TDeleteSkillResponse,
  TSkillListResponse,
  TSkillCacheEntry,
  TSkillSummary,
  TUploadSkillFileVariables,
  TDeleteSkillFileVariables,
  TDeleteSkillFileResponse,
  TListSkillFilesResponse,
  CreateSkillOptions,
  UpdateSkillOptions,
  DeleteSkillOptions,
  UploadSkillFileOptions,
  ImportSkillOptions,
  DeleteSkillFileOptions,
} from 'librechat-data-provider';
import type { InfiniteData, QueryKey, UseMutationResult } from '@tanstack/react-query';

function isInfiniteSkillData(
  data: TSkillListResponse | InfiniteData<TSkillListResponse>,
): data is InfiniteData<TSkillListResponse> {
  return Array.isArray((data as InfiniteData<TSkillListResponse>).pages);
}

/**
 * Prepend a newly-created skill into every cached skill list. For infinite
 * queries the new skill is inserted at the top of page 0 only (it belongs
 * strictly "before" every other page by the cursor contract). For flat
 * queries it's prepended to the single page.
 *
 * This mirrors the established prompts pattern (`useUpdatePromptGroup`): we
 * intentionally write across every `[QueryKeys.skills]` entry regardless of
 * each entry's embedded filter. In exchange for instant visual feedback on
 * every open list view, a filtered view may briefly show a non-matching skill
 * until the next explicit refetch. Trying to match filters from a mutation
 * callback would couple the hook to every query-key variant's internals,
 * which is exactly what React Query's `setQueriesData` is designed to avoid.
 */
function addSkillToCachedLists(
  queryClient: ReturnType<typeof useQueryClient>,
  skill: TSkill,
): void {
  queryClient.setQueriesData<TSkillCacheEntry>([QueryKeys.skills], (data) => {
    if (!data) return data;
    if (isInfiniteSkillData(data)) {
      const pages = data.pages.map((page) => ({
        ...page,
        skills: page.skills.filter((existing) => existing._id !== skill._id),
      }));
      return {
        ...data,
        pages: pages.map((page, i) =>
          i === 0 ? { ...page, skills: [skill, ...page.skills] } : page,
        ),
      };
    }
    return {
      ...data,
      skills: [skill, ...data.skills.filter((existing) => existing._id !== skill._id)],
    };
  });
}

function mapCachedSkills(
  data: NonNullable<TSkillCacheEntry>,
  map: (skill: TSkillSummary) => TSkillSummary,
): NonNullable<TSkillCacheEntry> {
  if (isInfiniteSkillData(data)) {
    return {
      ...data,
      pages: data.pages.map((page) => ({ ...page, skills: page.skills.map(map) })),
    };
  }
  return { ...data, skills: data.skills.map(map) };
}

/** Replace a skill by id in every cached page that contains it. */
export function replaceSkillInCachedLists(
  queryClient: ReturnType<typeof useQueryClient>,
  skill: TSkill,
): void {
  queryClient.setQueriesData<TSkillCacheEntry>([QueryKeys.skills], (data) => {
    if (!data) return data;
    return mapCachedSkills(data, (existing) => (existing._id === skill._id ? skill : existing));
  });
}

/**
 * Put one skill's rows back as they were. A whole list is never restored: a delete or a create
 * may have changed it since the snapshot. A row that has moved past `version` was saved by a
 * later write, and stays.
 */
function restoreSkillInCachedLists(
  queryClient: ReturnType<typeof useQueryClient>,
  snapshots: Array<[QueryKey, TSkillCacheEntry]>,
  { _id, version }: TSkill,
): void {
  for (const [key, snapshot] of snapshots) {
    if (!snapshot) continue;
    const rows = isInfiniteSkillData(snapshot)
      ? snapshot.pages.flatMap((page) => page.skills)
      : snapshot.skills;
    const previous = rows.find((skill) => skill._id === _id);
    if (!previous) continue;
    queryClient.setQueryData<TSkillCacheEntry>(key, (data) => {
      if (!data) return data;
      return mapCachedSkills(data, (skill) =>
        skill._id === _id && skill.version === version ? previous : skill,
      );
    });
  }
}

/**
 * Remove a deleted skill id from every cached page that contains it. Id-based
 * removal is always safe regardless of filter — a deleted skill never belongs
 * in any list.
 */
function removeSkillFromCachedLists(
  queryClient: ReturnType<typeof useQueryClient>,
  id: string,
): void {
  queryClient.setQueriesData<TSkillCacheEntry>([QueryKeys.skills], (data) => {
    if (!data) return data;
    if (isInfiniteSkillData(data)) {
      return {
        ...data,
        pages: data.pages.map((page) => ({
          ...page,
          skills: page.skills.filter((s) => s._id !== id),
        })),
      };
    }
    return { ...data, skills: data.skills.filter((s) => s._id !== id) };
  });
}

/**
 * Create a new skill. On success, writes the new skill into both the detail and
 * list caches so any open listing UI updates immediately.
 */
export const useCreateSkillMutation = (
  options?: CreateSkillOptions,
): UseMutationResult<TSkill, unknown, TCreateSkill> => {
  const queryClient = useQueryClient();
  const { onSuccess, ...rest } = options ?? {};
  return useMutation({
    mutationFn: (payload: TCreateSkill) => dataService.createSkill(payload),
    ...rest,
    onSuccess: async (skill, variables, context) => {
      /**
       * An infinite skill query may have captured its pre-create pages before
       * this mutation completed. Cancel it before the cache write so a late
       * cursor response cannot replace the newly-created row.
       */
      await queryClient.cancelQueries([QueryKeys.skills]);
      queryClient.setQueryData<TSkill>([QueryKeys.skill, skill._id], skill);
      addSkillToCachedLists(queryClient, skill);
      void queryClient.invalidateQueries([QueryKeys.skills]);
      if (onSuccess) onSuccess(skill, variables, context);
    },
  });
};

async function cacheImport(queryClient: ReturnType<typeof useQueryClient>, skill: TSkill) {
  await queryClient.cancelQueries([QueryKeys.skills]);
  queryClient.setQueryData<TSkill>([QueryKeys.skill, skill._id], skill);
  addSkillToCachedLists(queryClient, skill);
  void queryClient.invalidateQueries([QueryKeys.skills]);
}

export function useImportGitHubSkillMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: [MutationKeys.importGitHubSkill],
    mutationFn: dataService.importGitHubSkill,
    retry: false,
    onSuccess: async (result) => {
      if ('_id' in result) {
        await cacheImport(queryClient, result);
      }
    },
    onError: () => {
      // A lost response or incomplete rollback may have left a saved skill.
      queryClient.removeQueries([QueryKeys.skills], { type: 'inactive' });
      void queryClient.invalidateQueries([QueryKeys.skills]);
    },
  });
}

/**
 * Import a skill from a .md, .zip, or .skill file. On success, writes the
 * new skill into both the detail and list caches.
 */
export const useImportSkillMutation = (
  options?: ImportSkillOptions,
): UseMutationResult<TSkill, unknown, FormData> => {
  const queryClient = useQueryClient();
  const { onError, onSuccess, ...rest } = options ?? {};
  return useMutation({
    mutationFn: (formData: FormData) => dataService.importSkill(formData),
    ...rest,
    onSuccess: async (skill, variables, context) => {
      await cacheImport(queryClient, skill);
      if (onSuccess) onSuccess(skill, variables, context);
    },
    onError: (error, variables, context) => {
      const body = (error as { response?: { data?: Partial<TSkillImportFailedResponse> } })
        ?.response?.data;
      if (
        body?.error === 'skill_import_incomplete' ||
        body?.error === 'skill_import_rollback_failed' ||
        body?.error === 'skill_import_cleanup_incomplete'
      ) {
        queryClient.removeQueries([QueryKeys.skills], { type: 'inactive' });
        void queryClient.invalidateQueries([QueryKeys.skills]);
      }
      if (onError) onError(error, variables, context);
    },
  });
};

/**
 * Update a skill. Uses optimistic updates mirroring `useUpdatePromptGroup`:
 *   - cancel in-flight queries so a late refetch can't clobber the optimistic state
 *   - snapshot the previous skill + list data in `onMutate`
 *   - apply the patch locally
 *   - on error, roll back this skill, drop what no screen is reading and reload the rest
 *   - replace with server state on success (captures the new version)
 */
export const useUpdateSkillMutation = (
  options?: UpdateSkillOptions,
): UseMutationResult<TUpdateSkillResponse, unknown, TUpdateSkillVariables> => {
  const queryClient = useQueryClient();
  const { onMutate, onError, onSuccess, ...rest } = options ?? {};
  return useMutation({
    mutationFn: (vars: TUpdateSkillVariables) => dataService.updateSkill(vars),
    ...rest,
    onMutate: async (variables) => {
      // Prevent in-flight refetches from overwriting the optimistic update.
      await queryClient.cancelQueries([QueryKeys.skill, variables.id]);
      await queryClient.cancelQueries([QueryKeys.skills]);

      const previousSkill = queryClient.getQueryData<TSkill>([QueryKeys.skill, variables.id]);
      const previousListSnapshots = queryClient.getQueriesData<TSkillCacheEntry>([
        QueryKeys.skills,
      ]) as Array<[QueryKey, TSkillCacheEntry]>;

      if (previousSkill) {
        const optimistic: TSkill = {
          ...previousSkill,
          ...variables.payload,
          frontmatter: {
            ...(previousSkill.frontmatter ?? {}),
            ...(variables.payload.frontmatter ?? {}),
          } as TSkill['frontmatter'],
        };
        queryClient.setQueryData<TSkill>([QueryKeys.skill, variables.id], optimistic);
        replaceSkillInCachedLists(queryClient, optimistic);
      }

      const userContext = await onMutate?.(variables);
      return { previousSkill, previousListSnapshots, userContext };
    },
    onError: (error, variables, context) => {
      /* These queries do not refetch on mount, so an unread one is dropped, not invalidated. */
      queryClient.removeQueries([QueryKeys.skill, variables.id], { type: 'inactive' });
      queryClient.removeQueries([QueryKeys.skills], { type: 'inactive' });
      const previous = context?.previousSkill;
      if (previous) {
        queryClient.setQueryData<TSkill>([QueryKeys.skill, variables.id], (current) =>
          current?.version === previous.version ? previous : current,
        );
        restoreSkillInCachedLists(queryClient, context.previousListSnapshots, previous);
      }
      void queryClient.invalidateQueries([QueryKeys.skill, variables.id]);
      void queryClient.invalidateQueries([QueryKeys.skills]);
      if (onError) onError(error, variables, context);
    },
    onSuccess: (skill, variables, context) => {
      queryClient.setQueryData<TSkill>([QueryKeys.skill, skill._id], skill);
      replaceSkillInCachedLists(queryClient, skill);
      /* A read still running, a reload after an earlier failed save among them, may answer with
       * the skill from before. It is started over, shown or not. */
      for (const queryKey of [[QueryKeys.skill, skill._id], [QueryKeys.skills]]) {
        void queryClient.refetchQueries({ queryKey, fetchStatus: 'fetching' });
      }
      if (onSuccess) onSuccess(skill, variables, context);
    },
  });
};

/**
 * Delete a skill. Removes it from caches and invalidates its file list cache.
 */
export const useDeleteSkillMutation = (
  options?: DeleteSkillOptions,
): UseMutationResult<TDeleteSkillResponse, unknown, { id: string }> => {
  const queryClient = useQueryClient();
  const { onSuccess, ...rest } = options ?? {};
  return useMutation({
    mutationFn: ({ id }: { id: string }) => dataService.deleteSkill(id),
    ...rest,
    onSuccess: (response, variables, context) => {
      queryClient.removeQueries([QueryKeys.skill, variables.id]);
      queryClient.removeQueries([QueryKeys.skillFiles, variables.id]);
      removeSkillFromCachedLists(queryClient, variables.id);
      if (onSuccess) onSuccess(response, variables, context);
    },
  });
};

/** Upload or replace a file in a skill and refresh its cached contents. */
export const useUploadSkillFileMutation = (
  options?: UploadSkillFileOptions,
): UseMutationResult<TSkillFile, unknown, TUploadSkillFileVariables> => {
  const queryClient = useQueryClient();
  const { onSuccess, ...rest } = options ?? {};
  return useMutation({
    mutationFn: ({ skillId, formData }: TUploadSkillFileVariables) =>
      dataService.uploadSkillFile(skillId, formData),
    ...rest,
    onSuccess: async (skillFile, variables, context) => {
      await Promise.all([
        queryClient.cancelQueries([QueryKeys.skillFiles, variables.skillId]),
        queryClient.cancelQueries([
          QueryKeys.skillFileContent,
          variables.skillId,
          skillFile.relativePath,
        ]),
      ]);
      queryClient.setQueryData<TListSkillFilesResponse>(
        [QueryKeys.skillFiles, variables.skillId],
        (prev) => {
          if (!prev) return prev;
          const filtered = prev.files.filter((f) => f.relativePath !== skillFile.relativePath);
          return { files: [...filtered, skillFile] };
        },
      );
      queryClient.invalidateQueries([QueryKeys.skill, variables.skillId]);
      if (onSuccess) onSuccess(skillFile, variables, context);
      queryClient.invalidateQueries([QueryKeys.skillFiles, variables.skillId]);
      queryClient.invalidateQueries([
        QueryKeys.skillFileContent,
        variables.skillId,
        skillFile.relativePath,
      ]);
    },
  });
};

/**
 * Delete a file from a skill. Works in phase 1 — only the SkillFile row is removed.
 */
export const useDeleteSkillFileMutation = (
  options?: DeleteSkillFileOptions,
): UseMutationResult<TDeleteSkillFileResponse, unknown, TDeleteSkillFileVariables> => {
  const queryClient = useQueryClient();
  const { onSuccess, ...rest } = options ?? {};
  return useMutation({
    mutationFn: ({ skillId, relativePath }: TDeleteSkillFileVariables) =>
      dataService.deleteSkillFile(skillId, relativePath),
    ...rest,
    onSuccess: (response, variables, context) => {
      queryClient.setQueryData<TListSkillFilesResponse>(
        [QueryKeys.skillFiles, variables.skillId],
        (prev) => {
          if (!prev) return prev;
          return {
            files: prev.files.filter((f) => f.relativePath !== variables.relativePath),
          };
        },
      );
      queryClient.invalidateQueries([QueryKeys.skill, variables.skillId]);
      if (onSuccess) onSuccess(response, variables, context);
    },
  });
};
