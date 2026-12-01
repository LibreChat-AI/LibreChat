import { memo, useCallback, useEffect, useRef } from 'react';
import { FlaskConical } from 'lucide-react';
import { useAtom, useStore, useSetAtom } from 'jotai';
import { useBlocker, useBeforeUnload } from 'react-router-dom';
import { Button, OGDialog, OGDialogTemplate, useLocalize } from '@librechat/client';
import { playgroundSession, exitPlayground, hasUnsavedChanges } from './state';
import { playgroundReason, usePlaygroundState } from './usePlayground';
import { useLiveAnnouncer } from '~/Providers';
import HeaderChip from '../Input/HeaderChip';

function Bar({ conversationId }: { conversationId?: string | null }) {
  const localize = useLocalize();
  const [session] = useAtom(playgroundSession);
  const exit = useSetAtom(exitPlayground);
  const open = !!session && session.conversationId === conversationId;
  const { data, isError, refetch } = usePlaygroundState(conversationId, open);
  const closeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (open && document.activeElement === document.body) closeRef.current?.focus();
  }, [open]);
  const { announcePolite } = useLiveAnnouncer();
  useEffect(() => {
    if (open)
      announcePolite({
        message: localize(data?.reason ? playgroundReason(data.reason) : 'com_ui_playground'),
        isStatus: true,
      });
  }, [announcePolite, data?.reason, localize, open]);
  if (!open) return null;
  return (
    <>
      <HeaderChip
        icon={<FlaskConical size={18} aria-hidden="true" />}
        label={localize('com_ui_playground')}
        closeRef={closeRef}
        closeLabel={localize('com_ui_playground_exit')}
        disabled={session?.saving}
        onClose={exit}
      />
      {(data?.reason || isError) && (
        <div className="flex items-center justify-between gap-2 px-3 py-2">
          <span role="status">{data?.reason && localize(playgroundReason(data.reason))}</span>
          {(isError || data?.reason === 'conversation_busy') && (
            <Button type="button" variant="outline" size="sm" onClick={() => void refetch()}>
              {localize('com_ui_retry')}
            </Button>
          )}
        </div>
      )}
      {open && (session.saving || hasUnsavedChanges(session)) && <Discard />}
    </>
  );
}

function Discard() {
  const localize = useLocalize();
  const [session, setSession] = useAtom(playgroundSession);
  const store = useStore();
  const blocker = useBlocker(({ currentLocation, nextLocation }) => {
    const current = store.get(playgroundSession);
    return (
      (currentLocation.pathname !== nextLocation.pathname ||
        currentLocation.search !== nextLocation.search) &&
      (!!current?.saving || hasUnsavedChanges(current))
    );
  });
  useBeforeUnload(
    useCallback((event) => {
      event.preventDefault();
      event.returnValue = '';
    }, []),
  );
  if (!session || (!session.leaving && blocker.state !== 'blocked')) return null;
  return (
    <OGDialog
      open
      onOpenChange={(visible) => {
        if (visible) return;
        if (blocker.state === 'blocked') blocker.reset();
        setSession({ ...session, leaving: false, navigate: undefined });
      }}
    >
      <OGDialogTemplate
        title={localize('com_ui_playground_discard')}
        selection={
          <Button
            variant="destructive"
            disabled={session.saving}
            onClick={() => {
              setSession(null);
              if (blocker.state === 'blocked') blocker.proceed();
              else session.navigate?.();
            }}
          >
            {localize('com_ui_playground_discard_exit')}
          </Button>
        }
      />
    </OGDialog>
  );
}

export default memo(Bar);
