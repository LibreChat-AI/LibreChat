import { useId, useState } from 'react';
import { ChevronUp, TriangleAlert } from 'lucide-react';
import { Button, disclosureChevronVariants } from '@librechat/client';
import type { TArtifactFindings } from 'librechat-data-provider';
import useLocalize from '~/hooks/useLocalize';

/** Why a file did not load, as the page reports it. Anything else is the answer of the server. */
const ABSENT = 'not_in_artifact';
const NOT_LOADED = 'not_loaded';

interface Problem {
  what: string;
  where?: string;
}

/**
 * Says in one line what is wrong with the artifact, and on request each thing that is. The page
 * wrote these texts about itself, so they are shown as they are, never as markup or a link.
 */
export default function Problems({
  findings,
  onFix,
}: {
  findings: TArtifactFindings;
  /** Left out where the person cannot have the artifact changed. */
  onFix?: () => void;
}) {
  const localize = useLocalize();
  const listId = useId();
  const [isOpen, setOpen] = useState(false);
  const { status, errors, failedRequests, violations } = findings;
  if (status !== 'errors' && status !== 'blank') {
    return null;
  }

  const counts = [
    errors.length > 0 && localize('com_ui_exhibit_errors', { count: errors.length }),
    failedRequests.length > 0 &&
      localize('com_ui_exhibit_missing_files', { count: failedRequests.length }),
    violations.length > 0 && localize('com_ui_exhibit_blocked', { count: violations.length }),
  ].filter((count) => count !== false);
  const problems: Problem[] = [
    ...errors.map(({ message, path, line }) => ({
      what: message,
      where: path && line ? `${path}:${line}` : path,
    })),
    ...failedRequests.map(({ url, reason }) => ({
      what: url,
      where:
        reason === ABSENT || reason === NOT_LOADED
          ? localize(
              reason === ABSENT ? 'com_ui_exhibit_file_absent' : 'com_ui_exhibit_file_not_loaded',
            )
          : localize('com_ui_exhibit_file_refused', { 0: reason }),
    })),
    ...violations.map(({ directive, url }) => ({
      what: url || directive,
      where: localize('com_ui_exhibit_address_blocked', { 0: directive }),
    })),
  ];
  const summary = counts.length > 0 ? counts.join(', ') : localize('com_ui_exhibit_blank');

  return (
    <div className="border-border-light bg-surface-primary flex max-h-1/2 shrink-0 flex-col border-t text-sm">
      <div className="flex items-center gap-2 py-1 ps-3 pe-1">
        <TriangleAlert className="text-text-warning size-4 shrink-0" aria-hidden="true" />
        <p role="status" className="min-w-0 grow py-1">
          {summary}
        </p>
        {onFix && (
          <Button size="sm" type="button" variant="ghost" onClick={onFix}>
            {localize('com_ui_exhibit_fix')}
          </Button>
        )}
        {problems.length > 0 && (
          <Button
            size="sm"
            type="button"
            variant="ghost"
            aria-expanded={isOpen}
            aria-controls={listId}
            onClick={() => setOpen(!isOpen)}
          >
            {localize('com_ui_details')}
            <ChevronUp
              className={disclosureChevronVariants({ expanded: isOpen, className: 'size-4' })}
              aria-hidden="true"
            />
          </Button>
        )}
      </div>
      <ul
        id={listId}
        hidden={!isOpen}
        className="border-border-light min-h-0 space-y-2 overflow-y-auto border-t px-3 py-2"
      >
        {problems.map(({ what, where }, i) => (
          <li key={i} className="wrap-anywhere">
            <span dir="auto" className="font-mono text-xs">
              {what}
            </span>
            {where && <span className="text-text-secondary block text-xs">{where}</span>}
          </li>
        ))}
      </ul>
    </div>
  );
}
