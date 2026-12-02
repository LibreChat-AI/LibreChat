import { useEffect, useId, useRef, useState } from 'react';
import { useAtom } from 'jotai';
import { Info, LayoutList, Plug, Plus } from 'lucide-react';
import { Alert, Button, InfoHoverCard } from '@librechat/client';
import {
  useEventPlaceholders,
  useEventsRecorded,
  useEventActors,
  useEventSetupAccess,
  useEventConnections,
  useEventSubscriptions,
} from '~/data-provider/Events';
import GuardedLink from '~/components/Workspace/Page/GuardedLink';
import { useClockFormat, useLocalize } from '~/hooks';
import Manage from '~/components/Events/Manage';
import { eventsFocusAtom } from './focus';
import EventDialog from './EventDialog';
import EventCard from './EventCard';

/**
 * The agent's event subscriptions owned by the person viewing it: when these events arrive,
 * run this agent. Each person who can use the agent has their own. Inside the agent's
 * Automations section, which holds the heading, the link to Automations and New automation,
 * `embedded` leaves those out and keeps only what is about events.
 */
export default function Events({
  agentId,
  canCreate = false,
  embedded = false,
}: {
  agentId?: string;
  /** `AGENT_EVENTS:CREATE`: adding, editing, turning on or off, and allowing tools. */
  canCreate?: boolean;
  embedded?: boolean;
}) {
  const localize = useLocalize();
  const hour12 = useClockFormat();
  const id = useId();
  const addRef = useRef<HTMLButtonElement | null>(null);
  const manageRef = useRef<HTMLButtonElement | null>(null);
  const [adding, setAdding] = useState(false);
  const [managing, setManaging] = useState(false);
  // What the viewer's system grants let them set up. It only decides what is offered here.
  const access = useEventSetupAccess().data;
  const subscriptions = useEventSubscriptions(agentId);
  const recorded = useEventsRecorded(agentId);
  const decided = useEventActors(agentId);
  const placeholders = useEventPlaceholders(agentId);
  const connections = useEventConnections(Boolean(agentId));
  const choices = connections.data ?? [];
  const failed = subscriptions.isError || connections.isError;
  const loading = Boolean(agentId) && (subscriptions.isLoading || connections.isLoading);
  const none = connections.isSuccess && choices.length === 0;
  const sectionRef = useRef<HTMLElement | null>(null);
  const [focus, setFocus] = useAtom(eventsFocusAtom);
  const listed = subscriptions.data;

  /**
   * A turn an event started asked to see its subscription: bring it into view once listed. On a
   * phone the drawer it sits in is still inert while it slides open, and opening moves focus to
   * the drawer's close button, so the request waits for the drawer to take input and then a
   * frame more, and is spent only when the card or the section actually takes focus.
   */
  useEffect(() => {
    const section = sectionRef.current;
    if (focus == null || agentId == null || focus.agentId !== agentId || listed == null) {
      return;
    }
    if (section == null) {
      return;
    }
    let frame = 0;
    const bring = () => {
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => {
          const card = Array.from(
            section.querySelectorAll<HTMLElement>('[data-subscription]'),
          ).find((node) => node.dataset.subscription === focus.subscription);
          const target = card ?? section;
          target.scrollIntoView({ block: 'center' });
          target.focus({ preventScroll: true });
          setFocus(null);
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
  }, [focus, agentId, listed, setFocus]);

  return (
    <section
      ref={sectionRef}
      tabIndex={-1}
      aria-labelledby={`${id}-heading`}
      className="mb-3 flex flex-col gap-2 outline-hidden"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <h3
            id={`${id}-heading`}
            className="text-text-secondary text-2xs truncate font-medium tracking-wide uppercase"
          >
            {localize('com_ui_events_title')}
          </h3>
          <InfoHoverCard text={localize('com_ui_events_description')}>
            <Info className="text-text-tertiary size-3.5" aria-hidden="true" />
          </InfoHoverCard>
        </div>
        {!embedded && (
          <GuardedLink
            to="/automations"
            aria-label={localize('com_ui_automations_open')}
            title={localize('com_ui_automations_open')}
            className="text-text-secondary hover:text-text-primary focus-visible:ring-text-primary inline-flex size-7 items-center justify-center rounded-md focus-visible:ring-2 focus-visible:outline-hidden"
          >
            <LayoutList className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
          </GuardedLink>
        )}
        {access?.read && !none && (
          <Button
            ref={manageRef}
            type="button"
            variant="section-add"
            aria-haspopup="dialog"
            aria-label={localize('com_ui_events_connections_manage')}
            title={localize('com_ui_events_connections_manage')}
            onClick={() => setManaging(true)}
          >
            <Plug className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
          </Button>
        )}
        {!none && canCreate && !embedded && (
          <Button
            ref={addRef}
            type="button"
            variant="section-add"
            disabled={!agentId || !subscriptions.isSuccess || !connections.isSuccess}
            aria-label={localize('com_ui_events_add')}
            onClick={() => setAdding(true)}
          >
            <Plus className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
            {localize('com_ui_add')}
          </Button>
        )}
      </div>
      {!agentId && !embedded && (
        <p className="text-text-secondary text-2xs">{localize('com_ui_events_save_first')}</p>
      )}
      {loading && (
        <p role="status" className="text-text-secondary text-xs">
          {localize('com_ui_events_loading')}
        </p>
      )}
      {failed && (
        <div className="flex flex-col items-start gap-2">
          <Alert variant="error">{localize('com_ui_events_list_error')}</Alert>
          <Button
            type="button"
            variant="outline"
            onClick={() => {
              void subscriptions.refetch();
              void connections.refetch();
            }}
          >
            {localize('com_ui_retry')}
          </Button>
        </div>
      )}
      {none && !access?.manage && (
        <p className="text-text-secondary text-xs">{localize('com_ui_events_no_connection')}</p>
      )}
      {none && access?.manage && (
        <div className="flex flex-col items-start gap-2">
          <p className="text-text-secondary text-xs">
            {localize('com_ui_events_no_connection_manage')}
          </p>
          <Button
            ref={manageRef}
            type="button"
            variant="outline"
            aria-haspopup="dialog"
            onClick={() => setManaging(true)}
          >
            {localize('com_ui_events_connections_manage')}
          </Button>
        </div>
      )}
      {!recorded && <Alert variant="warning">{localize('com_ui_events_not_recorded')}</Alert>}
      {agentId && subscriptions.data != null && subscriptions.data.length > 0 && (
        <ul className="flex flex-col gap-0.5">
          {subscriptions.data.map((subscription) => (
            <EventCard
              key={subscription.id}
              agentId={agentId}
              subscription={subscription}
              connections={choices}
              canWrite={canCreate}
              decided={decided}
              placeholders={placeholders}
            />
          ))}
        </ul>
      )}
      {agentId &&
        !none &&
        subscriptions.data != null &&
        subscriptions.data.length === 0 &&
        connections.isSuccess && (
          <p className="text-text-secondary text-xs">
            {localize(canCreate ? 'com_ui_events_empty' : 'com_ui_events_empty_read_only')}
          </p>
        )}
      {managing && access != null && (
        <Manage access={access} hour12={hour12} onOpenChange={setManaging} triggerRef={manageRef} />
      )}
      {adding && agentId && (
        <EventDialog
          agentId={agentId}
          connections={choices}
          decided={decided}
          placeholders={placeholders}
          onOpenChange={setAdding}
          triggerRef={addRef}
        />
      )}
    </section>
  );
}
