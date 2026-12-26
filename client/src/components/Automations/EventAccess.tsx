import { Button, Spinner } from '@librechat/client';
import type { EventFormModel } from './EventFields';
import GrantTools, { grantEnd, grantToolLabel } from '~/components/MCP/GrantTools';
import { grantWarning } from '~/components/SidePanel/Agents/Events/labels';
import RenewalNote from '~/components/MCP/RenewalNote';
import { useLocalize } from '~/hooks';

const HOUR_MS = 3_600_000;

/** The tools a new trigger's runs may use, and until when. */
export function NewEventAccess({ f }: { f: EventFormModel }) {
  const localize = useLocalize();
  const { data, isError, isFetching, refetch } = f.offer;
  if (data == null && isFetching) return <Spinner />;
  const hours = f.allowing?.maxLifetimeHours;
  return (
    <div className="text-text-secondary flex flex-col gap-2 text-xs">
      {data?.offer != null && f.roots == null && (
        <>
          <p>{localize('com_ui_events_grant_note')}</p>
          <GrantTools data={data} choosing state={f.tools} busy={isFetching || f.isSaving} />
        </>
      )}
      {isError && f.roots == null && (
        <div role="alert" className="flex flex-col items-start gap-2">
          <p className="text-text-primary text-sm">{localize('com_ui_events_grant_unavailable')}</p>
          <Button
            size="compact"
            variant="outline"
            disabled={isFetching || f.isSaving}
            onClick={() => refetch()}
          >
            {localize('com_ui_retry')}
          </Button>
        </div>
      )}
      <p>
        {hours == null
          ? localize('com_ui_events_grant_required')
          : localize('com_ui_schedule_consent_deadline', {
              time: new Date(Date.now() + hours * HOUR_MS).toLocaleString(),
            })}
      </p>
      {f.allowing != null && <RenewalNote hours={f.allowing.maxLifetimeHours} offer={f.allowing} />}
    </div>
  );
}

/** Until when a trigger's runs may use tools, and what saving it does to that. */
export default function EventAccess({ f, readOnly }: { f: EventFormModel; readOnly: boolean }) {
  const localize = useLocalize();
  const { data, isError } = f.grant;
  const { renewing } = f;
  if (data == null) {
    // Saving renews only what could be shown, so where nothing could be read it ends the access.
    return isError && !readOnly ? (
      <p className="text-text-secondary text-xs">{localize('com_ui_events_edit_note')}</p>
    ) : null;
  }
  const servers = data.tools.servers ?? [];
  const tools = [
    ...new Set(renewing?.tools.map((tool) => grantToolLabel(tool, servers, localize, true))),
  ];
  /** Nothing is renewed, and there is access an edit would end. */
  const ends = renewing == null && data.state === 'active' && grantWarning(data) == null;
  return (
    <div className="text-text-secondary flex flex-col gap-1 text-xs">
      {data.state === 'active' && data.expiresAtMs != null && (
        <p>{grantEnd(data.expiresAtMs, localize)}</p>
      )}
      {data.state === 'active' && data.everything && (
        <p>{localize('com_ui_schedule_consent_everything_allowed')}</p>
      )}
      {data.renewsOnSignIn && <p>{localize('com_ui_schedule_consent_renews')}</p>}
      {!readOnly && renewing != null && (
        <>
          <p>
            {localize('com_ui_events_renews', {
              time: new Date(Date.now() + renewing.lifetimeHours * HOUR_MS).toLocaleString(),
            })}
          </p>
          {tools.length > 0 && (
            <ul
              aria-label={localize('com_ui_events_grant_title')}
              className="text-text-primary flex list-disc flex-col ps-4 wrap-anywhere"
            >
              {tools.map((tool) => (
                <li key={tool}>{tool}</li>
              ))}
            </ul>
          )}
        </>
      )}
      {!readOnly && ends && <p>{localize('com_ui_events_edit_note')}</p>}
    </div>
  );
}
