import { useLocalize } from '~/hooks';

/** A Slack app's name; one saved without it reads as a Slack app, with its ID in quiet text. */
export default function AppName({ name, appId }: { name?: string; appId: string }) {
  const localize = useLocalize();
  if (name) return <>{name}</>;
  return (
    <>
      {localize('com_ui_slack_app_unnamed')}{' '}
      <span className="text-text-secondary text-xs font-normal">{appId}</span>
    </>
  );
}

/** The same in plain text, for a control's name or a confirmation. */
export function useAppLabel() {
  const localize = useLocalize();
  return (name: string | undefined, appId: string) =>
    name || `${localize('com_ui_slack_app_unnamed')} ${appId}`;
}
