import { useEffect, useRef, useState } from 'react';
import { useAtom } from 'jotai';
import { Plug } from 'lucide-react';
import { Alert, Button, TooltipAnchor } from '@librechat/client';
import type { EventSetupAccess, Subscription } from 'librechat-data-provider';
import type { RefObject } from 'react';
import { useEventConnections, useEventSubscriptions } from '~/data-provider/Events';
import { useClockFormat, useLocalize } from '~/hooks';
import Manage from '~/components/Events/Manage';
import { eventsFocusAtom } from './focus';

/** Reveal the event card inside Automations, or the section if the card was removed. */
export function useEventFocus(
  sectionRef: RefObject<HTMLElement | null>,
  agentId?: string,
  listed?: Subscription[],
) {
  const [focus, setFocus] = useAtom(eventsFocusAtom);

  useEffect(() => {
    const section = sectionRef.current;
    if (section == null || focus == null || focus.agentId !== agentId || listed == null) {
      return;
    }
    let frame = 0;
    // The drawer takes focus as it opens. Wait until it is interactive, then yield a frame.
    const bring = () => {
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => {
          const card = Array.from(
            section.querySelectorAll<HTMLElement>('[data-subscription]'),
          ).find((node) => node.dataset.subscription === focus.subscription);
          const target = card ?? section;
          target.scrollIntoView({ block: 'center' });
          target.focus({ preventScroll: true });
          if (document.activeElement === target) {
            setFocus((current) => (current === focus ? null : current));
          }
        });
      });
    };
    const blocker = section.closest<HTMLElement>('[inert]');
    if (blocker == null) {
      bring();
      return () => cancelAnimationFrame(frame);
    }
    const observer = new MutationObserver(() => {
      if (blocker.hasAttribute('inert')) {
        return;
      }
      observer.disconnect();
      bring();
    });
    observer.observe(blocker, { attributes: true, attributeFilter: ['inert'] });
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [focus, agentId, listed, sectionRef, setFocus]);
}

export function ConnectionSettings({
  access,
  labelled,
}: {
  access: EventSetupAccess;
  labelled: boolean;
}) {
  const localize = useLocalize();
  const hour12 = useClockFormat();
  const trigger = useRef<HTMLButtonElement | null>(null);
  const [open, setOpen] = useState(false);
  const label = localize('com_ui_events_connections_manage');
  const button = (
    <Button
      ref={trigger}
      type="button"
      variant="section-add"
      size={labelled ? undefined : 'icon-xs'}
      aria-haspopup="dialog"
      aria-label={label}
      onClick={() => setOpen(true)}
    >
      <Plug className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
      {labelled && label}
    </Button>
  );
  return (
    <>
      {labelled ? button : <TooltipAnchor description={label} render={button} />}
      {open && (
        <Manage access={access} hour12={hour12} onOpenChange={setOpen} triggerRef={trigger} />
      )}
    </>
  );
}

export function EventNotices({
  subscriptions,
  connections,
  disconnected,
  recorded,
  canCreate,
  canManage,
}: {
  subscriptions: ReturnType<typeof useEventSubscriptions>;
  connections: ReturnType<typeof useEventConnections>;
  disconnected: boolean;
  recorded: boolean;
  canCreate: boolean;
  canManage: boolean;
}) {
  const localize = useLocalize();
  let notice;
  if (subscriptions.isError || connections.isError) {
    notice = (
      <div className="flex flex-col items-start gap-2">
        <Alert variant="error">{localize('com_ui_events_list_error')}</Alert>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => {
            void subscriptions.refetch();
            void connections.refetch();
          }}
        >
          {localize('com_ui_retry')}
        </Button>
      </div>
    );
  } else if (subscriptions.isLoading || connections.isLoading) {
    notice = (
      <p role="status" className="text-text-secondary text-xs">
        {localize('com_ui_events_loading')}
      </p>
    );
  } else if (disconnected) {
    notice = (
      <p className="text-text-secondary text-xs">
        {localize(canManage ? 'com_ui_events_no_connection_manage' : 'com_ui_events_no_connection')}
      </p>
    );
  } else if (subscriptions.data?.length === 0) {
    notice = (
      <p className="text-text-secondary text-xs">
        {localize(canCreate ? 'com_ui_events_empty' : 'com_ui_events_empty_read_only')}
      </p>
    );
  }
  return (
    <>
      {notice}
      {!recorded && <Alert variant="warning">{localize('com_ui_events_not_recorded')}</Alert>}
    </>
  );
}
