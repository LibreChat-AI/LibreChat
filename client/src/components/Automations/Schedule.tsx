import { useState } from 'react';
import { CalendarClock } from 'lucide-react';
import { Alert, Button, EmptyState, Spinner } from '@librechat/client';
import { PermissionTypes, Permissions } from 'librechat-data-provider';
import {
  WorkspaceSearchContext,
  WorkspaceActionsContext,
} from '~/components/Workspace/presentation';
import SchedulePage from '~/components/SidePanel/Schedules/SchedulePage';
import OpenSidebar from '~/components/Chat/Menus/OpenSidebar';
import useDrawerViewport from '~/hooks/Nav/useDrawerViewport';
import Back from '~/components/Workspace/Page/Back';
import '~/components/Workspace/Page/page.css';
import { useLocalize, useHasAccess } from '~/hooks';
import { useSchedulesQuery } from '~/data-provider';

/** The address value that opens the editor on a schedule that is not stored yet. */
export const NEW_SCHEDULE = 'new';

/**
 * Automations has no workspace bar, so the page carries one of its own and hands it to the same
 * slots the other editors write their header into: the way back on the left, what can be done
 * on the right.
 */
export function AutomationFrame({ children }: { children: React.ReactNode }) {
  const mobile = useDrawerViewport();
  const [search, setSearch] = useState<HTMLDivElement | null>(null);
  const [actions, setActions] = useState<HTMLDivElement | null>(null);
  return (
    <WorkspaceSearchContext.Provider value={search}>
      <WorkspaceActionsContext.Provider value={actions}>
        <div data-page="" className="bg-surface-primary-alt text-text-primary h-full">
          <header data-page-bar="" className="border-border-light border-b">
            {mobile && <OpenSidebar />}
            <div ref={setSearch} className="flex max-w-sm min-w-0 flex-1 items-center gap-2" />
            <div ref={setActions} className="ms-auto flex shrink-0 items-center gap-2" />
          </header>
          {children}
        </div>
      </WorkspaceActionsContext.Provider>
    </WorkspaceSearchContext.Provider>
  );
}

/**
 * A schedule's page inside Automations, named in the address (`?schedule=`) so the back control
 * and the browser's Back both return to the list. It waits for the list, and says so when the
 * schedule is gone, the list could not be read, or the caller may not create one.
 */
export default function Schedule(props: { id: string; agentId?: string; onLeave: () => void }) {
  return (
    <AutomationFrame>
      <Editor {...props} />
    </AutomationFrame>
  );
}

function Editor({ id, agentId, onLeave }: { id: string; agentId?: string; onLeave: () => void }) {
  const localize = useLocalize();
  const { data, isLoading, isError, refetch, isFetching } = useSchedulesQuery();
  const canCreate = useHasAccess({
    permissionType: PermissionTypes.SCHEDULES,
    permission: Permissions.CREATE,
  });
  const isNew = id === NEW_SCHEDULE;
  const stored = isNew ? undefined : data?.schedules.find((schedule) => schedule.id === id);

  if (isLoading) {
    return (
      <div role="status" className="flex justify-center py-10">
        <Spinner />
        <span className="sr-only">{localize('com_ui_loading')}</span>
      </div>
    );
  }
  /* Only a failed first read replaces the editor: a background refresh that fails while the list
     is cached must not unmount a draft being typed. */
  const loadFailed = isError && data == null;
  const missing = !isNew && stored == null;
  const denied = isNew && !canCreate;
  if (loadFailed || missing || denied) {
    return (
      <section data-workspace-wide="" className="flex h-full min-h-0 flex-col">
        <Back
          parent={localize('com_ui_automations')}
          backLabel={localize('com_ui_schedule_back')}
          name={localize(loadFailed ? 'com_ui_automations_error' : 'com_ui_schedule_not_found')}
          unsaved={false}
          onLeave={onLeave}
          onSaveAndLeave={(leave) => leave()}
        />
        {loadFailed ? (
          <div className="flex flex-col items-start gap-2 p-4">
            <Alert variant="error">{localize('com_ui_automations_error')}</Alert>
            <Button
              type="button"
              variant="outline"
              disabled={isFetching}
              onClick={() => void refetch()}
            >
              {localize('com_ui_retry')}
            </Button>
          </div>
        ) : (
          <EmptyState
            icon={CalendarClock}
            title={localize(denied ? 'com_ui_no_read_access' : 'com_ui_schedule_not_found')}
            description={denied ? undefined : localize('com_ui_schedule_not_found_description')}
          />
        )}
      </section>
    );
  }
  return (
    <SchedulePage
      key={id}
      schedule={stored}
      agentId={agentId}
      consentEnabled={data?.limits.mcpConsent === true}
      onLeave={onLeave}
    />
  );
}
