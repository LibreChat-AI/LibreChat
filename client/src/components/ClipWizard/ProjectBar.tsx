import { useState } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { useQueryClient } from '@tanstack/react-query';
import { Button, Spinner } from '@librechat/client';
import { QueryKeys, dataService } from 'librechat-data-provider';
import type { TClipWizardConfigResponse, TClipWizardErrorCode } from 'librechat-data-provider';
import {
  clipWizardProjectAtom,
  clipWizardSettingsAtom,
  loadClipWizardProjectAtom,
  resetClipWizardAtom,
} from '~/store/clipWizard';
import { useClipProjectQuery, useDraftClipProjectPartMutation } from '~/data-provider';
import { useClipProjectAutosave } from './useDraft';
import { useClipWizardModel } from './Model';
import { clipWizardErrorCode } from './errors';
import { useLocalize } from '~/hooks';
import Notice from './Notice';

const STATUS_KEYS = {
  empty: 'com_clipwizard_part_empty',
  drafted: 'com_clipwizard_part_drafted',
  rendering: 'com_clipwizard_part_rendering',
  done: 'com_clipwizard_part_done',
  failed: 'com_clipwizard_part_failed',
} as const;

/** The open project: its parts with their status, writing a part, and where the autosave stands. */
export default function ProjectBar({ config }: { config: TClipWizardConfigResponse }) {
  const localize = useLocalize();
  const queryClient = useQueryClient();
  const project = useAtomValue(clipWizardProjectAtom);
  const settings = useAtomValue(clipWizardSettingsAtom);
  const load = useSetAtom(loadClipWizardProjectAtom);
  const reset = useSetAtom(resetClipWizardAtom);
  const [modelId] = useClipWizardModel(config);
  const query = useClipProjectQuery(project?.id ?? null);
  const draft = useDraftClipProjectPartMutation();
  const [error, setError] = useState<TClipWizardErrorCode | null>(null);
  useClipProjectAutosave();

  if (!project) {
    return null;
  }
  const data = query.data?.project;
  const current = data?.parts.find((part) => part.index === project.part);
  const busy = project.status === 'dirty' || project.status === 'saving' || draft.isLoading;
  const reload = (part: number): void => {
    dataService
      .getClipProject(project.id)
      .then((fresh) => {
        queryClient.setQueryData([QueryKeys.clipProject, project.id], fresh);
        load({ project: fresh.project, part });
      })
      .catch((err: unknown) => setError(clipWizardErrorCode(err)));
  };

  const write = (): void => {
    setError(null);
    draft.mutate(
      {
        id: project.id,
        part: project.part,
        payload: {
          modelId,
          settings: {
            aspectRatio: settings.aspectRatio,
            durationMode: settings.durationMode,
            targetDurationSec: settings.targetDurationSec,
          },
        },
      },
      {
        onSuccess: (result) => load({ project: result.project, part: project.part }),
        onError: (err) => setError(clipWizardErrorCode(err)),
      },
    );
  };

  return (
    <section
      className="border-border-light flex flex-col gap-2 rounded-lg border p-3 text-sm"
      aria-label={localize('com_clipwizard_project_bar')}
      data-testid="clipwizard-project-bar"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-medium">{data?.title ?? ''}</span>
        <span
          role="status"
          className="text-text-secondary text-xs"
          data-testid="clipwizard-save-status"
        >
          {localize(
            project.status === 'saved'
              ? 'com_clipwizard_save_saved'
              : project.status === 'conflict'
                ? 'com_clipwizard_save_conflict'
                : project.status === 'error'
                  ? 'com_clipwizard_save_error'
                  : 'com_clipwizard_save_saving',
          )}
        </span>
      </div>
      {data && data.parts.length > 1 ? (
        <ol className="flex flex-wrap gap-2" aria-label={localize('com_clipwizard_parts_label')}>
          {data.parts.map((part) => (
            <li key={part.index}>
              <Button
                variant={part.index === project.part ? 'default' : 'outline'}
                aria-current={part.index === project.part ? 'true' : undefined}
                disabled={busy || project.status === 'conflict'}
                onClick={() => load({ project: data, part: part.index })}
              >
                {localize('com_clipwizard_part_button', {
                  0: part.index,
                  1: localize(STATUS_KEYS[part.status]),
                })}
              </Button>
            </li>
          ))}
        </ol>
      ) : null}
      {current?.outline ? <p className="text-text-secondary text-xs">{current.outline}</p> : null}
      {project.status === 'conflict' ? (
        <div role="alert" className="flex flex-col gap-2">
          <p>{localize('com_clipwizard_save_conflict_help')}</p>
          <div>
            <Button variant="outline" onClick={() => reload(project.part)}>
              {localize('com_clipwizard_save_reload')}
            </Button>
          </div>
        </div>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {current && !current.storyboard ? (
          <Button onClick={write} disabled={busy || !modelId || project.status === 'conflict'}>
            {draft.isLoading ? <Spinner className="size-4" /> : null}
            {localize('com_clipwizard_part_write', { 0: project.part })}
          </Button>
        ) : null}
        <Button variant="outline" onClick={() => reset()}>
          {localize('com_clipwizard_project_close')}
        </Button>
      </div>
      {error ? <Notice code={error} /> : null}
    </section>
  );
}
