import { useId, useState } from 'react';
import { isAxiosError } from 'axios';
import { useLocation, useNavigate } from 'react-router-dom';
import {
  Button,
  Input,
  Dropdown,
  OGDialog,
  OGDialogTemplate,
  Spinner,
  useToastContext,
} from '@librechat/client';
import type { GitHubSkillChoices } from 'librechat-data-provider';
import { getImportFailure, failureMessageKey } from './importFailure';
import { useWorkspace } from '~/components/Workspace/presentation';
import { useImportGitHubSkillMutation } from '~/data-provider';
import { skillHref } from '../utils/links';
import { useLocalize } from '~/hooks';

function errorMessage(error: unknown, localize: ReturnType<typeof useLocalize>) {
  if (isAxiosError<{ error?: string; retryAt?: number }>(error)) {
    switch (error.response?.data?.error) {
      case 'invalid_skill_source':
        return localize('com_ui_skill_github_invalid');
      case 'skill_not_found':
        return localize('com_ui_skill_github_empty');
      case 'skill_repository_not_found':
        return localize('com_ui_skill_github_missing');
      case 'skill_repository_too_large':
        return localize('com_ui_skill_github_large');
      case 'github_unavailable':
        return localize('com_ui_events_error_connection_unavailable');
      case 'github_timeout':
        return localize('com_ui_skill_github_timeout');
      case 'github_rate_limited': {
        const retryAt = error.response?.data.retryAt;
        if (typeof retryAt === 'number' && Number.isFinite(new Date(retryAt).getTime())) {
          return localize('com_ui_skill_github_retry', {
            0: new Date(retryAt).toLocaleTimeString(),
          });
        }
        return localize('com_ui_skill_github_limited');
      }
      case 'skill_download_failed':
        return localize('com_ui_skill_github_download');
    }
    if (error.response?.status === 429) {
      return localize('com_ui_skill_github_busy');
    }
    if (error.response?.status === 409) {
      return localize('com_ui_skill_github_duplicate');
    }
  }
  return localize('com_ui_skill_github_failed');
}

export default function GitHubSkillDialog({
  triggerRef,
  onOpenChange,
}: {
  triggerRef: React.RefObject<HTMLButtonElement | null>;
  onOpenChange: (open: boolean) => void;
}) {
  const localize = useLocalize();
  const id = useId();
  const navigate = useNavigate();
  const { search } = useLocation();
  const workspace = useWorkspace();
  const { showToast } = useToastContext();
  const [source, setSource] = useState('');
  const [result, setResult] = useState<GitHubSkillChoices>();
  const [path, setPath] = useState('');
  const mutation = useImportGitHubSkillMutation();
  const failure = getImportFailure(mutation.error);

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    if (mutation.isLoading || !source.trim()) {
      return;
    }
    mutation.mutate(
      { source, selection: result && { commit: result.commit, path } },
      {
        onSuccess: (data) => {
          if ('choices' in data) {
            setResult(data);
            setPath(data.choices[0].path);
            return;
          }
          showToast({ status: 'success', message: localize('com_ui_skill_created') });
          onOpenChange(false);
          navigate(skillHref(workspace, data._id, null, search));
        },
      },
    );
  };

  return (
    <OGDialog open triggerRef={triggerRef} onOpenChange={onOpenChange}>
      <OGDialogTemplate
        title={localize('com_ui_skill_github')}
        className="w-11/12 max-w-lg"
        main={
          <form id={id} onSubmit={submit} className="flex flex-col gap-3">
            <label htmlFor={`${id}-source`} className="text-sm font-medium">
              {localize('com_ui_skill_github_source')}
            </label>
            <Input
              id={`${id}-source`}
              placeholder={localize('com_ui_skill_github_example')}
              value={source}
              autoComplete="off"
              maxLength={2048}
              disabled={mutation.isLoading}
              onChange={(event) => {
                setSource(event.target.value);
                setResult(undefined);
                mutation.reset();
              }}
            />
            {result && (
              <>
                <span id={`${id}-choice`} className="text-sm font-medium">
                  {localize('com_ui_skill_github_choose')}
                </span>
                <Dropdown
                  variant="field"
                  aria-labelledby={`${id}-choice`}
                  value={path || '.'}
                  options={result.choices.map((choice) => ({
                    label: choice.path ? `${choice.name} (${choice.path})` : choice.name,
                    value: choice.path || '.',
                  }))}
                  disabled={mutation.isLoading}
                  onChange={(value) => {
                    setPath(value === '.' ? '' : value);
                    mutation.reset();
                  }}
                />
              </>
            )}
            <p className="text-text-secondary text-sm">{localize('com_ui_skill_github_trust')}</p>
            {mutation.isError && (
              <p role="alert" className="text-text-destructive text-sm">
                {failure
                  ? localize(failureMessageKey(failure.code), { 0: String(failure.files.length) })
                  : errorMessage(mutation.error, localize)}
              </p>
            )}
          </form>
        }
        selection={
          <Button
            type="submit"
            variant="submit"
            form={id}
            disabled={!source.trim() || mutation.isLoading}
          >
            {mutation.isLoading && (
              <Spinner className="icon-sm" aria-label={localize('com_ui_submitting')} />
            )}
            {localize('com_ui_skill_github_install')}
          </Button>
        }
      />
    </OGDialog>
  );
}
