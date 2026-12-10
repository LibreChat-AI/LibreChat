import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { DiffView } from '@librechat/chat/components';
import { Bot, ChevronRight, MessageSquare, RotateCcw, Trash2 } from 'lucide-react';
import {
  Button,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Skeleton,
  TooltipAnchor,
} from '@librechat/client';
import type { SkillRevisionActor, TSkillRevisionSummary } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import { useSkillRevisionQuery } from '~/data-provider';
import { ErrorCard } from '~/components/ui';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';
import diff from './diff';

const ACTORS: Record<SkillRevisionActor, TranslationKeys> = {
  agent: 'com_ui_skill_revision_actor_agent',
  restore: 'com_ui_skill_revision_actor_restore',
};

/** What a restore writes back: name, description, settings and instructions. */
type Content = {
  name: string;
  description: string;
  body: string;
  frontmatter?: object;
  alwaysApply?: boolean;
};

/** One text per side, settings as `key: value` lines in a stable order, so every part a restore
 *  would change shows in the comparison. */
const text = ({ name, description, body, frontmatter = {}, alwaysApply = false }: Content) =>
  [
    `name: ${name}`,
    `description: ${description}`,
    `always-apply: ${alwaysApply}`,
    ...Object.entries(frontmatter)
      .filter(([key]) => key !== 'name' && key !== 'description')
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, value]) => `${key}: ${JSON.stringify(value)}`),
    '',
    body,
  ].join('\n');

/** What a revision changed: everything a restore would write, against the skill now, so a
 *  restore that would rename the skill or change how it is invoked shows it. Fetched when the row
 *  opens, since the list leaves the content out. */
function Changes({ skillId, id, current }: { skillId: string; id: string; current: Content }) {
  const localize = useLocalize();
  const query = useSkillRevisionQuery(skillId, id);
  const changes = useMemo(
    () => (query.data ? diff(text(query.data.preImage), text(current)) : null),
    [query.data, current],
  );

  if (changes == null) {
    return query.isError ? (
      <ErrorCard
        message={localize('com_ui_skill_revision_load_error')}
        action={{ label: localize('com_ui_retry'), onClick: () => void query.refetch() }}
      />
    ) : (
      <Skeleton className="h-16 w-full rounded-lg" />
    );
  }
  if (changes.additions + changes.deletions === 0) {
    return (
      <p className="text-text-secondary text-xs">{localize('com_ui_skill_revision_unchanged')}</p>
    );
  }
  return (
    <div className="flex flex-col gap-1.5">
      <p className="text-text-secondary text-xs">{localize('com_ui_skill_revision_changes')}</p>
      <DiffView parsed={changes} />
    </div>
  );
}

/** One recorded edit: when it happened and who made it, with its changes under it. Restore and
 *  Delete show on hover and on focus. The newest edit, while it is the one that produced the skill
 *  as it stands, shows Undo in place of Restore. */
export default function Revision({
  skillId,
  current,
  when,
  revision,
  undoable,
  busy,
  onRestore,
  onDelete,
}: {
  skillId: string;
  /** The skill as stored, which the revision is compared with. */
  current: Content;
  /** The edit's time, written for the reader. */
  when: string;
  revision: TSkillRevisionSummary;
  undoable: boolean;
  busy: boolean;
  onRestore: (revision: TSkillRevisionSummary, undo: boolean) => void;
  onDelete: (revision: TSkillRevisionSummary, trigger: HTMLElement) => void;
}) {
  const localize = useLocalize();
  const [open, setOpen] = useState(false);
  const Icon = revision.actor === 'agent' ? Bot : RotateCcw;

  return (
    <Collapsible asChild open={open} onOpenChange={setOpen}>
      <li>
        <div className="group hover:bg-surface-secondary flex items-center gap-2 rounded-lg py-1.5 pe-2">
          <CollapsibleTrigger asChild>
            <Button type="button" variant="row-content" className="min-w-0 flex-1">
              <span className="bg-surface-tertiary text-text-secondary flex size-7 shrink-0 items-center justify-center rounded-md">
                <Icon className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
              </span>
              <span className="flex min-w-0 flex-1 flex-col">
                <time
                  dateTime={revision.createdAt}
                  className="text-text-primary truncate text-sm font-medium"
                >
                  {when}
                </time>
                <span className="text-text-secondary truncate text-xs">
                  {localize(ACTORS[revision.actor])}
                </span>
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
          <div className="flex shrink-0 items-center gap-1">
            {undoable ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => onRestore(revision, true)}
              >
                {localize('com_ui_skill_revision_undo')}
              </Button>
            ) : (
              <TooltipAnchor
                description={localize('com_ui_skill_revision_restore')}
                side="top"
                render={
                  <Button
                    type="button"
                    variant="row-action-reveal"
                    size="icon-xs"
                    aria-label={localize('com_ui_skill_revision_restore_label', { 0: when })}
                    disabled={busy}
                    onClick={() => onRestore(revision, false)}
                  >
                    <RotateCcw className="size-3.5" aria-hidden="true" />
                  </Button>
                }
              />
            )}
            {revision.conversationId != null && (
              <TooltipAnchor
                description={localize('com_ui_skill_revision_conversation')}
                side="top"
                render={
                  <Button asChild variant="row-action-reveal" size="icon-xs">
                    <Link
                      to={`/c/${encodeURIComponent(revision.conversationId)}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      aria-label={localize('com_ui_skill_revision_conversation_label', {
                        0: when,
                      })}
                    >
                      <MessageSquare className="size-3.5" aria-hidden="true" />
                    </Link>
                  </Button>
                }
              />
            )}
            <TooltipAnchor
              description={localize('com_ui_delete')}
              side="top"
              render={
                <Button
                  type="button"
                  variant="row-action-reveal"
                  size="icon-xs"
                  aria-label={localize('com_ui_skill_revision_delete_label', { 0: when })}
                  disabled={busy}
                  onClick={(event) => onDelete(revision, event.currentTarget)}
                >
                  <Trash2 className="text-text-destructive size-3.5" aria-hidden="true" />
                </Button>
              }
            />
          </div>
        </div>
        <CollapsibleContent motion="height">
          <div className="ps-11 pe-2 pt-1 pb-2">
            <Changes skillId={skillId} id={revision._id} current={current} />
          </div>
        </CollapsibleContent>
      </li>
    </Collapsible>
  );
}
