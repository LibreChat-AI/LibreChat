import { useId, useState, useEffect, useRef } from 'react';
import { isAxiosError } from 'axios';
import { ScrollText, X } from 'lucide-react';
import { useLocation, useNavigate } from 'react-router-dom';
import {
  Button,
  Input,
  ChoiceCards,
  Label,
  OGDialogContent,
  OGDialogHeader,
  OGDialogTitle,
  OGDialogClose,
  OGDialog,
  Spinner,
  useToastContext,
} from '@librechat/client';
import type { GitHubSkillChoices } from 'librechat-data-provider';
import { getImportFailure, failureMessageKey } from './importFailure';
import { useWorkspace } from '~/components/Workspace/presentation';
import { useImportGitHubSkillMutation } from '~/data-provider';
import { ProviderIcon } from '~/components/Events/Provider';
import { Body } from '~/components/Channels/Frame';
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
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => {
    if (result) form.current?.querySelector<HTMLInputElement>('input[type=radio]:checked')?.focus();
  }, [result]);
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
      <OGDialogContent
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          form.current?.querySelector('input')?.focus();
        }}
        className="flex max-h-[90dvh] w-11/12 max-w-xl flex-col gap-6"
        showCloseButton={false}
      >
        <OGDialogHeader className="flex-row items-center gap-3 space-y-0 text-start">
          <span
            className="border-border-light bg-surface-secondary flex size-10 shrink-0 items-center justify-center rounded-lg border"
            aria-hidden
          >
            <ProviderIcon provider="github" className="size-5" />
          </span>
          <OGDialogTitle className="min-w-0 break-words">
            {localize('com_ui_skill_github')}
          </OGDialogTitle>
          <OGDialogClose asChild>
            <Button
              className="ms-auto"
              variant="quiet"
              size="icon-xs"
              aria-label={localize('com_ui_close')}
            >
              <X className="size-5" aria-hidden />
            </Button>
          </OGDialogClose>
        </OGDialogHeader>
        <Body stable={false}>
          <form ref={form} id={id} onSubmit={submit} className="flex flex-col gap-4">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={`${id}-source`} variant="field">
                {localize('com_ui_skill_github_source')}
              </Label>
              <Input
                id={`${id}-source`}
                placeholder={localize('com_ui_skill_github_example')}
                value={source}
                autoComplete="off"
                aria-describedby={`${id}-trust`}
                maxLength={2048}
                disabled={mutation.isLoading}
                onChange={(event) => {
                  setSource(event.target.value);
                  setResult(undefined);
                  mutation.reset();
                }}
              />
              <p id={`${id}-trust`} className="text-text-secondary text-xs">
                {localize('com_ui_skill_github_trust')}
              </p>
            </div>
            {result && (
              <ChoiceCards
                aria-label={localize('com_ui_skill_github_choose')}
                className="wrap-anywhere sm:grid-flow-row sm:grid-cols-3"
                options={result.choices.map((choice, index) => ({
                  value: String(index),
                  label: choice.name,
                  description: choice.path,
                  icon: <ScrollText className="size-4" aria-hidden />,
                }))}
                value={String(result.choices.findIndex((choice) => choice.path === path))}
                disabled={mutation.isLoading}
                onChange={(value) => {
                  setPath(result.choices[Number(value)].path);
                  mutation.reset();
                }}
              />
            )}
            {mutation.isError && (
              <p role="alert" className="text-text-destructive text-sm">
                {failure
                  ? localize(failureMessageKey(failure.code), { 0: String(failure.files.length) })
                  : errorMessage(mutation.error, localize)}
              </p>
            )}
          </form>
        </Body>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <OGDialogClose asChild>
            <Button type="button" variant="outline">
              {localize('com_ui_cancel')}
            </Button>
          </OGDialogClose>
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
        </div>
      </OGDialogContent>
    </OGDialog>
  );
}
