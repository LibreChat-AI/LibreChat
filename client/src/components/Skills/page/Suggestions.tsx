import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { DiffView } from '@librechat/chat/components';
import { Check, ChevronRight, MessageSquare } from 'lucide-react';
import {
  Button,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Skeleton,
  TooltipAnchor,
  useToastContext,
} from '@librechat/client';
import type { TSkill, TSkillSuggestion } from 'librechat-data-provider';
import type { Content } from './diff';
import {
  useSkillSuggestionQuery,
  useSkillSuggestionsQuery,
  useApproveSkillSuggestionMutation,
  useDismissSkillSuggestionMutation,
} from '~/data-provider';
import { Disclosure } from '~/components/Workspace/Page/Section';
import { ErrorCard } from '~/components/ui';
import { suggestionError } from './errors';
import { useLocalize } from '~/hooks';
import diff, { text } from './diff';
import { REASONS } from './Held';
import { cn } from '~/utils';

/** What the skill's author is yet to decide on: edits an agent proposed in automatic mode that
 *  the server held back. Each opens to its changes against the skill now, with Approve and
 *  Dismiss. Nothing shows while there are none, and only the author is offered the section,
 *  because the proposed content may include text they alone may read. */
export default function Suggestions({ skill, hour12 }: { skill: TSkill; hour12: boolean }) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const { showToast } = useToastContext();
  const query = useSkillSuggestionsQuery(skill._id);
  const approve = useApproveSkillSuggestionMutation();
  const dismiss = useDismissSkillSuggestionMutation();
  const current = useMemo(
    () => ({
      name: skill.name,
      description: skill.description ?? '',
      body: skill.body,
      frontmatter: skill.frontmatter,
      alwaysApply: skill.alwaysApply,
    }),
    [skill.name, skill.description, skill.body, skill.frontmatter, skill.alwaysApply],
  );
  const clock = useMemo(
    () =>
      new Intl.DateTimeFormat(i18n.language, { dateStyle: 'medium', timeStyle: 'short', hour12 }),
    [i18n.language, hour12],
  );
  const suggestions = query.data?.suggestions ?? [];
  /** A failed read must not pass for an empty queue: the author would never see the edits. */
  if (query.isError && suggestions.length === 0) {
    return (
      <ErrorCard
        message={localize('com_ui_skill_suggestions_error')}
        action={{ label: localize('com_ui_retry'), onClick: () => void query.refetch() }}
      />
    );
  }
  if (suggestions.length === 0) {
    return null;
  }
  const busy = approve.isLoading || dismiss.isLoading;

  const when = (iso: string) => {
    const date = new Date(iso);
    return Number.isFinite(date.getTime()) ? clock.format(date) : iso;
  };
  const onApprove = (suggestion: TSkillSuggestion) =>
    approve.mutate(
      { skillId: skill._id, suggestionId: suggestion._id },
      {
        onSuccess: () =>
          showToast({ status: 'success', message: localize('com_ui_skill_suggestion_approved') }),
        onError: (error) =>
          showToast({ status: 'error', message: suggestionError(error, localize) }),
      },
    );
  const onDismiss = (suggestion: TSkillSuggestion) =>
    dismiss.mutate(
      { skillId: skill._id, suggestionId: suggestion._id },
      {
        onSuccess: () =>
          showToast({ status: 'success', message: localize('com_ui_skill_suggestion_dismissed') }),
        onError: () =>
          showToast({
            status: 'error',
            message: localize('com_ui_skill_suggestion_dismiss_error'),
          }),
      },
    );

  return (
    <Disclosure title={localize('com_ui_skill_suggestions')} summary={String(suggestions.length)}>
      <ul className="flex flex-col py-1">
        {suggestions.map((suggestion) => (
          <Suggestion
            key={suggestion._id}
            skillId={skill._id}
            current={current}
            when={when(suggestion.createdAt)}
            suggestion={suggestion}
            busy={busy}
            onApprove={onApprove}
            onDismiss={onDismiss}
          />
        ))}
      </ul>
    </Disclosure>
  );
}

function Changes({ skillId, id, current }: { skillId: string; id: string; current: Content }) {
  const localize = useLocalize();
  const query = useSkillSuggestionQuery(skillId, id);
  const changes = useMemo(
    () => (query.data ? diff(text(current), text(query.data.proposed)) : null),
    [query.data, current],
  );
  if (changes == null) {
    return query.isError ? (
      <ErrorCard
        message={localize('com_ui_skill_suggestion_load_error')}
        action={{ label: localize('com_ui_retry'), onClick: () => void query.refetch() }}
      />
    ) : (
      <Skeleton className="h-16 w-full rounded-lg" />
    );
  }
  if (changes.additions + changes.deletions === 0) {
    return (
      <p className="text-text-secondary text-xs">{localize('com_ui_skill_suggestion_unchanged')}</p>
    );
  }
  return <DiffView parsed={changes} />;
}

function Suggestion({
  skillId,
  current,
  when,
  suggestion,
  busy,
  onApprove,
  onDismiss,
}: {
  skillId: string;
  current: Content;
  when: string;
  suggestion: TSkillSuggestion;
  busy: boolean;
  onApprove: (suggestion: TSkillSuggestion) => void;
  onDismiss: (suggestion: TSkillSuggestion) => void;
}) {
  const localize = useLocalize();
  const [open, setOpen] = useState(false);
  const reason = (suggestion.held && REASONS[suggestion.held]) || 'com_ui_skill_held_fallback';

  return (
    <Collapsible asChild open={open} onOpenChange={setOpen}>
      <li>
        <div className="group hover:bg-surface-secondary flex items-center gap-2 rounded-lg py-1.5 pe-2">
          <CollapsibleTrigger asChild>
            <Button type="button" variant="row-content" className="min-w-0 flex-1">
              <span className="flex min-w-0 flex-1 flex-col">
                <time
                  dateTime={suggestion.createdAt}
                  className="text-text-primary truncate text-sm font-medium"
                >
                  {when}
                </time>
                <span className="text-text-secondary truncate text-xs">{localize(reason)}</span>
              </span>
              <ChevronRight
                className={cn(
                  'text-text-tertiary size-3.5 shrink-0 rtl:rotate-180',
                  open && 'rotate-90 rtl:-rotate-90',
                )}
                aria-hidden="true"
              />
            </Button>
          </CollapsibleTrigger>
          {suggestion.conversationId != null && (
            <TooltipAnchor
              description={localize('com_ui_skill_revision_conversation')}
              side="top"
              render={
                <Button asChild variant="row-action-reveal" size="icon-xs">
                  <Link
                    to={`/c/${encodeURIComponent(suggestion.conversationId)}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    aria-label={localize('com_ui_skill_revision_conversation_label', { 0: when })}
                  >
                    <MessageSquare className="size-3.5" aria-hidden="true" />
                  </Link>
                </Button>
              }
            />
          )}
        </div>
        <CollapsibleContent motion="height">
          <div className="flex flex-col gap-2 ps-3 pe-2 pt-1 pb-2">
            {open && <Changes skillId={skillId} id={suggestion._id} current={current} />}
            <div className="flex items-center justify-end gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => onDismiss(suggestion)}
              >
                {localize('com_ui_skill_suggestion_dismiss')}
              </Button>
              <Button
                type="button"
                variant="submit"
                size="sm"
                disabled={busy}
                onClick={() => onApprove(suggestion)}
              >
                <Check className="size-3.5" aria-hidden="true" />
                {localize('com_ui_skill_suggestion_approve')}
              </Button>
            </div>
          </div>
        </CollapsibleContent>
      </li>
    </Collapsible>
  );
}
