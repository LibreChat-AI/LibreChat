import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { DiffBand } from '@librechat/chat/components';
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
import type { Content } from './diff';
import { useSkillRevisionQuery } from '~/data-provider';
import { ErrorCard } from '~/components/ui';
import diff, { FILE, text } from './diff';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';
import Stamp from './Stamp';

const ACTORS: Record<SkillRevisionActor, TranslationKeys> = {
  agent: 'com_ui_skill_revision_actor_agent',
  restore: 'com_ui_skill_revision_actor_restore',
};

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
      <div className="px-3 pb-3">
        <ErrorCard
          message={localize('com_ui_skill_revision_load_error')}
          action={{ label: localize('com_ui_retry'), onClick: () => void query.refetch() }}
        />
      </div>
    ) : (
      <div className="px-3 pb-3">
        <Skeleton className="h-16 w-full rounded-lg" />
      </div>
    );
  }
  if (changes.additions + changes.deletions === 0) {
    return (
      <p className="text-text-secondary px-3 pb-3 text-xs">
        {localize('com_ui_skill_revision_unchanged')}
      </p>
    );
  }
  return (
    <DiffBand
      bare
      file={FILE}
      parsed={changes}
      localize={localize}
      label={localize('com_ui_skill_revision_changes')}
    />
  );
}

/** One recorded edit: when it happened and who made it, with its changes under it. Actions
 *  follow the expanded diff. The newest edit, while it is the one that produced the skill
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
      <li className="rounded-theme-surface overflow-hidden">
        <div className="flex items-center gap-2 py-2 pe-2">
          <CollapsibleTrigger asChild>
            <Button type="button" variant="row-content" className="min-w-0 flex-1">
              <span className="bg-surface-tertiary text-text-secondary flex size-8 shrink-0 items-center justify-center rounded-sm">
                <Icon className="size-4" strokeWidth={1.75} aria-hidden="true" />
              </span>
              <Stamp
                title={revision.title}
                when={when}
                at={revision.createdAt}
                detail={localize(ACTORS[revision.actor])}
                fallback={localize(ACTORS[revision.actor])}
              />
              <ChevronRight
                className={cn(
                  'text-text-tertiary size-3.5 shrink-0 rtl:rotate-180',
                  open && 'rotate-90 rtl:-rotate-90',
                )}
                aria-hidden="true"
              />
            </Button>
          </CollapsibleTrigger>
          {revision.conversationId != null && (
            <TooltipAnchor
              description={localize('com_ui_skill_revision_conversation')}
              side="top"
              render={
                <Button asChild variant="row-action" size="icon-xs">
                  <Link
                    to={`/c/${encodeURIComponent(revision.conversationId)}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-text-primary"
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
        </div>
        <CollapsibleContent motion="height">
          <div className="flex flex-col">
            <Changes skillId={skillId} id={revision._id} current={current} />
            <div className="flex items-center justify-end gap-1.5 p-3">
              <Button
                type="button"
                variant="outline-toggle"
                size="compact"
                aria-label={localize('com_ui_skill_revision_delete_label', { 0: when })}
                disabled={busy}
                onClick={(event) => onDelete(revision, event.currentTarget)}
              >
                <Trash2 className="text-text-destructive size-3.5" aria-hidden="true" />
                <span className="text-text-destructive">{localize('com_ui_delete')}</span>
              </Button>
              <Button
                type="button"
                variant="outline-toggle"
                size="compact"
                aria-label={
                  undoable
                    ? localize('com_ui_skill_revision_undo')
                    : localize('com_ui_skill_revision_restore_label', { 0: when })
                }
                disabled={busy}
                onClick={() => onRestore(revision, undoable)}
              >
                {localize(undoable ? 'com_ui_undo' : 'com_ui_agent_version_restore')}
              </Button>
            </div>
          </div>
        </CollapsibleContent>
      </li>
    </Collapsible>
  );
}
