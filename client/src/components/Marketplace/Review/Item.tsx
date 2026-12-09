import { useRef, useState } from 'react';
import { Button, Alert } from '@librechat/client';
import type { TReviewQueueItem } from 'librechat-data-provider';
import ModerationActions, { JobStatus } from './Actions';
import { FindingsList } from '../Publish/Steps';
import Capabilities from '../Capabilities';
import { useLocalize } from '~/hooks';
import Decision from './Decision';
import Content from './Content';

const KIND_LABELS = {
  prompt: 'com_ui_prompt',
  skill: 'com_ui_skill',
  mcpServer: 'com_ui_mcp_server',
  agent: 'com_ui_agent',
} as const;

/** One pending version: what it asks to do, what is new against the approved one, and the verdict. */
export default function Item({ item }: { item: TReviewQueueItem }) {
  const localize = useLocalize();
  const [decision, setDecision] = useState<'approve' | 'reject'>();
  const [viewing, setViewing] = useState(false);
  const viewRef = useRef<HTMLButtonElement>(null);
  const approveRef = useRef<HTMLButtonElement>(null);
  const rejectRef = useRef<HTMLButtonElement>(null);
  const { card, listing } = item;
  const date = item.createdAt ? new Date(item.createdAt).toLocaleDateString() : undefined;

  return (
    <li className="border-border-light bg-surface-primary flex flex-col gap-3 rounded-xl border p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-text-primary text-sm font-semibold break-words">{card.name}</h2>
          <p className="text-text-secondary text-xs">
            {[
              localize(KIND_LABELS[listing.kind]),
              localize('com_marketplace_version_label', { 0: item.version }),
              item.author?.name,
              date,
            ]
              .filter(Boolean)
              .join(' · ')}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button
            ref={viewRef}
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setViewing(true)}
          >
            {localize('com_marketplace_content_view')}
          </Button>
          <Button
            ref={rejectRef}
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setDecision('reject')}
          >
            {localize('com_ui_reject')}
          </Button>
          <Button
            ref={approveRef}
            type="button"
            variant="submit"
            size="sm"
            onClick={() => setDecision('approve')}
          >
            {localize('com_ui_approve')}
          </Button>
          <ModerationActions
            id={listing.id}
            name={card.name}
            slug={listing.slug}
            state={listing.state}
          />
        </div>
      </div>
      {card.summary && <p className="text-text-secondary text-sm break-words">{card.summary}</p>}
      {item.changelog && (
        <p className="text-text-secondary text-sm break-words">
          <span className="text-text-primary font-medium">
            {localize('com_marketplace_changelog')}:{' '}
          </span>
          {item.changelog}
        </p>
      )}
      {(item.selfReview || listing.reports > 0) && (
        <div className="flex flex-wrap gap-2 text-xs">
          {item.selfReview && (
            <span className="bg-surface-tertiary text-text-primary rounded-full px-2 py-0.5">
              {localize('com_marketplace_self_review')}
            </span>
          )}
          {listing.reports > 0 && (
            <span className="bg-surface-tertiary text-text-primary rounded-full px-2 py-0.5">
              {localize('com_marketplace_reports_n', { 0: listing.reports })}
            </span>
          )}
        </div>
      )}
      <section aria-label={localize('com_marketplace_capabilities')}>
        <h3 className="text-text-primary mb-1 text-sm font-medium">
          {localize('com_marketplace_capabilities')}
        </h3>
        <Capabilities capabilities={item.capabilities} added={item.added} />
      </section>
      {item.scanWarnings.length > 0 && (
        <Alert variant="warning">
          <div>
            <p className="font-medium">{localize('com_marketplace_scan_warnings')}</p>
            <FindingsList findings={item.scanWarnings} />
          </div>
        </Alert>
      )}
      <JobStatus id={listing.id} enabled={listing.state === 'removed'} />
      <Content
        versionId={item.versionId}
        name={card.name}
        open={viewing}
        onOpenChange={setViewing}
        triggerRef={viewRef}
      />
      <Decision
        versionId={item.versionId}
        name={card.name}
        decision={decision ?? 'approve'}
        open={decision != null}
        onOpenChange={(open) => !open && setDecision(undefined)}
        triggerRef={decision === 'reject' ? rejectRef : approveRef}
      />
    </li>
  );
}
