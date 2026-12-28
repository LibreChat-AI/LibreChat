import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, Circle, Rocket, Trash2 } from 'lucide-react';
import { Button, Skeleton, TooltipAnchor, useToastContext } from '@librechat/client';
import type { TPrompt, TPromptGroup } from 'librechat-data-provider';
import { cn, formatRelativeTime, getPromptMutationErrorKey } from '~/utils';
import DeletePrompt from '~/components/Prompts/dialogs/DeletePrompt';
import { Section } from '~/components/Workspace/Page/Section';
import { useMakePromptProduction } from '~/data-provider';
import { useLocalize, useClockFormat } from '~/hooks';

interface HistoryProps {
  group: TPromptGroup;
  prompts: TPrompt[];
  loading: boolean;
  selectionIndex: number;
  canEdit: boolean;
  onSelect: (index: number) => void;
  /** Called when the person deploys a version themselves. */
  onDeploy?: () => void;
  /** Offers Delete on each version that can go without taking the prompt with it. */
  canDelete?: boolean;
  /** Called once a version has been deleted. */
  onDeleted?: () => void;
}

/** Every saved version of the prompt, newest first. Picking one loads its text into the
 *  editor; Deploy on a version makes it the one the prompt is used with. */
export default function History({
  group,
  prompts,
  loading,
  selectionIndex,
  canEdit,
  onSelect,
  onDeploy,
  canDelete = false,
  onDeleted,
}: HistoryProps) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const hour12 = useClockFormat();
  const { showToast } = useToastContext();
  const makeProduction = useMakePromptProduction({
    onError: (error) => {
      showToast({
        status: 'error',
        message: localize(getPromptMutationErrorKey(error, 'com_ui_prompt_update_error')),
      });
    },
  });
  const [deleting, setDeleting] = useState<{ id: string; number: number; live: boolean } | null>(
    null,
  );
  const deleteRef = useRef<HTMLElement | null>(null);
  const deploy = (prompt: TPrompt) => {
    if (prompt._id == null) {
      return;
    }
    onDeploy?.();
    makeProduction.mutate({
      id: prompt._id,
      groupId: group._id ?? '',
      productionPrompt: { prompt: prompt.prompt },
    });
  };
  const countLabel =
    prompts.length > 0
      ? localize(
          prompts.length === 1 ? 'com_ui_prompt_version_count_one' : 'com_ui_prompt_version_count',
          { count: prompts.length },
        )
      : null;

  // Share formatters only within this render so the next one picks up system defaults.
  let absolute: Intl.DateTimeFormat | undefined;
  let relative: Intl.RelativeTimeFormat | undefined;

  return (
    <Section title={localize('com_ui_prompt_version_history')}>
      {countLabel != null && !loading && (
        <p className="text-text-secondary -mt-1 mb-3 text-xs">{countLabel}</p>
      )}
      {loading && (
        <ul aria-hidden="true" className="flex flex-col">
          {[0, 1, 2].map((i) => (
            <li key={i} className="relative flex items-stretch">
              <div className="relative flex w-6 shrink-0 justify-center">
                {i < 2 && <div className="bg-border-light absolute top-0 -bottom-3 w-px" />}
                <div className="border-border-light bg-surface-secondary relative z-10 mt-4 size-5 shrink-0 rounded-full border-2" />
              </div>
              <div className="border-border-light ms-2 mb-2 flex flex-1 flex-col gap-2 rounded-xl border p-3">
                <Skeleton className="h-3 w-24" />
                <Skeleton className="h-3 w-32" />
              </div>
            </li>
          ))}
        </ul>
      )}
      {!loading && (
        /* The same timeline as the agent editor's history: a rail with one mark per version,
           the live one filled, and a card per version. Picking a card loads that version. */
        <ul className="flex flex-col" aria-label={localize('com_ui_versions')}>
          {prompts.map((prompt, index) => {
            const number = prompts.length - index;
            const isLive = prompt._id === group.productionId;
            const isSelected = index === selectionIndex;
            const isLast = index === prompts.length - 1;
            const date = new Date(prompt.createdAt);
            // Match toLocaleString's default date and time fields, including seconds.
            absolute ??= new Intl.DateTimeFormat(undefined, {
              year: 'numeric',
              month: 'numeric',
              day: 'numeric',
              hour: 'numeric',
              minute: 'numeric',
              second: 'numeric',
              hour12,
            });
            relative ??= new Intl.RelativeTimeFormat(i18n.language, { numeric: 'auto' });
            const title = localize('com_ui_version_var', { 0: number });
            return (
              <li
                key={prompt._id}
                className="relative flex items-stretch"
                aria-current={isSelected ? 'true' : undefined}
              >
                <div className="relative flex w-6 shrink-0 justify-center" aria-hidden="true">
                  {!isLast && (
                    <div
                      className={cn(
                        'absolute top-0 -bottom-3 w-px',
                        isLive ? 'bg-status-success-strong' : 'bg-border-light',
                      )}
                    />
                  )}
                  <div
                    className={cn(
                      'relative z-10 mt-4 flex size-5 shrink-0 items-center justify-center rounded-full border-2 transition-colors',
                      isLive
                        ? 'border-status-success-strong bg-status-success-strong text-text-on-status'
                        : 'border-border-medium bg-surface-primary text-text-secondary',
                    )}
                  >
                    {isLive ? (
                      <Check className="size-3" strokeWidth={3} />
                    ) : (
                      <Circle className="size-1.5" fill="currentColor" />
                    )}
                  </div>
                </div>
                <div
                  className={cn(
                    'group focus-within:ring-focus-control relative ms-2 mb-2 flex flex-1 items-start gap-2 overflow-hidden rounded-xl border p-3 transition-colors focus-within:ring-2',
                    isLive &&
                      'border-status-success-border bg-status-success-subtle hover:border-status-success-strong',
                    !isLive &&
                      isSelected &&
                      'border-border-heavy bg-surface-secondary hover:border-text-secondary',
                    !isLive && !isSelected && 'border-border-light hover:bg-surface-secondary',
                  )}
                >
                  {/* The whole card picks the version; its text draws above without taking
                      the pointer, and the actions sit above both as their own targets. The
                      hover state belongs to the card, so each kind keeps its own fill. */}
                  <Button
                    type="button"
                    variant="hit-area"
                    size="bare"
                    shape="default"
                    className="absolute inset-0"
                    aria-label={title}
                    aria-pressed={isSelected}
                    onClick={() => onSelect(index)}
                  />
                  <div className="pointer-events-none relative flex min-w-0 flex-1 flex-col">
                    <div className="flex items-center gap-2">
                      <span
                        className={cn(
                          'truncate text-sm font-semibold',
                          isLive ? 'text-status-success' : 'text-text-primary',
                        )}
                      >
                        {title}
                      </span>
                      {isLive && (
                        <span className="bg-status-success-subtle text-status-success text-3xs inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-semibold tracking-wide uppercase">
                          <span className="bg-status-success-strong size-1.5 rounded-full" />
                          {localize('com_ui_live')}
                        </span>
                      )}
                      {!isLive && index === 0 && (
                        <span className="bg-surface-tertiary text-text-secondary text-3xs rounded-full px-2 py-0.5 font-semibold tracking-wide uppercase">
                          {localize('com_ui_latest')}
                        </span>
                      )}
                    </div>
                    <time
                      className="text-text-secondary mt-1 text-xs"
                      dateTime={prompt.createdAt}
                      title={
                        Number.isNaN(date.getTime()) ? date.toLocaleString() : absolute.format(date)
                      }
                    >
                      {formatRelativeTime(date, Date.now(), relative)}
                    </time>
                  </div>
                  <div className="relative flex shrink-0 items-center gap-1">
                    {canEdit && !isLive && (
                      <TooltipAnchor
                        description={localize('com_ui_deploy')}
                        side="top"
                        render={
                          <Button
                            type="button"
                            variant="row-action-reveal"
                            size="icon-xs"
                            aria-label={`${localize('com_ui_deploy')} ${title}`}
                            disabled={makeProduction.isLoading}
                            onClick={() => deploy(prompt)}
                          >
                            <Rocket className="size-3.5" aria-hidden="true" />
                          </Button>
                        }
                      />
                    )}
                    {canDelete && prompts.length > 1 && prompt._id != null && (
                      <TooltipAnchor
                        description={localize('com_ui_prompt_delete_version')}
                        side="top"
                        render={
                          <Button
                            type="button"
                            variant="row-action-reveal"
                            size="icon-xs"
                            aria-label={`${localize('com_ui_prompt_delete_version')} ${title}`}
                            onClick={(event) => {
                              deleteRef.current = event.currentTarget;
                              setDeleting({ id: prompt._id ?? '', number, live: isLive });
                            }}
                          >
                            <Trash2 className="text-text-destructive size-3.5" aria-hidden="true" />
                          </Button>
                        }
                      />
                    )}
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {canDelete && (
        <DeletePrompt
          open={deleting != null}
          onOpenChange={(open) => !open && setDeleting(null)}
          triggerRef={deleteRef}
          promptId={deleting?.id}
          groupId={group._id ?? ''}
          promptName={group.name}
          versionNumber={deleting?.number}
          isLive={deleting?.live}
          onDelete={onDeleted}
        />
      )}
    </Section>
  );
}
