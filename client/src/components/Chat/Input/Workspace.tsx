import { useCallback, useEffect, useLayoutEffect, useState } from 'react';
import { useAtomValue } from 'jotai';
import { Button } from '@librechat/client';
import type { CodeWorkspaceResult } from '~/hooks';
import { useCodeWorkspaceRefresh } from '~/data-provider';
import { headerWorkspaceSlot } from '../Session/state';
import { useLocalize } from '~/hooks';

export function useWorkspacePlace(id: string, workspace: CodeWorkspaceResult, rail: boolean) {
  const header = useAtomValue(headerWorkspaceSlot);
  const machine =
    workspace.mode === 'attached' && !workspace.canSubmit
      ? workspace.environments.find(({ state }) => state === 'unavailable')?.environment
      : undefined;
  const offline = machine != null;
  const [unsent, setUnsent] = useState<string | null>(null);
  useEffect(() => {
    setUnsent(null);
  }, [id, offline]);
  const blocked = useCallback(() => {
    if (!offline) return false;
    setUnsent(id);
    return true;
  }, [id, offline]);
  const small = header?.small && rail && !workspace.recovery && workspace.canSubmit;
  const element = !small && workspace.visible && header?.id === id ? header.element : null;
  useLayoutEffect(() => {
    if (!element || !header?.small) return;
    header.setOccupied(id);
    return () => header.setOccupied(null);
  }, [element, header, id]);
  return {
    element,
    offline,
    blocked,
    unsent: unsent === id ? (machine?.name ?? machine?.id) : undefined,
  };
}

/** Retry checks the computer. Sending the retained text still needs the reader's Send. */
export function WorkspaceNotice({ machine }: { machine: string }) {
  const localize = useLocalize();
  const { refresh, isRefreshing } = useCodeWorkspaceRefresh();
  return (
    <p className="px-5 pb-2 text-sm">
      {localize('com_ui_workspace_unsent', { 0: machine })}{' '}
      <Button
        type="button"
        variant="text-action"
        size="bare"
        className="touch:-mt-4 touch:-mb-2 touch:min-h-11 touch:min-w-11"
        disabled={isRefreshing}
        onClick={() => void refresh()}
      >
        <span className="touch:pt-2 text-sm font-semibold hover:underline">
          {localize('com_ui_retry')}
        </span>
      </Button>
    </p>
  );
}
