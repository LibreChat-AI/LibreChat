import { FileDiff } from 'lucide-react';
import { useAtom, useSetAtom } from 'jotai';
import { Button, TooltipAnchor } from '@librechat/client';
import type { ChangedFile } from './work';
import { REVIEW_ID, reviewAtom, useWork } from './state';
import Section from '../BackgroundTasks/Section';
import { useLocalize } from '~/hooks';

export function ShowChanges({ id }: { id: string }) {
  const localize = useLocalize();
  const work = useWork(id);
  const [review, setReview] = useAtom(reviewAtom);
  if (!work?.files.length) return work ? <span hidden data-agent-work="" /> : null;
  const active = review?.id === id;
  const label = localize(active ? 'com_ui_work_hide' : 'com_ui_work_show');
  return (
    <TooltipAnchor
      description={label}
      render={
        <Button
          type="button"
          variant="header-action"
          size="icon"
          className="size-9 shrink-0"
          data-testid="work-review-button"
          data-agent-work=""
          id="changes-trigger"
          aria-expanded={active}
          aria-label={label}
          data-active={active || undefined}
          aria-controls={active ? REVIEW_ID : undefined}
          onClick={(event) => setReview(active ? null : { id, opener: event.currentTarget })}
        />
      }
    >
      <FileDiff aria-hidden="true" className="size-4" />
    </TooltipAnchor>
  );
}

export function Filename({ file }: { file: ChangedFile }) {
  const localize = useLocalize();
  const made = file.changes.filter((change) => change.state === 'applied');
  let stat = '';
  if (file.created && made.length) stat = localize('com_ui_work_new_file');
  else if (file.additions != null && file.deletions != null)
    stat = `+${file.additions} −${file.deletions}`;
  else if (made.length === 1 && made[0].places != null)
    stat = made[0].places > 1 ? localize('com_ui_work_places', { 0: String(made[0].places) }) : '';
  else if (made.length) stat = localize('com_ui_work_several');
  else
    stat = localize(
      file.changes.some((change) => change.state === 'waiting')
        ? 'com_ui_work_waiting'
        : 'com_ui_work_not_applied',
    );
  return (
    <>
      <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 text-start">
        <span className="text-text-primary min-w-0 text-sm wrap-anywhere whitespace-normal md:truncate">
          {file.name}
        </span>
        <span className="text-text-secondary max-w-full truncate text-xs font-normal">
          {file.folder}
        </span>
      </span>
      <span className="text-text-secondary shrink-0 text-xs font-normal tabular-nums">{stat}</span>
    </>
  );
}

export function SessionChanges({ id, close }: { id: string; close?: () => void }) {
  const work = useWork(id);
  const setReview = useSetAtom(reviewAtom);
  const localize = useLocalize();
  if (!work?.files.length) return null;
  return (
    <Section dense count={work.files.length} label={localize('com_ui_work_changes')}>
      {work.files.map((file) => (
        <li key={file.path}>
          <Button
            type="button"
            variant="ghost"
            size="bare"
            className="touch:min-h-11 min-h-8 w-full"
            onClick={() => {
              close?.();
              setReview({ id, path: file.path });
            }}
          >
            <span className="flex w-full items-center gap-2 px-2 py-1 font-normal">
              <Filename file={file} />
            </span>
          </Button>
        </li>
      ))}
    </Section>
  );
}
