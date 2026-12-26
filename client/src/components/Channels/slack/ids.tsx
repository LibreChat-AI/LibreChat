import { configureSlackAppSchema } from 'librechat-data-provider';
import { useLocalize } from '~/hooks';

const HINTS = {
  appId: 'com_ui_slack_apps_app_id_invalid',
  clientId: 'com_ui_slack_apps_client_id_invalid',
} as const;

export type IdField = keyof typeof HINTS;

/** Whether Slack could have issued this ID. */
export function validId(field: IdField, value: string): boolean {
  return configureSlackAppSchema.shape[field].safeParse(value).success;
}

/** The message under an ID field; the field names it with `aria-describedby`. */
export function IdError({ id, field }: { id: string; field: IdField }) {
  const localize = useLocalize();
  return (
    <p id={id} role="alert" className="text-text-destructive text-sm">
      {localize(HINTS[field])}
    </p>
  );
}
