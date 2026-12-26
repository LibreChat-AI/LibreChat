import type { EventFormModel } from './EventFields';
import { grantWarning } from '~/components/SidePanel/Agents/Events/labels';
import { grantToolLabel } from '~/components/MCP/GrantTools';
import { useLocalize } from '~/hooks';

const HOUR_MS = 3_600_000;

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
  const keys = renewing?.everything ? data.tools.offered : (renewing?.tools ?? []);
  const tools = [...new Set(keys.map((tool) => grantToolLabel(tool, servers, localize)))];
  /** Nothing is renewed, and there is access an edit would end. */
  const ends = renewing == null && data.state === 'active' && grantWarning(data) == null;
  return (
    <div className="text-text-secondary flex flex-col gap-1 text-xs">
      {data.state === 'active' && data.expiresAtMs != null && (
        <p>
          {localize('com_ui_schedule_consent_deadline', {
            time: new Date(data.expiresAtMs).toLocaleString(),
          })}
          {data.renewsOnSignIn && <> {localize('com_ui_schedule_consent_renews')}</>}
        </p>
      )}
      {!readOnly && renewing != null && (
        <>
          <p>
            {localize(
              renewing.everything ? 'com_ui_events_renews_everything' : 'com_ui_events_renews',
              { time: new Date(Date.now() + renewing.lifetimeHours * HOUR_MS).toLocaleString() },
            )}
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
