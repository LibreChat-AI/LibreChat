import { History, UserX } from 'lucide-react';
import { EmptyState, ErrorCard, Spinner } from '@librechat/client';
import type { LoadFailure } from '~/hooks/useLoadFailure';
import type { VersionContext } from './types';
import { retryAction } from '~/hooks/useLoadFailure';
import VersionItem from './VersionItem';
import { useLocalize } from '~/hooks';

type VersionContentProps = {
  selectedAgentId: string;
  isLoading: boolean;
  error: unknown;
  failure?: LoadFailure | null;
  versionContext: VersionContext;
  onRestore: (index: number) => void;
};

function VersionListSkeleton() {
  return (
    <ul aria-hidden="true" className="flex flex-col">
      {[0, 1, 2].map((i) => (
        <li key={i} className="relative flex items-stretch">
          <div className="relative flex w-6 shrink-0 justify-center">
            {i < 2 && <div className="bg-border-light absolute top-0 -bottom-3 w-px" />}
            <div className="border-border-light bg-surface-secondary relative z-10 mt-4 size-5 shrink-0 rounded-full border-2" />
          </div>
          <div className="border-border-light ms-2 mb-2 flex flex-1 flex-col gap-2 rounded-xl border bg-transparent p-3">
            <div className="bg-surface-secondary h-3 w-24 animate-pulse rounded" />
            <div className="bg-surface-secondary h-3 w-40 animate-pulse rounded" />
          </div>
        </li>
      ))}
    </ul>
  );
}

export default function VersionContent({
  selectedAgentId,
  isLoading,
  error,
  failure,
  versionContext,
  onRestore,
}: VersionContentProps) {
  const { versions, versionIds } = versionContext;
  const localize = useLocalize();

  if (!selectedAgentId) {
    return <EmptyState icon={UserX} title={localize('com_ui_agent_version_no_agent')} />;
  }

  if (isLoading) {
    return (
      <div className="flex flex-col gap-4">
        <div className="flex items-center justify-center py-2" role="status" aria-live="polite">
          <Spinner className="h-5 w-5" />
          <span className="sr-only">{localize('com_ui_loading')}</span>
        </div>
        <VersionListSkeleton />
      </div>
    );
  }

  const errorCard =
    failure != null || error ? (
      <ErrorCard
        className={versionIds.length > 0 ? 'mb-3' : undefined}
        message={localize('com_ui_agent_version_error')}
        manualRetryFailed={failure?.manualRetryFailed}
        action={retryAction(failure, localize('com_ui_retry'))}
      />
    ) : null;

  if (versionIds.length > 0) {
    return (
      <>
        {errorCard}
        <ul aria-label={localize('com_ui_agent_version_history')} className="flex flex-col">
          {versionIds.map(({ id, version, isActive }) => (
            <VersionItem
              key={id}
              version={version}
              index={id}
              isActive={isActive}
              versionsLength={versions.length}
              onRestore={onRestore}
            />
          ))}
        </ul>
      </>
    );
  }

  if (errorCard) {
    return errorCard;
  }

  return <EmptyState icon={History} title={localize('com_ui_agent_version_empty')} />;
}
