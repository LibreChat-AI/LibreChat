import { useState } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { useQueryClient } from '@tanstack/react-query';
import { Button, Spinner } from '@librechat/client';
import { CLIP_PROJECT_LIMITS, QueryKeys, dataService } from 'librechat-data-provider';
import type { TClipWizardConfigResponse, TClipWizardErrorCode } from 'librechat-data-provider';
import {
  clipWizardImagesAtom,
  clipWizardModeAtom,
  clipWizardMusicAtom,
  clipWizardScriptAtom,
  clipWizardSettingsAtom,
  clipWizardStoryboardAtom,
  clipWizardTopicAtom,
  clipWizardToneIdAtom,
  clipWizardVoiceIdAtom,
  loadClipWizardProjectAtom,
  projectSettingsOf,
} from '~/store/clipWizard';
import {
  useClipProjectsQuery,
  useCreateClipProjectMutation,
  useCreateClipSeriesMutation,
  useDeleteClipProjectMutation,
} from '~/data-provider';
import { useClipWizardModel } from './Model';
import { clipWizardErrorCode } from './errors';
import { useLocalize } from '~/hooks';
import Notice from './Notice';

/** «My projects»: saved multi-part projects to continue, and the ways to start one from the topic. */
export default function Projects({ config }: { config: TClipWizardConfigResponse }) {
  const localize = useLocalize();
  const queryClient = useQueryClient();
  const list = useClipProjectsQuery();
  const create = useCreateClipProjectMutation();
  const series = useCreateClipSeriesMutation();
  const remove = useDeleteClipProjectMutation();
  const load = useSetAtom(loadClipWizardProjectAtom);
  const mode = useAtomValue(clipWizardModeAtom);
  const topic = useAtomValue(clipWizardTopicAtom);
  const script = useAtomValue(clipWizardScriptAtom);
  const settings = useAtomValue(clipWizardSettingsAtom);
  const voiceId = useAtomValue(clipWizardVoiceIdAtom);
  const toneId = useAtomValue(clipWizardToneIdAtom);
  const music = useAtomValue(clipWizardMusicAtom);
  const images = useAtomValue(clipWizardImagesAtom);
  const storyboard = useAtomValue(clipWizardStoryboardAtom);
  const [modelId] = useClipWizardModel(config);
  const [count, setCount] = useState(3);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [error, setError] = useState<TClipWizardErrorCode | null>(null);
  const [opening, setOpening] = useState<string | null>(null);

  const projects = list.data?.projects ?? [];
  const maxProjects = config.projects?.maxPerUser ?? CLIP_PROJECT_LIMITS.maxProjects;
  const retentionDays = config.projects?.retentionDays ?? CLIP_PROJECT_LIMITS.retentionDays;
  const full = projects.length >= maxProjects;
  const source = (mode === 'script' ? script : topic).trim();
  const canSave = source.length >= 3 && !full && !create.isLoading;
  const canSeries =
    mode === 'topic' &&
    source.length >= 3 &&
    source.length <= config.limits.maxChatChars &&
    !!modelId &&
    !full &&
    !series.isLoading;
  const shared = projectSettingsOf(settings, voiceId, music, modelId, images, toneId);

  const open = async (id: string, part?: number): Promise<void> => {
    setError(null);
    setOpening(id);
    try {
      const { project } = await queryClient.fetchQuery(
        [QueryKeys.clipProject, id],
        () => dataService.getClipProject(id),
        { staleTime: 0 },
      );
      load({
        project,
        part: part ?? project.parts.find((candidate) => candidate.status !== 'done')?.index ?? 1,
      });
    } catch (err) {
      setError(clipWizardErrorCode(err));
      queryClient.invalidateQueries([QueryKeys.clipProjects]);
    } finally {
      setOpening(null);
    }
  };

  return (
    <section
      className="border-border-light flex flex-col gap-3 rounded-lg border p-3"
      aria-labelledby="clipwizard-projects-title"
      data-testid="clipwizard-projects"
    >
      <h2 id="clipwizard-projects-title" className="text-base font-semibold">
        {localize('com_clipwizard_projects_title')}
      </h2>
      <p className="text-text-secondary text-xs">
        {localize('com_clipwizard_projects_hint', {
          0: maxProjects,
          1: retentionDays,
        })}
      </p>
      {list.isLoading ? (
        <div role="status" className="flex items-center gap-2 text-sm">
          <Spinner className="size-4" />
          {localize('com_clipwizard_projects_loading')}
        </div>
      ) : list.error ? (
        <Notice code={clipWizardErrorCode(list.error)} />
      ) : projects.length === 0 ? (
        <p className="text-text-secondary text-sm" data-testid="clipwizard-projects-empty">
          {localize('com_clipwizard_projects_empty')}
        </p>
      ) : (
        <ul className="flex flex-col gap-2">
          {projects.map((project) => (
            <li
              key={project.id}
              className="flex flex-wrap items-center justify-between gap-2 text-sm"
              data-testid="clipwizard-project-item"
            >
              <span className="flex flex-col">
                <span className="font-medium">{project.title}</span>
                <span className="text-text-secondary text-xs">
                  {localize('com_clipwizard_projects_progress', {
                    0: project.doneParts,
                    1: project.parts,
                  })}
                  {' · '}
                  {localize('com_clipwizard_projects_expires', {
                    0: new Date(project.expiresAt).toLocaleDateString(),
                  })}
                </span>
              </span>
              <span className="flex gap-2">
                <Button
                  variant="outline"
                  disabled={opening != null}
                  onClick={() => void open(project.id)}
                  aria-label={localize('com_clipwizard_projects_continue_named', {
                    0: project.title,
                  })}
                >
                  {opening === project.id ? <Spinner className="size-4" /> : null}
                  {localize('com_clipwizard_projects_continue')}
                </Button>
                {confirming === project.id ? (
                  <>
                    <Button
                      variant="destructive"
                      disabled={remove.isLoading}
                      onClick={() =>
                        remove.mutate(project.id, {
                          onSettled: () => setConfirming(null),
                          onError: (err) => setError(clipWizardErrorCode(err)),
                        })
                      }
                    >
                      {localize('com_clipwizard_projects_delete_confirm')}
                    </Button>
                    <Button variant="outline" onClick={() => setConfirming(null)}>
                      {localize('com_ui_cancel')}
                    </Button>
                  </>
                ) : (
                  <Button
                    variant="outline"
                    onClick={() => setConfirming(project.id)}
                    aria-label={localize('com_clipwizard_projects_delete_named', {
                      0: project.title,
                    })}
                  >
                    {localize('com_clipwizard_projects_delete')}
                  </Button>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}
      {full ? (
        <p role="status" className="text-text-secondary text-xs">
          {localize('com_clipwizard_projects_full', { 0: maxProjects })}
        </p>
      ) : null}
      <div className="flex flex-wrap items-end gap-2">
        <label className="flex flex-col gap-1 text-sm">
          {localize('com_clipwizard_series_count')}
          <input
            type="number"
            min={2}
            max={CLIP_PROJECT_LIMITS.maxParts}
            value={count}
            onChange={(event) =>
              setCount(
                Math.min(
                  CLIP_PROJECT_LIMITS.maxParts,
                  Math.max(2, Math.floor(Number(event.target.value)) || 2),
                ),
              )
            }
            className="border-border-medium bg-surface-primary w-20 rounded-md border px-2 py-1"
            data-testid="clipwizard-series-count"
          />
        </label>
        <Button
          variant="outline"
          disabled={!canSeries}
          onClick={() => {
            setError(null);
            series.mutate(
              { topic: source, parts: count, modelId, settings: shared },
              {
                onSuccess: (result) => load({ project: result.project, part: 1 }),
                onError: (err) => setError(clipWizardErrorCode(err)),
              },
            );
          }}
        >
          {series.isLoading ? <Spinner className="size-4" /> : null}
          {localize('com_clipwizard_series_split', { 0: count })}
        </Button>
        <Button
          variant="outline"
          disabled={!canSave}
          onClick={() => {
            setError(null);
            create.mutate(
              {
                title:
                  (typeof storyboard?.title === 'string' && storyboard.title) ||
                  source.slice(0, 60),
                source,
                mode,
                settings: shared,
                ...(storyboard && mode === 'topic' ? { storyboard } : {}),
              },
              {
                onSuccess: (result) => load({ project: result.project, part: 1 }),
                onError: (err) => setError(clipWizardErrorCode(err)),
              },
            );
          }}
        >
          {localize('com_clipwizard_projects_save')}
        </Button>
      </div>
      <p className="text-text-secondary text-xs">{localize('com_clipwizard_series_hint')}</p>
      {error ? <Notice code={error} /> : null}
    </section>
  );
}
