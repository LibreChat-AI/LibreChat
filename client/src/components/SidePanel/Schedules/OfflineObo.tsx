import { Button, Chip, useToastContext } from '@librechat/client';
import { RowHead, Rows, Section } from '~/components/Workspace/Page/Section';
import { useScheduledObo, useScheduledOboMutations } from '~/data-provider/Schedules/obo';
import type { TScheduledOboTarget } from 'librechat-data-provider';
import { useLocalize } from '~/hooks';

/** Owner-authorized offline OBO grants for the servers this schedule uses. */
export default function OfflineObo({
  scheduleId,
  canWrite,
}: {
  scheduleId: string;
  canWrite: boolean;
}) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const query = useScheduledObo(scheduleId);
  const { authorize, revoke } = useScheduledOboMutations(scheduleId);
  const targets = query.data?.targets ?? [];
  if (targets.length === 0) return null;

  const onAuthorize = (target: TScheduledOboTarget) => {
    authorize.mutate(target, {
      onSuccess: () =>
        showToast({ message: localize('com_ui_schedule_obo_authorized'), status: 'success' }),
      onError: () =>
        showToast({ message: localize('com_ui_schedule_obo_authorize_failed'), status: 'error' }),
    });
  };
  const onRevoke = (server: string) => {
    revoke.mutate(server, {
      onSuccess: () =>
        showToast({ message: localize('com_ui_schedule_obo_revoked'), status: 'success' }),
      onError: () =>
        showToast({ message: localize('com_ui_schedule_obo_revoke_failed'), status: 'error' }),
    });
  };
  const busy = authorize.isLoading || revoke.isLoading;

  return (
    <Section title={localize('com_ui_schedule_obo_title')}>
      <p className="text-text-secondary mb-2 text-sm">
        {localize('com_ui_schedule_obo_description')}
      </p>
      <Rows>
        {targets.map((target) => (
          <div key={target.server} className="border-border-light border-b py-2 last:border-b-0">
            <RowHead label={target.server}>
              {target.enrolled ? (
                <Chip tone="success">{localize('com_ui_schedule_obo_enrolled')}</Chip>
              ) : null}
              {canWrite &&
                (target.enrolled ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={busy}
                    onClick={() => onRevoke(target.server)}
                  >
                    {localize('com_ui_schedule_obo_revoke')}
                  </Button>
                ) : (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={busy}
                    onClick={() => onAuthorize(target)}
                  >
                    {localize('com_ui_schedule_obo_authorize')}
                  </Button>
                ))}
            </RowHead>
            <dl className="text-text-secondary grid gap-1 text-xs">
              <div className="flex gap-2">
                <dt className="shrink-0">{localize('com_ui_schedule_obo_endpoint')}:</dt>
                <dd className="break-all">{target.url}</dd>
              </div>
              <div className="flex gap-2">
                <dt className="shrink-0">{localize('com_ui_schedule_obo_scopes')}:</dt>
                <dd className="break-all">{target.scopes}</dd>
              </div>
            </dl>
          </div>
        ))}
      </Rows>
    </Section>
  );
}
