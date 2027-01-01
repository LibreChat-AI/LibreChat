import { useCallback, useMemo } from 'react';
import { useToastContext } from '@librechat/client';
import { EModelEndpoint, InstructionsPromptErrorCode } from 'librechat-data-provider';
import type { AgentState, AgentWithVersions, VersionContext, VersionRecord } from './types';
import type { TranslationKeys } from '~/hooks';
import {
  useGetAgentVersionsQuery,
  useRevertAgentVersionMutation,
  useGetExpandedAgentByIdQuery,
} from '~/data-provider';
import { useAskBeforeLeaving, useAskBeforeReplacing } from '~/components/Workspace/Page/guard';
import { getInstructionsPromptErrorCode } from '../instructionsPromptUtils';
import { useWorkspace } from '~/components/Workspace/presentation';
import BackButton from '~/components/SidePanel/BackButton';
import { useQueryFailure } from '~/hooks/useLoadFailure';
import { findActiveVersion } from './isActiveVersion';
import { useAgentPanelContext } from '~/Providers';
import VersionContent from './VersionContent';
import { getResponseStatus } from '~/utils';
import Versions from '../Page/Versions';
import { useLocalize } from '~/hooks';
import { Panel } from '~/common';

function getRestoreErrorKey(error: unknown): TranslationKeys {
  if (getInstructionsPromptErrorCode(error) === InstructionsPromptErrorCode.FORBIDDEN) {
    return 'com_ui_agent_version_restore_prompt_forbidden';
  }
  return getResponseStatus(error) === 413
    ? 'com_ui_agent_version_restore_too_large'
    : 'com_ui_agent_version_restore_error';
}

export default function VersionPanel({
  onRestoring,
  onRestored,
  isSaving = false,
}: {
  onRestoring?: (value: boolean) => void;
  onRestored?: () => void;
  isSaving?: boolean;
}) {
  const ask = useAskBeforeLeaving('restore');
  const askBeforeReplacing = useAskBeforeReplacing(EModelEndpoint.agents);
  const localize = useLocalize();
  const workspace = useWorkspace();
  const { showToast } = useToastContext();
  const { agent_id, setActivePanel } = useAgentPanelContext();

  const selectedAgentId = agent_id ?? '';

  const { data: agent } = useGetExpandedAgentByIdQuery(selectedAgentId, {
    enabled: !!selectedAgentId,
  });
  const versionsQuery = useGetAgentVersionsQuery(selectedAgentId);
  const { data: versionsData, isLoading, refetch } = versionsQuery;
  const versionsFailure = useQueryFailure(
    { ...versionsQuery, isError: versionsQuery.isError || Boolean(versionsQuery.error) },
    selectedAgentId,
  );

  const revertAgentVersion = useRevertAgentVersionMutation({
    onSuccess: () => {
      onRestoring?.(false);
      showToast({
        message: localize('com_ui_agent_version_restore_success'),
        status: 'success',
      });
      refetch();
    },
    onError: (error) => {
      onRestoring?.(false);
      showToast({ message: localize(getRestoreErrorKey(error)), status: 'error' });
    },
  });

  const agentWithVersions = agent as AgentWithVersions | undefined;

  const currentAgent: AgentState = useMemo(() => agentWithVersions ?? null, [agentWithVersions]);

  const versionRecords = useMemo<VersionRecord[]>(() => versionsData ?? [], [versionsData]);

  const versions = useMemo(() => {
    // A missing timestamp makes a partial date sort ambiguous. The stored list is oldest first.
    if (workspace && versionRecords.some((record) => !record.updatedAt)) {
      return [...versionRecords].reverse();
    }
    return [...versionRecords].sort((a, b) => {
      const aTime = a.updatedAt ? new Date(a.updatedAt).getTime() : 0;
      const bTime = b.updatedAt ? new Date(b.updatedAt).getTime() : 0;
      return bTime - aTime;
    });
  }, [versionRecords, workspace]);

  const activeVersion = useMemo(
    () => (currentAgent ? findActiveVersion(versions, currentAgent) : null),
    [versions, currentAgent],
  );

  const versionIds = useMemo(() => {
    if (versions.length === 0) return [];

    const activeVersionId = activeVersion ? versions.indexOf(activeVersion) : -1;

    return versions.map((version, displayIndex) => ({
      id: displayIndex,
      /* The server restores by position, and two snapshots can share name and dates. */
      originalIndex: versionRecords.indexOf(version),
      version,
      isActive: displayIndex === activeVersionId,
    }));
  }, [versions, activeVersion, versionRecords]);

  const versionContext: VersionContext = useMemo(
    () => ({
      versions,
      versionIds,
      currentAgent,
      selectedAgentId,
      activeVersion,
    }),
    [versions, versionIds, currentAgent, selectedAgentId, activeVersion],
  );

  const handleRestore = useCallback(
    (displayIndex: number) => {
      const versionWithId = versionIds.find((v) => v.id === displayIndex);

      if (versionWithId && !isSaving && !revertAgentVersion.isLoading) {
        const originalIndex = versionWithId.originalIndex;

        const variables = { agent_id: selectedAgentId, version_index: originalIndex };
        if (workspace) {
          ask(() => {
            onRestoring?.(true);
            revertAgentVersion.mutate(variables, { onSuccess: onRestored });
          });
        } else {
          askBeforeReplacing(() => revertAgentVersion.mutate(variables), 'restore');
        }
      }
    },
    [
      ask,
      askBeforeReplacing,
      isSaving,
      onRestoring,
      onRestored,
      revertAgentVersion,
      selectedAgentId,
      versionIds,
      workspace,
    ],
  );

  const versionCount = versionIds.length;
  const countLabel =
    versionCount > 0
      ? localize(
          versionCount === 1 ? 'com_ui_agent_version_count_one' : 'com_ui_agent_version_count',
          { count: versionCount },
        )
      : null;

  if (workspace) {
    return (
      <Versions
        context={versionContext}
        count={countLabel}
        pending={(isLoading && versionsFailure == null) || revertAgentVersion.isLoading || isSaving}
        failure={versionsFailure}
        restore={handleRestore}
      />
    );
  }

  return (
    <div className="h-full min-h-[40vh] scrollbar-gutter-stable overflow-auto pb-12 text-sm">
      <header className="grid grid-cols-[auto_1fr_auto] items-center gap-2 px-2 pt-1 pb-2">
        <BackButton onClick={() => setActivePanel(Panel.builder)} />
        <div className="flex flex-col items-center">
          <h2 className="text-text-primary text-base font-semibold">
            {localize('com_ui_agent_version_history')}
          </h2>
          {countLabel && (
            <p className="text-text-secondary text-xs" aria-live="polite">
              {countLabel}
            </p>
          )}
        </div>
        <span
          aria-hidden="true"
          className="size-theme-button min-h-theme-target min-w-theme-target"
        />
      </header>
      <div className="flex flex-col px-2 pt-2">
        <VersionContent
          selectedAgentId={selectedAgentId}
          isLoading={isLoading && versionsFailure == null}
          error={versionsFailure?.error ?? null}
          failure={versionsFailure}
          versionContext={versionContext}
          onRestore={handleRestore}
        />
      </div>
    </div>
  );
}
